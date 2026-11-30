import { describe, expect, test } from "bun:test";
import { DeviceSession, type DeviceSessionDependencies } from "../device-session";
import { NativeHid, type NativeHidDeps } from "../native";

// The first `serve-sim tap` after a fresh start (backlog 2026-11-10: "sometimes
// lands as a long-press"; the native cause, a dropped touch-up on a stalled
// state read, is pinned in HIDDeliveryGateTests). Pins
// the shape the CLI actually sends, through the session and a real NativeHid
// over a fake addon: an acked begin, then an acked end 40ms later, both
// arriving while the first Device Hub probe and the guest-HID settle are
// pending. native-hid-transport covers NativeHid alone; hid-input-ack covers
// the session with a fake injector.

const ACK_TAG = 0x84;

function firstTapRig(probeMs: number) {
  const native: Array<{ type: unknown; at: number }> = [];
  class FakeSimHID {
    constructor(_udid: string, _duoHelper: string) {}
    isFoldable = async () => false;
    touch = async (type: unknown) => {
      native.push({ type, at: performance.now() });
      return true;
    };
  }
  const deps: NativeHidDeps = {
    SimHID: FakeSimHID as unknown as NativeHidDeps["SimHID"],
    bundledDuoHelper: () => "/nonexistent/serve-sim-duo-hid",
    duoHelper: () => { throw new Error("a non-Duo must not resolve the launchable helper"); },
  };
  const createdAt = performance.now();
  const hid = new NativeHid("FIRST-TAP-UDID", deps);
  const session = new DeviceSession("FIRST-TAP-UDID", {
    capture: {
      start: async () => {},
      stop: async () => {},
      subscribeMjpeg: async () => () => {},
      subscribeAvcc: async () => () => {},
      subscribeSize: async () => () => {},
      snapshotJpeg: async () => null,
      setPreferredScreenSize: async () => {},
    },
    hid: hid as unknown as DeviceSessionDependencies["hid"],
    readDeviceHubInputShadowed: () => new Promise((resolve) => setTimeout(() => resolve(false), probeMs)),
  });
  const acks: Array<Record<string, unknown>> = [];
  let receive!: (data: Buffer) => void;
  session.attachHidSocket({
    send(frame: Buffer) {
      if (frame[0] === ACK_TAG) acks.push(JSON.parse(frame.subarray(1).toString()));
    },
    close() {},
    on(event: string, cb: (data: Buffer) => void) { if (event === "message") receive = cb; },
  } as never);
  const send = (payload: object) => receive(Buffer.concat([Buffer.from([0x03]), Buffer.from(JSON.stringify(payload))]));
  /** The frames `serve-sim tap` sends: begin, then end after 40ms (index.ts `tap`). */
  const cliTap = async (x: number, y: number, ack: number) => {
    send({ type: "begin", x, y, ack });
    await new Promise((resolve) => setTimeout(resolve, 40));
    send({ type: "end", x, y, ack: ack + 1 });
  };
  const until = async (done: () => boolean, ms = 5_000) => {
    const deadline = performance.now() + ms;
    while (!done() && performance.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  };
  return { native, acks, createdAt, cliTap, until };
}

describe("first CLI tap after a fresh start", () => {
  test("begin then end are both held for the guest-HID settle, sent in order, and acked", async () => {
    const rig = firstTapRig(30);
    await rig.cliTap(0.85, 0.48, 1);
    await rig.until(() => rig.acks.length === 2);
    expect(rig.native.map((n) => n.type)).toEqual(["begin", "end"]);
    expect(rig.native[0]!.at - rig.createdAt).toBeGreaterThanOrEqual(1_400);
    expect(rig.native[1]!.at).toBeGreaterThanOrEqual(rig.native[0]!.at);
    expect(rig.acks).toEqual([{ ack: 1, ok: true }, { ack: 2, ok: true }]);
  }, 10_000);

  test("a first Device Hub probe slower than the settle still sends begin before end", async () => {
    const rig = firstTapRig(1_800);
    await rig.cliTap(0.5, 0.5, 1);
    await rig.until(() => rig.acks.length === 2);
    expect(rig.native.map((n) => n.type)).toEqual(["begin", "end"]);
    expect(rig.native[0]!.at - rig.createdAt).toBeGreaterThanOrEqual(1_700);
    expect(rig.acks).toEqual([{ ack: 1, ok: true }, { ack: 2, ok: true }]);
  }, 10_000);

  test("a second tap after the settle is not held, and nothing extra reaches the injector", async () => {
    const rig = firstTapRig(10);
    await rig.cliTap(0.85, 0.48, 1);
    await rig.until(() => rig.acks.length === 2);
    const queuedAt = performance.now();
    await rig.cliTap(0.85, 0.48, 3);
    await rig.until(() => rig.acks.length === 4);
    expect(rig.native.map((n) => n.type)).toEqual(["begin", "end", "begin", "end"]);
    expect(rig.native[2]!.at - queuedAt).toBeLessThan(300);
    expect(rig.acks.map((a) => a.ok)).toEqual([true, true, true, true]);
  }, 10_000);
});

