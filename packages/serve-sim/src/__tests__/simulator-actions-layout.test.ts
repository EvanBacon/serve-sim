import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  PHONE_ACTIONS_BUTTONS_STYLE,
  PHONE_ACTIONS_PILL_STYLE,
  PHONE_ACTIONS_ROW_CLASS,
  SIM_ACTIONS_BUTTONS_STYLE,
  SIM_ACTIONS_PILL_STYLE,
  SIM_ACTIONS_ROW_CLASS,
} from "../client/utils/simulator-actions-layout";

const clientDir = join(import.meta.dir, "../client");
const clientTsx = readFileSync(join(clientDir, "client.tsx"), "utf8");
const globalCss = readFileSync(join(clientDir, "global.css"), "utf8");

describe("simulator actions toolbar layout", () => {
  test("the row is not capped at the device column, only at the viewport", () => {
    const classes = SIM_ACTIONS_ROW_CLASS.split(/\s+/);
    // `max-w-full` capped the row at the device width, squeezing the pill
    // below its buttons so the reload/frame icons spilled past its edges.
    expect(classes).not.toContain("max-w-full");
    expect(classes).toContain("w-max");
    expect(classes).toContain("shrink-0");
    expect(classes.some((c) => c.startsWith("max-w-[calc(100vw"))).toBe(true);
    expect(clientTsx).toContain("SIM_ACTIONS_ROW_CLASS");
  });

  test("buttons wrap inside the pill instead of overflowing it on tiny viewports", () => {
    expect(SIM_ACTIONS_PILL_STYLE.maxWidth).toBe("100%");
    expect(SIM_ACTIONS_PILL_STYLE.minWidth).toBe(0);
    expect(SIM_ACTIONS_BUTTONS_STYLE.flexWrap).toBe("wrap");
    expect(SIM_ACTIONS_BUTTONS_STYLE.flexShrink).toBe(1);
    expect(SIM_ACTIONS_BUTTONS_STYLE.minWidth).toBe(0);
  });

  test("phone actions are 44px targets that fit the single reserved row", () => {
    const corners = Number(PHONE_ACTIONS_ROW_CLASS.match(/100vw-(\d+)px/)![1]);
    const border = 1;
    const room = (viewport: number) => viewport - corners - 2 * (Number(PHONE_ACTIONS_PILL_STYLE.padding) + border);
    const sizes = globalCss.match(/\[data-simulator-toolbar\] button[^{]*\{[^}]*min-width: (\d+)px;\s*min-height: (\d+)px/)!;
    expect(sizes.slice(1).map(Number)).toEqual([44, 44]);
    expect(PHONE_ACTIONS_BUTTONS_STYLE).toMatchObject({ flexWrap: "nowrap", gap: 0 });
    expect(room(320)).toBeGreaterThanOrEqual(4 * 44);
    // An RN app adds reload. Only phones narrower than this shrink the buttons.
    const [, narrow, minWidth] = globalCss.match(/max-width: (\d+)px\) \{\s*\[data-simulator-toolbar\] button[^{]*\{\s*min-width: (\d+)px/)!;
    expect(room(Number(narrow) + 1)).toBeGreaterThanOrEqual(5 * 44);
    expect(room(320)).toBeGreaterThanOrEqual(5 * Number(minWidth));
    expect(clientTsx).toContain("PHONE_ACTIONS_PILL_STYLE");
  });

  test("on touch tablets the record button can still grow for its timer", () => {
    const fixed = globalCss.indexOf("width: 44px;");
    const record = globalCss.search(/\[data-simulator-toolbar\] button\.serve-sim-record-btn \{\s*width: auto;/);
    // Same specificity as the fixed width, so it has to come later.
    expect(record).toBeGreaterThan(fixed);
  });

  test("the inspect button never shrinks out of round", () => {
    const ax = clientTsx.slice(clientTsx.indexOf('aria-label="Accessibility overlay"'));
    expect(ax.slice(0, 200)).toContain("flexShrink: 0");
  });

  test("no scrub timeline in the toolbar", () => {
    expect(clientTsx).not.toMatch(/scrub-timeline|ScrubTimeline/);
  });
});

describe("resize corner arc", () => {
  test("is hidden at rest on hover-capable pointers and revealed by hovering the device", () => {
    expect(clientTsx).toContain("data-sim-frame");
    expect(globalCss).toContain(
      '[data-sim-frame]:not(:hover) [data-sim-resize-handle][data-resize-phase="idle"]:not(:focus-visible) > svg',
    );
    expect(globalCss).toMatch(/@media \(hover: hover\)\s*\{\s*\[data-sim-frame\]:not\(:hover\)/);
  });
});
