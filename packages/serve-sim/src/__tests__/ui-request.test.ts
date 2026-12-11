import { describe, expect, test } from "bun:test";
import { createUiRequestHandler, type HardwareKeyboardSession } from "../ui-request";

const UDID = "ABCD-1234";

function harness({ session, status = { appearance: "dark" } }: {
  session?: HardwareKeyboardSession;
  status?: Record<string, string>;
} = {}) {
  const lookups: string[] = [];
  const sets: Array<[string, string, string]> = [];
  const recorded: Array<[string, string, string]> = [];
  const handle = createUiRequestHandler({
    getUiStatus: async () => ({ ...status }),
    setUiOption: async (udid, option, value) => { sets.push([udid, option, value]); },
    keyboardSession: (udid) => { lookups.push(udid); return session; },
    recordUiSetting: (udid, option, value) => { recorded.push([udid, option, value]); },
  });
  return { handle, lookups, sets, recorded };
}

function fakeSession({ enabled = true, accept = true } = {}) {
  const calls: boolean[] = [];
  const session: HardwareKeyboardSession = {
    hardwareKeyboardEstimate: async () => enabled,
    setHardwareKeyboard: async (next) => { calls.push(next); return accept; },
  };
  return { session, calls };
}

describe("ui request: hardware keyboard", () => {
  test("the status merges the session's hardware keyboard state", async () => {
    expect(await harness({ session: fakeSession({ enabled: true }).session }).handle({ device: UDID }))
      .toEqual({ status: { appearance: "dark", "hardware-keyboard": "on" } });
    expect(await harness({ session: fakeSession({ enabled: false }).session }).handle({ device: UDID }))
      .toEqual({ status: { appearance: "dark", "hardware-keyboard": "off" } });
  });

  test("the status leaves the key out when the device has no live session", async () => {
    const h = harness();
    expect(await h.handle({ device: UDID })).toEqual({ status: { appearance: "dark" } });
    expect(h.lookups).toEqual([UDID]);
  });

  test("the status leaves the key out when the session read fails", async () => {
    const session: HardwareKeyboardSession = {
      hardwareKeyboardEstimate: async () => { throw new Error("boom"); },
      setHardwareKeyboard: async () => true,
    };
    expect(await harness({ session }).handle({ device: UDID })).toEqual({ status: { appearance: "dark" } });
  });

  test("an explicit set calls the session and replies ok", async () => {
    const { session, calls } = fakeSession();
    const h = harness({ session });
    expect(await h.handle({ device: UDID, option: "hardware-keyboard", value: "off" })).toEqual({ ok: true });
    expect(await h.handle({ device: UDID, option: "hardware-keyboard", value: "1" })).toEqual({ ok: true });
    expect(calls).toEqual([false, true]);
    expect(h.sets).toEqual([]);
  });

  test("an invalid value throws without touching the session", async () => {
    const { session, calls } = fakeSession();
    const h = harness({ session });
    await expect(h.handle({ device: UDID, option: "hardware-keyboard", value: "maybe" }))
      .rejects.toThrow("invalid value for hardware-keyboard: maybe");
    await expect(h.handle({ device: UDID, option: "hardware-keyboard" }))
      .rejects.toThrow("invalid value for hardware-keyboard");
    expect(calls).toEqual([]);
  });

  test("a missing session or a failed native call reports the failure", async () => {
    await expect(harness().handle({ device: UDID, option: "hardware-keyboard", value: "on" }))
      .rejects.toThrow("Failed to connect the hardware keyboard");
    await expect(harness({ session: fakeSession({ accept: false }).session })
      .handle({ device: UDID, option: "hardware-keyboard", value: "off" }))
      .rejects.toThrow("Failed to disconnect the hardware keyboard");
  });
});

describe("ui request: catalogue options", () => {
  test("rejects a missing or malformed udid", async () => {
    const h = harness();
    await expect(h.handle({})).rejects.toThrow("missing or invalid device udid");
    await expect(h.handle({ device: "../x" })).rejects.toThrow("missing or invalid device udid");
    expect(h.lookups).toEqual([]);
  });

  test("sets a catalogue option and records it", async () => {
    const h = harness();
    expect(await h.handle({ device: UDID, option: "appearance", value: "Dark" })).toEqual({ ok: true });
    expect(h.sets).toEqual([[UDID, "appearance", "dark"]]);
    expect(h.recorded).toEqual([[UDID, "appearance", "dark"]]);
    expect(h.lookups).toEqual([]);
  });

  test("rejects unknown options and invalid values", async () => {
    const h = harness();
    await expect(h.handle({ device: UDID, option: "nope", value: "on" })).rejects.toThrow("unknown option: nope");
    await expect(h.handle({ device: UDID, option: "appearance", value: "purple" }))
      .rejects.toThrow("invalid value for appearance: purple");
    expect(h.sets).toEqual([]);
  });

  test("a failing event-log record doesn't fail the set", async () => {
    const handle = createUiRequestHandler({
      getUiStatus: async () => ({}),
      setUiOption: async () => {},
      keyboardSession: () => undefined,
      recordUiSetting: () => { throw new Error("log full"); },
    });
    expect(await handle({ device: UDID, option: "appearance", value: "light" })).toEqual({ ok: true });
  });
});
