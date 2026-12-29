import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "events";
import WebSocket from "ws";
import {
  DeviceSession,
  splitAvccEnvelopes,
  type AvccMessageSocket,
  type DeviceSessionDependencies,
} from "../device-session";
import { acceptAvccWebSocket } from "../middleware";
import { servePreview, type PreviewServer } from "../runtime";
import { HEARTBEAT_MS } from "../viewer-ack-window";

// `/stream.avcc` over a WebSocket: Cloudflare quick tunnels buffer a long GET
// response for ~30 s (cloudflared#1449) but pass WebSocket messages through,
// so the viewer prefers this path. Auth/origin rejection for the route is
// covered alongside `/ws` in remote-access.test.ts.

type AvccCallback = (frame: { data: Uint8Array; width: number; height: number; isDescription: boolean; isKeyframe: boolean }) => Promise<number | void>;

const envelope = (tag: number, ...payload: number[]) => {
  const out = Buffer.alloc(5 + payload.length);
  out.writeUInt32BE(payload.length + 1, 0);
  out[4] = tag;
  out.set(payload, 5);
  return out;
};

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function dependencies(capture: Partial<DeviceSessionDependencies["capture"]> = {}): DeviceSessionDependencies {
  return {
    capture: {
      start: async () => {},
      stop: async () => {},
      subscribeMjpeg: async () => () => {},
      subscribeAvcc: async () => () => {},
      subscribeSize: async () => () => {},
      snapshotJpeg: async () => null,
      setPreferredScreenSize: async () => {},
      ...capture,
    },
    hid: {
      touch: async () => {},
      multiTouch: async () => {},
      touches: async () => {},
      button: async () => {},
      buttonHid: async () => {},
      key: async () => {},
      scroll: async () => {},
      digitalCrown: async () => {},
      orientation: async () => false,
      memoryWarning: async () => {},
      softwareKeyboard: async () => {},
      caDebug: async () => false,
      hardwareKeyboard: async () => false,
      pose: async () => false,
      hinge: async () => false,
    },
    readDeviceHubInputShadowed: async () => null,
  };
}

async function waitFor(predicate: () => boolean, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A real server whose upgrades go through the middleware's WS framing. */
async function serveSession(session: DeviceSession): Promise<string> {
  const middleware = Object.assign(
    async (_req: unknown, _res: unknown, next: () => Promise<void>) => next(),
    { handleUpgrade: (req: Parameters<typeof acceptAvccWebSocket>[0], socket: Parameters<typeof acceptAvccWebSocket>[1], head: Buffer) => acceptAvccWebSocket(req, socket, head, session) },
  );
  const server: PreviewServer = await servePreview({ port: 0, host: "127.0.0.1", middleware });
  cleanups.push(() => server.stop(true));
  return `ws://127.0.0.1:${server.port}/helper/TEST-UDID/stream.avcc`;
}

function connect(url: string): Promise<{ ws: WebSocket; messages: Buffer[] }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages: Buffer[] = [];
    ws.on("message", (data, isBinary) => { if (isBinary) messages.push(Buffer.from(data as Buffer)); });
    ws.on("open", () => resolve({ ws, messages }));
    ws.on("error", reject);
    cleanups.push(() => ws.terminate());
  });
}

describe("splitAvccEnvelopes", () => {
  test("splits concatenated envelopes into views and keeps a trailing partial", () => {
    const a = envelope(0x01, 1, 2, 3);
    const b = envelope(0x02, 9);
    const parts = splitAvccEnvelopes(Buffer.concat([a, b, Buffer.from([0, 0])]));
    expect(parts.map((p) => Buffer.from(p))).toEqual([a, b, Buffer.from([0, 0])]);
    expect(splitAvccEnvelopes(new Uint8Array(0))).toEqual([]);
  });
});

describe("/stream.avcc WebSocket", () => {
  test("sends the seed, then one envelope per binary message in order", async () => {
    let onFrame!: AvccCallback;
    const seed = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    let releaseSeed!: () => void;
    const seedGate = new Promise<void>((resolve) => { releaseSeed = resolve; });
    const session = new DeviceSession("TEST-UDID", dependencies({
      snapshotJpeg: async () => { await seedGate; return seed; },
      subscribeAvcc: async (callback) => { onFrame = callback; return () => {}; },
    }));
    cleanups.push(() => session.close());
    await session.start();
    const { messages } = await connect(await serveSession(session));
    await waitFor(() => onFrame != null);
    releaseSeed();
    await waitFor(() => messages.length === 1);
    expect(messages[0]![4]).toBe(0x04);
    expect(messages[0]!.subarray(5).equals(Buffer.from(seed))).toBe(true);

    // A late-join keyframe callback carries the description and IDR together.
    const description = envelope(0x01, 0x01, 0x64, 0x00, 0x1f);
    const keyframe = envelope(0x02, ...new Array(300).fill(7)); // 16-bit length header
    const delta = envelope(0x03, 5, 6);
    await onFrame({ data: Buffer.concat([description, keyframe]), width: 10, height: 20, isDescription: true, isKeyframe: true });
    await onFrame({ data: delta, width: 10, height: 20, isDescription: false, isKeyframe: false });
    await waitFor(() => messages.length === 4);
    expect(messages.slice(1)).toEqual([description, keyframe, delta]);
  });

  test("a viewer closing the socket unsubscribes it", async () => {
    let unsubscribed = 0;
    let subscribed = 0;
    const session = new DeviceSession("TEST-UDID", dependencies({
      subscribeAvcc: async () => { subscribed++; return () => { unsubscribed++; }; },
    }));
    cleanups.push(() => session.close());
    await session.start();
    const { ws } = await connect(await serveSession(session));
    await waitFor(() => subscribed === 1);
    expect(unsubscribed).toBe(0);
    ws.close();
    await waitFor(() => unsubscribed === 1);
  });

  test("answers a ping with a pong", async () => {
    const session = new DeviceSession("TEST-UDID", dependencies());
    cleanups.push(() => session.close());
    await session.start();
    const { ws } = await connect(await serveSession(session));
    const pong = new Promise<Buffer>((resolve) => ws.once("pong", (data) => resolve(Buffer.from(data))));
    ws.ping(Buffer.from("hi"));
    expect((await pong).toString()).toBe("hi");
  });

  test("closing the session closes its stream sockets", async () => {
    const session = new DeviceSession("TEST-UDID", dependencies());
    await session.start();
    const { ws } = await connect(await serveSession(session));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()));
    session.close();
    await closed;
  });
});

