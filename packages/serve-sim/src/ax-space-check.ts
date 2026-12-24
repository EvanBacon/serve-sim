/**
 * Detects an unfolded iPhone Duo whose accessibility tree is not in the
 * coordinate space it reports (#266).
 *
 * `/ax/snapshot` reports `screen` as the app's top-level AX frame, and
 * `/ax/act` normalizes tap points by it. On an unfolded Duo that frame can
 * disagree with the elements under it: the home screen keeps the cover's
 * 466x678 root while its icons are laid out in the inner panel's 669x951,
 * and a landscape app reports a 669x951 root over 951x669 elements. A tap
 * then lands somewhere else and still returns `ok: true`. This module only
 * flags that; it never changes the tap point.
 */
import type { AxRect, AxSnapshot } from "./ax-shared";
import { DUO_INNER_SIZE } from "./device-pose";

/** Duo panels use 3 framebuffer pixels per AX point (see client/utils/duo-ax-frame.ts). */
const DUO_AX_POINT_SCALE = 3;
/** Relative slack for "same size" (rounding of 1/3-point frames). */
const SIZE_TOLERANCE = 0.02;
/** Elements must reach this far past the AX screen (fraction of it, and at least MIN_OVERFLOW_POINTS) to count. */
const OVERFLOW_FRACTION = 0.1;
const MIN_OVERFLOW_POINTS = 24;

export interface AxSpaceConfig {
  width: number;
  height: number;
  orientation?: string;
  hingeDegrees?: number;
}

export interface AxSpaceMismatchWarning {
  code: "ax_space_mismatch";
  message: string;
  /** Which checks fired. */
  reasons: Array<"screen_vs_panel" | "elements_exceed_screen">;
  /** The AX screen the snapshot reports (and taps are normalized by), in points. */
  axScreen: { width: number; height: number };
  /** Union of the on-panel element frames, in points; null when there are none. */
  elementBounds: AxRect | null;
  /** The active panel from /config: framebuffer pixels plus its size in AX points. */
  config: AxSpaceConfig & { points: { width: number; height: number } };
}

function close(a: number, b: number): boolean {
  return Math.abs(a - b) <= Math.max(a, b) * SIZE_TOLERANCE;
}

function sameSize(a: { width: number; height: number }, b: { width: number; height: number }): boolean {
  return close(a.width, b.width) && close(a.height, b.height);
}

function eitherOrientation(a: { width: number; height: number }, b: { width: number; height: number }): boolean {
  return sameSize(a, b) || sameSize(a, { width: b.height, height: b.width });
}

function isUnfoldedDuo(config: AxSpaceConfig | null | undefined): config is AxSpaceConfig {
  return config != null && config.hingeDegrees != null && eitherOrientation(config, DUO_INNER_SIZE);
}

/**
 * Union of element frames that lie on the panel in either orientation
 * (a square of its long side), so content scrolled far off the panel, like
 * the rest of a long list, does not count as overflow.
 */
function onPanelBounds(elements: AxSnapshot["elements"], panelLongSide: number): AxRect | null {
  const limit = panelLongSide * (1 + SIZE_TOLERANCE);
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const { frame } of elements) {
    if (!(frame.width > 0) || !(frame.height > 0)) continue;
    if (frame.x < -1 || frame.y < -1 || frame.x + frame.width > limit || frame.y + frame.height > limit) continue;
    left = Math.min(left, frame.x);
    top = Math.min(top, frame.y);
    right = Math.max(right, frame.x + frame.width);
    bottom = Math.max(bottom, frame.y + frame.height);
  }
  if (right === -Infinity) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function overflows(extent: number, size: number): boolean {
  const over = extent - size;
  return over > Math.max(MIN_OVERFLOW_POINTS, size * OVERFLOW_FRACTION);
}

/**
 * An `ax_space_mismatch` warning when the Duo is unfolded and either the AX
 * screen is not the inner panel's size in points, or the elements clearly
 * extend past the AX screen. Null otherwise (including every non-Duo device
 * and the closed Duo, whose AX space matches the cover).
 */
export function detectAxSpaceMismatch(
  snapshot: Pick<AxSnapshot, "screen" | "elements">,
  config: AxSpaceConfig | null | undefined,
): AxSpaceMismatchWarning | null {
  if (!isUnfoldedDuo(config)) return null;
  const screen = snapshot.screen;
  if (!(screen.width > 1) || !(screen.height > 1)) return null;
  const points = { width: config.width / DUO_AX_POINT_SCALE, height: config.height / DUO_AX_POINT_SCALE };

  const reasons: AxSpaceMismatchWarning["reasons"] = [];
  if (!eitherOrientation(screen, points)) reasons.push("screen_vs_panel");
  const bounds = onPanelBounds(snapshot.elements, Math.max(points.width, points.height));
  if (bounds && (overflows(bounds.x + bounds.width, screen.width) || overflows(bounds.y + bounds.height, screen.height))) {
    reasons.push("elements_exceed_screen");
  }
  if (!reasons.length) return null;

  const fmt = (s: { width: number; height: number }) => `${Math.round(s.width)}x${Math.round(s.height)}`;
  const reach = bounds ? fmt({ width: bounds.x + bounds.width, height: bounds.y + bounds.height }) : "none";
  return {
    code: "ax_space_mismatch",
    message:
      `The unfolded Duo's accessibility screen (${fmt(screen)} pt) does not match its elements (reaching ${reach} pt) ` +
      `or the inner panel (${fmt(points)} pt); refs may tap the wrong place even when the result says ok. See serve-sim #266.`,
    reasons,
    axScreen: { width: screen.width, height: screen.height },
    elementBounds: bounds,
    config: {
      width: config.width,
      height: config.height,
      ...(config.orientation ? { orientation: config.orientation } : {}),
      ...(config.hingeDegrees != null ? { hingeDegrees: config.hingeDegrees } : {}),
      points,
    },
  };
}
