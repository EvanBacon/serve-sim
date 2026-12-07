import { afterEach, describe, expect, test } from "bun:test";
import { DeviceSession, type DeviceSessionDependencies } from "../device-session";
import { NativeHid, type NativeHidDeps } from "../native";

// Host-side simulator toggles that ride the HID channel but are not touches:
// CoreAnimation debug options (0x08, `serve-sim ca-debug`), the simulated
// memory warning (0x09, `serve-sim memory-warning`), the software keyboard
// toggle (0x0c) and the hardware keyboard toggle (0x0f). Pins which of them
// wait out the fresh-client guest-HID settle, the exact arguments they hand
// the addon, that a native throw never escapes (HID runs in-process, so it
// would take the server down), and that a hung AX probe or a failed toggle
// can't wedge the hardware keyboard queue.

type Call = [string, ...unknown[]];

function fakeHid(options: { throwing?: Set<string> } = {}) {
  const calls: Call[] = [];
  const at: number[] = [];
  const method = (name: string, result: unknown) => (...args: unknown[]) => {
    if (options.throwing?.has(name)) throw new TypeError(`Could not convert parameter 0 for ${name}`);
    calls.push([name, ...args]);
    at.push(performance.now());
    return Promise.resolve(result);
  };
  class FakeSimHID {
    constructor(_udid: string, _duoHelper: string) {}
    isFoldable = async () => false;
    caDebug = method("caDebug", true);
    memoryWarning = method("memoryWarning", undefined);
    softwareKeyboard = method("softwareKeyboard", undefined);
    hardwareKeyboard = method("hardwareKeyboard", true);
    touch = method("touch", true);
  }
  const deps: NativeHidDeps = {
    SimHID: FakeSimHID as unknown as NativeHidDeps["SimHID"],
    bundledDuoHelper: () => "/nonexistent/serve-sim-duo-hid",
    duoHelper: () => {
      throw new Error("a non-Duo must not resolve the launchable helper");
    },
  };
  const createdAt = performance.now();
  return { hid: new NativeHid("UDID", deps), calls, at, createdAt };
}

async function quietly<T>(fn: () => Promise<T>): Promise<{ value: T; errors: string[] }> {
  const original = console.error;
  const errors: string[] = [];
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  try {
    return { value: await fn(), errors };
  } finally {
    console.error = original;
  }
}

describe("NativeHid host toggles", () => {
  test("ca-debug, memory warning and hardware keyboard run right away; the software keyboard waits for the settle", async () => {
    const { hid, calls, at, createdAt } = fakeHid();
    const soft = hid.softwareKeyboard();
    expect(await hid.caDebug("debug_color_blended", true)).toBe(true);
    await hid.memoryWarning();
    expect(await hid.hardwareKeyboard(false)).toBe(true);
    expect(calls).toEqual([
      ["caDebug", "debug_color_blended", true],
      ["memoryWarning"],
      ["hardwareKeyboard", false],
    ]);
    // None of these use the guest's HID client, so they don't wait ~1.5s.
    expect(at[2]! - createdAt).toBeLessThan(500);

    await soft;
    expect(calls.at(-1)).toEqual(["softwareKeyboard"]);
    // The software keyboard toggle is a guest key event and would be
    // ignored by a fresh HID client.
    expect(at[3]! - createdAt).toBeGreaterThanOrEqual(1_400);
  }, 10_000);

  test("the software keyboard keeps its place behind a touch sent first", async () => {
    const { hid, calls } = fakeHid();
    const sends = [hid.touch("begin", 0.5, 0.5, 100, 200), hid.softwareKeyboard(), hid.touch("end", 0.5, 0.5, 100, 200)];
    await Promise.all(sends);
    expect(calls.map((c) => c[0] === "touch" ? `touch:${c[1]}` : c[0])).toEqual(["touch:begin", "softwareKeyboard", "touch:end"]);
  }, 10_000);

  test("a synchronous native throw reports false / resolves, logs, and later calls still reach the addon", async () => {
    const throwing = new Set(["caDebug", "memoryWarning", "hardwareKeyboard", "softwareKeyboard"]);
    const { hid, calls } = fakeHid({ throwing });
    const { value, errors } = await quietly(async () => [
      await hid.caDebug("debug_slow_animations", true),
      await hid.memoryWarning(),
      await hid.hardwareKeyboard(true),
      await hid.softwareKeyboard(),
    ]);
    expect(value).toEqual([false, undefined, false, undefined]);
    expect(errors.map((e) => e.split(" failed:")[0])).toEqual([
      "[hid] caDebug",
      "[hid] memoryWarning",
      "[hid] hardwareKeyboard",
      "[hid] softwareKeyboard",
    ]);
    expect(calls).toEqual([]);

    throwing.clear();
    expect(await hid.caDebug("debug_slow_animations", false)).toBe(true);
    expect(await hid.hardwareKeyboard(true)).toBe(true);
    expect(calls).toEqual([["caDebug", "debug_slow_animations", false], ["hardwareKeyboard", true]]);
  }, 10_000);
});

type Hid = DeviceSessionDependencies["hid"];

const sessions: DeviceSession[] = [];
afterEach(() => {
  for (const s of sessions.splice(0)) s.close();
});

