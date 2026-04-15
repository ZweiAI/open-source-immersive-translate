/**
 * BatchQueue — groups concurrent translate requests into fewer API calls,
 * dedupes in-flight requests by hash, and flushes on size/char/time thresholds.
 *
 * Mirrors reference §4.2 (BatchQueue) and §4.3 (dedup by hash):
 *   - groupKey = sourceLang + targetLang + providerId
 *   - flush triggers: maxItems, maxChars, or batchDelay
 *   - executeBatch receives grouped texts and returns parallel results
 *   - on failure: falls back to per-item reject (caller keeps original text)
 */

export interface BatchOptions {
  /** Max characters across all items in one batch */
  maxCharacters: number;
  /** Max number of items in one batch */
  maxItems: number;
  /** Debounce delay before auto-flushing a pending group (ms) */
  batchDelay: number;
  /** Execute a batch — array-in, array-out, same length, same order */
  executeBatch: (texts: string[], groupKey: string) => Promise<string[]>;
  /** Max retries on failed batch (reference §4.2). Default: 3. */
  maxRetries?: number;
  /** Base backoff delay in ms (reference §4.2 = 1000). Default: 1000. */
  baseBackoffMs?: number;
  /** Max backoff delay in ms (reference §4.2 = 8000). Default: 8000. */
  maxBackoffMs?: number;
}

interface BatchItem {
  hash: string;
  text: string;
  resolve: (translation: string) => void;
  reject: (err: Error) => void;
}

export class BatchQueue {
  private pending = new Map<string, BatchItem[]>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private inflight = new Map<string, Promise<string>>();

  constructor(private readonly opts: BatchOptions) {}

  /**
   * Enqueue a translation request. Returns a promise resolving to the
   * translated text. Duplicate hashes in-flight share the same promise.
   */
  enqueue(groupKey: string, hash: string, text: string): Promise<string> {
    const existing = this.inflight.get(hash);
    if (existing) return existing;

    const promise = new Promise<string>((resolve, reject) => {
      const item: BatchItem = { hash, text, resolve, reject };
      const group = this.pending.get(groupKey);
      if (group) {
        group.push(item);
      } else {
        this.pending.set(groupKey, [item]);
      }
      this.scheduleFlush(groupKey);
    });

    this.inflight.set(hash, promise);
    // Clear the in-flight marker once the promise settles (success or fail)
    promise.then(
      () => this.inflight.delete(hash),
      () => this.inflight.delete(hash)
    );
    return promise;
  }

  private scheduleFlush(groupKey: string): void {
    const group = this.pending.get(groupKey);
    if (!group || group.length === 0) return;

    // Immediate flush if thresholds hit
    let totalChars = 0;
    for (const item of group) totalChars += item.text.length;
    if (
      group.length >= this.opts.maxItems ||
      totalChars >= this.opts.maxCharacters
    ) {
      this.flush(groupKey);
      return;
    }

    // Otherwise debounce-flush
    if (!this.timers.has(groupKey)) {
      const timer = setTimeout(
        () => this.flush(groupKey),
        this.opts.batchDelay
      );
      this.timers.set(groupKey, timer);
    }
  }

  private async flush(groupKey: string): Promise<void> {
    const group = this.pending.get(groupKey);
    this.pending.delete(groupKey);

    const timer = this.timers.get(groupKey);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.timers.delete(groupKey);
    }

    if (!group || group.length === 0) return;

    const texts = group.map((it) => it.text);
    const maxRetries = this.opts.maxRetries ?? 3;
    const base = this.opts.baseBackoffMs ?? 1000;
    const max = this.opts.maxBackoffMs ?? 8000;

    let lastError: Error | null = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const results = await this.opts.executeBatch(texts, groupKey);
        for (let i = 0; i < group.length; i++) {
          group[i].resolve(results[i] ?? group[i].text);
        }
        return;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        if (attempt >= maxRetries) break;
        // Exponential backoff with small jitter
        const delay = Math.min(base * Math.pow(2, attempt), max);
        const jitter = Math.floor(Math.random() * (delay * 0.1));
        await sleep(delay + jitter);
      }
    }
    // All retries exhausted — fail every pending item
    const error = lastError ?? new Error("BatchQueue flush failed");
    for (const item of group) item.reject(error);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Token-bucket rate limiter. One instance guards all outgoing API calls so
 * that even if the BatchQueue flushes ten groups at once (different target
 * languages / providers), we still respect the provider's rate cap.
 *
 *   rate       — tokens regenerated per second
 *   capacity   — max concurrent in-flight tokens (burst size)
 *   inflight   — additional hard cap on parallel HTTP calls
 *
 * Independent from BatchQueue's per-group exponential backoff: retries
 * re-acquire tokens, so a flapping endpoint can't saturate the bucket.
 */
export interface RateLimiterOptions {
  rate: number;
  capacity: number;
  maxConcurrent: number;
}

export class RateLimiter {
  private tokens: number;
  private lastRefill: number;
  private running = 0;
  private waiters: Array<() => void> = [];

  constructor(private opts: RateLimiterOptions) {
    this.tokens = opts.capacity;
    this.lastRefill = Date.now();
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.running--;
      this.pump();
    }
  }

  private refill(): void {
    const now = Date.now();
    const elapsed = (now - this.lastRefill) / 1000;
    this.tokens = Math.min(this.opts.capacity, this.tokens + elapsed * this.opts.rate);
    this.lastRefill = now;
  }

  private acquire(): Promise<void> {
    return new Promise((resolve) => {
      this.waiters.push(resolve);
      this.pump();
    });
  }

  private pump(): void {
    this.refill();
    while (
      this.waiters.length > 0 &&
      this.tokens >= 1 &&
      this.running < this.opts.maxConcurrent
    ) {
      this.tokens -= 1;
      this.running++;
      const resolve = this.waiters.shift()!;
      resolve();
    }
    if (this.waiters.length > 0 && this.tokens < 1) {
      const msUntilToken = Math.ceil(((1 - this.tokens) / this.opts.rate) * 1000);
      setTimeout(() => this.pump(), Math.max(16, msUntilToken));
    }
  }
}
