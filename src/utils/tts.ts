/**
 * Play text-to-speech using Google Translate's TTS endpoint.
 * Limited to ~200 characters per request.
 */
export function playTTS(text: string, lang: string): void {
  const maxLen = 200;
  const truncated = text.length > maxLen ? text.slice(0, maxLen) : text;
  const url = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(truncated)}&tl=${lang}&client=tw-ob`;
  const audio = new Audio(url);
  audio.play().catch(console.error);
}

/**
 * Detect the page's source language from the html lang attribute.
 */
export function detectPageLang(): string {
  return document.documentElement.lang?.split("-")[0] || "en";
}
