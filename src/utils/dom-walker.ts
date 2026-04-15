/**
 * DOM walker — finds translatable paragraphs and injects translations
 * with inline-vs-block awareness.
 *
 * References:
 *   §2.1 — label attributes / classes
 *   §2.2 — FORCE_BLOCK_TAGS, DONT_WALK_*, FORCE_INLINE_TRANSLATION_TAGS
 *   §2.4 — site-specific skip selectors
 *   §2.7 — bilingual insertion: inline prepends "  ", block prepends <br>
 *   §2.8 — insertion priority (inline tag > inline display > block)
 *   §2.9 — float wrapping protection
 *   §2.11 — lightweight spinner while translating
 *   §2.12 — smashTruncationStyle to prevent clipped output
 */

import type { TranslationMode } from "./storage";

/* ---------- tag sets ---------- */

const SKIP_TAGS = new Set([
  "SCRIPT", "STYLE", "NOSCRIPT", "SVG", "MATH", "CODE", "PRE",
  "INPUT", "TEXTAREA", "SELECT", "CANVAS", "IFRAME", "BR", "HR",
  "IMG", "VIDEO", "AUDIO", "OBJECT", "EMBED", "TEMPLATE",
  "HEAD", "TITLE", "META", "LINK", "SOURCE", "TRACK", "RT", "RP",
]);

/** Inline text-level tags (reference §2.2) */
const INLINE_TAGS = new Set([
  "A", "ABBR", "B", "BDI", "BDO", "BIG", "CITE", "DATA", "DEL", "DFN",
  "EM", "FONT", "I", "INS", "KBD", "LABEL", "MARK", "Q", "S", "SAMP",
  "SMALL", "SPAN", "STRONG", "SUB", "SUP", "TIME", "TT", "U", "VAR",
  "RUBY", "RP", "RT", "WBR",
]);

/** Tags whose translation must always be displayed inline (reference §2.2). */
const FORCE_INLINE_TRANSLATION_TAGS = new Set([
  "A", "BUTTON", "SELECT", "OPTION", "SPAN",
]);

/** Semantic containers that typically hold a single translatable paragraph. */
const PARAGRAPH_TAGS = new Set([
  "P", "H1", "H2", "H3", "H4", "H5", "H6",
  "TD", "TH", "BLOCKQUOTE", "FIGCAPTION",
  "DT", "DD", "CAPTION", "SUMMARY",
]);

/* ---------- labels (reference §2.1) ---------- */

export const TRANSLATED_ATTR = "data-imm-translated";
export const WRAPPER_CLASS = "imm-translate-target";
export const SPINNER_ATTR = "data-imm-spinner";
const SMASHED_ATTR = "data-imm-smashed";
const TRANS_ONLY_CLASS = "imm-translate-replacement";
/**
 * Bumped each time start() runs. findParagraphs writes this walkId onto every
 * element it visits so subsequent MutationObserver sweeps can skip nodes
 * already considered in the current cycle without re-running shouldSkip /
 * getShallowText on them.
 */
export const WALKED_ATTR = "data-imm-walked";

/**
 * Per-element original-HTML map used by translation-only mode so we can
 * restore the page exactly when the user stops translation.
 * Ref §2.7 (translation-only mode restoration via originalContentMap).
 */
const originalContentMap = new WeakMap<Element, string>();

/* ---------- site-specific skip selectors (reference §2.4) ---------- */

/**
 * Per-host selectors for DOM we must NEVER walk into (UI chrome, metadata,
 * code blocks). Adapted from read-frog's site map — the immersive-translate
 * space has converged on roughly the same rules across projects.
 */
const SITE_SKIP_SELECTORS: Record<string, string[]> = {
  "chatgpt.com": [
    ".ProseMirror",
    ".markdown pre",
    ".markdown code",
    "[data-message-author-role='tool']",
  ],
  "arxiv.org": [".ltx_listing", ".ltx_bib_list"],
  "reddit.com": [
    "shreddit-player",
    ".embedVid-container",
    "faceplate-video-player",
    "faceplate-screen-reader-content > *",
    "reddit-header-large *",
    "shreddit-comment-action-row > *",
    "shreddit-post-flair",
  ],
  "youtube.com": [
    "#chat-messages",
    "ytd-player",
    "#masthead-container *",
    "#guide-inner-content *",
    "#metadata *",
    "#channel-name",
    ".yt-lockup-metadata-view-model__metadata",
    "ytd-comments-header-renderer",
    "#top-row",
    "#header-author",
    "#reply-button-end",
    "#more-replies",
    "#info",
    "#badges *",
  ],
  "github.com": [
    ".js-blob-code-container",
    ".highlight",
    ".repository-content pre",
    "[aria-labelledby=\"folders-and-files\"] *",
    "header *",
    "#repository-container-header *",
    "table.diff-table",
  ],
  "discord.com": [
    "[id^=\"message-username\"]",
    "span[class*=\"-timestamp\"]",
    "div[class*=\"-repliedMessage\"]",
    "[class*=\"-subtitleContainer\"]",
    "[class*=\"-formWithLoadedChatInput\"]",
  ],
};

