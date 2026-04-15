/**
 * SHA-256 hex digest — used as cache key and request dedup key.
 * Ref: reference §4.5 (Layer 1 cache keying), §4.3 (dedup by hash).
 */
export async function sha256(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const buf = await crypto.subtle.digest("SHA-256", bytes);
  const arr = new Uint8Array(buf);
  let hex = "";
  for (let i = 0; i < arr.length; i++) {
    hex += arr[i].toString(16).padStart(2, "0");
  }
  return hex;
}
