import { describe, expect, test } from "bun:test";
import { EventEmitter } from "events";
import type { IncomingMessage, ServerResponse } from "http";
import { DeviceSession, type DeviceSessionDependencies } from "../device-session";
import { ByteRatePacer } from "../mjpeg-pacer";

// Delivery under a stream bitrate cap (--max-bitrate / the --tunnel default):
// MJPEG pacing, and the deferred AVCC JPEG seed.

type MjpegCallback = (frame: { data: Uint8Array; width: number; height: number }) => Promise<void>;

/** A distinct JPEG-shaped payload of `size` bytes tagged with `id`. */
function jpeg(id: number, size = 1000): Uint8Array {
  const out = new Uint8Array(size).fill(id);
  out.set([0xff, 0xd8], 0);
  out.set([0xff, 0xd9], size - 2);
  return out;
}

class FakeResponse extends EventEmitter {
  writableEnded = false;
  destroyed = false;
  writableNeedDrain = false;
  writableLength = 0;
  readonly frames: number[] = [];
  readonly chunks: Buffer[] = [];
  writeHead(): this { return this; }
  write(chunk: Uint8Array | string, callback?: (error?: Error | null) => void): boolean {
    const buf = Buffer.from(chunk);
    this.chunks.push(buf);
    // The JPEG body is its own write; record which frame (by fill byte) it was.
    if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) this.frames.push(buf[2]!);
    if (callback) process.nextTick(callback);
    return true;
  }
  end(): this { this.writableEnded = true; this.emit("close"); return this; }
  destroy(): this { this.destroyed = true; this.emit("close"); return this; }
}

type AvccCallback = (frame: { data: Uint8Array; width: number; height: number; isDescription: boolean; isKeyframe: boolean }) => Promise<number | void>;

function session(
  maxBitrate: number | null,
  onSubscribe: (cb: MjpegCallback) => void,
  avcc: { onSubscribe?: (cb: AvccCallback) => void; snapshot?: () => void } = {},
): DeviceSession {
  const deps: DeviceSessionDependencies = {
    capture: {
      start: async () => {},
      stop: async () => {},
      subscribeMjpeg: async (cb) => { onSubscribe(cb); return () => {}; },
      subscribeAvcc: async (cb) => { avcc.onSubscribe?.(cb); return () => {}; },
      subscribeSize: async () => () => {},
      snapshotJpeg: async () => { avcc.snapshot?.(); return jpeg(9, 64); },
      setPreferredScreenSize: async () => {},
    },
    hid: {
      touch: async () => {}, multiTouch: async () => {}, touches: async () => {}, button: async () => {}, buttonHid: async () => {},
      key: async () => {}, scroll: async () => {}, digitalCrown: async () => {}, orientation: async () => false,
      memoryWarning: async () => {}, softwareKeyboard: async () => {}, caDebug: async () => false,
      hardwareKeyboard: async () => false, pose: async () => false, hinge: async () => false,
    },
    readDeviceHubInputShadowed: async () => null,
    maxBitrate,
  };
  return new DeviceSession("TEST-UDID", deps);
}

