/**
 * Keeps mobile browser gestures (pinch and double-tap zoom, pull-to-refresh,
 * rubber-banding, callouts) from hijacking touches meant for the simulator.
 * The matching CSS is under `@media (pointer: coarse)` in global.css; desktop
 * pointers are left alone.
 */

/** Desktop browsers ignore the zoom limits. iOS Safari ignores them for pinch, hence the guard. */
export const VIEWPORT_META =
  "width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,interactive-widget=resizes-content";

export const TOUCH_POINTER_QUERY = "(pointer: coarse)";

const EDITABLE = "input, textarea, select, [contenteditable]";

function canScroll(el: Element): boolean {
  const style = getComputedStyle(el);
  const scrolls = (overflow: string) => overflow === "auto" || overflow === "scroll";
  return (scrolls(style.overflowY) && el.scrollHeight > el.clientHeight) ||
    (scrolls(style.overflowX) && el.scrollWidth > el.clientWidth);
}

/** Whether a touchmove here would only pan or zoom the page itself. */
export function touchMovesPage(target: EventTarget | null, fingers: number): boolean {
  if (fingers > 1) return true;
  for (let el = target instanceof Element ? target : null; el; el = el.parentElement) {
    if (el.matches(EDITABLE) || canScroll(el)) return false;
  }
  return true;
}

export function installBrowserGestureGuard(): () => void {
  const isTouch = () => window.matchMedia?.(TOUCH_POINTER_QUERY).matches === true;
  const block = (e: Event) => {
    if (isTouch() && e.cancelable) e.preventDefault();
  };
  const onTouchMove = (e: TouchEvent) => {
    if (touchMovesPage(e.target, e.touches.length)) block(e);
  };
  const onContextMenu = (e: Event) => {
    if (e.target instanceof Element && e.target.closest(EDITABLE)) return;
    block(e);
  };
  // Safari's proprietary pinch events; preventing them is what stops its zoom.
  const pinch = ["gesturestart", "gesturechange", "gestureend"];
  const active = { passive: false } as const;
  for (const type of pinch) document.addEventListener(type, block, active);
  document.addEventListener("touchmove", onTouchMove, active);
  document.addEventListener("contextmenu", onContextMenu);
  return () => {
    for (const type of pinch) document.removeEventListener(type, block);
    document.removeEventListener("touchmove", onTouchMove);
    document.removeEventListener("contextmenu", onContextMenu);
  };
}
