/** A phone in either orientation. Narrow desktop windows count: the same space applies. */
export const PHONE_QUERY = "(max-width: 600px), (pointer: coarse) and (max-height: 500px)";

/** Space around the device on a phone: page padding, and the actions row with its gap below. */
export const PHONE_CHROME_HEIGHT = 88;
const PHONE_SIDE_MARGIN = 12;
/** Room for the fullscreen controls, so they never cover the simulator. */
export const IMMERSIVE_EXIT_SPACE = 44;

function fitWidth(width: number, height: number, aspectRatio: number): number {
  return Math.max(0, Math.floor(Math.min(width, height * aspectRatio)));
}

/** Widest device that fits above the phone actions. */
export function phoneFrameWidth(viewportWidth: number, viewportHeight: number, aspectRatio: number): number {
  return fitWidth(viewportWidth - 2 * PHONE_SIDE_MARGIN, viewportHeight - PHONE_CHROME_HEIGHT, aspectRatio);
}

/**
 * Fullscreen: the device fills the viewport. The controls sit in the side
 * margin when there is one; otherwise a slim strip is kept below the device.
 */
export function immersiveLayout(
  viewportWidth: number,
  viewportHeight: number,
  aspectRatio: number,
): { width: number; exit: "side" | "below" } {
  const full = fitWidth(viewportWidth, viewportHeight, aspectRatio);
  if ((viewportWidth - full) / 2 >= IMMERSIVE_EXIT_SPACE) return { width: full, exit: "side" };
  return { width: fitWidth(viewportWidth, viewportHeight - IMMERSIVE_EXIT_SPACE, aspectRatio), exit: "below" };
}
