import { describe, expect, test } from "bun:test";
import type { AxElement, AxSnapshot } from "../ax-shared";
import { AxAgent, type AxAgentDeps } from "../ax-agent";
import { detectAxSpaceMismatch, type AxSpaceConfig } from "../ax-space-check";

function el(label: string, frame: AxElement["frame"], type = "Button"): AxElement {
  const path = `0.${label}`;
  return { id: path, path, label, value: "", role: type.toLowerCase(), type, enabled: true, frame };
}

// Unfolded Duo trees captured for #266 (iOS 27.1, hinge 180).
// Home screen: the app root keeps the cover's 466x678, icons are in the inner panel's 669x951.
const INNER_HOME: AxSnapshot = {
  screen: { width: 466, height: 678 },
  elements: [
    el("Settings", { x: 52, y: 417.333, width: 86.667, height: 68 }),
    el("Screen Time", { x: 541.667, y: 520, width: 87.333, height: 68 }),
    el("Batteries", { x: 52, y: 720, width: 172, height: 172 }),
    el("Dock", { x: 12, y: 852, width: 645, height: 96 }, "Group"),
  ],
};
// Settings (landscape): root 669x951 unrotated, elements in 951x669.
const INNER_SETTINGS: AxSnapshot = {
  screen: { width: 669, height: 951 },
  elements: [
    el("Sidebar", { x: 0, y: 0, width: 320, height: 669 }, "Group"),
    el("General", { x: 16, y: 180, width: 288, height: 44 }, "Cell"),
    el("Health Data", { x: 352, y: 220, width: 583, height: 52 }, "Cell"),
    el("Done", { x: 880, y: 20, width: 60, height: 44 }),
  ],
};
// Consistent inner-panel portrait tree (no mismatch), with a long list scrolled off the panel.
const INNER_OK: AxSnapshot = {
  screen: { width: 669, height: 951 },
  elements: [
    el("General", { x: 0, y: 200, width: 669, height: 52 }, "Cell"),
    el("Privacy", { x: 0, y: 900, width: 669, height: 52 }, "Cell"),
    el("Far below", { x: 0, y: 2400, width: 669, height: 52 }, "Cell"),
  ],
};
// Closed: the cover home screen, consistent with /config.
const COVER_HOME: AxSnapshot = {
  screen: { width: 466, height: 678 },
  elements: [el("Settings", { x: 25, y: 76, width: 68, height: 87 }), el("Safari", { x: 373, y: 590, width: 68, height: 68 })],
};

const OPEN: AxSpaceConfig = { width: 2007, height: 2853, orientation: "landscape_left", hingeDegrees: 180 };
const CLOSED: AxSpaceConfig = { width: 1398, height: 2034, orientation: "portrait", hingeDegrees: 0 };

describe("detectAxSpaceMismatch", () => {
  test("unfolded home screen: cover-sized AX screen over inner-panel elements", () => {
    const warning = detectAxSpaceMismatch(INNER_HOME, OPEN);
    expect(warning).toMatchObject({
      code: "ax_space_mismatch",
      reasons: ["screen_vs_panel", "elements_exceed_screen"],
      axScreen: { width: 466, height: 678 },
      config: { width: 2007, height: 2853, hingeDegrees: 180, orientation: "landscape_left", points: { width: 669, height: 951 } },
    });
    expect(warning!.elementBounds!.x + warning!.elementBounds!.width).toBeCloseTo(657, 0);
    expect(warning!.elementBounds!.y + warning!.elementBounds!.height).toBeCloseTo(948, 0);
    expect(warning!.message).toContain("466x678");
  });

  test("unfolded Settings: panel-sized AX screen, elements in the swapped (landscape) space", () => {
    const warning = detectAxSpaceMismatch(INNER_SETTINGS, OPEN);
    expect(warning).toMatchObject({ reasons: ["elements_exceed_screen"], axScreen: { width: 669, height: 951 } });
    expect(warning!.elementBounds).toEqual({ x: 0, y: 0, width: 940, height: 669 });
  });

  test("a consistent inner-panel tree is quiet, even with content scrolled far off the panel", () => {
    expect(detectAxSpaceMismatch(INNER_OK, OPEN)).toBeNull();
    // The AX screen may be the landscape panel too.
    expect(detectAxSpaceMismatch({ screen: { width: 951, height: 669 }, elements: INNER_SETTINGS.elements }, OPEN)).toBeNull();
  });

  test("never warns when closed, on non-Duo devices, or without a config", () => {
    expect(detectAxSpaceMismatch(COVER_HOME, CLOSED)).toBeNull();
    // Same trees on the closed Duo or a plain iPhone: the inner-panel check does not apply.
    expect(detectAxSpaceMismatch(INNER_HOME, CLOSED)).toBeNull();
    expect(detectAxSpaceMismatch(INNER_HOME, { width: 2007, height: 2853, orientation: "portrait" })).toBeNull();
    expect(detectAxSpaceMismatch(INNER_HOME, null)).toBeNull();
    expect(detectAxSpaceMismatch({ screen: { width: 1, height: 1 }, elements: [] }, OPEN)).toBeNull();
  });
});

