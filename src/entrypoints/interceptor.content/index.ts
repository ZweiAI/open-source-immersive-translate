/**
 * YouTube Interceptor — runs in MAIN world, document_start.
 *
 * Patches XMLHttpRequest AND window.fetch to capture /api/timedtext requests,
 * because YouTube's raw baseUrl from getPlayerResponse() is missing the
 * POT (Proof of Transmission) token. Without POT the endpoint returns
 * HTTP 200 with an empty body — confirmed live against
 * https://www.youtube.com/watch?v=aircAruvnKk (2026-04-10).
 *
 * The POT token is NOT lang-sensitive: a URL captured for lang=zh-CN can be
 * rewritten to lang=en or any other lang and still returns real events.
 * Reference: §3.2 (XHR interception), §3.7 (POT token extraction).
 */
export default defineContentScript({
  matches: ["*://*.youtube.com/*"],
  runAt: "document_start",
  world: "MAIN",

  main() {
    const MSG_PREFIX = "IMM_TRANSLATE_";
    const TIMEDTEXT_RE = /\/api\/timedtext/;

    /** videoId -> first captured timedtext URL that contains a pot= param. */
    const potUrlCache = new Map<string, string>();
    /** videoId -> most recent timedtext URL (even without pot, as fallback). */
    const anyUrlCache = new Map<string, string>();
    /** videoId -> resolvers awaiting a pot URL. */
    const potUrlWaiters = new Map<string, Array<(url: string) => void>>();

    function recordTimedtextUrl(rawUrl: string): void {
      try {
        const u = new URL(rawUrl, location.origin);
        if (!TIMEDTEXT_RE.test(u.pathname)) return;
        const vid = u.searchParams.get("v");
        if (!vid) return;
        const full = u.toString();
        // Always store "any" URL (fallback)
        if (!anyUrlCache.has(vid)) anyUrlCache.set(vid, full);
        // Prefer URLs that already carry pot
        if (u.searchParams.has("pot") && !potUrlCache.has(vid)) {
          potUrlCache.set(vid, full);
          const waiters = potUrlWaiters.get(vid);
          if (waiters) {
            for (const w of waiters) w(full);
            potUrlWaiters.delete(vid);
          }
        }
      } catch {
        // ignore malformed URLs
      }
    }

    // --- Patch XMLHttpRequest (YouTube's primary transport for timedtext) ---

    const origXhrOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (
      method: string,
      url: string | URL,
      ...args: any[]
    ) {
      const urlStr = url instanceof URL ? url.toString() : String(url);
      (this as any)._immUrl = urlStr;
      if (TIMEDTEXT_RE.test(urlStr)) recordTimedtextUrl(urlStr);
      return origXhrOpen.apply(this, [method, url, ...args] as any);
    };

    // --- Also patch window.fetch (belt-and-suspenders for future YT changes) ---

    const origFetch = window.fetch;
    window.fetch = function (input: RequestInfo | URL, init?: RequestInit) {
      const urlStr =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : (input as Request).url;
      if (urlStr && TIMEDTEXT_RE.test(urlStr)) recordTimedtextUrl(urlStr);
      return origFetch.call(this, input as any, init);
    };

    // --- Message handler from the ISOLATED-world subtitles content script ---

    window.addEventListener("message", (event) => {
      if (event.source !== window || !event.data?.type) return;
      const { type, requestId, videoId } = event.data;

      if (type === `${MSG_PREFIX}GET_PLAYER_DATA`) {
        const data = getPlayerData(videoId);
        window.postMessage(
          { type: `${MSG_PREFIX}PLAYER_DATA`, requestId, ...data },
          "*"
        );
        return;
      }

      if (type === `${MSG_PREFIX}WAIT_TIMEDTEXT_URL`) {
        const cached = potUrlCache.get(videoId) || anyUrlCache.get(videoId);
        if (cached) {
          window.postMessage(
            {
              type: `${MSG_PREFIX}TIMEDTEXT_URL`,
              requestId,
              url: cached,
              hasPot: potUrlCache.has(videoId),
            },
            "*"
          );
          return;
        }
        // No cache — wait up to 4 seconds for the player to fire one.
        const list = potUrlWaiters.get(videoId) || [];
        const timeout = setTimeout(() => {
          const i = list.indexOf(resolver);
          if (i >= 0) list.splice(i, 1);
          window.postMessage(
            { type: `${MSG_PREFIX}TIMEDTEXT_URL`, requestId, url: null },
            "*"
          );
        }, 4000);
        const resolver = (url: string) => {
          clearTimeout(timeout);
          window.postMessage(
            {
              type: `${MSG_PREFIX}TIMEDTEXT_URL`,
              requestId,
              url,
              hasPot: true,
            },
            "*"
          );
        };
        list.push(resolver);
        potUrlWaiters.set(videoId, list);
        return;
      }

      if (type === `${MSG_PREFIX}ENSURE_SUBTITLES`) {
        ensureSubtitlesEnabled();
      }

      if (type === `${MSG_PREFIX}KICK_SUBTITLES`) {
        // Force the player to re-fetch timedtext so the interceptor can
        // capture a POT-enabled URL. Fire-and-forget — the waiter loop
        // in the ISOLATED content script will resolve as soon as a URL
        // is recorded in the cache.
        void kickSubtitles(event.data.preferredLang as string | undefined);
      }
    });

    function getPlayerData(expectedVideoId: string): Record<string, any> {
      try {
        const player = document.querySelector(".html5-video-player") as any;
        if (!player) return { error: "Player not found" };

        const response = player.getPlayerResponse?.();
        const videoId = response?.videoDetails?.videoId;
        if (!videoId) return { error: "No video id" };
        if (expectedVideoId && videoId !== expectedVideoId) {
          return { error: "Video ID mismatch" };
        }

        const tracks =
          response?.captions?.playerCaptionsTracklistRenderer?.captionTracks ||
          [];

        const selected = player.getOption?.("captions", "track") || null;

        return {
          success: true,
          videoId,
          playerState: player.getPlayerState?.() ?? -1,
          captionTracks: tracks.map((t: any) => ({
            // vssId is the reliable way to tell manual (".en") vs ASR ("a.en")
            // since `kind` is an empty string for manual tracks in the current API.
            vssId: t.vssId || "",
            languageCode: t.languageCode,
            kind: t.kind || "",
            name: t.name?.simpleText || t.name?.runs?.[0]?.text || "",
            isTranslatable: !!t.isTranslatable,
            // Keep the raw baseUrl as a last-ditch fallback.
            baseUrl: t.baseUrl,
          })),
          selectedTrack: selected
            ? {
                // Note: YT exposes snake_case on the selected-track object.
                languageCode: selected.languageCode,
                kind: selected.kind || "",
                vssId: selected.vss_id || selected.vssId || "",
              }
            : null,
          cachedTimedtextUrl:
            potUrlCache.get(videoId) || anyUrlCache.get(videoId) || null,
          cachedHasPot: potUrlCache.has(videoId),
        };
      } catch (e) {
        return { error: String(e) };
      }
    }

    function ensureSubtitlesEnabled(): void {
      const btn = document.querySelector(
        ".ytp-subtitles-button"
      ) as HTMLElement | null;
      if (!btn) return;
      if (btn.getAttribute("aria-pressed") === "true") return;
      btn.click();
    }

    /**
     * Force the player to re-issue a timedtext fetch so the interceptor
     * can capture a POT-enabled URL.
     *
     * Verified live against https://www.youtube.com/watch?v=aircAruvnKk
     * on 2026-04-10: a simple currentTime bump does NOT trigger a fetch
     * once captions are loaded. The sequence that reliably does:
     *
     *   1. Toggle the CC button off → on
     *   2. setOption to a different language, then to the preferred one
     *   3. Bump currentTime
     *
     * All steps are best-effort; the function never throws.
     */
    async function kickSubtitles(preferredLang?: string): Promise<void> {
      try {
        const player = document.querySelector(".html5-video-player") as any;
        if (!player) return;

        // 1. Ensure CC is on. If it was on, briefly toggle off/on.
        const btn = document.querySelector(
          ".ytp-subtitles-button"
        ) as HTMLElement | null;
        if (btn) {
          const wasOn = btn.getAttribute("aria-pressed") === "true";
          if (wasOn) {
            btn.click();
            await new Promise((r) => setTimeout(r, 250));
          }
          if (btn.getAttribute("aria-pressed") !== "true") btn.click();
          await new Promise((r) => setTimeout(r, 300));
        }

        // 2. Switch to a different language, then to the preferred one.
        //    This forces YouTube to re-request the timedtext endpoint.
        if (player.setOption) {
          // Pick any non-preferred language from the track list.
          const resp = player.getPlayerResponse?.();
          const tracks: any[] =
            resp?.captions?.playerCaptionsTracklistRenderer?.captionTracks ||
            [];
          const decoy = tracks.find(
            (t) => t.languageCode && t.languageCode !== preferredLang
          );
          try {
            if (decoy) {
              player.setOption("captions", "track", {
                languageCode: decoy.languageCode,
              });
              await new Promise((r) => setTimeout(r, 350));
            }
            if (preferredLang) {
              player.setOption("captions", "track", {
                languageCode: preferredLang,
              });
              await new Promise((r) => setTimeout(r, 350));
            }
          } catch {
            // setOption may throw on some player builds — ignore
          }
        }

        // 3. Seek bump (small).
        const video = document.querySelector(
          "video.html5-main-video"
        ) as HTMLVideoElement | null;
        if (video && !Number.isNaN(video.currentTime)) {
          video.currentTime = Math.max(0.01, video.currentTime + 0.01);
        }
      } catch {
        // best-effort
      }
    }
  },
});
