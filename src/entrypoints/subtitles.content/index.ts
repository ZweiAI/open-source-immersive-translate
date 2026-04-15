/**
 * YouTube Subtitle Translation - runs in ISOLATED world.
 * Fetches subtitle tracks, translates them via background,
 * and displays bilingual subtitles synced to video playback.
 */
import {
  createDraggableOverlay,
  type DraggableOverlay,
} from "@/utils/subtitle-overlay";

interface SubtitleFragment {
  text: string;
  start: number; // ms
  end: number; // ms
  translation?: string;
}

interface CaptionTrack {
  baseUrl: string;
  languageCode: string;
  kind: string;
  name: string;
  vssId: string;
  isTranslatable?: boolean;
}

interface SelectedTrackInfo {
  languageCode: string;
  kind: string;
  vssId: string;
}

export default defineContentScript({
  matches: ["*://*.youtube.com/*"],
  runAt: "document_idle",

  main() {
    const MSG_PREFIX = "IMM_TRANSLATE_";
    /** How far ahead of currentTime to translate (reference §3.8). */
    const TRANSLATE_LOOK_AHEAD_MS = 30_000;
    /** How far behind currentTime to still catch (for seeking backwards). */
    const TRANSLATE_LOOK_BEHIND_MS = 5_000;
    /** Max fragments per translation batch (reference §3.8). */
    const TRANSLATION_BATCH_SIZE = 5;
    /**
     * Width of each segmentation window. SegmentationPipeline processes
     * raw cues in chunks of this size instead of optimizing the whole
     * video upfront — matters for 1h+ podcasts/lectures where up-front
     * optimization noticeably delays overlay start.
     */
    const PROCESS_LOOK_AHEAD_MS = 60_000;
    /** Look this far behind currentTime when picking a chunk (lets seeks
     * backwards hit unprocessed material immediately). */
    const PROCESS_LOOK_BEHIND_MS = 10_000;

    const POSITION_STORAGE_KEY = "imm-subtitle-position";

    let active = false;
    let targetLang = "zh-CN";
    /**
     * The displayed/translated subtitle list. After parsing the raw YouTube
     * cues we run `optimizeSubtitles` to aggregate them into sentence-level
     * fragments whose time window spans the full sentence. The sync loop
     * looks up the current fragment by `start/end` and renders
     * `fragment.text` (full English sentence) + `fragment.translation`
     * (full Chinese sentence) side by side, so they're always matched.
     *
     * This is modelled on read-frog's processedFragments pipeline
     * (src/utils/subtitles/processor/optimizer.ts) — their architecture
     * replaces rather than annotates raw cues, which is the only way to
     * avoid "short English cue showing a long Chinese paragraph".
     */
    let subtitles: SubtitleFragment[] = [];
    /**
     * Lazy segmentation state. `rawFragments` is the full cue list fetched
     * once at start(); `subtitles` (above) is the sentence-level view that
     * the sync loop renders and the translator feeds on. We grow `subtitles`
     * chunk by chunk as playback advances — matches read-frog's
     * SegmentationPipeline (subtitles.content/segmentation-pipeline.ts).
     */
    let rawFragments: SubtitleFragment[] = [];
    const processedRawStarts = new Set<number>();
    let sourceLangForPipeline = "en";
    let segmenting = false;
    let overlay: DraggableOverlay | null = null;
    let rafId = 0;

    // Lazy-translation state, keyed by fragment start time. Every fragment
    // in `subtitles` is already a full sentence after optimizeSubtitles,
    // so fragment-level scheduling gives the LLM whole sentences for free.
    const translatingStarts = new Set<number>();
    const translatedStarts = new Set<number>();
    /** start-time -> retry-after timestamp (ms). Lets transient failures recover. */
    const failedUntil = new Map<number, number>();
    const FAILED_COOLDOWN_MS = 15_000;
    let isTranslatingBatch = false;

    // --- Message handling from popup ---

    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg.type === "toggleSubtitleTranslation") {
        targetLang = msg.targetLang || targetLang;
        if (active) {
          stop();
        } else {
          start();
        }
        sendResponse({ active });
        return;
      }
      if (msg.type === "getTranslationState") {
        sendResponse({ active, isYouTube: true });
        return;
      }
    });

    // --- Detect YouTube SPA navigation ---

    let lastUrl = location.href;
    setInterval(() => {
      if (location.href !== lastUrl) {
        const wasActive = active;
        lastUrl = location.href;
        if (wasActive) {
          stop();
          // Auto-restart if navigated to a new video
          if (getVideoId()) {
            setTimeout(() => start(), 2000);
          }
        }
      }
    }, 1000);

    // --- Start / Stop ---

    async function start() {
      const videoId = getVideoId();
      if (!videoId) return;

      active = true;

      // Step 1: wait for the YouTube player to report playerState >= 0
      // (i.e. the player has finished bootstrapping and getPlayerResponse
      // will return real caption tracks). Up to 8 seconds of polling.
      let playerData = await waitForPlayerData(videoId, 8000);
      if (!playerData?.success || !playerData.captionTracks?.length) {
        console.warn(
          "[Immersive Translate] No subtitle tracks found for this video"
        );
        active = false;
        return;
      }

      // Step 2: pick the best SOURCE track (avoiding the user's target
      // language). Uses vssId for reliable manual/ASR distinction since
      // `kind` is empty for manual tracks and `name` is localized.
      const track = selectSourceTrack(
        playerData.captionTracks,
        playerData.selectedTrack,
        targetLang
      );
      if (!track) {
        console.warn("[Immersive Translate] No suitable source track");
        active = false;
        return;
      }
      console.log(
        `[Immersive Translate] Selected source track: lang=${track.languageCode} vssId=${track.vssId} kind=${track.kind}`
      );

      // Step 3: make sure captions are enabled AND nudge the player so
      // it re-fetches the timedtext URL (which contains the POT token the
      // interceptor will capture). If captions are already on this is a
      // no-op other than a tiny currentTime bump.
      window.postMessage(
        {
          type: `${MSG_PREFIX}KICK_SUBTITLES`,
          preferredLang: track.languageCode,
        },
        "*"
      );

      // Step 4: ask the interceptor for a timedtext URL template (carrying
      // the POT token). Prefer a cached URL; otherwise wait up to 4s for
      // the player to fire one.
      let templateUrl: string | null = playerData.cachedTimedtextUrl;
      if (!templateUrl || !playerData.cachedHasPot) {
        templateUrl = await waitForTimedtextUrl(videoId);
      }
      if (!templateUrl) {
        // Last-resort fallback: use the raw baseUrl (probably returns empty
        // body without POT, but we try anyway).
        console.warn(
          "[Immersive Translate] No POT URL captured — falling back to raw baseUrl"
        );
        templateUrl = track.baseUrl;
      }

      // Step 5: rewrite the URL for our chosen source track
      //   - lang = track.languageCode (POT is lang-agnostic, verified live)
      //   - kind = "asr" for auto-generated, otherwise stripped
      //   - fmt  = json3
      //   - tlang removed (we translate with our own LLM)
      const finalUrl = rewriteTimedtextUrl(templateUrl, track);

      // Step 6: fetch via background (CORS-bypass)
      try {
        const resp = await chrome.runtime.sendMessage({
          type: "fetchUrl",
          url: finalUrl,
        });
        if (!resp?.ok) {
          throw new Error(
            `fetch failed: status=${resp?.status} len=${resp?.length} ${resp?.error || ""}`
          );
        }
        rawFragments = parseSubtitles(resp.data?.events || []);
      } catch (e) {
        console.error("[Immersive Translate] Failed to fetch subtitles:", e);
        active = false;
        return;
      }

      if (rawFragments.length === 0) {
        console.warn("[Immersive Translate] No subtitles parsed");
        active = false;
        return;
      }

      // Step 7: kick off the lazy SegmentationPipeline. First chunk is
      // processed synchronously here so the overlay can render immediately;
      // subsequent chunks are produced on demand by syncLoop as playback
      // advances.
      sourceLangForPipeline = normalizeLang(track.languageCode);
      subtitles = [];
      processedRawStarts.clear();
      const video0 = document.querySelector(
        "video.html5-main-video"
      ) as HTMLVideoElement | null;
      const initialTimeMs = video0 ? video0.currentTime * 1000 : 0;
      segmentNextChunk(initialTimeMs);

      console.log(
        `[Immersive Translate] Loaded ${rawFragments.length} raw cues → pipeline started (${subtitles.length} initial)`
      );

      // Hide native YouTube captions & create our overlay
      hideNativeCaptions();
      createOverlay();

      // Start playback sync loop — also drives lazy translation
      syncLoop();
    }

    /** Poll the interceptor until playerState >= 0 or we time out. */
    async function waitForPlayerData(
      videoId: string,
      timeoutMs: number
    ): Promise<any> {
      const deadline = Date.now() + timeoutMs;
      let last: any = null;
      while (Date.now() < deadline && active) {
        const data = await requestPlayerData(videoId);
        last = data;
        if (data?.success && data.playerState !== undefined && data.playerState >= 0) {
          return data;
        }
        await sleep(400);
      }
      return last;
    }

    /** Ask the interceptor for a cached POT-enabled timedtext URL. */
    function waitForTimedtextUrl(videoId: string): Promise<string | null> {
      return new Promise((resolve) => {
        const requestId = Math.random().toString(36).slice(2);
        function handler(event: MessageEvent) {
          if (
            event.data?.type === `${MSG_PREFIX}TIMEDTEXT_URL` &&
            event.data?.requestId === requestId
          ) {
            window.removeEventListener("message", handler);
            resolve(event.data.url || null);
          }
        }
        window.addEventListener("message", handler);
        window.postMessage(
          { type: `${MSG_PREFIX}WAIT_TIMEDTEXT_URL`, requestId, videoId },
          "*"
        );
        // Safety timeout in case the interceptor never answers
        setTimeout(() => {
          window.removeEventListener("message", handler);
          resolve(null);
        }, 5000);
      });
    }

    /**
     * Rewrite a timedtext URL to request a specific source track in json3,
     * while preserving the POT token and all other auth params.
     */
    function rewriteTimedtextUrl(url: string, track: CaptionTrack): string {
      try {
        const u = new URL(url, location.origin);
        u.searchParams.set("lang", track.languageCode);
        u.searchParams.set("fmt", "json3");
        // kind only present for ASR ("asr"), strip it otherwise
        if (track.kind) {
          u.searchParams.set("kind", track.kind);
        } else {
          u.searchParams.delete("kind");
        }
        // We translate ourselves — don't let YouTube machine-translate.
        u.searchParams.delete("tlang");
        return u.toString();
      } catch {
        return url;
      }
    }

    function stop() {
      active = false;
      cancelAnimationFrame(rafId);
      subtitles = [];
      rawFragments = [];
      processedRawStarts.clear();
      translatingStarts.clear();
      translatedStarts.clear();
      failedUntil.clear();
      isTranslatingBatch = false;
      segmenting = false;
      removeOverlay();
      showNativeCaptions();
    }

    // --- SegmentationPipeline ---
    //
    // We never segment the whole video up front. Each call finds the next
    // unprocessed raw cue at/near `currentTimeMs`, grabs a window of
    // PROCESS_LOOK_AHEAD_MS worth of cues, runs them through the
    // streamMerge + rebalance optimizer (AI segmentation is a future
    // drop-in here; rule-based today), and splices the results into
    // `subtitles` in time order.
    //
    // Why lazy: a 2-hour podcast has ~3000 raw cues — optimizing them all
    // at start() costs >50ms of blocking work and holds up overlay display.
    // With chunking, first-paint is bounded by one ~60s window.

    function findNextChunk(currentTimeMs: number): SubtitleFragment[] {
      const searchStart = Math.max(0, currentTimeMs - PROCESS_LOOK_BEHIND_MS);
      const firstUnprocessed = rawFragments.find(
        (f) => f.start >= searchStart && !processedRawStarts.has(f.start)
      );
      if (!firstUnprocessed) return [];
      const windowEnd = firstUnprocessed.start + PROCESS_LOOK_AHEAD_MS;
      return rawFragments.filter(
        (f) =>
          f.start >= firstUnprocessed.start &&
          f.start < windowEnd &&
          !processedRawStarts.has(f.start)
      );
    }

    function segmentNextChunk(currentTimeMs: number): boolean {
      if (segmenting) return false;
      const chunk = findNextChunk(currentTimeMs);
      if (chunk.length === 0) return false;

      segmenting = true;
      try {
        for (const f of chunk) processedRawStarts.add(f.start);
        const optimized = optimizeSubtitles(chunk, sourceLangForPipeline);
        if (optimized.length === 0) return true;

        // Splice into subtitles keeping [start] ordering. Cheap because
        // chunks arrive roughly in playback order.
        const chunkStart = chunk[0].start;
        const chunkEnd = chunk[chunk.length - 1].end;
        // Remove any previous output that overlapped this window (defensive
        // — shouldn't normally happen since processedRawStarts guards re-entry).
        subtitles = subtitles.filter(
          (s) => s.end <= chunkStart || s.start >= chunkEnd
        );
        subtitles.push(...optimized);
        subtitles.sort((a, b) => a.start - b.start);
        return true;
      } finally {
        segmenting = false;
      }
    }

    function hasUnprocessedNear(currentTimeMs: number): boolean {
      const horizon = currentTimeMs + TRANSLATE_LOOK_AHEAD_MS;
      for (const f of rawFragments) {
        if (f.start > horizon) return false;
        if (!processedRawStarts.has(f.start)) return true;
      }
      return false;
    }

    // --- Communication with interceptor (MAIN world) ---

    function requestPlayerData(videoId: string): Promise<any> {
      return new Promise((resolve) => {
        const requestId = Math.random().toString(36).slice(2);

        function handler(event: MessageEvent) {
          if (
            event.data?.type === `${MSG_PREFIX}PLAYER_DATA` &&
            event.data?.requestId === requestId
          ) {
            window.removeEventListener("message", handler);
            resolve(event.data);
          }
        }

        window.addEventListener("message", handler);
        window.postMessage(
          { type: `${MSG_PREFIX}GET_PLAYER_DATA`, requestId, videoId },
          "*"
        );

        // Timeout
        setTimeout(() => {
          window.removeEventListener("message", handler);
          resolve(null);
        }, 5000);
      });
    }

    // --- Track selection ---

    /**
     * Select the SOURCE language track we should fetch and translate.
     *
     * Old (broken) logic used `!t.name` to mean "original", but YouTube
     * localizes `name` to the user's UI language — every track ends up with
     * a Chinese name in a zh-CN browser, so the old code just picked the
     * first non-ASR track, which on many videos was Arabic. That was the
     * root cause of "YouTube 视频翻译现在不太好用".
     *
     * New priority:
     *   1. User's currently-selected caption track, if it isn't the
     *      target language.
     *   2. English manual track (best signal for most tech/educational
     *      content on YouTube).
     *   3. English ASR.
     *   4. Any manual track not in the target language.
     *   5. Any ASR not in the target language.
     *   6. Fall back to the first track — better than nothing.
     */
    function selectSourceTrack(
      tracks: CaptionTrack[],
      selected: SelectedTrackInfo | null,
      targetLanguage: string
    ): CaptionTrack | null {
      if (tracks.length === 0) return null;

      const isAsr = (t: CaptionTrack): boolean =>
        t.kind === "asr" || t.vssId.startsWith("a.");

      const targetBase = normalizeLang(targetLanguage);
      const isTarget = (t: CaptionTrack): boolean =>
        normalizeLang(t.languageCode) === targetBase;

      // 1. User's current selection (if not the target language)
      if (selected?.languageCode) {
        const match = tracks.find(
          (t) =>
            t.languageCode === selected.languageCode &&
            (selected.kind ? t.kind === selected.kind : !isAsr(t))
        );
        if (match && !isTarget(match)) return match;
      }

      // 2–3. English preference (manual > asr)
      const enManual = tracks.find(
        (t) => normalizeLang(t.languageCode) === "en" && !isAsr(t)
      );
      if (enManual && !isTarget(enManual)) return enManual;

      const enAsr = tracks.find(
        (t) => normalizeLang(t.languageCode) === "en" && isAsr(t)
      );
      if (enAsr && !isTarget(enAsr)) return enAsr;

      // 4. Any manual track that is not the target language
      const anyManual = tracks.find((t) => !isAsr(t) && !isTarget(t));
      if (anyManual) return anyManual;

      // 5. Any ASR that is not the target language
      const anyAsr = tracks.find((t) => isAsr(t) && !isTarget(t));
      if (anyAsr) return anyAsr;

      // 6. Last resort — first track (may equal target language)
      return tracks[0];
    }

    function normalizeLang(lang: string): string {
      return (lang || "").split("-")[0].toLowerCase();
    }

    // --- Subtitle parsing ---

    function parseSubtitles(events: any[]): SubtitleFragment[] {
      const fragments: SubtitleFragment[] = [];

      for (const event of events) {
        if (!event.segs || event.tStartMs === undefined) continue;

        const text = event.segs
          .map((s: any) => s.utf8 || "")
          .join("")
          .trim();

        if (!text || text === "\n") continue;

        const start = Number(event.tStartMs);
        const duration = Number(event.dDurationMs) || 3000;

        fragments.push({ text, start, end: start + duration });
      }

      return fragments;
    }

    // --- Sentence-level aggregation (modelled on read-frog optimizer) ---
    //
    // YouTube cues are chopped by spoken rhythm, so one sentence is often
    // split across 2–4 cues. The translator needs whole sentences for
    // quality, and — more importantly — the viewer needs the English and
    // Chinese to match on screen. We solve both by REPLACING the raw cue
    // list with sentence-level fragments: a new fragment spans the full
    // sentence, both in `text` and in `[start, end)`, so the sync loop
    // shows the whole English + whole Chinese at the same time.
    //
    // Rules (differ from read-frog in one place — we do NOT break on
    // comma, so mid-clause pauses stay together for the LLM):
    //   1. Flush when the previous cue ends with .?!;…。！？ (no comma)
    //   2. Flush when the timing gap > PAUSE_TIMEOUT_MS
    //   3. Flush when adding the next cue would exceed maxLen
    //      (15 words for non-CJK, 30 chars for CJK — read-frog §constants)
    //   4. Flush when the next cue starts with [ ( ♪ (music/stage cue)
    // After the first pass, `rebalanceToTargetRange` glues any short tail
    // fragment onto its neighbour so we don't emit 2-word sentences.

    /** Full-sentence terminators (no comma, unlike read-frog). */
    const SENTENCE_END_RE = /[.!?;…。！？؟\n]["')\]\u201D\u2019]?\s*$/u;
    const PAUSE_TIMEOUT_MS = 1_000;
    const STARTS_WITH_SIGN_RE = /^[[(♪]/;
    /**
     * Hard cap used by the streaming merger. Deliberately higher than
     * read-frog's 15 because we don't have an AI segmentation fallback —
     * we want a 2-cue sentence pair like "... 28x28 pixels, but your brain
     * has no trouble recognizing it as a 3." (~25 words) to MERGE instead
     * of being kept apart. Measured against 3B1B fixtures: 38 covers the
     * common `<20-word> + <13-18-word>` continuation patterns, while still
     * keeping maximum on-screen dwell time under ~5 seconds.
     * Rebalance uses a tighter soft target below.
     */
    const MAX_WORDS_NON_CJK = 38;
    const MAX_CHARS_CJK = 70;
    const TARGET_MIN_NON_CJK = 8;
    const TARGET_MAX_NON_CJK = 28;
    const TARGET_MIN_CJK = 14;
    const TARGET_MAX_CJK = 50;

    function isCjk(lang: string): boolean {
      return ["zh", "ja", "ko", "th"].some((l) => lang.startsWith(l));
    }

    function textLength(text: string, cjk: boolean): number {
      if (cjk) return text.length;
      return text.split(/\s+/).filter(Boolean).length;
    }

    function maxLenFor(cjk: boolean): number {
      return cjk ? MAX_CHARS_CJK : MAX_WORDS_NON_CJK;
    }

    function targetBounds(cjk: boolean): { min: number; max: number } {
      return cjk
        ? { min: TARGET_MIN_CJK, max: TARGET_MAX_CJK }
        : { min: TARGET_MIN_NON_CJK, max: TARGET_MAX_NON_CJK };
    }

    function cleanCueText(text: string): string {
      return text
        .replace(/^>>\s*/, "")
        .replace(/>>/g, " ")
        .replace(/\n/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    }

    /**
     * First pass — stream cues into a buffer, flushing when a sentence
     * boundary, pause, length cap, or sign is hit.
     */
    function streamMerge(
      cues: SubtitleFragment[],
      sourceLang: string
    ): SubtitleFragment[] {
      const cjk = isCjk(sourceLang);
      const separator = cjk ? "" : " ";
      const maxLen = maxLenFor(cjk);

      const out: SubtitleFragment[] = [];
      const buffer: SubtitleFragment[] = [];
      let bufferLen = 0;

      const flush = () => {
        if (buffer.length === 0) return;
        out.push({
          text: buffer.map((b) => b.text).join(separator).trim(),
          start: buffer[0].start,
          end: buffer[buffer.length - 1].end,
        });
        buffer.length = 0;
        bufferLen = 0;
      };

      for (const cue of cues) {
        const text = cleanCueText(cue.text);
        if (!text) continue;
        const cueLen = textLength(text, cjk);
        const last = buffer[buffer.length - 1];

        if (last) {
          const endsSentence = SENTENCE_END_RE.test(last.text);
          const timedOut = cue.start - last.end > PAUSE_TIMEOUT_MS;
          const tooBig = bufferLen + cueLen > maxLen;
          const sign = STARTS_WITH_SIGN_RE.test(cue.text);
          if (endsSentence || timedOut || tooBig || sign) flush();
        }

        buffer.push({ text, start: cue.start, end: cue.end });
        bufferLen += cueLen;
      }
      flush();
      return out;
    }

    /**
     * Second pass — glue fragments that came out too short onto the next
     * (or previous) neighbour, as long as the combined length stays ≤ max
     * and the boundary isn't hard (big gap / sign).
     */
    function rebalance(
      frags: SubtitleFragment[],
      sourceLang: string
    ): SubtitleFragment[] {
      if (frags.length <= 1) return frags;
      const cjk = isCjk(sourceLang);
      const separator = cjk ? "" : " ";
      const { min, max } = targetBounds(cjk);

      const shouldKeepBoundary = (
        left: SubtitleFragment,
        right: SubtitleFragment
      ): boolean => {
        if (right.start - left.end > PAUSE_TIMEOUT_MS) return true;
        if (STARTS_WITH_SIGN_RE.test(right.text)) return true;
        // Never glue across a real sentence terminator, even if the
        // left fragment is below the soft minimum. A 4-word standalone
        // "This is a 3." stays standalone rather than being dragged
        // into the next sentence during rebalance.
        if (SENTENCE_END_RE.test(left.text)) return true;
        return false;
      };

      const mergePair = (
        left: SubtitleFragment,
        right: SubtitleFragment
      ): SubtitleFragment => ({
        text: `${left.text}${separator}${right.text}`.trim(),
        start: left.start,
        end: right.end,
      });

      // Forward pass: short current → pull next into it.
      const firstPass: SubtitleFragment[] = [];
      for (let i = 0; i < frags.length; i++) {
        let current: SubtitleFragment = { ...frags[i] };
        let currentLen = textLength(current.text, cjk);
        while (currentLen < min && i + 1 < frags.length) {
          const next = frags[i + 1];
          const combined = currentLen + textLength(next.text, cjk);
          if (combined > max || shouldKeepBoundary(current, next)) break;
          current = mergePair(current, next);
          currentLen = combined;
          i++;
        }
        firstPass.push(current);
      }

      // Backward pass: still-short tail → glue onto previous.
      for (let i = firstPass.length - 1; i > 0; i--) {
        const current = firstPass[i];
        const currentLen = textLength(current.text, cjk);
        if (currentLen >= min) continue;
        const prev = firstPass[i - 1];
        const combined = textLength(prev.text, cjk) + currentLen;
        if (combined > max || shouldKeepBoundary(prev, current)) continue;
        firstPass[i - 1] = mergePair(prev, current);
        firstPass.splice(i, 1);
      }

      return firstPass;
    }

    /**
     * Entry point: takes the raw cue list, returns sentence-level fragments.
     * Exported semantics match read-frog's optimizeSubtitles so tests can
     * be lifted straight from their __tests__ if needed later.
     */
    function optimizeSubtitles(
      cues: SubtitleFragment[],
      sourceLang: string
    ): SubtitleFragment[] {
      if (cues.length === 0) return [];
      const merged = streamMerge(cues, sourceLang);
      return rebalance(merged, sourceLang);
    }

    // --- Lazy translation (reference §3.8 TranslationCoordinator) ---
    //
    // `subtitles` is the already-aggregated list where every fragment is
    // a full sentence, so a per-fragment scheduler is exactly what we
    // want: the LLM sees whole sentences, and the translation attaches
    // to the fragment whose [start, end) window the sync loop will look
    // up. No group indirection is needed.

    async function translateNearby(currentTimeMs: number): Promise<void> {
      if (isTranslatingBatch) return;
      if (subtitles.length === 0) return;

      const low = currentTimeMs - TRANSLATE_LOOK_BEHIND_MS;
      const high = currentTimeMs + TRANSLATE_LOOK_AHEAD_MS;
      const now = Date.now();

      const batch: SubtitleFragment[] = [];
      for (const sub of subtitles) {
        if (batch.length >= TRANSLATION_BATCH_SIZE) break;
        if (sub.start < low || sub.start > high) continue;
        if (translatedStarts.has(sub.start)) continue;
        if (translatingStarts.has(sub.start)) continue;
        const retryAt = failedUntil.get(sub.start);
        if (retryAt !== undefined && now < retryAt) continue;
        if (!sub.text) continue;
        batch.push(sub);
      }

      if (batch.length === 0) return;

      isTranslatingBatch = true;
      for (const sub of batch) translatingStarts.add(sub.start);

      try {
        const resp = await chrome.runtime.sendMessage({
          type: "translate",
          texts: batch.map((s) => s.text),
          targetLang,
        });

        if (resp?.error) throw new Error(resp.error);

        batch.forEach((sub, idx) => {
          const translated = resp.translations?.[idx];
          if (translated) {
            sub.translation = translated;
            translatedStarts.add(sub.start);
            failedUntil.delete(sub.start);
          } else {
            failedUntil.set(sub.start, Date.now() + FAILED_COOLDOWN_MS);
          }
          translatingStarts.delete(sub.start);
        });
      } catch (e) {
        console.error(
          "[Immersive Translate] Subtitle translation error:",
          e
        );
        const retryAt = Date.now() + FAILED_COOLDOWN_MS;
        for (const sub of batch) {
          translatingStarts.delete(sub.start);
          failedUntil.set(sub.start, retryAt);
        }
      } finally {
        isTranslatingBatch = false;
      }
    }

    // --- Overlay display (uses shared subtitle-overlay util) ---

    function createOverlay() {
      const player = document.querySelector(
        ".html5-video-player"
      ) as HTMLElement;
      if (!player) return;
      overlay = createDraggableOverlay({
        player,
        storageKey: POSITION_STORAGE_KEY,
        overlayId: "imm-subtitle-overlay",
      });
    }

    function removeOverlay() {
      overlay?.destroy();
      overlay = null;
    }

    function hideNativeCaptions() {
      if (document.getElementById("imm-hide-captions")) return;
      const style = document.createElement("style");
      style.id = "imm-hide-captions";
      style.textContent = `
        .ytp-caption-window-container {
          display: none !important;
        }
      `;
      document.head.appendChild(style);
    }

    function showNativeCaptions() {
      document.getElementById("imm-hide-captions")?.remove();
    }

    // --- Playback sync: update subtitle display each frame ---

    function syncLoop() {
      if (!active) return;

      const video = document.querySelector(
        "video.html5-main-video"
      ) as HTMLVideoElement;
      if (video) {
        const timeMs = video.currentTime * 1000;

        // Pull the next chunk through the SegmentationPipeline if needed,
        // then drive lazy translation. Both look-ahead windowed off the
        // playback clock so seeks are handled naturally.
        if (hasUnprocessedNear(timeMs)) {
          segmentNextChunk(timeMs);
        }
        void translateNearby(timeMs);

        const current = subtitles.find(
          (s) => s.start <= timeMs && s.end > timeMs
        );

        if (current) {
          if (overlay) {
            overlay.originalLine.textContent = current.text;
            overlay.originalLine.style.display = "";
            overlay.translationLine.textContent = current.translation || "...";
            overlay.translationLine.style.display = "";
          }
        } else if (overlay) {
          overlay.originalLine.style.display = "none";
          overlay.translationLine.style.display = "none";
        }
      }

      rafId = requestAnimationFrame(syncLoop);
    }

    // --- Helpers ---

    function getVideoId(): string | null {
      const params = new URLSearchParams(location.search);
      return params.get("v");
    }

    function sleep(ms: number): Promise<void> {
      return new Promise((resolve) => setTimeout(resolve, ms));
    }
  },
});
