# Immersive Translate

AI-powered immersive bilingual translation browser extension for web pages and video subtitles.

AI 驱动的沉浸式双语翻译浏览器扩展,支持网页和视频字幕翻译。

[English](#english) | [中文](#中文)

---

## English

### Features

- **Web page translation** — bilingual or translation-only display mode
- **YouTube subtitles** — draggable bilingual overlay synced with the video
- **Netflix subtitles** — draggable bilingual overlay (enable captions first)
- **Dual translation engines**
  - LLM via any OpenAI-compatible API (default: NVIDIA Llama 3.1 Nemotron 70B)
  - Free fallback: Google Translate (no API key required)
- **Text-to-speech** — double-click any translated text to hear the original (Google TTS)
- **13 target languages** — including Chinese (Simplified/Traditional), English, Japanese, Korean, French, German, Spanish, and more

### Installation

Requires [pnpm](https://pnpm.io/) and Node.js 18+.

```bash
pnpm install

# Development (Chrome)
pnpm dev

# Development (Firefox)
pnpm dev:firefox

# Production build
pnpm build           # Chrome MV3
pnpm build:firefox   # Firefox MV3

# Zip for store submission
pnpm zip
pnpm zip:firefox
```

After `pnpm dev`, the extension is loaded automatically. After `pnpm build`, load the unpacked extension from `.output/chrome-mv3` (Chrome) or `.output/firefox-mv3` (Firefox).

### Usage

1. Click the extension icon in the toolbar.
2. Pick your target language and display mode.
3. (Optional) Expand **LLM API Settings** to use your own LLM provider — leave empty to use free Google Translate.
4. Click **Translate This Page** / **Translate Subtitles**.

### Tech Stack

- [WXT](https://wxt.dev/) — Web extension framework
- React 19 + Tailwind CSS v4
- TypeScript
- Manifest V3 (Chrome & Firefox)

### License

[GPL-3.0](./LICENSE)

---

## 中文

### 功能特性

- **网页翻译** — 支持双语对照或仅译文两种显示模式
- **YouTube 字幕** — 双语字幕浮层,随视频同步,可拖动
- **Netflix 字幕** — 双语字幕浮层,可拖动(需先打开官方字幕)
- **双翻译引擎**
  - LLM:兼容任何 OpenAI 风格 API(默认 NVIDIA Llama 3.1 Nemotron 70B)
  - 免费兜底:Google Translate(无需 API Key)
- **朗读功能** — 双击译文听原文发音(Google TTS)
- **13 种目标语言** — 涵盖简/繁中文、英、日、韩、法、德、西等

### 安装

需要 [pnpm](https://pnpm.io/) 和 Node.js 18+。

```bash
pnpm install

# 开发模式 (Chrome)
pnpm dev

# 开发模式 (Firefox)
pnpm dev:firefox

# 生产构建
pnpm build           # Chrome MV3
pnpm build:firefox   # Firefox MV3

# 打包用于上架
pnpm zip
pnpm zip:firefox
```

`pnpm dev` 会自动加载扩展;`pnpm build` 后,在浏览器扩展页面以"加载已解压的扩展"方式加载 `.output/chrome-mv3`(Chrome)或 `.output/firefox-mv3`(Firefox)。

### 使用方法

1. 点击浏览器工具栏上的扩展图标。
2. 选择目标语言和显示模式。
3. (可选)展开 **LLM API Settings** 配置自定义 LLM 服务商,留空则使用免费的 Google 翻译。
4. 点击 **Translate This Page** / **Translate Subtitles**。

### 技术栈

- [WXT](https://wxt.dev/) — 浏览器扩展框架
- React 19 + Tailwind CSS v4
- TypeScript
- Manifest V3(Chrome 与 Firefox)

### 许可证

本项目以 [GPL-3.0](./LICENSE) 协议开源。
