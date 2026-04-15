/**
 * Netflix Subtitle Translation
 *
 * Netflix doesn't expose a fetch-able cue manifest the way YouTube's
 * /api/timedtext does (the DASH manifest is signed and cues are encrypted
 * behind Widevine). Instead we ride on Netflix's own caption renderer:
 *
 *   1. Wait for `.player-timedtext` to appear inside the watch container.
 *   2. MutationObserver on it; on every change debounce ~50ms then
 *      extract the displayed text.
 *   3. If the source text is new, request a translation from background
 *      and render it in our shared draggable overlay (latest-wins so a
 *      slow translation for a stale cue is dropped).
 *   4. Hide native captions while bilingual mode is on so they don't
 *      collide with our overlay's original line.
 *
 * Pros: works on any Netflix title, no DRM/manifest reverse engineering.
 * Cons: no SegmentationPipeline (we only ever see the current cue) and
 *       translation appears one API roundtrip after the cue (~300ms first
 *       time, ~10ms on cache hits via background's IndexedDB cache).
 */
import {
  createDraggableOverlay,
  type DraggableOverlay,
} from "@/utils/subtitle-overlay";

export default defineContentScript({
  matches: ["*://*.netflix.com/*"],
  runAt: "document_idle",

  main() {
    const POSITION_STORAGE_KEY = "imm-subtitle-position-netflix";
    /** Debounce window for cue mutations — Netflix can fire several
     * mutations across one cue change (line-by-line fade in). */
    const CUE_DEBOUNCE_MS = 60;
    /** Selector for Netflix's caption window; stable across recent UI
     * revisions. The deeper `.player-timedtext-text-container` divs hold
     * each rendered line. */
    const CAPTION_WRAPPER_SEL = ".player-timedtext";
    /** Watch container — the positioning ancestor we anchor our overlay to. */
    const PLAYER_CONTAINER_SELECTORS = [
      ".watch-video",
      "[data-uia='player']",
      "#netflix-player",
    ];

    let active = false;
    let targetLang = "zh-CN";
    let captionObserver: MutationObserver | null = null;
    let urlPoller: number | null = null;
    let overlay: DraggableOverlay | null = null;
    let lastSourceText = "";
    let translationVersion = 0;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let nativeHiddenStyle: HTMLStyleElement | null = null;

    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg.type === "toggleSubtitleTranslation") {
        targetLang = msg.targetLang || targetLang;
        if (active) stop();
        else void start();
        sendResponse({ active });
        return;
      }
      if (msg.type === "getTranslationState") {
        sendResponse({ active, isYouTube: false, isNetflix: true });
        return;
      }
    });

    // Netflix is an SPA; episode-to-episode is a URL change with no full
    // reload. Re-mount on /watch/<id> changes so the overlay re-anchors
    // to the new player instance.
    let lastUrl = location.href;
    urlPoller = window.setInterval(() => {
      if (location.href === lastUrl) return;
      lastUrl = location.href;
      if (active) {
        stop();
        if (location.pathname.startsWith("/watch")) {
          setTimeout(() => void start(), 1500);
        }
      }
    }, 1000);

    async function start() {
      const player = await waitForPlayer();
      if (!player) return;
      active = true;

      overlay = createDraggableOverlay({
        player,
        storageKey: POSITION_STORAGE_KEY,
        overlayId: "imm-subtitle-overlay-netflix",
      });

      hideNativeCaptions();

      const wrapper = await waitFor(CAPTION_WRAPPER_SEL, 8000, player);
      if (!wrapper) {
        console.warn(
          "[Immersive Translate][Netflix] caption wrapper not found — captions probably off"
        );
        // Still leave the overlay up; observer will mount lazily once
        // captions are toggled on.
        attachLazyObserver(player);
        return;
      }
      attachObserver(wrapper);
    }

    function stop() {
      active = false;
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      captionObserver?.disconnect();
      captionObserver = null;
      overlay?.destroy();
      overlay = null;
      lastSourceText = "";
      translationVersion++;
      showNativeCaptions();
    }

    /** Resolve when the Netflix watch container exists, with timeout. */
    async function waitForPlayer(): Promise<HTMLElement | null> {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        for (const sel of PLAYER_CONTAINER_SELECTORS) {
          const el = document.querySelector(sel) as HTMLElement | null;
          if (el) return el;
        }
        await sleep(250);
      }
      return null;
    }

    /**
     * Wait for a selector to appear inside `root`. Used for caption
     * wrapper which only mounts once the user enables CC.
     */
    async function waitFor(
      selector: string,
      timeoutMs: number,
      root: ParentNode
    ): Promise<Element | null> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const el = root.querySelector(selector);
        if (el) return el;
        await sleep(200);
      }
      return null;
    }

    /**
     * Captions can be off when start() runs. Watch the player subtree for
     * the wrapper to appear, then upgrade to the dense observer.
     */
    function attachLazyObserver(player: HTMLElement) {
      const lazy = new MutationObserver(() => {
        const wrapper = player.querySelector(CAPTION_WRAPPER_SEL);
        if (wrapper) {
          lazy.disconnect();
          attachObserver(wrapper);
        }
      });
      lazy.observe(player, { childList: true, subtree: true });
      // Replace later via attachObserver; this handle is tracked so stop()
      // tears it down too.
      captionObserver = lazy;
    }

    function attachObserver(wrapper: Element) {
      captionObserver?.disconnect();
      captionObserver = new MutationObserver(scheduleExtract);
      captionObserver.observe(wrapper, {
        childList: true,
        subtree: true,
        characterData: true,
      });
      // Also pick up whatever is showing right now.
      scheduleExtract();
    }

    function scheduleExtract() {
      if (!active) return;
      if (debounceTimer !== null) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(extractAndTranslate, CUE_DEBOUNCE_MS);
    }

    /**
     * Pull the currently displayed cue text out of `.player-timedtext`.
     * Lines (`.player-timedtext-text-container`) are joined with newline so
     * multi-line cues stay multi-line for the translator.
     */
    function extractAndTranslate() {
      debounceTimer = null;
      const wrapper = document.querySelector(CAPTION_WRAPPER_SEL);
      if (!wrapper || !overlay) {
        if (overlay) {
          overlay.originalLine.style.display = "none";
          overlay.translationLine.style.display = "none";
        }
        return;
      }

      const lines: string[] = [];
      const containers = wrapper.querySelectorAll(
        ".player-timedtext-text-container"
      );
      const containerList = containers.length > 0 ? containers : [wrapper];
      for (const c of containerList) {
        const txt = (c.textContent || "").replace(/\s+/g, " ").trim();
        if (txt) lines.push(txt);
      }
      const sourceText = lines.join("\n").trim();

      if (!sourceText) {
        overlay.originalLine.style.display = "none";
        overlay.translationLine.style.display = "none";
        lastSourceText = "";
        return;
      }

      // Same cue we already translated — just keep showing it.
      if (sourceText === lastSourceText) return;
      lastSourceText = sourceText;

      overlay.originalLine.textContent = sourceText;
      overlay.originalLine.style.display = "";
      overlay.translationLine.textContent = "...";
      overlay.translationLine.style.display = "";

      const myVersion = ++translationVersion;
      chrome.runtime
        .sendMessage({
          type: "translate",
          texts: [sourceText],
          targetLang,
        })
        .then((resp: any) => {
          // Stale: cue already changed while we were waiting.
          if (myVersion !== translationVersion) return;
          if (!overlay) return;
          const translated = resp?.translations?.[0];
          if (translated && translated !== sourceText) {
            overlay.translationLine.textContent = translated;
          } else {
            overlay.translationLine.style.display = "none";
          }
        })
        .catch(() => {
          if (myVersion !== translationVersion || !overlay) return;
          overlay.translationLine.style.display = "none";
        });
    }

    function hideNativeCaptions() {
      if (nativeHiddenStyle) return;
      nativeHiddenStyle = document.createElement("style");
      nativeHiddenStyle.id = "imm-netflix-hide-captions";
      // Hide the rendered caption text but keep the wrapper in the DOM —
      // we still need to read its textContent to know what to translate.
      nativeHiddenStyle.textContent = `
        ${CAPTION_WRAPPER_SEL} .player-timedtext-text-container,
        ${CAPTION_WRAPPER_SEL} .player-timedtext-text-container * {
          color: transparent !important;
          text-shadow: none !important;
          background: transparent !important;
        }
      `;
      document.head.appendChild(nativeHiddenStyle);
    }

    function showNativeCaptions() {
      nativeHiddenStyle?.remove();
      nativeHiddenStyle = null;
    }

    function sleep(ms: number): Promise<void> {
      return new Promise((resolve) => setTimeout(resolve, ms));
    }
  },
});
