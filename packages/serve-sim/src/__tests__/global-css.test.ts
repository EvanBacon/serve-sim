import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const globalCss = readFileSync(join(import.meta.dir, "../client/global.css"), "utf8");

describe("global CSS panel variables", () => {
  test("shares the sidebar backing color through a root CSS variable", () => {
    expect(globalCss).toContain("--serve-sim-panel-bg: #181818;");
    expect(globalCss).toContain("--color-panel-bg: var(--serve-sim-panel-bg);");
  });

  test("sidebar controls get 44px targets on touch screens", () => {
    const coarse = globalCss.slice(globalCss.lastIndexOf("@media (pointer: coarse)"));
    const rule = coarse.match(/aside :is\(([^)]*)\),[^{]*\{([^}]*)\}/)!;
    for (const control of ["button", "a", "summary", "input", '[role="button"]']) expect(rule[1]).toContain(control);
    expect(rule[2]).toContain("min-height: 44px");
  });

  test("the loading shimmer follows the theme and holds still for reduced motion", () => {
    const light = globalCss.slice(globalCss.indexOf(':root[data-theme="light"]'));
    expect(globalCss.slice(0, globalCss.indexOf(':root[data-theme="light"]'))).toContain("--serve-sim-shimmer:");
    expect(light.slice(0, light.indexOf("}"))).toContain("--serve-sim-shimmer:");
    expect(globalCss).toMatch(/prefers-reduced-motion: reduce\) \{\s*\.stream-shimmer::before \{ animation: none; \}/);
  });
});