function session(
  overrides: Partial<Hid> = {},
  extra: Partial<Pick<DeviceSessionDependencies, "softwareKeyboardVisible" | "hardwareKeyboardState">> = {},
) {
  const calls: unknown[][] = [];
  const record = (name: string, result: unknown) => async (...args: unknown[]) => { calls.push([name, ...args]); return result; };
  const hid = {
    touch: record("touch", true),
    multiTouch: record("multiTouch", true),
    button: record("button", true),
    buttonHid: record("buttonHid", true),
    key: record("key", true),
    scroll: record("scroll", true),
    digitalCrown: record("digitalCrown", true),
    orientation: record("orientation", true),
    memoryWarning: record("memoryWarning", undefined),
    softwareKeyboard: record("softwareKeyboard", undefined),
    caDebug: record("caDebug", true),
    hardwareKeyboard: record("hardwareKeyboard", true),
    pose: async () => false,
    hinge: async () => false,
    ...overrides,
  } as Hid;
  const s = new DeviceSession("TOGGLE-UDID", {
    capture: {
      start: async () => {},
      stop: async () => {},
      subscribeMjpeg: async () => () => {},
      subscribeAvcc: async () => () => {},
      subscribeSize: async () => () => {},
      snapshotJpeg: async () => null,
      setPreferredScreenSize: async () => {},
    },
    hid,
    createDuoRenderer: () => ({ render: async () => { throw new Error("no renderer"); }, close: () => {} }),
    rollingBuffer: null,
    readDeviceHubInputShadowed: async () => false,
    hardwareKeyboardState: { read: () => null, write: () => {} },
    softwareKeyboardVisible: async () => null,
    ...extra,
  });
  sessions.push(s);
  let receive!: (data: Buffer) => void;
  s.attachHidSocket({
    send() {},
    close() {},
    on(event: string, cb: (data: Buffer) => void) { if (event === "message") receive = cb; },
  } as never);
  const send = (tag: number, payload?: unknown) =>
    receive(Buffer.concat([Buffer.from([tag]), payload === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(payload))]));
  return { send, calls };
}

async function waitFor(predicate: () => boolean, ms = 1_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("HID wire host toggles reach the injector", () => {
  test("0x08 forwards the CA debug option and state; 0x09 and 0x0c take no payload", async () => {
    const { send, calls } = session();
    send(0x08, { option: "debug_color_misaligned", enabled: true });
    send(0x08, { option: "debug_slow_animations", enabled: false });
    send(0x09);
    send(0x0c);
    await waitFor(() => calls.length === 4);
    expect(calls).toEqual([
      ["caDebug", "debug_color_misaligned", true],
      ["caDebug", "debug_slow_animations", false],
      ["memoryWarning"],
      ["softwareKeyboard"],
    ]);
  });

  test("0x08 with an unparseable payload never reaches the injector", async () => {
    const { send, calls } = session();
    const original = console.error;
    console.error = () => {};
    try {
      send(0x08);
      send(0x09);
      await waitFor(() => calls.length === 1);
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      console.error = original;
    }
    expect(calls).toEqual([["memoryWarning"]]);
  });
});

describe("hardware keyboard toggle (0x0f) edge paths", () => {
  test("an AX probe that never settles falls back after its 2s bound instead of hanging the toggle", async () => {
    const writes: boolean[] = [];
    let probes = 0;
    const { send, calls } = session({}, {
      softwareKeyboardVisible: () => { probes++; return new Promise(() => {}); },
      hardwareKeyboardState: { read: () => (writes.length ? writes.at(-1)! : null), write: (_u, v) => { writes.push(v); } },
    });
    const started = Date.now();
    send(0x0f, {});
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(calls).toEqual([]);
    await waitFor(() => calls.length === 1, 3_000);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_900);
    // Nothing typed yet: assume the keyboard is not connected, so connect.
    expect(calls).toEqual([["hardwareKeyboard", true]]);
    expect(writes).toEqual([true]);

    // The next toggle flips the saved value without probing AX again.
    send(0x0f, {});
    await waitFor(() => calls.length === 2);
    expect(calls[1]).toEqual(["hardwareKeyboard", false]);
    expect(probes).toBe(1);
  }, 10_000);

  test("a toggle whose native call rejects does not wedge later toggles", async () => {
    let reject = true;
    const attempts: boolean[] = [];
    const writes: boolean[] = [];
    const { send } = session({
      hardwareKeyboard: async (enabled: boolean) => {
        attempts.push(enabled);
        if (reject) throw new Error("injector gone");
        return true;
      },
    }, {
      softwareKeyboardVisible: async () => false,
      hardwareKeyboardState: { read: () => (writes.length ? writes.at(-1)! : null), write: (_u, v) => { writes.push(v); } },
    });
    const original = console.error;
    console.error = () => {};
    try {
      send(0x0f, {});
      await waitFor(() => attempts.length === 1);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(writes).toEqual([]);
      reject = false;
      send(0x0f, {});
      await waitFor(() => attempts.length === 2);
      await waitFor(() => writes.length === 1);
    } finally {
      console.error = original;
    }
    expect(attempts).toEqual([false, false]);
    expect(writes).toEqual([false]);
  });
});