function getSiteSkipSelector(): string | null {
  const host = location.hostname;
  for (const key in SITE_SKIP_SELECTORS) {
    if (host === key || host.endsWith("." + key)) {
      return SITE_SKIP_SELECTORS[key].join(", ");
    }
  }
  return null;
}

/* ---------- filters ---------- */

function shouldSkip(el: Element): boolean {
  if (SKIP_TAGS.has(el.tagName)) return true;
  if (el.getAttribute("translate") === "no") return true;
  if (el.classList?.contains("notranslate")) return true;
  if (el.hasAttribute(TRANSLATED_ATTR)) return true;
  if ((el as HTMLElement).contentEditable === "true") return true;
  if (el.getAttribute("role") === "textbox") return true;
  if (el.classList?.contains(WRAPPER_CLASS)) return true;
  return false;
}

function isHidden(el: Element): boolean {
  const htmlEl = el as HTMLElement;
  if (htmlEl.hidden) return true;
  if (htmlEl.getAttribute("aria-hidden") === "true") return true;
  try {
    const style = getComputedStyle(el);
    if (style.display === "none") return true;
    if (style.visibility === "hidden") return true;
    if (parseFloat(style.opacity) === 0) return true;
  } catch {
    // Detached / non-element — treat as visible
  }
  return false;
}

/* ---------- hidden / accessibility filters ---------- */

const SCREEN_READER_ONLY_CLASSES = [
  "visually-hidden",
  "visuallyhidden",
  "sr-only",
  "screen-reader-only",
  "screen-reader-text",
];

/**
 * True if the element is meant only for screen readers, or hidden in a way
 * that removes it from the visual tree. Unlike isHidden (which is the top
 * level element check), this runs on EVERY descendant text extraction.
 */
function isScreenReaderOrHidden(el: Element): boolean {
  if ((el as HTMLElement).hidden) return true;
  if (el.getAttribute("aria-hidden") === "true") return true;
  if (el.classList) {
    for (const cls of SCREEN_READER_ONLY_CLASSES) {
      if (el.classList.contains(cls)) return true;
    }
  }
  return false;
}

/**
 * Shallow text: direct text nodes + inline-tag descendants.
 * Deliberately skips block-level descendants so we don't double-translate,
 * and skips screen-reader-only / aria-hidden spans so metadata chrome like
 * "published at 21:35 BST" doesn't pollute the translation input.
 */
function getShallowText(el: Element): string {
  let text = "";
  for (const node of el.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      text += node.textContent || "";
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      const child = node as Element;
      if (SKIP_TAGS.has(child.tagName)) continue;
      if (child.classList?.contains(WRAPPER_CLASS)) continue;
      if (isScreenReaderOrHidden(child)) continue;
      if (INLINE_TAGS.has(child.tagName)) {
        text += extractCleanText(child);
      }
    }
  }
  return text.trim();
}

/**
 * Returns true if the element contains any block-level descendant at any
 * depth (not just direct children). This is critical for BBC-style HTML
 * where a `<header>` contains `<span class="HeadingContainer"><h3>...</h3>
 * </span>` — the direct child is an inline SPAN, but the real block-level
 * H3 is nested one deeper. A shallow check would push the HEADER; the
 * deep check correctly recurses until it reaches the H3.
 *
 * Also prevents `<li class="PostWrapper"><div><article><h3>..</h3>...
 * </article></div></li>` from being pushed wholesale.
 */
function hasBlockChildElement(el: Element): boolean {
  for (const child of el.children) {
    if (SKIP_TAGS.has(child.tagName)) continue;
    if (child.classList?.contains(WRAPPER_CLASS)) continue;
    if (isScreenReaderOrHidden(child)) continue;
    if (!INLINE_TAGS.has(child.tagName)) return true;
    // Inline child — look deeper: an inline SPAN can still wrap block
    // descendants (BBC's HeadingContainer pattern).
    if (hasBlockChildElement(child)) return true;
  }
  return false;
}

