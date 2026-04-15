import {
  findParagraphs,
  injectTranslation,
  removeTranslations,
  createSpinner,
  removeSpinner,
  extractCleanText,
} from "@/utils/dom-walker";
import type { TranslationMode } from "@/utils/storage";
import { playTTS, detectPageLang } from "@/utils/tts";

/**
 * <title> has no DOM landing point for our bilingual wrapper, so we just
 * swap textContent. The MutationObserver on <title> re-fires for SPAs that
 * rewrite the title on navigation; titleVersion dedupes concurrent requests
 * (latest-wins). originalTitle lets us restore on stop.
 */
function makeTitleTranslator(getTargetLang: () => string) {
  let titleObserver: MutationObserver | null = null;
  let titleVersion = 0;
  let originalTitle: string | null = null;
  let lastTranslatedSource = "";

  async function translateCurrent() {
    const titleEl = document.querySelector("title");
    if (!titleEl) return;
    const source = titleEl.textContent?.trim();
    if (!source || source.length < 2) return;
    if (source === lastTranslatedSource) return;
    if (originalTitle === null) originalTitle = source;

    const version = ++titleVersion;
    try {
      const resp = await chrome.runtime.sendMessage({
        type: "translate",
        texts: [source],
        targetLang: getTargetLang(),
      });
      if (version !== titleVersion) return; // stale
      const translated = resp?.translations?.[0];
      if (translated && translated !== source) {
        lastTranslatedSource = source;
        // Disconnect so our own write doesn't re-enter the observer.
        titleObserver?.disconnect();
        document.title = translated;
        if (titleObserver && titleEl) {
          titleObserver.observe(titleEl, { childList: true, characterData: true, subtree: true });
        }
      }
    } catch {
      // swallow — title is non-critical
    }
  }

  return {
    start() {
      const titleEl = document.querySelector("title");
      if (!titleEl) return;
      titleObserver = new MutationObserver(() => translateCurrent());
      titleObserver.observe(titleEl, { childList: true, characterData: true, subtree: true });
      translateCurrent();
    },
    stop() {
      titleObserver?.disconnect();
      titleObserver = null;
      if (originalTitle !== null) {
        document.title = originalTitle;
        originalTitle = null;
      }
      lastTranslatedSource = "";
      titleVersion++;
    },
  };
}

export default defineContentScript({
  matches: ["*://*/*"],
  // Video platforms have their own subtitle-translation scripts; don't
  // also page-translate the chrome of those sites or we'd fight our own
  // overlay for cue text. Add new platforms to BOTH this list and a
  // dedicated subtitles-*.content entrypoint.
  excludeMatches: ["*://*.youtube.com/*", "*://*.netflix.com/*"],
  runAt: "document_idle",

  main() {
    let active = false;
    let targetLang = "zh-CN";
    let translationMode: TranslationMode = "bilingual";
    let intersectionObs: IntersectionObserver | null = null;
    let mutationObs: MutationObserver | null = null;
    const queue: Element[] = [];
    let processing = false;
    let walkId = "";
    const titleTranslator = makeTitleTranslator(() => targetLang);

    // --- Message handling ---

    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg.type === "togglePageTranslation") {
        targetLang = msg.targetLang || targetLang;
        if (msg.translationMode === "bilingual" || msg.translationMode === "translationOnly") {
          translationMode = msg.translationMode;
        }
        if (active) {
          stop();
        } else {
          start();
        }
        sendResponse({ active });
        return;
      }
      if (msg.type === "getTranslationState") {
        sendResponse({ active, isYouTube: false });
        return;
      }
    });

    // --- TTS: double-click a translated paragraph to hear the original ---

    document.addEventListener("dblclick", (e) => {
      const target = e.target as HTMLElement;
      if (!target.classList?.contains("imm-translate-target")) return;
      const parent = target.parentElement;
      if (!parent) return;
      // Read the original text (everything except translation span)
      const original = Array.from(parent.childNodes)
        .filter(
          (n) =>
            !(n instanceof HTMLElement && n.classList.contains("imm-translate-target"))
        )
        .map((n) => n.textContent)
        .join("")
        .trim();
      if (original) {
        playTTS(original, detectPageLang());
      }
    });

    // --- Start / Stop ---

    function start() {
      active = true;
      walkId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      titleTranslator.start();
      const paragraphs = findParagraphs(document.body, walkId);

      // Lazy translation via IntersectionObserver (translate when near viewport)
      intersectionObs = new IntersectionObserver(
        (entries) => {
          const visible = entries
            .filter((e) => e.isIntersecting)
            .map((e) => e.target)
            .filter((el) => !el.hasAttribute("data-imm-translated"));

          if (visible.length > 0) {
            queue.push(...visible);
            processQueue();
          }

          entries.forEach((e) => {
            if (e.isIntersecting) intersectionObs?.unobserve(e.target);
          });
        },
        { rootMargin: "400px", threshold: 0.1 }
      );

      paragraphs.forEach((p) => intersectionObs!.observe(p));

      // Watch for dynamically added content
      mutationObs = new MutationObserver((mutations) => {
        if (!active) return;
        for (const mut of mutations) {
          for (const node of mut.addedNodes) {
            if (node instanceof Element && !node.classList?.contains("imm-translate-target")) {
              const newPs = findParagraphs(node, walkId);
              newPs.forEach((p) => intersectionObs?.observe(p));
            }
          }
        }
      });
      mutationObs.observe(document.body, { childList: true, subtree: true });
    }

    function stop() {
      active = false;
      intersectionObs?.disconnect();
      mutationObs?.disconnect();
      intersectionObs = null;
      mutationObs = null;
      titleTranslator.stop();
      removeTranslations();
      queue.length = 0;
      walkId = "";
    }

    // --- Translation Queue ---
    //
    // The background worker now owns batching, caching and dedup
    // (see utils/queue.ts + utils/cache.ts). The content script just
    // forwards visible paragraphs, shows a spinner, and injects results.

    async function processQueue() {
      if (processing || queue.length === 0) return;
      processing = true;

      while (queue.length > 0 && active) {
        const batch = queue.splice(0, 16);
        const validPairs: { el: Element; text: string }[] = [];
        for (const el of batch) {
          // Use extractCleanText so visually-hidden / aria-hidden spans
          // (e.g. BBC's "published at 21:35 BST", "Breaking" chrome) are
          // not sent to the translator.
          const t = extractCleanText(el);
          if (t.length >= 2) validPairs.push({ el, text: t });
        }

        if (validPairs.length === 0) continue;

        // Show spinner on every in-flight element
        for (const p of validPairs) createSpinner(p.el);

        try {
          const resp = await chrome.runtime.sendMessage({
            type: "translate",
            texts: validPairs.map((p) => p.text),
            targetLang,
          });

          if (resp?.error) {
            console.error("[Immersive Translate]", resp.error);
            for (const p of validPairs) removeSpinner(p.el);
            continue;
          }

          validPairs.forEach((pair, respIdx) => {
            const translation = resp.translations?.[respIdx];
            if (translation && translation !== pair.text) {
              injectTranslation(pair.el, translation, translationMode);
            } else {
              removeSpinner(pair.el);
            }
          });
        } catch (err) {
          console.error("[Immersive Translate] Translation failed:", err);
          for (const p of validPairs) removeSpinner(p.el);
        }
      }

      processing = false;
    }
  },
});
