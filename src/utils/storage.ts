export type TranslationMode = "bilingual" | "translationOnly";

export interface Config {
  apiKey: string;
  baseUrl: string;
  model: string;
  targetLang: string;
  /** bilingual = source + translation side-by-side; translationOnly = replace source */
  translationMode: TranslationMode;
}

const DEFAULT_CONFIG: Config = {
  apiKey: "",
  baseUrl: "https://integrate.api.nvidia.com/v1",
  model: "nvidia/llama-3.1-nemotron-70b-instruct",
  targetLang: "zh-CN",
  translationMode: "bilingual",
};

export async function getConfig(): Promise<Config> {
  const result = await chrome.storage.sync.get("config");
  return { ...DEFAULT_CONFIG, ...result.config };
}

export async function saveConfig(config: Partial<Config>): Promise<Config> {
  const current = await getConfig();
  const updated = { ...current, ...config };
  await chrome.storage.sync.set({ config: updated });
  return updated;
}