/**
 * Walks `el`'s subtree and concatenates only the text that a sighted user
 * actually sees: skips SKIP_TAGS, screen-reader-only classes, aria-hidden,
 * and our own wrapper nodes. This is the "clean" source text we feed to
 * the translator — using element.textContent directly would also grab
 * `<span class="visually-hidden">published at 21:35 BST</span>` which
 * pollutes the translation on BBC, Reddit, Wikipedia, etc.
 */
export function extractCleanText(el: Element): string {
  let out = "";
  function walk(node: Node) {
    if (node.nodeType === Node.TEXT_NODE) {
      out += node.textContent || "";
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const e = node as Element;
    if (SKIP_TAGS.has(e.tagName)) return;
    if (e.classList?.contains(WRAPPER_CLASS)) return;
    if (isScreenReaderOrHidden(e)) return;
    for (const child of e.childNodes) walk(child);
  }
  for (const child of el.childNodes) walk(child);
  // Collapse runs of whitespace the same way the browser does for display
  return out.replace(/\s+/g, " ").trim();
}

/* ---------- paragraph discovery ---------- */

/**
 * Find translatable paragraphs starting at `root`.
 * Strategy (reference §2.6):
 *   1. Semantic paragraph tags → translate as a unit.
 *   2. <li> without nested lists → translate directly.
 *   3. Shallow text length ≥ 5 → translate this element itself.
 *   4. Otherwise → recurse into children.
 */
export function findParagraphs(root: Element, walkId?: string): Element[] {
  const results: Element[] = [];
  const siteSkipSelector = getSiteSkipSelector();

  function walk(el: Element) {
    // Skip nodes we've already labeled in this walk cycle. MutationObserver
    // can fire on overlapping subtrees; re-walking them wastes work and can
    // double-push paragraphs whose ancestor was re-added.
    if (walkId && el.getAttribute(WALKED_ATTR) === walkId) return;
    if (shouldSkip(el)) return;
    if (isHidden(el)) return;
    if (siteSkipSelector && el.matches?.(siteSkipSelector)) return;

    const fullText = el.textContent?.trim();
    if (!fullText || fullText.length < 2) return;

    if (walkId) el.setAttribute(WALKED_ATTR, walkId);

    // Recurse into any attached shadow root so Web-Component pages
    // (e.g. YouTube player chrome, Reddit shreddit-*) are reachable.
    const shadow = (el as HTMLElement).shadowRoot;
    if (shadow) {
      for (const child of shadow.children) walk(child);
    }

    if (PARAGRAPH_TAGS.has(el.tagName)) {
      results.push(el);
      return;
    }

    if (el.tagName === "LI") {
      if (!hasBlockChildElement(el)) {
        results.push(el);
        return;
      }
      for (const child of el.children) walk(child);
      return;
    }

    if (!hasBlockChildElement(el)) {
      const shallow = getShallowText(el);
      if (shallow.length >= 5) {
        results.push(el);
        return;
      }
    }

    for (const child of el.children) {
      walk(child);
    }
  }

  walk(root);
  return results;
}

/* ---------- inline vs block classification (reference §2.8) ---------- */

function isInlineTarget(el: Element): boolean {
  if (FORCE_INLINE_TRANSLATION_TAGS.has(el.tagName)) return true;
  try {
    const display = getComputedStyle(el).display;
    if (
      display === "inline" ||
      display === "inline-block" ||
      display === "inline-flex" ||
      display === "inline-grid"
    ) {
      return true;
    }
    // If parent is a flex/grid container, an inline wrapper plays nicer
    const parent = el.parentElement;
    if (parent) {
      const parentDisplay = getComputedStyle(parent).display;
      if (parentDisplay === "flex" || parentDisplay === "inline-flex") {
        return true;
      }
    }
  } catch {
    // Fall through to block
  }
  return false;
}

/* ---------- float wrapping (reference §2.9) ---------- */

const FLOAT_WRAP_ATTR = "data-imm-float-wrap";

/**
 * If any sibling of `el` uses CSS float, our appended translation block
 * would wrap around it and break the layout. Mark the element so we can
 * switch it to a new block formatting context (display: flow-root) and
 * undo on stop.
 */
function shouldWrapInsideFloatFlow(el: Element): boolean {
  const parent = el.parentElement;
  if (!parent) return false;
  for (const sibling of parent.children) {
    if (sibling === el) continue;
    try {
      const f = getComputedStyle(sibling).float;
      if (f === "left" || f === "right") return true;
    } catch {
      // ignore
    }
  }
  return false;
}

function applyFloatWrap(el: Element): void {
  if (el.hasAttribute(FLOAT_WRAP_ATTR)) return;
  if (!shouldWrapInsideFloatFlow(el)) return;
  el.setAttribute(FLOAT_WRAP_ATTR, "true");
  (el as HTMLElement).style.setProperty("display", "flow-root", "important");
}

function undoFloatWrap(el: Element): void {
  if (!el.hasAttribute(FLOAT_WRAP_ATTR)) return;
  el.removeAttribute(FLOAT_WRAP_ATTR);
  (el as HTMLElement).style.removeProperty("display");
}

/* ---------- truncation smashing (reference §2.12) ---------- */

const SMASHED_PROPS = [
  "-webkit-line-clamp",
  "max-height",
  "text-overflow",
  "overflow",
  "display",
] as const;

/**
 * Undo CSS truncation on the element so the appended translation is not
 * hidden by -webkit-line-clamp / max-height / overflow:hidden.
 *
 * Only touches display when the COMPUTED display is -webkit-box (the value
 * that forces line-clamp), so we don't force-block elements that are inline.
 */
export function smashTruncationStyle(el: Element): void {
  if (el.hasAttribute(SMASHED_ATTR)) return;
  el.setAttribute(SMASHED_ATTR, "true");
  const htmlEl = el as HTMLElement;
  const s = htmlEl.style;
  s.setProperty("-webkit-line-clamp", "unset", "important");
  s.setProperty("max-height", "none", "important");
  s.setProperty("text-overflow", "unset", "important");
  s.setProperty("overflow", "visible", "important");
  try {
    const computed = getComputedStyle(el).display;
    if (computed === "-webkit-box" || computed === "-webkit-inline-box") {
      s.setProperty("display", "block", "important");
    }
  } catch {
    // Ignore — leave display untouched
  }
}

/** Remove all inline properties we set in smashTruncationStyle. */
function unsmashTruncationStyle(el: Element): void {
  if (!el.hasAttribute(SMASHED_ATTR)) return;
  el.removeAttribute(SMASHED_ATTR);
  const s = (el as HTMLElement).style;
  for (const prop of SMASHED_PROPS) s.removeProperty(prop);
}

/* ---------- spinner (reference §2.11) ---------- */

/**
 * Create a tiny animated dot attached to the element while translation is
 * in progress. Uses inline !important styles so page CSS can't hide it, and
 * the Web Animations API so no extra <style> tag is needed.
 */
export function createSpinner(el: Element): HTMLSpanElement | null {
  if (el.hasAttribute(SPINNER_ATTR)) return null;
  el.setAttribute(SPINNER_ATTR, "true");

  const span = document.createElement("span");
  span.className = "imm-translate-spinner";
  span.setAttribute("translate", "no");
  span.setAttribute(
    "style",
    [
      "display:inline-block !important",
      "width:6px !important",
      "height:6px !important",
      "margin:0 0 0 6px !important",
      "border-radius:50% !important",
      "background:rgba(74,158,255,0.75) !important",
      "vertical-align:middle !important",
      "opacity:0.8 !important",
    ].join(";")
  );
  el.appendChild(span);

  const prefersReduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  if (!prefersReduced) {
    try {
      span.animate(
        [
          { opacity: 0.2, transform: "scale(0.85)" },
          { opacity: 1, transform: "scale(1.15)" },
          { opacity: 0.2, transform: "scale(0.85)" },
        ],
        { duration: 900, iterations: Infinity, easing: "ease-in-out" }
      );
    } catch {
      // Ignore animation failures
    }
  }
  return span;
}

export function removeSpinner(el: Element): void {
  el.removeAttribute(SPINNER_ATTR);
  el.querySelectorAll(".imm-translate-spinner").forEach((s) => s.remove());
}

/* ---------- translation injection ---------- */

/**
 * Inject the translated text into `el`.
 *
 * Bilingual mode (default): appends an inline or block span next to the
 * source, per reference §2.7–2.8 priority rules.
 *
 * TranslationOnly mode: snapshots the original innerHTML (for restoration
 * on stop) and replaces the element's text with the translation.
 */
export function injectTranslation(
  el: Element,
  translation: string,
  mode: TranslationMode = "bilingual"
): void {
  if (el.hasAttribute(TRANSLATED_ATTR)) return;
  removeSpinner(el);

  const text = translation.trim();
  if (!text) return;

  el.setAttribute(TRANSLATED_ATTR, mode);

  if (mode === "translationOnly") {
    // Ref §2.7: save + replace
    if (!originalContentMap.has(el)) {
      originalContentMap.set(el, (el as HTMLElement).innerHTML);
    }
    smashTruncationStyle(el);
    const span = document.createElement("span");
    span.className = `${WRAPPER_CLASS} ${TRANS_ONLY_CLASS}`;
    span.setAttribute("translate", "no");
    span.style.cssText = "display: contents";
    span.textContent = text;
    (el as HTMLElement).replaceChildren(span);
    return;
  }

  // Bilingual mode
  const inline = isInlineTarget(el);
  const node = document.createElement("span");
  node.className = WRAPPER_CLASS;
  node.setAttribute("translate", "no");

  if (inline) {
    // Reference §2.7: inline mode prepends "  " + inline span
    node.style.cssText = [
      "display: inline",
      "margin-left: 0.4em",
      "padding: 0 4px",
      "border-radius: 3px",
      "background: rgba(74,158,255,0.12)",
      "color: rgba(74,158,255,0.95)",
      "font-size: 0.95em",
      "line-height: inherit",
    ].join(";");
    node.textContent = text;
    // Two-space separator to match reference style
    el.appendChild(document.createTextNode("  "));
    el.appendChild(node);
  } else {
    // Block mode: smash truncation + float wrap protection + <br> + block span
    smashTruncationStyle(el);
    applyFloatWrap(el);
    node.style.cssText = [
      "display: block",
      "margin-top: 6px",
      "padding: 2px 0 2px 8px",
      "border-left: 3px solid rgba(74,158,255,0.6)",
      "color: rgba(74,158,255,0.9)",
      "font-size: 0.95em",
      "line-height: 1.6",
      "font-style: normal",
      "font-weight: normal",
    ].join(";");
    node.textContent = text;
    el.appendChild(document.createElement("br"));
    el.appendChild(node);
  }
}

/* ---------- cleanup ---------- */

export function removeTranslations(): void {
  // First restore any translation-only replacements to their originals.
  // We iterate a snapshot because innerHTML assignment mutates the tree.
  const translationOnlyEls = Array.from(
    document.querySelectorAll(`[${TRANSLATED_ATTR}="translationOnly"]`)
  );
  for (const el of translationOnlyEls) {
    const original = originalContentMap.get(el);
    if (original !== undefined) {
      (el as HTMLElement).innerHTML = original;
      originalContentMap.delete(el);
    } else {
      // No snapshot (shouldn't happen) — just drop our replacement span
      el.querySelectorAll(`.${TRANS_ONLY_CLASS}`).forEach((n) => n.remove());
    }
    el.removeAttribute(TRANSLATED_ATTR);
  }

  // Bilingual-mode cleanup: remove the appended wrapper + its <br>/space.
  document.querySelectorAll(`[${TRANSLATED_ATTR}]`).forEach((el) => {
    el.removeAttribute(TRANSLATED_ATTR);
  });
  document.querySelectorAll(`[${SPINNER_ATTR}]`).forEach((el) => {
    el.removeAttribute(SPINNER_ATTR);
  });
  document.querySelectorAll(`.${WRAPPER_CLASS}`).forEach((el) => {
    // Also remove the trailing <br> / separator text node right before us
    const prev = el.previousSibling;
    if (
      prev &&
      (prev.nodeName === "BR" ||
        (prev.nodeType === Node.TEXT_NODE && /^\s+$/.test(prev.textContent || "")))
    ) {
      prev.remove();
    }
    el.remove();
  });
  document.querySelectorAll(".imm-translate-spinner").forEach((el) => el.remove());
  // Reset any truncation styles we smashed so toggling stop/start doesn't
  // leave stale !important inline styles on the page.
  document.querySelectorAll(`[${SMASHED_ATTR}]`).forEach(unsmashTruncationStyle);
  document.querySelectorAll(`[${FLOAT_WRAP_ATTR}]`).forEach(undoFloatWrap);
  document
    .querySelectorAll(`[${WALKED_ATTR}]`)
    .forEach((el) => el.removeAttribute(WALKED_ATTR));
}
