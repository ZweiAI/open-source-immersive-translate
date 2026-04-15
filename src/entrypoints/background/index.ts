import { getConfig } from "@/utils/storage";
import { translateTexts } from "@/utils/translate";
import { BatchQueue, RateLimiter } from "@/utils/queue";
import { cacheGetMany, cacheSetMany, cacheClear } from "@/utils/cache";
import { sha256 } from "@/utils/hash";

export default defineBackground({
  main() {
    /**
     * Background translation pipeline:
     *   content script -> hash each text -> cache lookup ->
     *   BatchQueue (groups by provider+lang, dedupes by hash) ->
     *   translateTexts (Google or LLM) -> cache writeback -> reply
     *
     * Ref §4.1 (dual-queue flow), §4.5 Layer 1 (IndexedDB cache),
     *     §4.3 (dedup by hash), §4.2 (batch by key + thresholds).
     */
    /**
     * Shared rate limiter — caps outgoing API calls regardless of how many
     * groups BatchQueue flushes in parallel. Google Translate's public
     * endpoint tolerates bursts up to ~5/s; keep conservative defaults and
     * rely on BatchQueue to amortize many texts per call.
     */
    const rateLimiter = new RateLimiter({
      rate: 5,
      capacity: 5,
      maxConcurrent: 4,
    });

    const batchQueue = new BatchQueue({
      maxCharacters: 2000,
      maxItems: 10,
      batchDelay: 80,
      executeBatch: async (texts, groupKey) => {
        const targetLang = groupKey.split("|")[0] || "en";
        return rateLimiter.run(() => translateTexts(texts, targetLang));
      },
    });

    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message.type === "translate") {
        handleTranslate(message.texts, message.targetLang)
          .then((translations) => sendResponse({ translations }))
          .catch((err) =>
            sendResponse({ error: err instanceof Error ? err.message : String(err) })
          );
        return true; // async response
      }

      if (message.type === "getConfig") {
        getConfig().then((config) => sendResponse(config));
        return true;
      }

      if (message.type === "fetchUrl") {
        // CORS-bypass fetch used by the YouTube subtitle fetcher. YouTube's
        // /api/timedtext returns HTTP 200 with an empty body when the POT
        // token is missing, so we can't assume JSON and can't blindly call
        // .json(). Return the raw text + status and let the caller decide.
        fetch(message.url)
          .then(async (r) => {
            const text = await r.text();
            let data: any = null;
            if (text) {
              try { data = JSON.parse(text); } catch { /* not JSON */ }
            }
            sendResponse({
              ok: r.ok && text.length > 0,
              status: r.status,
              contentType: r.headers.get("content-type") || "",
              length: text.length,
              data,
              text: data ? undefined : text.slice(0, 500),
            });
          })
          .catch((err) =>
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            })
          );
        return true;
      }

      if (message.type === "clearCache") {
        cacheClear().then(() => sendResponse({ ok: true }));
        return true;
      }
    });

    async function handleTranslate(
      texts: string[],
      targetLang: string
    ): Promise<string[]> {
      if (!Array.isArray(texts) || texts.length === 0) return [];

      const config = await getConfig();
      const providerId = config.apiKey
        ? `llm:${config.baseUrl}:${config.model}`
        : "google";
      const groupKey = `${targetLang}|${providerId}`;

      // Hash each input so both cache and dedup share the same key.
      const hashes = await Promise.all(
        texts.map((t) => sha256(`${groupKey}|${t}`))
      );

      // Layer 1: IndexedDB cache lookup.
      const cached = await cacheGetMany(hashes);

      const result: string[] = new Array(texts.length);
      const pending: Array<Promise<void>> = [];
      const toCache: Array<{ key: string; value: string }> = [];

      for (let i = 0; i < texts.length; i++) {
        const hit = cached.get(hashes[i]);
        if (hit !== undefined) {
          result[i] = hit;
          continue;
        }

        const idx = i;
        pending.push(
          batchQueue
            .enqueue(groupKey, hashes[idx], texts[idx])
            .then((translated) => {
              result[idx] = translated;
              if (translated && translated !== texts[idx]) {
                toCache.push({ key: hashes[idx], value: translated });
              }
            })
            .catch(() => {
              // Fall back to original text so the UI never blanks out
              result[idx] = texts[idx];
            })
        );
      }

      await Promise.all(pending);

      // Fire-and-forget batched cache writeback
      if (toCache.length > 0) {
        void cacheSetMany(toCache);
      }

      return result;
    }
  },
});