function agentOn(screens: AxSnapshot[], config: () => AxSpaceConfig | null) {
  let reads = 0;
  const taps: Array<{ x: number; y: number }> = [];
  const deps: AxAgentDeps = {
    collect: async () => structuredClone(screens[Math.min(reads++, screens.length - 1)]!),
    contentFrames: async () => null,
    tap: async (point) => { taps.push(point); },
    screenConfig: config,
    now: () => 0,
    sleep: async () => {},
  };
  return { agent: new AxAgent(deps), taps };
}

describe("AxAgent ax_space_mismatch warnings", () => {
  test("/ax/snapshot and /ax/act carry the warning; the tap point is unchanged", async () => {
    const { agent, taps } = agentOn([INNER_HOME], () => OPEN);
    const snap = await agent.snapshot();
    expect(snap.screen).toEqual({ width: 466, height: 678 });
    expect(snap.warnings?.map((w) => w.code)).toEqual(["ax_space_mismatch"]);
    const settings = snap.nodes.find((n) => n.label === "Settings")!;
    const result = await agent.act({ ref: settings.ref });
    expect(result.ok).toBe(true);
    expect(result.warnings?.[0]).toMatchObject({ code: "ax_space_mismatch", axScreen: { width: 466, height: 678 } });
    // Still normalized by the reported AX screen, exactly as before.
    expect(taps[0]!.x).toBeCloseTo((52 + 86.667 / 2) / 466, 5);
    expect(taps[0]!.y).toBeCloseTo((417.333 + 34) / 678, 5);
  });

  test("act with settle reports the warning of the tree the tap was aimed with", async () => {
    const { agent } = agentOn([INNER_SETTINGS], () => OPEN);
    const snap = await agent.snapshot();
    const general = snap.nodes.find((n) => n.label === "General")!;
    const result = await agent.act({ ref: general.ref, settle: true, timeoutMs: 600 });
    expect(result.warnings?.[0]?.reasons).toEqual(["elements_exceed_screen"]);
  });

  test("config change invalidates cached warning even when frame counter is unchanged", async () => {
    let config: AxSpaceConfig | null = { width: 2007, height: 2853, orientation: "landscape_left" };
    let reads = 0;
    const deps: AxAgentDeps = {
      collect: async () => { reads++; return structuredClone(INNER_HOME); },
      contentFrames: async () => 42,
      tap: async () => {},
      screenConfig: () => config,
      now: () => 0,
      sleep: async () => {},
    };
    const agent = new AxAgent(deps);
    const snap = await agent.snapshot();
    expect("warnings" in snap).toBe(false);
    const readsBefore = reads;
    config = { width: 2007, height: 2853, orientation: "landscape_left", hingeDegrees: 180 };
    const result = await agent.act({ ref: snap.nodes[0]!.ref });
    expect(reads).toBe(readsBefore);
    expect(result.warnings?.[0]?.code).toBe("ax_space_mismatch");
  });

  test("no warnings field when the spaces agree or no config is wired", async () => {
    for (const config of [() => CLOSED, () => null]) {
      const { agent } = agentOn([COVER_HOME], config);
      const snap = await agent.snapshot();
      expect("warnings" in snap).toBe(false);
      const result = await agent.act({ ref: snap.nodes[0]!.ref });
      expect("warnings" in result).toBe(false);
    }
    const { agent } = agentOn([INNER_HOME], () => { throw new Error("no config yet"); });
    expect("warnings" in (await agent.snapshot())).toBe(false);
  });
});
