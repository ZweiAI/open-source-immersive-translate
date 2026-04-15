/**
 * Shared subtitle overlay primitives — used by both the YouTube and Netflix
 * content scripts. Encapsulates:
 *   - OverlayPosition (anchor + percent of player height)
 *   - loadPosition / savePosition (per-platform localStorage key)
 *   - createDraggableOverlay (DOM construction + drag + position-flip)
 *
 * Keeping this isolated from the platform scripts means each script only
 * has to deal with caption-source-specific logic (timed-text fetch vs
 * MutationObserver), and the on-screen UX stays identical across sites.
 */

export interface OverlayPosition {
  anchor: "top" | "bottom";
  /** Distance from the anchor edge, as percent of player height. */
  percent: number;
}

export interface DraggableOverlay {
  overlay: HTMLElement;
  originalLine: HTMLElement;
  translationLine: HTMLElement;
  /** Snap to a new position programmatically (e.g. on first mount). */
  applyPosition: () => void;
  /** Detach mouse listeners and remove the overlay from DOM. */
  destroy: () => void;
}

const DEFAULT_POSITION: OverlayPosition = { anchor: "bottom", percent: 12 };

export function loadPosition(storageKey: string): OverlayPosition {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return { ...DEFAULT_POSITION };
    const parsed = JSON.parse(raw);
    if (
      (parsed.anchor === "top" || parsed.anchor === "bottom") &&
      typeof parsed.percent === "number" &&
      parsed.percent >= 0 &&
      parsed.percent <= 90
    ) {
      return parsed;
    }
  } catch {}
  return { ...DEFAULT_POSITION };
}

export function savePosition(storageKey: string, pos: OverlayPosition): void {
  try {
    localStorage.setItem(storageKey, JSON.stringify(pos));
  } catch {}
}

export interface CreateOverlayOptions {
  /** The video's positioning ancestor — overlay is appended here. */
  player: HTMLElement;
  /** localStorage key to persist the dragged position. */
  storageKey: string;
  /** DOM id for the overlay element (unique per platform script). */
  overlayId: string;
  /** Optional extra style for original / translation lines. */
  originalStyle?: string;
  translationStyle?: string;
}

/**
 * Build the overlay + wire dragging. The container stays
 * pointer-events:none so empty-area clicks fall through to the player;
 * only the lines opt in via pointer-events:auto.
 *
 * Anchor flip: when the overlay's centre crosses the player's midline,
 * we switch from bottom-anchor to top-anchor (or vice versa) and re-seat
 * the drag origin. This keeps the percent value bounded as the user
 * drags, and the overlay stays visually pinned to the nearer edge when
 * the player is later resized / fullscreened.
 */
export function createDraggableOverlay(
  opts: CreateOverlayOptions
): DraggableOverlay {
  const position = loadPosition(opts.storageKey);

  const overlay = document.createElement("div");
  overlay.id = opts.overlayId;
  overlay.style.cssText = `
    position: absolute;
    left: 50%;
    transform: translateX(-50%);
    z-index: 60;
    text-align: center;
    max-width: 85%;
    pointer-events: none;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    transition: opacity 0.15s;
    user-select: none;
  `;

  const baseLineStyle = `
    text-shadow: 0 1px 3px rgba(0,0,0,0.8), 0 0 8px rgba(0,0,0,0.5);
    padding: 5px 12px;
    background: rgba(0, 0, 0, 0.65);
    border-radius: 6px;
    line-height: 1.4;
    max-width: 100%;
    pointer-events: auto;
    cursor: grab;
  `;

  const originalLine = document.createElement("div");
  originalLine.style.cssText =
    baseLineStyle + (opts.originalStyle || "color: #fff; font-size: 1.3em;");

  const translationLine = document.createElement("div");
  translationLine.style.cssText =
    baseLineStyle +
    (opts.translationStyle || "color: #ffd700; font-size: 1.15em;");

  overlay.appendChild(originalLine);
  overlay.appendChild(translationLine);
  opts.player.appendChild(overlay);

  function applyPosition() {
    if (position.anchor === "top") {
      overlay.style.top = `${position.percent}%`;
      overlay.style.bottom = "auto";
    } else {
      overlay.style.bottom = `${position.percent}%`;
      overlay.style.top = "auto";
    }
  }
  applyPosition();

  // --- drag wiring ---

  let dragging = false;
  let startY = 0;
  let startPercent = 0;
  let startAnchor: "top" | "bottom" = position.anchor;

  const onMouseDown = (e: MouseEvent) => {
    if (e.button !== 0) return;
    dragging = true;
    startY = e.clientY;
    startPercent = position.percent;
    startAnchor = position.anchor;
    overlay.style.cursor = "grabbing";
    for (const child of overlay.children) {
      (child as HTMLElement).style.cursor = "grabbing";
    }
    e.preventDefault();
    e.stopPropagation();
  };

  const onMouseMove = (e: MouseEvent) => {
    if (!dragging) return;
    const playerRect = opts.player.getBoundingClientRect();
    if (playerRect.height <= 0) return;
    const deltaY = e.clientY - startY;
    const deltaPercent = (deltaY / playerRect.height) * 100;
    let newPercent =
      startAnchor === "bottom"
        ? startPercent - deltaPercent
        : startPercent + deltaPercent;
    newPercent = Math.max(0, Math.min(90, newPercent));

    const overlayRect = overlay.getBoundingClientRect();
    const overlayMid =
      overlayRect.top + overlayRect.height / 2 - playerRect.top;
    const desiredAnchor: "top" | "bottom" =
      overlayMid < playerRect.height / 2 ? "top" : "bottom";

    if (desiredAnchor !== startAnchor) {
      const newReferencePercent =
        desiredAnchor === "top"
          ? ((overlayRect.top - playerRect.top) / playerRect.height) * 100
          : ((playerRect.bottom - overlayRect.bottom) / playerRect.height) * 100;
      startAnchor = desiredAnchor;
      startPercent = Math.max(0, Math.min(90, newReferencePercent));
      startY = e.clientY;
      position.anchor = desiredAnchor;
      position.percent = startPercent;
    } else {
      position.anchor = startAnchor;
      position.percent = newPercent;
    }
    applyPosition();
  };

  const onMouseUp = () => {
    if (!dragging) return;
    dragging = false;
    overlay.style.cursor = "";
    for (const child of overlay.children) {
      (child as HTMLElement).style.cursor = "grab";
    }
    savePosition(opts.storageKey, position);
  };

  originalLine.addEventListener("mousedown", onMouseDown);
  translationLine.addEventListener("mousedown", onMouseDown);
  window.addEventListener("mousemove", onMouseMove);
  window.addEventListener("mouseup", onMouseUp);

  return {
    overlay,
    originalLine,
    translationLine,
    applyPosition,
    destroy() {
      originalLine.removeEventListener("mousedown", onMouseDown);
      translationLine.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      overlay.remove();
    },
  };
}
