import React, { useEffect, useState } from "react";

type TranslationMode = "bilingual" | "translationOnly";

interface Config {
  apiKey: string;
  baseUrl: string;
  model: string;
  targetLang: string;
  translationMode: TranslationMode;
}

const LANGUAGES = [
  { code: "zh-CN", name: "简体中文" },
  { code: "zh-TW", name: "繁體中文" },
  { code: "en", name: "English" },
  { code: "ja", name: "日本語" },
  { code: "ko", name: "한국어" },
  { code: "fr", name: "Français" },
  { code: "de", name: "Deutsch" },
  { code: "es", name: "Español" },
  { code: "ru", name: "Русский" },
  { code: "pt", name: "Português" },
  { code: "ar", name: "العربية" },
  { code: "th", name: "ไทย" },
  { code: "vi", name: "Tiếng Việt" },
];

export default function App() {
  const [config, setConfig] = useState<Config>({
    apiKey: "",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    model: "nvidia/llama-3.1-nemotron-70b-instruct",
    targetLang: "zh-CN",
    translationMode: "bilingual",
  });
  const [saved, setSaved] = useState(false);
  const [videoPlatform, setVideoPlatform] = useState<
    "youtube" | "netflix" | null
  >(null);
  const isVideoPlatform = videoPlatform !== null;
  const [translating, setTranslating] = useState(false);
  const [showApiSettings, setShowApiSettings] = useState(false);

  useEffect(() => {
    // Load saved config
    chrome.runtime.sendMessage({ type: "getConfig" }).then((cfg: Config) => {
      if (cfg?.apiKey !== undefined) setConfig(cfg);
    });

    // Detect supported video platform & check current translation state
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const url = tabs[0]?.url || "";
      if (url.includes("youtube.com/watch")) {
        setVideoPlatform("youtube");
      } else if (/netflix\.com\/(watch|title)/.test(url)) {
        setVideoPlatform("netflix");
      } else {
        setVideoPlatform(null);
      }

      if (tabs[0]?.id) {
        chrome.tabs
          .sendMessage(tabs[0].id, { type: "getTranslationState" })
          .then((state: any) => {
            if (state?.active) setTranslating(true);
          })
          .catch(() => {
            // Content script not injected yet
          });
      }
    });
  }, []);

  const handleSave = () => {
    chrome.storage.sync.set({ config }).then(() => {
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    });
  };

  const handleTranslate = () => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (!tabs[0]?.id) return;
      const msgType = isVideoPlatform
        ? "toggleSubtitleTranslation"
        : "togglePageTranslation";
      chrome.tabs
        .sendMessage(tabs[0].id, {
          type: msgType,
          targetLang: config.targetLang,
          translationMode: config.translationMode,
        })
        .then(() => setTranslating(!translating))
        .catch(console.error);
    });
  };

  const inputCls =
    "w-full px-3 py-2 rounded-lg border border-gray-200 bg-gray-50 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400 focus:border-transparent transition";
  const labelCls = "block text-xs font-medium text-gray-500 mb-1";

  return (
    <div className="p-4 space-y-4">
      {/* Header */}
      <div className="flex items-center gap-2.5">
        <div className="w-9 h-9 bg-blue-500 rounded-xl flex items-center justify-center text-white font-bold text-base shadow-sm">
          译
        </div>
        <div>
          <h1 className="text-base font-semibold text-gray-900 leading-tight">
            Immersive Translate
          </h1>
          <p className="text-xs text-gray-400">AI bilingual translation</p>
        </div>
      </div>

      {/* Target Language (always visible) */}
      <div>
        <label className={labelCls}>Target Language</label>
        <select
          className={inputCls}
          value={config.targetLang}
          onChange={(e) => {
            const updated = { ...config, targetLang: e.target.value };
            setConfig(updated);
            chrome.storage.sync.set({ config: updated });
          }}
        >
          {LANGUAGES.map((l) => (
            <option key={l.code} value={l.code}>
              {l.name}
            </option>
          ))}
        </select>
      </div>

      {/* Translation Mode */}
      {!isVideoPlatform && (
        <div>
          <label className={labelCls}>Display Mode</label>
          <div className="grid grid-cols-2 gap-2">
            {(["bilingual", "translationOnly"] as const).map((mode) => (
              <button
                key={mode}
                onClick={() => {
                  const updated = { ...config, translationMode: mode };
                  setConfig(updated);
                  chrome.storage.sync.set({ config: updated });
                }}
                className={`py-1.5 px-2 rounded-lg text-xs font-medium transition cursor-pointer ${
                  config.translationMode === mode
                    ? "bg-blue-500 text-white"
                    : "bg-gray-100 text-gray-600 hover:bg-gray-200"
                }`}
              >
                {mode === "bilingual" ? "Bilingual" : "Translation Only"}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Collapsible API Settings */}
      <div>
        <button
          onClick={() => setShowApiSettings(!showApiSettings)}
          className="w-full flex items-center justify-between py-1 text-xs text-gray-400 hover:text-gray-600 transition cursor-pointer"
        >
          <span>LLM API Settings (optional)</span>
          <span>{showApiSettings ? "\u25B2" : "\u25BC"}</span>
        </button>

        {showApiSettings && (
          <div className="space-y-3 mt-2 pt-3 border-t border-gray-100">
            <div>
              <label className={labelCls}>API Key</label>
              <input
                type="password"
                className={inputCls}
                placeholder="Leave empty to use Google Translate"
                value={config.apiKey}
                onChange={(e) =>
                  setConfig({ ...config, apiKey: e.target.value })
                }
              />
            </div>

            <div>
              <label className={labelCls}>Base URL</label>
              <input
                className={inputCls}
                value={config.baseUrl}
                onChange={(e) =>
                  setConfig({ ...config, baseUrl: e.target.value })
                }
              />
            </div>

            <div>
              <label className={labelCls}>Model</label>
              <input
                className={inputCls}
                value={config.model}
                onChange={(e) =>
                  setConfig({ ...config, model: e.target.value })
                }
              />
            </div>

            <button
              onClick={handleSave}
              className="w-full py-2 px-4 bg-gray-100 hover:bg-gray-200 active:bg-gray-300 rounded-lg text-sm font-medium text-gray-700 transition cursor-pointer"
            >
              {saved ? "Saved!" : "Save Settings"}
            </button>
          </div>
        )}
      </div>

      {/* Divider */}
      <hr className="border-gray-100" />

      {/* Engine indicator */}
      <div className="flex items-center justify-center gap-1.5">
        <div
          className={`w-2 h-2 rounded-full ${config.apiKey ? "bg-green-400" : "bg-blue-400"}`}
        />
        <span className="text-xs text-gray-400">
          {config.apiKey ? `LLM: ${config.model.split("/").pop()}` : "Google Translate (free)"}
        </span>
      </div>

      {/* Translate Button */}
      <button
        onClick={handleTranslate}
        className={`w-full py-3 px-4 rounded-lg text-sm font-semibold transition cursor-pointer ${
          translating
            ? "bg-red-500 hover:bg-red-600 text-white"
            : "bg-blue-500 hover:bg-blue-600 text-white"
        }`}
      >
        {translating
          ? isVideoPlatform
            ? "Stop Subtitle Translation"
            : "Stop Page Translation"
          : isVideoPlatform
            ? "Translate Subtitles"
            : "Translate This Page"}
      </button>

      {/* Hints */}
      {!isVideoPlatform && (
        <p className="text-xs text-center text-gray-400">
          Double-click translated text to hear original (Google TTS)
        </p>
      )}
      {videoPlatform === "youtube" && (
        <p className="text-xs text-center text-gray-400">
          YouTube: bilingual subtitle overlay (drag to reposition)
        </p>
      )}
      {videoPlatform === "netflix" && (
        <p className="text-xs text-center text-gray-400">
          Netflix: turn on captions, then translate (drag overlay to reposition)
        </p>
      )}
    </div>
  );
}