async function open(maxBitrate: number | null, req: Partial<IncomingMessage> = { url: "/stream.mjpeg" }) {
  let callback: MjpegCallback | null = null;
  const s = session(maxBitrate, (cb) => { callback = cb; });
  await s.start();
  const res = new FakeResponse();
  s.handleMjpeg(req as IncomingMessage, res as unknown as ServerResponse);
  const deadline = Date.now() + 1000;
  while (!callback && Date.now() < deadline) await sleep(2);
  const send = (id: number, size?: number) => callback!({ data: jpeg(id, size), width: 10, height: 20 });
  const close = () => { res.destroy(); s.close(); };
  return { res, send, close };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("ByteRatePacer", () => {
  test("unpaced without a cap", () => {
    const pacer = new ByteRatePacer(null);
    pacer.sent(10_000_000, 0);
    expect(pacer.paced).toBe(false);
    expect(pacer.delayMs(0)).toBe(0);
  });

  test("spaces sends by their size at the cap, without burst credit", () => {
    const pacer = new ByteRatePacer(8_000_000); // 1 MB/s → 1 KB per ms
    pacer.sent(100_000, 0);
    expect(pacer.delayMs(0)).toBe(100);
    expect(pacer.delayMs(60)).toBe(40);
    expect(pacer.delayMs(150)).toBe(0);
    // After an idle stretch the budget restarts from now, not from the past.
    pacer.sent(50_000, 10_000);
    expect(pacer.delayMs(10_000)).toBe(50);
  });
});

describe("DeviceSession MJPEG delivery", () => {
  test("keeps the idle floor's identical re-emits (they flush buffering tunnels, <img> and relays)", async () => {
    for (const cap of [null, 1_000_000_000]) {
      const { res, send, close } = await open(cap);
      for (const id of [1, 1, 2]) {
        await send(id);
        await sleep(5);
      }
      expect(res.frames).toEqual([1, 1, 2]);
      close();
    }
  });

  test("sends every changed frame when unpaced", async () => {
    const { res, send, close } = await open(null);
    for (let id = 1; id <= 5; id++) await send(id);
    expect(res.frames).toEqual([1, 2, 3, 4, 5]);
    close();
  });

  test("under a bitrate cap coalesces a burst and delivers the newest frame on the trailing edge", async () => {
    // 1000-byte frames at 80 kbit/s → one frame per 100 ms.
    const { res, send, close } = await open(80_000);
    for (let id = 1; id <= 5; id++) await send(id);
    expect(res.frames).toEqual([1]);
    await sleep(60);
    expect(res.frames).toEqual([1]);
    await sleep(90);
    expect(res.frames).toEqual([1, 5]);
    // Nothing newer: the trailing send doesn't repeat.
    await sleep(150);
    expect(res.frames).toEqual([1, 5]);
    close();
  });

  test("a browser on this machine is not paced; the same viewer through a tunnel is", async () => {
    const loopback = (headers: Record<string, string>) => ({
      url: "/stream.mjpeg",
      socket: { remoteAddress: "127.0.0.1", remotePort: 50000 },
      headers: { host: "127.0.0.1:3200", ...headers },
    }) as unknown as Partial<IncomingMessage>;
    const local = await open(80_000, loopback({}));
    for (let id = 1; id <= 3; id++) await local.send(id);
    expect(local.res.frames).toEqual([1, 2, 3]);
    local.close();
    // cloudflared connects from loopback but forwards the viewer's address.
    const tunneled = await open(80_000, loopback({ host: "x.trycloudflare.com", "x-forwarded-for": "203.0.113.9" }));
    for (let id = 1; id <= 3; id++) await tunneled.send(id);
    expect(tunneled.res.frames).toEqual([1]);
    tunneled.close();
  });

  test("an identical frame is still sent when the viewer never received it", async () => {
    const { res, send, close } = await open(80_000);
    await send(1);
    await send(2); // held back by the pacer
    await send(2); // re-emit of the held frame must not be dropped as a duplicate
    await sleep(150);
    expect(res.frames).toEqual([1, 2]);
    close();
  });
});

describe("DeviceSession AVCC seed", () => {
  // [len:u32][tag][payload]: tag 0x04 is the JPEG seed, 0x02 a keyframe.
  const tags = (res: FakeResponse) => res.chunks.filter((c) => c.length > 4).map((c) => c[4]);
  const keyframe = () => {
    const out = new Uint8Array(9);
    new DataView(out.buffer).setUint32(0, 5);
    out[4] = 0x02;
    return out;
  };

  async function openAvcc(maxBitrate: number | null, req: Partial<IncomingMessage> = {}) {
    let callback: AvccCallback | null = null;
    let snapshots = 0;
    const s = session(maxBitrate, () => {}, { onSubscribe: (cb) => { callback = cb; }, snapshot: () => { snapshots++; } });
    await s.start();
    const res = new FakeResponse();
    s.handleAvcc(req as IncomingMessage, res as unknown as ServerResponse);
    const deadline = Date.now() + 1000;
    while (!callback && Date.now() < deadline) await sleep(2);
    const sendKeyframe = () => callback!({ data: keyframe(), width: 10, height: 20, isDescription: false, isKeyframe: true });
    return { res, sendKeyframe, snapshots: () => snapshots, close: () => { res.destroy(); s.close(); } };
  }

  test("uncapped: the seed paints immediately while H.264 starts", async () => {
    const { res, snapshots, close } = await openAvcc(null);
    await sleep(30);
    expect(snapshots()).toBe(1);
    expect(tags(res)).toEqual([0x04]);
    close();
  });

  test("capped: no seed when H.264 arrives within the grace window", async () => {
    const { res, sendKeyframe, snapshots, close } = await openAvcc(5_000_000);
    await sleep(30);
    await sendKeyframe();
    await sleep(300);
    expect(snapshots()).toBe(0);
    expect(tags(res)).toEqual([0x02]);
    close();
  });

  test("capped: a browser on this machine still gets the immediate seed", async () => {
    const { res, snapshots, close } = await openAvcc(5_000_000, {
      socket: { remoteAddress: "::1", remotePort: 50001 },
      headers: { host: "localhost:3200" },
    } as unknown as Partial<IncomingMessage>);
    await sleep(30);
    expect(snapshots()).toBe(1);
    expect(tags(res)).toEqual([0x04]);
    close();
  });

  test("capped: the seed still covers a slow encoder start", async () => {
    const { res, snapshots, close } = await openAvcc(5_000_000);
    await sleep(500);
    expect(tags(res)).toEqual([]);
    await sleep(600);
    expect(snapshots()).toBe(1);
    expect(tags(res)).toEqual([0x04]);
    close();
  });
});
