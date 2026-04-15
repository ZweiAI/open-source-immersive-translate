# Read Frog - Complete Technical Reference

> Source: [read-frog](https://github.com/nicepkg/read-frog) v1.32.1 (open source, MIT license)
> Purpose: Serve as implementation reference for building immersive translation browser extensions.

---

## Table of Contents

1. [Architecture Overview](#1-architecture-overview)
2. [DOM Translation System](#2-dom-translation-system)
3. [YouTube Subtitle System](#3-youtube-subtitle-system)
4. [Request Batching & Queue System](#4-request-batching--queue-system)
5. [AI Provider Integration](#5-ai-provider-integration)
6. [Edge TTS Implementation](#6-edge-tts-implementation)
7. [Messaging & IPC](#7-messaging--ipc)
8. [State Management (Jotai)](#8-state-management-jotai)
9. [Selection Toolbar](#9-selection-toolbar)
10. [Configuration System](#10-configuration-system)
11. [Key Constants & Selectors](#11-key-constants--selectors)

---

## 1. Architecture Overview

### Tech Stack
- **Framework**: WXT 0.20.20 (Manifest V3)
- **UI**: React 19 + TailwindCSS 4 + Radix UI + shadcn/ui
- **State**: Jotai 2.19 with custom extension storage adapter
- **DB**: Dexie 4.4 (IndexedDB wrapper)
- **AI**: Vercel AI SDK 6.0 (20+ providers)
- **TTS**: Custom Edge TTS implementation (14 files)
- **i18n**: @wxt-dev/i18n with YML locales
- **Messaging**: @webext-core/messaging (type-safe)

### Extension Entry Points

| Entry Point | Match | World | Run At | Purpose |
|---|---|---|---|---|
| `host.content` | `*://*/*`, `file:///*` | ISOLATED | document_idle | Page translation |
| `selection.content` | `*://*/*`, `file:///*` | ISOLATED | document_idle | Selection toolbar (Shadow DOM UI) |
| `side.content` | `*://*/*`, `file:///*` | ISOLATED | document_idle | Side panel for article reading |
| `subtitles.content` | `*://*.youtube.com/*` | ISOLATED | document_idle | YouTube subtitle translation |
| `interceptor.content` | `*://*.youtube.com/*` | **MAIN** | document_start | YouTube player API access, XHR interception |
| `guide.content` | Official site patterns | ISOLATED | document_idle | Tutorial overlay |
| `background` | - | Service Worker | - | API calls, TTS, queues, config |
| `popup` | - | Extension | - | Quick settings & translate button |
| `options` | - | Extension | - | Full settings (HashRouter, 12 pages) |
| `offscreen` | - | Offscreen Doc | - | TTS audio playback |

### Data Flow

```
User Action (button, selection, page load, gesture)
    |
Content Script (host / selection / subtitles)
    |
Message Queue (BatchQueue + RequestQueue)
    |
Background Service Worker
    |
Vercel AI SDK --> LLM Provider  OR  Free Translation API (Google/Microsoft/DeepL)
    |
Translation Response
    |
DOM Injection & Styling (bilingual or translation-only)
    |
User sees result
```

---

## 2. DOM Translation System

### 2.1 DOM Labels & Attributes

```
CONTENT_WRAPPER_CLASS  = "read-frog-translated-content-wrapper"
INLINE_CONTENT_CLASS   = "read-frog-translated-inline-content"
BLOCK_CONTENT_CLASS    = "read-frog-translated-block-content"
FLOAT_WRAP_ATTRIBUTE   = "data-read-frog-float-wrap"

WALKED_ATTRIBUTE       = "data-read-frog-walked"       // walkId UUID
PARAGRAPH_ATTRIBUTE    = "data-read-frog-paragraph"     // has inline children
BLOCK_ATTRIBUTE        = "data-read-frog-block-node"    // block-level node
INLINE_ATTRIBUTE       = "data-read-frog-inline-node"   // inline-level node

TRANSLATION_MODE_ATTRIBUTE = "data-read-frog-translation-mode"  // "bilingual" | "translationOnly"
NOTRANSLATE_CLASS      = "notranslate"
```

### 2.2 Tag Classification

**FORCE_BLOCK_TAGS** (always treated as block):
```
BODY, H1-H6, BR, FORM, SELECT, BUTTON, LABEL, UL, OL, LI,
BLOCKQUOTE, PRE, ARTICLE, SECTION, FIGURE, FIGCAPTION,
HEADER, FOOTER, MAIN, NAV
```

**DONT_WALK_AND_TRANSLATE_TAGS** (skip entirely):
```
HEAD, TITLE, HR, INPUT, TEXTAREA, IMG, VIDEO, AUDIO, CANVAS,
SOURCE, TRACK, META, SCRIPT, NOSCRIPT, STYLE, LINK, RT, RP,
PRE, svg, + all MathML elements
```

**DONT_WALK_BUT_TRANSLATE_TAGS** (skip walking but text included in parent):
```
CODE, TIME
```

**FORCE_INLINE_TRANSLATION_TAGS** (translation always displayed inline):
```
A, BUTTON, SELECT, OPTION, SPAN
```

**MAIN_CONTENT_IGNORE_TAGS** (skipped when page range != "all"):
```
HEADER, FOOTER, NAV, NOSCRIPT
```

### 2.3 DOM Filtering Functions

```typescript
// Core visibility/walkability checks (filter.ts):

isEditable(el)
  // INPUT, TEXTAREA, contentEditable="true"

isShallowInlineHTMLElement(el)
  // Uses getComputedStyle(el).display to check inline-ness
  // Inline displays: inline, inline-block, inline-flex, inline-grid, inline-table, contents, ruby, ruby-text, ruby-base

isShallowBlockHTMLElement(el)
  // Inverse of inline check

isDontWalkIntoAndDontTranslateAsChildElement(el, config)
  // 1. display:none, visibility:hidden, opacity:0
  // 2. hidden attribute, aria-hidden="true"
  // 3. Screen reader classes: sr-only, visually-hidden, etc.
  // 4. Tags in DONT_WALK_AND_TRANSLATE_TAGS
  // 5. Custom site-specific selectors (see below)
  // 6. MAIN_CONTENT_IGNORE_TAGS when config.pageRange != "all"

isDontWalkIntoButTranslateAsChildElement(el)
  // .notranslate class, CODE, TIME tags
```

### 2.4 Site-Specific Selectors

```typescript
// CUSTOM_DONT_WALK_INTO_ELEMENT_SELECTOR_MAP
"chatgpt.com": ".markdown pre, .markdown code, [data-message-author-role='tool']",
"arxiv.org": ".ltx_bib_list",
"reddit.com": "shreddit-player, .embedVid-container, faceplate-video-player",
"youtube.com": "#chat-messages, ytd-player",
"discord.com": ".codeContainer_*, .markup_* pre",
"github.com": ".js-blob-code-container, .highlight, .repository-content pre",

// CUSTOM_FORCE_BLOCK_TRANSLATION_SELECTOR_MAP
"github.com": ".task-list-item",
"reddit.com": "shreddit-comment p",
"youtube.com": "#description-inline-expander",
```

### 2.5 DOM Walking Algorithm

```
walkAndLabelElement(element, walkId, config):
  1. Skip if isDontWalkIntoAndDontTranslateAsChildElement
  2. Set WALKED_ATTRIBUTE = walkId
  3. Walk shadow root children recursively
  4. Collect valid child nodes (exclude "don't walk" elements)
  5. For each child:
     - If text node or inline element -> mark hasInlineNodeChild
     - Recurse into element children -> propagate forceBlock
  6. If hasInlineNodeChild -> set PARAGRAPH_ATTRIBUTE
  7. If in FORCE_BLOCK_TAGS or child is forceBlock -> set BLOCK_ATTRIBUTE
  8. Else if shallow inline -> set INLINE_ATTRIBUTE
  9. Return { forceBlock, isInlineNode }

extractTextContent(node, config):
  - Text nodes: preserve leading/trailing non-newline whitespace
  - <BR>: emit "\n"
  - Skip "don't walk" elements
  - Recursively concatenate children text
  - Regex: NON_NEWLINE_WHITESPACE_RE = /[^\S\n]/
```

### 2.6 Translation Walker

```
translateWalkedElement(element, walkId, config, toggle):
  1. If not toggle and already has translated wrapper -> return
  2. Verify walkId matches element's WALKED_ATTRIBUTE
  3. If element has PARAGRAPH_ATTRIBUTE (inline children):
     a. Check for block node children among its children
     b. If NO block children: translateNodes(element.childNodes)
     c. If HAS block children: group consecutive inline siblings,
        translate inline groups, recurse into block children
  4. Else: recurse into each child element & shadow root
  5. All translations run with Promise.all (concurrent)
```

### 2.7 Translation Modes

**Bilingual Mode** (source + translation side-by-side):
```
1. Filter nodes to transNodes (text + inline elements)
2. Add to translatingNodes WeakSet (prevent duplicates)
3. Unwrap deepest single-child wrappers
4. Check for existing wrapper -> toggle off if found
5. Extract text content from nodes
6. Skip if numeric or filtered small paragraph
7. Create wrapper span:
   className = "notranslate read-frog-translated-content-wrapper"
   data-read-frog-translation-mode = "bilingual"
8. Show spinner during translation
9. Call translateTextForPage(text)
10. Insert via insertTranslatedNodeIntoWrapper:
    - Inline: prepend "  " (two spaces) + translated span
    - Block: prepend <br> + translated span
11. Handle float wrapping for floated siblings
```

**Translation-Only Mode** (replace source):
```
1. Save original innerHTML to originalContentMap
2. Unwrap deepest single-child to get all child nodes
3. Extract text from transNodes
4. Create wrapper with display: contents (invisible container)
5. Show spinner, translate text
6. Set wrapper.innerHTML = translated text
7. Insert wrapper after last original node
8. Batch-remove all original child nodes
9. Restoration: look up originalContentMap, restore via innerHTML
```

### 2.8 Translation Insertion Priority

```
1. Custom force block (site-specific selector) -> Block
2. Force inline (A, BUTTON, SPAN tags, or parent is flex) -> Inline
3. Force block parameter -> Block
4. isInlineTransNode (has INLINE_ATTRIBUTE) -> Inline (prepend spaces)
5. isBlockTransNode (has BLOCK_ATTRIBUTE) -> Block (prepend <br>)
6. None of above -> Skip
```

### 2.9 Float Detection

```typescript
shouldWrapInsideFloatFlow(targetNode):
  // Check if any sibling has CSS float: left|right
  // If found: set data-read-frog-float-wrap="true"
  // This prevents layout breaks when translation is inserted
```

### 2.10 Page Translation Manager

```
IntersectionObserver:
  rootMargin: "600px"  // preload 600px before viewport
  threshold: 0.1       // 10% visibility triggers translation

MutationObserver:
  watches: childList, subtree, attributes (style, class only)
  on added nodes: cache walkability, observe new paragraphs
  on style/class change: detect transition from "don't-walk" to "walkable"

Title Translation:
  separate MutationObserver for document.title
  version tracking to prevent duplicate requests
  restore original title on stop

Touch Gesture:
  4-finger touch + release within 500ms
  movement tolerance: 30px per touch point
  toggles page translation on/off

Batch DOM Operations:
  all DOM mutations queued via requestAnimationFrame
  prevents layout thrashing
  DOMBatcher class: queue -> scheduleFlush (rAF) -> flush all ops in single frame
```

### 2.11 Spinner UI

```
createLightweightSpinner(ownerDoc):
  - 6px animated dot
  - Uses Web Animations API (no CSS injection needed)
  - Respects prefers-reduced-motion
  - Inline !important styles to survive page CSS
  - Removed after translation completes
```

### 2.12 CSS Truncation Handling

```typescript
smashTruncationStyle(element):
  // Removes CSS truncation that hides translated text:
  // -webkit-line-clamp: unset
  // max-height: none
  // text-overflow: unset
  // overflow: visible
  // Uses requestIdleCallback for non-blocking execution
```

---

## 3. YouTube Subtitle System

### 3.1 Architecture

```
MAIN World (Interceptor)              ISOLATED World (Subtitles)
================================      ================================
1. Patch XMLHttpRequest               1. Bootstrap subtitle runtime
2. Capture /api/timedtext URLs         2. Request player data (postMessage)
3. Cache timedtext URL + POT token     3. Receive caption tracks
4. Expose player API via postMessage   4. Select best track
5. Enable subtitles button click       5. Fetch timedtext JSON (with POT)
                                       6. Parse subtitle events
   <--- postMessage bridge --->        7. Create TranslationCoordinator
                                       8. Create SubtitlesScheduler
                                       9. Mount Shadow DOM UI (React)
                                       10. Sync subtitles to video.currentTime
```

### 3.2 XHR Interception (timedtext-observer.ts)

```typescript
// Patch XMLHttpRequest to capture YouTube's subtitle API calls
XMLHttpRequest.prototype.open = function(method, url, ...args) {
  (this as any)._url = url.toString()
  return originalXhrOpen.apply(this, [method, url, ...args])
}

XMLHttpRequest.prototype.send = function(...args) {
  this.addEventListener("load", function() {
    const url = this.responseURL || (this as any)._url
    if (/\/api\/timedtext/.test(url)) {
      const parsed = new URL(url)
      const videoId = parsed.searchParams.get("v")
      const pot = parsed.searchParams.get("pot")
      if (videoId && pot) {
        timedtextUrlCache.set(videoId, url)
        // Resolve any pending waiters
        timedtextUrlWaiters.get(videoId)?.forEach(resolve => resolve(url))
      }
    }
  })
  return originalXhrSend.apply(this, args)
}
```

### 3.3 Player API Access (inject-player-api.ts)

```typescript
function getPlayerData(expectedVideoId) {
  const player = document.querySelector(".html5-video-player")
  const response = player.getPlayerResponse()
  const videoId = response.videoDetails.videoId

  return {
    videoId,
    captionTracks: response.captions.playerCaptionsTracklistRenderer.captionTracks
      .map(t => ({
        baseUrl: t.baseUrl,
        languageCode: t.languageCode,
        kind: t.kind || "",           // "asr" for auto-generated
        name: t.name?.simpleText || "",
        vssId: t.vssId || "",
      })),
    audioCaptionTracks: player.getAudioTrack()?.captionTracks,
    device: window.ytcfg?.get?.("DEVICE"),
    cver: player.getWebPlayerContextConfig()?.innertubeContextClientVersion,
    playerState: player.getPlayerState(),  // 0=unstarted, 1=playing, 2=paused, 3=buffering
    selectedTrackLanguageCode: player.getOption("captions", "track")?.languageCode,
    cachedTimedtextUrl: timedtextUrlCache.get(videoId),
  }
}

function ensureSubtitlesEnabled() {
  const button = document.querySelector(".ytp-subtitles-button")
  if (button?.getAttribute("aria-pressed") !== "true") {
    player.toggleSubtitles?.() || button.click()
  }
}
```

### 3.4 Communication Protocol (MAIN <-> ISOLATED)

```typescript
// Request types (via window.postMessage):
"READ_FROG_GET_PLAYER_DATA"    -> "READ_FROG_PLAYER_DATA"
"READ_FROG_WAIT_TIMEDTEXT"     -> "READ_FROG_TIMEDTEXT_URL"
"READ_FROG_ENSURE_SUBTITLES"   -> "READ_FROG_SUBTITLES_ENSURED"

// Each request includes: { type, requestId }
// Each response includes: { type, requestId, success?, error?, data? }
```

### 3.5 Subtitle Fetching Pipeline

```
1. Wait for playerState >= 1 (video ready)
2. Request player data via postMessage
3. Select best track:
   Priority: user-selected > human (no name) > human (with name) > ASR > first
4. Extract POT token from audio tracks or cached timedtext URL
5. Build subtitle URL with device info, cver, POT token
6. Fetch JSON from /api/timedtext?fmt=json3
7. Detect format: "karaoke" | "scrolling-asr" | "standard"
8. Parse events -> SubtitlesFragment[]
9. Optional: AI segmentation (sentence boundary detection)
10. Return fragments to UI
```

### 3.6 YouTube Timedtext API Response

```typescript
interface YoutubeTimedText {
  tStartMs: number          // Start time in milliseconds
  dDurationMs?: number      // Duration in milliseconds
  segs?: Array<{
    utf8: string            // Subtitle text
    tOffsetMs?: number      // Offset within this event
  }>
  wpWinPosId?: number       // Window position (karaoke)
  wWinId?: number           // Window ID
}

// Internal type:
interface SubtitlesFragment {
  text: string              // Original subtitle text
  start: number             // Start time (ms)
  end: number               // End time (ms)
  translation?: string      // Translated text (added later)
}
```

### 3.7 POT Token Extraction

```
POT (Proof of Transmission) token is required for YouTube's subtitle API.
Sources (in priority order):
1. Audio caption tracks URLs (from player.getAudioTrack())
2. Cached timedtext XHR response URL (from interceptor)
3. Wait for XHR interception (with timeout)

URL parameters for timedtext fetch:
  - v: video ID
  - ei: event ID
  - caps: capabilities
  - lang: language code
  - fmt: json3
  - pot: POT token
  - potc: POT context
  - xoaf: 5
  - device info (brand, model, platform)
  - cver: client version
```

### 3.8 Translation Coordinator

```typescript
class TranslationCoordinator {
  // State tracking
  translatingStarts = new Set<number>()  // Currently translating
  translatedStarts = new Set<number>()   // Already translated
  failedStarts = new Set<number>()       // Failed
  isTranslating = false

  // Constants
  TRANSLATE_LOOK_AHEAD_MS = 30000  // 30 seconds ahead
  TRANSLATION_BATCH_SIZE = 5       // 5 fragments per batch

  start():
    video.addEventListener("timeupdate", handleTranslationTick)
    video.addEventListener("seeked", handleTranslationTick)

  handleTranslationTick():
    if (isTranslating) return
    const currentTimeMs = video.currentTime * 1000
    void translateNearby(currentTimeMs)

  translateNearby(currentTimeMs):
    // Select batch: untranslated, not translating, not failed
    // Within window: currentTime - 5s to currentTime + 30s
    // Max 5 per tick
    batch = fragments.filter(f =>
      !translatedStarts.has(f.start) &&
      !translatingStarts.has(f.start) &&
      !failedStarts.has(f.start) &&
      f.start >= currentTimeMs - 5000 &&
      f.start <= currentTimeMs + TRANSLATE_LOOK_AHEAD_MS
    ).slice(0, TRANSLATION_BATCH_SIZE)

    isTranslating = true
    mark batch starts as translating
    try:
      translated = await translateSubtitles(batch, videoContext)
      move starts from translating -> translated
      call onTranslated(translated) -> scheduler.supplementSubtitles()
    catch:
      move starts from translating -> failed
      show original as fallback
    finally:
      isTranslating = false
}
```

### 3.9 Subtitles Scheduler

```typescript
class SubtitlesScheduler {
  videoElement: HTMLVideoElement
  subtitles: SubtitlesFragment[] = []
  currentIndex = -1

  attachListeners():
    video.addEventListener("timeupdate", handleTimeUpdate)
    video.addEventListener("seeking", handleSeeking)

  handleTimeUpdate():
    const timeMs = video.currentTime * 1000
    subtitlesStore.set(currentTimeMsAtom, timeMs)

    // Find active subtitle
    const subtitle = subtitles.find(s => s.start <= timeMs && s.end > timeMs)
    const newIndex = subtitle ? subtitles.indexOf(subtitle) : -1

    if (newIndex !== currentIndex) {
      currentIndex = newIndex
      subtitlesStore.set(currentSubtitleAtom, subtitle ?? null)
      // Triggers React re-render
    }

  supplementSubtitles(translated):
    // Merge translations into existing fragments by start time
    // Sort by start time
    // Update display
}
```

### 3.10 Subtitle UI (Shadow DOM + React)

```
Mount:
  1. Find .html5-video-player container
  2. Ensure position: relative on container
  3. Create shadow host (position: absolute, inset 0, pointer-events: none, z-index: 9999)
  4. Attach open shadow root
  5. Mount React app inside shadow root

Component tree:
  SubtitlesContainer
    SubtitlesView (z-10, draggable vertically)
      SubtitlesContent
        MainSubtitle (original, order: 1|2)
        TranslationSubtitle (translated, order: 1|2)
      DragHandle
    StateMessage (z-10, loading/error)
    SubtitlesSettingsPanel (z-40)

Display modes:
  "bilingual" -> both lines
  "originalOnly" -> only original
  "translationOnly" -> only translation

Position: "above" | "below" (controls order CSS property)

Styling:
  Container: bg-black with configurable opacity, rounded, centered
  Text: configurable fontFamily, fontSize (scale%), color, fontWeight
  Position: bottom 10% from controls, draggable

Native captions hidden:
  .ytp-caption-window-container { display: none !important; }
```

### 3.11 YouTube DOM Selectors

```
.html5-video-player          - Video player container
video.html5-main-video       - HTML5 video element
.ytp-caption-window-container - Native captions (hidden by read-frog)
.ytp-caption-window          - Caption window wrapper
.ytp-caption-segment         - Individual caption text node
.ytp-subtitles-button        - Subtitles toggle button
.ytp-right-controls          - Controls bar
.ytp-progress-bar-container  - Progress bar
.ytp-autohide                - Class when controls hidden
```

---

## 4. Request Batching & Queue System

### 4.1 Dual-Queue Architecture

```
Content Script
    |
    | sendMessage("enqueueTranslateRequest", { text, hash, scheduleAt })
    v
Background: Translation Queue Setup
    |
    |--- Cache check (IndexedDB via hash) -> return if cached
    |
    |--- shouldUseBatchQueue?
    |       |
    |       YES -> BatchQueue.enqueue(data)
    |       |       Groups by: sourceCode + targetCode + providerId
    |       |       Triggers when: char limit | item limit | time delay
    |       |       Joins texts with BATCH_SEPARATOR ("---")
    |       |       Splits results by BATCH_SEPARATOR
    |       |       Falls back to individual on failure
    |       |
    |       NO -> RequestQueue.enqueue(thunk, scheduleAt, hash)
    |
    v
RequestQueue (Token Bucket Rate Limiter)
    |--- Refills tokens at configurable rate
    |--- Deduplicates by hash
    |--- Priority by scheduleAt timestamp (min-heap)
    |--- Exponential backoff: base * 2^(retryCount-1) + jitter
    v
AI Provider (via Vercel AI SDK)
    |
    v
Cache result in IndexedDB
    |
    v
Return to content script
```

### 4.2 BatchQueue Configuration

```typescript
interface BatchOptions<T, R> {
  maxCharactersPerBatch: number  // char limit per batch
  maxItemsPerBatch: number       // item limit per batch
  batchDelay: number             // ms before auto-flush (100ms default)
  maxRetries: number             // 3 default
  enableFallbackToIndividual: boolean  // true: retry individually on batch fail
  getBatchKey: (data) => string  // group key (lang+provider hash)
  getCharacters: (data) => number  // char count for limit check
  executeBatch: (dataList) => Promise<R[]>
  executeIndividual?: (data) => Promise<R>
  onError?: (error, context) => void
}

// Backoff: BASE_BACKOFF_DELAY_MS * 2^retryCount
// Base: 1000ms, Max: 8000ms
```

### 4.3 RequestQueue (Token Bucket)

```typescript
interface QueueOptions {
  rate: number              // tokens per second
  capacity: number          // bucket size
  timeoutMs: number         // 20,000ms per task
  maxRetries: number        // 2
  baseRetryDelayMs: number  // 1,000ms
}

// Retry: baseRetryDelayMs * 2^(retryCount-1) + random(0..10%)
// Duplicate detection: same hash -> reuse existing promise
// Priority: Binary min-heap sorted by scheduleAt timestamp
```

### 4.4 Batch Translation Execution

```typescript
// Texts joined with separator:
batchText = texts.join("\n\n---\n\n")

// Prompt includes batch rules:
"Each text block is separated by '---'. Translate each block independently.
Keep the '---' separator in your output."

// Response parsed:
results = response.split("---").map(t => t.trim())
```

### 4.5 Caching Layers

```
Layer 1: Translation Cache (IndexedDB)
  Key: SHA256(text + prompts + provider config)
  Value: translated text + createdAt timestamp
  Checked BEFORE enqueueing to queue

Layer 2: Summary Cache (IndexedDB)
  Key: SHA256(webTitle + textHash + providerConfig)
  Value: AI-generated article summary
  Used for context-aware translation prompts

Layer 3: Session Cache (extension storage)
  Grouped by purpose (e.g., "blog-fetch")
  TTL-based expiration per entry
  Registry tracks all groups for bulk clearing
```

---

## 5. AI Provider Integration

### 5.1 Supported Providers (20+)

```typescript
// OpenAI-compatible providers:
siliconflow, tensdaq, volcengine, custom (any OpenAI-compatible endpoint), ollama

// Native SDK providers:
openai, deepseek, google (Gemini), anthropic (Claude), xai (Grok),
groq, mistral, cohere, fireworks, cerebras, replicate, perplexity,
openrouter, huggingface, amazon-bedrock, moonshot (Kimi), alibaba (Qwen)
```

### 5.2 Model Instantiation

```typescript
// Dynamic provider factory via Vercel AI SDK
const provider = CREATE_AI_MAPPER[providerConfig.provider]({
  ...connectionOptions,
  baseURL: providerConfig.baseURL,
  apiKey: providerConfig.apiKey,
  // Custom headers (e.g., Anthropic requires "anthropic-dangerous-direct-browser-access")
})

const model = provider.languageModel(resolveModelId(providerConfig.model))
```

### 5.3 Translation Prompts

```
Token placeholders:
  [TARGET_LANGUAGE] -> "Simplified Chinese", "Japanese", etc.
  [INPUT]           -> text to translate
  [WEB_TITLE]       -> page title (context-aware)
  [WEB_CONTENT]     -> page content extract (context-aware)
  [WEB_SUMMARY]     -> AI-generated summary (context-aware)

Batch mode appends:
  "Each text block is separated by '---'. Translate each independently. Keep '---'."

Custom prompts:
  Users can define custom system + user prompts with same token placeholders
  Selected by promptId from customPromptsConfig.patterns array
```

### 5.4 Pure Translation APIs (No LLM)

```
Google Translate: free, no API key, embedded
Microsoft Translator: free, no API key, embedded
DeepL: requires API key
DeepLX: free, open-source alternative
```

---

## 6. Edge TTS Implementation

### 6.1 Architecture (14 files)

```
edge-tts/
  api.ts              - Public API (synthesizeEdgeTTS)
  synthesize.ts       - Chunk synthesis with retry
  endpoint.ts         - Token management (JWT decode, caching)
  token.ts            - Signature generation (HMAC-SHA256)
  voices.ts           - Voice listing with 24h cache
  circuit-breaker.ts  - Failure tracking & circuit open/close
  ssml.ts             - SSML request building
  chunker.ts          - Text chunking (1800 bytes max)
  constants.ts        - All configuration constants
  types.ts            - TypeScript types
  errors.ts           - Custom error classes
  format.ts           - Output format resolution
  health.ts           - Health status reporting
  utils.ts            - Helpers
```

### 6.2 Token Management

```
Endpoint: Microsoft Translator TTS endpoint
Token type: JWT with exp claim
Default TTL: 10 minutes
Refresh before: 3 minutes before expiry
Cache strategy: in-memory, cleared on 401/403

Signature generation:
  Algorithm: HMAC-SHA256
  Secret: Base64-encoded (EDGE_TTS_DEFAULT_SIGNATURE_SECRET_BASE64)
  App ID: "MSTranslatorAndroidApp"
  Input: URL + timestamp

Request headers:
  X-ClientVersion: "4.0.530a 5fe1dc6c"
  X-UserId: "0f04d16a175c411e"
  X-HomeGeographicRegion: "zh-Hans-CN"
  X-MT-Signature: HMAC signature
  X-ClientTraceId: random UUID
```

### 6.3 Synthesis Pipeline

```
1. Check circuit breaker -> fail fast if open
2. Split text into chunks (max 1800 bytes, max 60 chunks)
3. For each chunk:
   a. Get/refresh endpoint token
   b. Build SSML request with voice, rate, pitch, volume
   c. POST to https://{region}.tts.speech.microsoft.com/cognitiveservices/v1
   d. Retry on failure (max 2 retries, exponential backoff 500ms base + jitter)
4. Concatenate audio buffers
5. Return { audio: ArrayBuffer, contentType: "audio/mpeg" }
6. On success: recordEdgeTTSSuccess() (reset circuit breaker)
7. On failure: recordEdgeTTSFailure() (increment failure count)
```

### 6.4 Circuit Breaker

```
Window: 10 minutes
Threshold: 5 failures within window
Open duration: 15 minutes
On open: all requests immediately fail with "CIRCUIT_OPEN"
On success: reset all failure counts, close circuit

Non-counting errors (don't trigger circuit):
  INVALID_TEXT, TEXT_TOO_LONG, UNSUPPORTED_BROWSER, FEATURE_DISABLED, CIRCUIT_OPEN
```

### 6.5 Error Handling

```typescript
// Error codes:
TOKEN_FETCH_FAILED    - Can't get auth token
TOKEN_INVALID         - 401/403 (clears token cache, retryable)
SYNTH_RATE_LIMITED    - 429 (retryable)
SYNTH_SERVER_ERROR    - 5xx (retryable)
SYNTH_REQUEST_FAILED  - Other HTTP errors
NETWORK_ERROR         - TypeError/fetch failure (retryable)
CIRCUIT_OPEN          - Circuit breaker tripped
INVALID_TEXT          - Bad input
TEXT_TOO_LONG         - Exceeds chunk limits
```

### 6.6 Voice Management

```
Voice list endpoint: Microsoft Azure TTS voices API
Cache TTL: 24 hours
Fallback: use stale cache if fresh fetch fails
Filter by locale: filterEdgeTTSVoicesByLocale(voices, "en-US")
150+ voices across 80+ languages
```

---

## 7. Messaging & IPC

### 7.1 Protocol Map (83+ messages)

```typescript
// Key message categories:

// Navigation
openPage: { url, active? } -> void
openOptionsPage: -> void

// Translation State (per-tab)
getEnablePageTranslationByTabId: { tabId } -> boolean
tryToSetEnablePageTranslationByTabId: { tabId, enabled } -> void
askManagerToTogglePageTranslation: -> void

// Translation Requests
enqueueTranslateRequest: { text, langConfig, providerConfig, hash, scheduleAt, webTitle?, webContent?, webSummary? } -> string
enqueueSubtitlesTranslateRequest: { ...similar + videoTitle, subtitlesText } -> string
getOrGenerateWebPageSummary: { webTitle, webContent, providerConfig } -> string
backgroundGenerateText: { providerId, system, prompt, messages, temperature, ... } -> { text }

// Edge TTS
edgeTtsSynthesize: { text, voice, rate?, pitch?, volume? } -> { ok, audioBase64?, contentType?, error? }
edgeTtsListVoices: -> EdgeTTSVoice[]
edgeTtsHealthCheck: -> { circuitOpen, circuitOpenUntil }

// TTS Playback (via offscreen document)
ttsPlaybackStart: { requestId, audioBase64, contentType } -> void
ttsPlaybackStop: { requestId } -> void

// Network Proxy
backgroundFetch: ProxyRequest -> ProxyResponse

// Cache
clearAllTranslationRelatedCache: -> void
```

### 7.2 Port Streaming (Long-lived connections)

```typescript
// For AI streaming responses (text + structured objects)
createPortStreamPromise(portName, payload, options):
  1. Connect: browser.runtime.connect({ name: portName })
  2. Send: port.postMessage({ type: "start", requestId, payload })
  3. Receive chunks: port.onMessage -> { type: "chunk", data }
  4. Complete: { type: "done", data }
  5. Error: { type: "error", error: { message } }
  6. Keep-alive: ping every 20 seconds
  7. Abort: signal.addEventListener("abort") -> disconnect

Port names:
  "stream-text"              - Text streaming
  "stream-structured-object" - Structured object streaming
```

---

## 8. State Management (Jotai)

### 8.1 Config Atom Pattern

```typescript
// Three-phase write with optimistic updates:
writeConfigAtom = atom(null, async (get, set, patch) => {
  // Phase 1: Optimistic update (instant UI)
  const next = mergeWithArrayOverwrite(get(configAtom), patch)
  set(configAtom, next)
  const writeVersion = ++version  // stale detection

  // Phase 2: Queued storage write
  writeQueue = writeQueue.then(async () => {
    const stored = await storageAdapter.get(CONFIG_STORAGE_KEY)
    const merged = mergeWithArrayOverwrite(stored, patch)
    await storageAdapter.set(CONFIG_STORAGE_KEY, merged)

    // Phase 3: Reconcile if no newer writes
    if (writeVersion === version) set(configAtom, merged)
  })
})

// Mount: hydrate + watch + visibility
configAtom.onMount = (setAtom) => {
  storageAdapter.get(...).then(setAtom)
  const unwatch = storageAdapter.watch(key, setAtom)
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") storageAdapter.get(...).then(setAtom)
  })
  return () => { unwatch(); removeEventListener(...) }
}

// Field atoms: selectAtom for fine-grained subscriptions
configFieldsAtomMap.language  // Only re-renders when language changes
configFieldsAtomMap.translate // Only re-renders when translate config changes
```

### 8.2 Storage Adapter

```typescript
storageAdapter = {
  get(key, fallback, zodSchema)   // Read + validate
  set(key, value, zodSchema)      // Validate + persist
  setMeta(key, meta)              // Metadata (timestamps)
  watch(key, callback)            // Subscribe to changes
}
// Backend: WXT storage API (chrome.storage.local)
```

---

## 9. Selection Toolbar

### 9.1 Text Selection Detection

```typescript
readSelectionSnapshot():
  // Shadow DOM support: getComposedRanges() with fallback to getRangeAt()
  // Normalizes text (removes zero-width chars)
  // Returns: { text, rangeSnapshots: [{startContainer, startOffset, endContainer, endOffset}] }

buildContextSnapshot(selection):
  // Finds paragraph owners (P, LI, TD, semantic containers)
  // Extracts text from each paragraph
  // Returns: { text: "para1\n\npara2...", paragraphs: [...] }
  // Truncated to 2000 chars for custom AI actions
```

### 9.2 Toolbar Positioning

```
Direction detection: based on selection start vs end coordinates
  BOTTOM_RIGHT, BOTTOM_LEFT, TOP_RIGHT, TOP_LEFT

Position calculation:
  1. Calculate base position from selection range bounding rect
  2. Apply direction offset (12px margin)
  3. Clamp to viewport boundaries

Updates:
  mouseup -> show toolbar at selection end
  scroll -> requestAnimationFrame(updatePosition)
  selectionchange -> hide if selection cleared
  mousedown on interactive -> hide toolbar
```

### 9.3 Features

```
TranslateButton -> SelectionPopover with translation result
SpeakButton -> Edge TTS synthesis + offscreen playback
CustomActionButton -> Stream structured object from LLM
  Supports multiple output fields with types (text, list, etc.)
```

---

## 10. Configuration System

### 10.1 Config Schema (Zod)

```typescript
configSchema = z.object({
  language: {
    sourceCode: "auto" | LangCode,
    targetCode: LangCode,
    level: "beginner" | "intermediate" | "advanced"
  },
  providersConfig: ProviderConfig[],
  translate: {
    mode: "bilingual" | "translationOnly",
    pageRange: "all" | "main",
    enableContentAwareTranslation: boolean,
    requestQueueConfig: { rate, capacity },
    batchQueueConfig: { maxCharactersPerBatch, maxItemsPerBatch },
    autoTranslate: { enabled, patterns: string[] },
    customPromptsConfig: { promptId?, patterns: CustomPrompt[] },
    skipLanguages: string[],
    enableLLMLanguageDetection: boolean,
    filterSmallParagraph: { minChars, minWords },
  },
  tts: { provider, voice, rate, pitch, volume, autoDetectLanguage },
  floatingButton: { enabled, position: 0-1, disabledPatterns, clickAction },
  selectionToolbar: { enabled, opacity: 10-100, features, customActions },
  sideContent: { width },
  videoSubtitles: VideoSubtitlesConfig,
  siteControl: { mode: "blacklist"|"whitelist", blacklistPatterns, whitelistPatterns },
  inputTranslation: { enabled, providerId, fromLang, toLang, enableCycle, timeThreshold },
  contextMenu: { enabled },
  betaExperience: { enabled },
})
```

### 10.2 Storage

```
Key: "local:READ_FROG_CONFIG"
Validation: Zod schema on every read/write
Metadata: { schemaVersion, lastModifiedAt }
Migration: 70+ version migration scripts (v054 -> v067+)
Backup: Google Drive sync support
```

### 10.3 Sensitive Data

```typescript
getObjectWithoutAPIKeys(obj):
  // Deep clone, remove all "apiKey" fields
  // Used for logging and analytics

hasAPIKey(obj):
  // Deep check for any non-empty "apiKey" field
  // Used to validate config before translation
```

---

## 11. Key Constants & Selectors

### 11.1 Translation

```
BATCH_SEPARATOR = "---"
MIN_LENGTH_FOR_SKIP_LLM_DETECTION = 10
DEFAULT_PROXY_CACHE_TTL_MS = varies by usage
```

### 11.2 Edge TTS

```
EDGE_TTS_DEFAULT_TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4"
EDGE_TTS_SIGNATURE_SECRET_BASE64 = "oik6PdDdMnOXemTbwvMn9de/h9lFnfBaCWbGMMZqqoSaQaqUOqjVGm5NqsmjcBI1x+sS9ugjB55HEJWRiFXYFw=="
EDGE_TTS_SIGNATURE_APP_ID = "MSTranslatorAndroidApp"
EDGE_TTS_TOKEN_REFRESH_BEFORE_EXPIRY_MS = 180000   (3 min)
EDGE_TTS_DEFAULT_TOKEN_TTL_MS = 600000              (10 min)
EDGE_TTS_VOICES_CACHE_TTL_MS = 86400000             (24 hours)
EDGE_TTS_MAX_CHUNK_BYTES = 1800
EDGE_TTS_MAX_CHUNKS = 60
EDGE_TTS_RETRY_BASE_DELAY_MS = 500
EDGE_TTS_MAX_RETRIES = 2
EDGE_TTS_CIRCUIT_WINDOW_MS = 600000                 (10 min)
EDGE_TTS_CIRCUIT_FAILURE_THRESHOLD = 5
EDGE_TTS_CIRCUIT_OPEN_MS = 900000                   (15 min)
EDGE_TTS_OUTPUT_FORMAT = "audio-24khz-48kbitrate-mono-mp3"
EDGE_TTS_CLIENT_VERSION = "4.0.530a 5fe1dc6c"
EDGE_TTS_USER_ID = "0f04d16a175c411e"
EDGE_TTS_HOME_REGION = "zh-Hans-CN"
```

### 11.3 Gestures & Interactions

```
Page translation touch gesture: 4 fingers, < 500ms, < 30px movement
Node translation click-and-hold: 1000ms hold, < 6px movement
Node translation hotkey: 1000ms hold + hotkey
Mousemove throttle: 300ms
Selection toolbar margin: 12px from selection
Keep-alive ping interval: 20 seconds
```

### 11.4 Queue Defaults

```
RequestQueue: rate varies, capacity varies, timeout 20s, maxRetries 2, baseRetryDelay 1s
BatchQueue: batchDelay 100ms, maxRetries 3, backoff base 1s, max 8s
```

---

## File Index

| Area | Key Files |
|------|-----------|
| **DOM Walker** | `src/utils/host/dom/filter.ts`, `traversal.ts`, `batch-dom.ts`, `find.ts`, `style.ts` |
| **DOM Rules** | `src/utils/constants/dom-rules.ts`, `dom-labels.ts` |
| **Translation Core** | `src/utils/host/translate/core/translation-modes.ts`, `translation-walker.ts`, `translation-state.ts` |
| **Translation UI** | `src/utils/host/translate/ui/spinner.ts`, `decorate-translation.ts`, `translation-utils.ts` |
| **Translation DOM** | `src/utils/host/translate/dom/translation-insertion.ts`, `translation-cleanup.ts`, `translation-wrapper.ts` |
| **Page Manager** | `src/entrypoints/host.content/translation-control/page-translation.ts`, `node-translation.ts` |
| **YT Interceptor** | `src/entrypoints/interceptor.content/inject-player-api.ts`, `timedtext-observer.ts` |
| **YT Subtitles** | `src/entrypoints/subtitles.content/subtitles-scheduler.ts`, `translation-coordinator.ts` |
| **YT UI** | `src/entrypoints/subtitles.content/ui/subtitle-lines.tsx`, `subtitles-view.tsx` |
| **YT Fetcher** | `src/utils/subtitles/fetchers/youtube/index.ts`, `parser/standard-parser.ts` |
| **Request Queue** | `src/utils/request/batch-queue.ts`, `request-queue.ts`, `priority-queue.ts` |
| **AI Providers** | `src/utils/providers/model.ts`, `options.ts` |
| **Prompts** | `src/utils/prompts/translate.ts`, `subtitles.ts` |
| **Edge TTS** | `src/utils/server/edge-tts/api.ts`, `synthesize.ts`, `endpoint.ts`, `circuit-breaker.ts` |
| **Background** | `src/entrypoints/background/index.ts`, `translation-queues.ts`, `edge-tts.ts` |
| **Messaging** | `src/utils/message.ts`, `src/utils/content-script/port-streaming.ts` |
| **State** | `src/utils/atoms/config.ts`, `theme.ts`, `translation-state.ts`, `storage-adapter.ts` |
| **Selection** | `src/entrypoints/selection.content/selection-toolbar/index.tsx`, `atoms.ts` |
| **Config** | `src/utils/config/storage.ts`, `api.ts` |
| **Types** | `src/types/config/config.ts`, `background-stream.ts`, `analytics.ts` |