/** Writes are queued by reference until `flush()`, like a socket whose kernel buffer is full. */
class SlowAvccSocket extends EventEmitter implements AvccMessageSocket {
  writableEnded = false;
  destroyed = false;
  writableNeedDrain = false;
  readonly stream = this;
  private queued: Array<{ payload: Uint8Array; flushed?: () => void }> = [];
  readonly wire: Buffer[] = [];

  sendBinary(payload: Uint8Array, flushed?: () => void): void {
    this.queued.push({ payload, flushed });
  }

  onMessage(): void {}

  flush(): void {
    for (const { payload, flushed } of this.queued.splice(0)) {
      this.wire.push(Buffer.from(payload));
      flushed?.();
    }
  }

  close(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.queued = [];
    this.emit("close");
  }
}

describe("/stream.avcc WebSocket backpressure", () => {
  test("holds the native frame callback until the socket write callback fires", async () => {
    let onFrame!: AvccCallback;
    const session = new DeviceSession("TEST-UDID", dependencies({
      subscribeAvcc: async (callback) => { onFrame = callback; return () => {}; },
    }));
    cleanups.push(() => session.close());
    await session.start();
    const socket = new SlowAvccSocket();
    session.attachAvccSocket(socket);
    await waitFor(() => onFrame != null);

    // The addon reuses one buffer: it must not be overwritten before flush.
    const nativeBuffer = new Uint8Array(envelope(0x02, 1, 1, 1));
    let settled = false;
    const delivery = onFrame({ data: nativeBuffer, width: 10, height: 20, isDescription: false, isKeyframe: true })
      .then(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);
    socket.flush();
    await delivery;
    expect(settled).toBe(true);
    expect(socket.wire).toEqual([envelope(0x02, 1, 1, 1)]);
  });

  test("a socket closing mid-write releases the native frame callback and unsubscribes", async () => {
    let onFrame!: AvccCallback;
    let unsubscribed = false;
    const session = new DeviceSession("TEST-UDID", dependencies({
      subscribeAvcc: async (callback) => { onFrame = callback; return () => { unsubscribed = true; }; },
    }));
    cleanups.push(() => session.close());
    await session.start();
    const socket = new SlowAvccSocket();
    session.attachAvccSocket(socket);
    await waitFor(() => onFrame != null);

    let settled = false;
    const delivery = onFrame({ data: envelope(0x03, 1), width: 10, height: 20, isDescription: false, isKeyframe: false })
      .then(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);
    socket.close(); // never flushed: the write callback never fires
    await delivery;
    expect(settled).toBe(true);
    await waitFor(() => unsubscribed);
  });
});

describe("/stream.avcc viewer acknowledgements", () => {
  test("a viewer that stops acknowledging holds the native callback, and an ack releases it", async () => {
    let onFrame!: AvccCallback;
    const session = new DeviceSession("TEST-UDID", dependencies({
      subscribeAvcc: async (callback) => { onFrame = callback; return () => {}; },
    }));
    const { ws } = await connect(await serveSession(session));
    await waitFor(() => onFrame !== undefined);
    const ack = (count: number) => {
      const message = Buffer.alloc(5);
      message[0] = 0x01;
      message.writeUInt32BE(count, 1);
      ws.send(message);
    };
    const frame = (data: Uint8Array) => onFrame({ data, width: 1, height: 1, isDescription: false, isKeyframe: false });
    ack(0);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await frame(envelope(0x02, 1));
    await new Promise((resolve) => setTimeout(resolve, 300));
    let done = false;
    const held = frame(envelope(0x03, 2)).then((scale) => { done = true; return scale; });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(done).toBe(false);
    const acked = performance.now();
    ack(2); // both frames; this fixture has no seed
    expect(await held).toBeLessThanOrEqual(1);
    // Released by the ack, not by the heartbeat about 900 ms from now.
    expect(performance.now() - acked).toBeLessThan(HEARTBEAT_MS / 2);
  });
});

describe("/stream.avcc WebSocket adapter", () => {
  test("a write to an unwritable socket still reports the frame as flushed", () => {
    const socket = Object.assign(new EventEmitter(), {
      destroyed: false,
      writable: true,
      writes: 0,
      write() { this.writes++; return true; },
      resume() {},
      cork() {},
      uncork() {},
      end() {},
      destroy() {},
    });
    let viewer: AvccMessageSocket | undefined;
    acceptAvccWebSocket(
      { headers: { "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } } as never,
      socket as never,
      Buffer.alloc(0),
      { attachAvccSocket: (ws) => { viewer = ws; } },
    );
    expect(viewer).toBeDefined();
    const writesAfterHandshake = socket.writes;
    socket.writable = false; // ended but not yet destroyed: no close event yet
    let flushed = 0;
    viewer!.sendBinary(new Uint8Array([1, 2, 3]), () => { flushed++; });
    expect(flushed).toBe(1);
    expect(socket.writes).toBe(writesAfterHandshake);
  });
});
