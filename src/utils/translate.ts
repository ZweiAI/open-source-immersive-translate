import { getConfig } from "./storage";

const LANG_NAMES: Record<string, string> = {
  "zh-CN": "Simplified Chinese",
  "zh-TW": "Traditional Chinese",
  en: "English",
  ja: "Japanese",
  ko: "Korean",
  fr: "French",
  de: "German",
  es: "Spanish",
  ru: "Russian",
  pt: "Portuguese",
  ar: "Arabic",
  th: "Thai",
  vi: "Vietnamese",
};

/**
 * Translate texts - uses Google Translate (free) when no API key,
 * or NVIDIA/OpenAI-compatible LLM when configured.
 */
export async function translateTexts(
  texts: string[],
  targetLang: string
): Promise<string[]> {
  const config = await getConfig();

  if (config.apiKey) {
    return translateWithLLM(texts, targetLang, config);
  }
  return translateWithGoogle(texts, targetLang);
}

// --- Google Translate (free, no API key) ---

async function translateWithGoogle(
  texts: string[],
  targetLang: string
): Promise<string[]> {
  const results: string[] = [];

  for (const text of texts) {
    try {
      // Google Translate unofficial API (~5000 char limit)
      const truncated = text.length > 5000 ? text.slice(0, 5000) : text;
      const url =
        `https://translate.googleapis.com/translate_a/single` +
        `?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang)}` +
        `&dt=t&q=${encodeURIComponent(truncated)}`;

      const resp = await fetch(url);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);

      const data = await resp.json();
      // Response format: [[["translated","original",...],...], ...]
      const translation =
        data[0]
          ?.map((seg: any[]) => seg[0] || "")
          .join("") || text;
      results.push(translation);
    } catch {
      // Fallback to original text on error
      results.push(text);
    }
  }

  return results;
}

// --- LLM Translation (NVIDIA / OpenAI-compatible) ---

async function translateWithLLM(
  texts: string[],
  targetLang: string,
  config: { apiKey: string; baseUrl: string; model: string }
): Promise<string[]> {
  const langName = LANG_NAMES[targetLang] || targetLang;
  const separator = "\n[---SPLIT---]\n";
  const combined = texts.join(separator);

  const response = await fetch(`${config.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify({
      model: config.model,
      messages: [
        {
          role: "system",
          content: `You are a professional translator. Translate the following text to ${langName}.
Rules:
- Output ONLY the translation, no explanations or notes.
- If there are multiple texts separated by [---SPLIT---], translate each one separately and keep the [---SPLIT---] separator in your output.
- Preserve original formatting (line breaks, punctuation).
- If text is already in ${langName}, return it unchanged.
- Keep proper nouns, brand names, URLs, and code unchanged.`,
        },
        { role: "user", content: combined },
      ],
      temperature: 0.3,
      max_tokens: 4096,
    }),
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`API error ${response.status}: ${err}`);
  }

  const data = await response.json();
  const result = data.choices?.[0]?.message?.content?.trim() || "";

  if (texts.length === 1) return [result];

  const parts = result.split(/\[---SPLIT---\]/).map((s: string) => s.trim());
  while (parts.length < texts.length) parts.push("");
  return parts.slice(0, texts.length);
}
