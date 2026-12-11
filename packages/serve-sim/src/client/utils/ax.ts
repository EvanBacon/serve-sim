import { AX_UNAVAILABLE_ERROR } from "../../ax-shared";
import type { AxElement, AxRect, AxSnapshot } from "../../ax-shared";

export function isAxeUnavailable(snapshot: AxSnapshot | null) {
  return snapshot?.errors?.includes(AX_UNAVAILABLE_ERROR) ?? false;
}

export function axElementsEqual(a: AxElement, b: AxElement) {
  if (a === b) return true;
  if (
    a.id !== b.id ||
    a.path !== b.path ||
    a.label !== b.label ||
    a.value !== b.value ||
    a.role !== b.role ||
    a.type !== b.type ||
    a.enabled !== b.enabled
  ) return false;
  const fa = a.frame, fb = b.frame;
  return (
    fa === fb ||
    (fa.x === fb.x && fa.y === fb.y && fa.width === fb.width && fa.height === fb.height)
  );
}

export function axNodeForElement(element: AxElement, index: number) {
  const label = element.label || element.role || `element ${index + 1}`;
  const role = element.role || element.type;
  return {
    id: element.id,
    path: element.path,
    label,
    value: element.value,
    role,
    type: element.type,
    enabled: element.enabled,
    frame: element.frame,
  };
}

export function clampAxFrameForScreen(
  frame: AxRect,
  screen: { width: number; height: number },
): AxRect | null {
  const x = Math.max(0, frame.x);
  const y = Math.max(0, frame.y);
  const right = Math.min(screen.width, frame.x + frame.width);
  const bottom = Math.min(screen.height, frame.y + frame.height);
  const width = Math.max(0, right - x);
  const height = Math.max(0, bottom - y);
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

export function axElementKey(element: AxElement) {
  // element.id is AXUniqueId when present, otherwise falls back to path.
  // Prefer it over path so React keys and selection survive sibling reorders.
  return element.id;
}

export function axFrameString(frame: AxRect) {
  return `${frame.x},${frame.y} ${frame.width}x${frame.height}`;
}

export function axElementSummary(axNode: ReturnType<typeof axNodeForElement>) {
  const parts = [
    `AX label: ${axNode.label || "Unlabeled"}`,
    axNode.role ? `role: ${axNode.role}` : "",
    axNode.type ? `type: ${axNode.type}` : "",
    axNode.value ? `value: ${axNode.value}` : "",
    axNode.id ? `id: ${axNode.id}` : "",
    `path: ${axNode.path}`,
    `frame: ${axFrameString(axNode.frame)}`,
  ];
  return parts.filter(Boolean).join("; ");
}

/**
 * AX highlights are an inspect mode: clicking one selects it in the AX Tree and
 * is not sent to the simulator as a tap (#79). Shown on every highlight so the
 * difference from the stream's tap surface is obvious.
 */
export const AX_INSPECT_HINT = "Click to inspect (not a tap)";

/** Highlight colours shared by the flat overlay, the Duo overlay and the AX Tree. */
export const AX_COLORS = {
  selected: "#60a5fa",
  selectedFill: "rgba(96,165,250,0.24)",
  selectedRow: "rgba(96,165,250,0.18)",
  highlighted: "#fbbf24",
  highlightedFill: "rgba(245,158,11,0.28)",
  idle: "#34d399",
  idleFill: "rgba(16,185,129,0.12)",
} as const;

/**
 * The scrollTop that brings `item` fully into `view` with the least movement
 * (like `scrollIntoView({ block: "nearest" })`, but for one container only, so
 * ancestors such as the Tools panel never scroll along).
 */
export function revealScrollTop(
  scrollTop: number,
  view: { top: number; bottom: number },
  item: { top: number; bottom: number },
): number {
  if (item.top < view.top) return scrollTop - (view.top - item.top);
  if (item.bottom > view.bottom) {
    // An item taller than the view aligns its top rather than its bottom.
    const delta = Math.min(item.bottom - view.bottom, item.top - view.top);
    return scrollTop + delta;
  }
  return scrollTop;
}
