import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "events";
import { createServer, type Server } from "http";
import { homedir } from "os";
import type { IncomingMessage, ServerResponse } from "http";
import type { AddressInfo } from "net";
import {
  DeviceSession,
  type DeviceSessionDependencies,
} from "../device-session";
import { duoHidHelperPath } from "../native";
import { clearEventLogForTests, readEventLog } from "../event-log";

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  })));
});

describe("DeviceSession capture lifecycle", () => {
  test("a capture start rejection returns 503 instead of becoming unhandled", async () => {
    const session = new DeviceSession("TEST-UDID", dependencies({
      start: async () => { throw new Error("Device not booted (state: Shutting Down)"); },
    }));
    const baseUrl = await serve(session);

    const response = await fetch(`${baseUrl}/stream.mjpeg`);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: "capture_unavailable",
      message: "Device not booted (state: Shutting Down)",
    });
    expect((await fetch(`${baseUrl}/health`)).status).toBe(200);
  });

  for (const [kind, thrown] of [
    ["Error", () => new Error(`dlopen ${homedir()}/Library/x.dylib: not found`)],
    ["non-Error", () => `dlopen ${homedir()}/Library/x.dylib: not found`],
  ] as const) {
    test(`redacts the home from a ${kind} stream error in last_error and the 503 body`, async () => {
      const session = new DeviceSession("TEST-UDID", dependencies({
        start: async () => { throw thrown(); },
      }));
      const baseUrl = await serve(session);

      const response = await fetch(`${baseUrl}/stream.mjpeg`);
      expect(response.status).toBe(503);
      const body = await response.text();
      expect(body).not.toContain(homedir());
      expect(JSON.parse(body)).toEqual({
        error: "capture_unavailable",
        message: "dlopen ~/Library/x.dylib: not found",
      });
      const streams = (await session.diagnostics()).streams as Record<string, { last_error?: { message: string } }>;
      expect(streams.mjpeg!.last_error!.message).toBe("dlopen ~/Library/x.dylib: not found");
      expect(JSON.stringify(streams)).not.toContain(homedir());
    });
  }

  test("closing while capture starts cannot resurrect or crash the session", async () => {
    let rejectStart!: (error: Error) => void;
    let notifyStartCalled!: () => void;
    let stopCalls = 0;
    const pendingStart = new Promise<void>((_resolve, reject) => { rejectStart = reject; });
    const startCalled = new Promise<void>((resolve) => { notifyStartCalled = resolve; });
    const session = new DeviceSession("TEST-UDID", dependencies({
      start: () => {
        notifyStartCalled();
        return pendingStart;
      },
      stop: async () => { stopCalls++; },
    }));
    const baseUrl = await serve(session);

    const streamResponse = fetch(`${baseUrl}/stream.mjpeg`);
    await startCalled;
    session.close();
    rejectStart(new Error("Device not booted (state: Shutting Down)"));

    expect((await streamResponse).status).toBe(503);
    expect(stopCalls).toBe(1);
    expect((await fetch(`${baseUrl}/health`)).status).toBe(200);
  });

  test("a static simulator replays its last JPEG to keep MJPEG clients live", async () => {
    let snapshots = 0;
    const session = new DeviceSession("TEST-UDID", dependencies({
      // Subscribing forces one native frame; after that a static screen
      // produces none, so the client must be kept live by replaying it.
      subscribeMjpeg: async (callback) => {
        void callback({ data: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), width: 10, height: 20 });
        return () => {};
      },
      snapshotJpeg: async () => { snapshots++; return null; },
    }));
    await session.start();

    const baseUrl = await serve(session);
    const controller = new AbortController();
    const response = await fetch(`${baseUrl}/stream.mjpeg?raw=1`, { signal: controller.signal });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder("latin1");
    let wire = "";
    const deadline = Date.now() + 5_000;
    while ((wire.match(/Content-Length:/g)?.length ?? 0) < 2 && Date.now() < deadline) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_250)),
      ]);
      if (!chunk || chunk.done) break;
      wire += decoder.decode(chunk.value, { stream: true });
    }
    controller.abort();
    await reader.cancel().catch(() => {});
    session.close();

    expect(wire.match(/Content-Length:/g)?.length).toBeGreaterThanOrEqual(2);
    // A non-foldable MJPEG viewer starts from the forced native frame; it
    // never waits on a separate snapshot encode.
    expect(snapshots).toBe(0);
  });

  test("holds a native JPEG buffer until HTTP backpressure drains", async () => {
    const callbacks: Array<(frame: { data: Uint8Array; width: number; height: number }) => Promise<void>> = [];
    const session = new DeviceSession("TEST-UDID", dependencies({
      subscribeMjpeg: async (callback) => {
        callbacks.push(callback);
        return () => {};
      },
    }));
    await session.start();

    const response = new FakeServerResponse();
    session.handleMjpeg(
      { url: "/stream.mjpeg" } as IncomingMessage,
      response as unknown as ServerResponse,
    );
    await waitFor(() => callbacks.length === 1);

    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    response.onWrite = (chunk) => {
      if (!chunk.equals(jpeg)) return;
      response.writableNeedDrain = true;
      return false;
    };
    let callbackSettled = false;
    const delivery = callbacks[0]!({
      data: jpeg,
      width: 10,
      height: 20,
    }).then(() => { callbackSettled = true; });
    await Promise.resolve();
    expect(callbackSettled).toBe(false);

    response.writableNeedDrain = false;
    response.emit("drain");
    await delivery;
    expect(callbackSettled).toBe(true);
    expect(Buffer.concat(response.chunks).includes(Buffer.from([0xff, 0xd8, 0xff, 0xd9]))).toBe(true);

    response.writableEnded = true;
    response.emit("close");
    session.close();
  });

  test("diagnostics report each MJPEG viewer's drain wait and last write age", async () => {
    const callbacks: Array<(frame: { data: Uint8Array; width: number; height: number }) => Promise<void>> = [];
    const session = new DeviceSession("TEST-UDID", dependencies({
      subscribeMjpeg: async (callback) => {
        callbacks.push(callback);
        return () => {};
      },
    }));
    await session.start();
    const viewers = async () => (await session.diagnostics()).mjpeg_viewers as Array<Record<string, number | null>>;

    const response = new FakeServerResponse();
    session.handleMjpeg({ url: "/stream.mjpeg" } as IncomingMessage, response as unknown as ServerResponse);
    await waitFor(() => callbacks.length === 1);
    expect(await viewers()).toEqual([
      { open_ms: expect.any(Number), waiting_for_drain_ms: null, last_write_age_ms: null, writable_length: 0 },
    ]);

    // The socket stops draining: the viewer reports how long it has waited.
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    response.onWrite = (chunk) => {
      if (!chunk.equals(jpeg)) return;
      response.writableNeedDrain = true;
      response.writableLength = 4096;
      return false;
    };
    const delivery = callbacks[0]!({ data: jpeg, width: 10, height: 20 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const stuck = (await viewers())[0]!;
    expect(stuck.waiting_for_drain_ms).toBeGreaterThanOrEqual(20);
    expect(stuck.last_write_age_ms).toBeGreaterThanOrEqual(20);
    expect(stuck.writable_length).toBe(4096);

    response.writableNeedDrain = false;
    response.writableLength = 0;
    response.emit("drain");
    await delivery;
    const drained = (await viewers())[0]!;
    expect(drained.waiting_for_drain_ms).toBeNull();
    expect(drained.last_write_age_ms).toBeGreaterThanOrEqual(stuck.last_write_age_ms!);

    response.writableEnded = true;
    response.emit("close");
    expect(await viewers()).toEqual([]);
    session.close();
  });

  test("holds a native AVCC buffer until its queued write drains", async () => {
    const callbacks: Array<(frame: {
      data: Uint8Array;
      width: number;
      height: number;
      isDescription: boolean;
      isKeyframe: boolean;
    }) => Promise<number | void>> = [];
    const session = new DeviceSession("TEST-UDID", dependencies({
      subscribeAvcc: async (callback) => {
        callbacks.push(callback);
        return () => {};
      },
    }));
    await session.start();

    const response = new FakeServerResponse();
    const payload = Buffer.from([0, 0, 0, 1, 0x65]);
    response.onWrite = (chunk) => {
      if (!chunk.equals(payload)) return;
      response.writableNeedDrain = true;
      return false;
    };
    session.handleAvcc(
      {} as IncomingMessage,
      response as unknown as ServerResponse,
    );
    await waitFor(() => callbacks.length === 1);

    let callbackSettled = false;
    const delivery = callbacks[0]!({
      data: payload,
      width: 10,
      height: 20,
      isDescription: false,
      isKeyframe: true,
    }).then(() => { callbackSettled = true; });
    await Promise.resolve();
    expect(callbackSettled).toBe(false);

    response.writableNeedDrain = false;
    response.emit("drain");
    await delivery;
    expect(callbackSettled).toBe(true);

    response.destroy();
    session.close();
  });

  for (const endpoint of ["mjpeg", "avcc"] as const) {
    test(`a slow ${endpoint} viewer receives intact frames although the native buffer is reused`, async () => {
      // The addon reuses one buffer per subscription and overwrites it for
      // the next frame as soon as the callback resolves.
      const nativeBuffer = new Uint8Array(64);
      let onFrame!: (frame: { data: Uint8Array; width: number; height: number; isDescription: boolean; isKeyframe: boolean }) => Promise<number | void>;
      const session = new DeviceSession("TEST-UDID", dependencies({
        subscribeMjpeg: async (callback) => { onFrame = callback as typeof onFrame; return () => {}; },
        subscribeAvcc: async (callback) => { onFrame = callback; return () => {}; },
      }));
      await session.start();

      const response = new SlowSocketServerResponse();
      if (endpoint === "mjpeg") session.handleMjpeg({ url: "/stream.mjpeg" } as IncomingMessage, response as unknown as ServerResponse);
      else session.handleAvcc({} as IncomingMessage, response as unknown as ServerResponse);
      await waitFor(() => onFrame != null);

      let produced = false;
      const producer = (async () => {
        for (let frame = 1; frame <= 3; frame++) {
          nativeBuffer.fill(frame);
          await onFrame({ data: nativeBuffer, width: 10, height: 20, isDescription: false, isKeyframe: true });
        }
        produced = true;
      })();
      // The socket drains only on later event-loop turns.
      const deadline = Date.now() + 1_000;
      while (!produced && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 2));
        response.flush();
      }
      await producer;
      response.flush();

      const wire = Buffer.concat(response.wire);
      for (let frame = 1; frame <= 3; frame++) {
        expect(wire.includes(Buffer.alloc(64, frame))).toBe(true);
      }
      response.destroy();
      session.close();
    });
  }

  test("a viewer whose socket closes mid-write releases the native frame callback", async () => {
    let onFrame!: (frame: { data: Uint8Array; width: number; height: number; isDescription: boolean; isKeyframe: boolean }) => Promise<number | void>;
    const session = new DeviceSession("TEST-UDID", dependencies({
      subscribeAvcc: async (callback) => { onFrame = callback; return () => {}; },
    }));
    await session.start();
    const response = new SlowSocketServerResponse();
    session.handleAvcc({} as IncomingMessage, response as unknown as ServerResponse);
    await waitFor(() => onFrame != null);

    let settled = false;
    const delivery = onFrame({ data: new Uint8Array(8), width: 10, height: 20, isDescription: false, isKeyframe: true })
      .then(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(settled).toBe(false); // still queued by reference: must not be released yet
    response.destroy(); // never flushed: the write callback never fires
    await delivery;
    expect(settled).toBe(true);
    session.close();
  });

  test("closing a session terminates active streams and unsubscribes them", async () => {
    const callbacks: Array<(frame: { data: Uint8Array; width: number; height: number }) => Promise<void>> = [];
    const unsubscribed: string[] = [];
    const session = new DeviceSession("TEST-UDID", dependencies({
      subscribeMjpeg: async (callback) => {
        callbacks.push(callback);
        const subscription = `mjpeg${callbacks.length}`;
        return () => { unsubscribed.push(subscription); };
      },
      subscribeSize: async () => () => { unsubscribed.push("size"); },
    }));
    await session.start();

    const response = new FakeServerResponse();
    session.handleMjpeg(
      { url: "/stream.mjpeg" } as IncomingMessage,
      response as unknown as ServerResponse,
    );
    await waitFor(() => callbacks.length === 1);

    session.close();
    await waitFor(() => response.destroyed && unsubscribed.length === 2);
    expect(unsubscribed.sort()).toEqual(["mjpeg1", "size"]);
  });

  test("a non-foldable session encodes no JPEGs until an MJPEG client connects", async () => {
    let mjpegSubscriptions = 0;
    let sizeSubscriptions = 0;
    const session = new DeviceSession("TEST-UDID", dependencies({
      subscribeMjpeg: async () => { mjpegSubscriptions++; return () => {}; },
      subscribeSize: async () => { sizeSubscriptions++; return () => {}; },
    }));
    await session.start();
    expect(sizeSubscriptions).toBe(1);
    expect(mjpegSubscriptions).toBe(0);
    session.close();
  });

  test("size updates drive the screen config pushed to HID sockets", async () => {
    let onSize!: (size: { width: number; height: number }) => void;
    const sent: Buffer[] = [];
    const session = new DeviceSession("TEST-UDID", dependencies({
      subscribeSize: async (callback) => { onSize = callback; return () => {}; },
    }));
    await session.start();
    session.attachHidSocket({ send(data) { sent.push(data); }, close() {}, on() {} });
    onSize({ width: 1206, height: 2622 });
    expect(session.screenConfig()).toMatchObject({ width: 1206, height: 2622 });
    expect(sent.some((frame) => frame[0] === 0x82 && frame.subarray(1).toString().includes("1206"))).toBe(true);
    session.close();
  });

  test("AVCC clients are seeded with a one-shot JPEG snapshot", async () => {
    const seed = new Uint8Array([0xff, 0xd8, 0x01, 0xff, 0xd9]);
    let avccSubscribed = false;
    const session = new DeviceSession("TEST-UDID", dependencies({
      snapshotJpeg: async () => seed,
      subscribeAvcc: async () => { avccSubscribed = true; return () => {}; },
    }));
    await session.start();
    const response = new FakeServerResponse();
    session.handleAvcc({} as IncomingMessage, response as unknown as ServerResponse);
    await waitFor(() => avccSubscribed && response.chunks.length > 0);
    const wire = Buffer.concat(response.chunks);
    expect(wire.readUInt32BE(0)).toBe(seed.length + 1);
    expect(wire[4]).toBe(0x04);
    expect(wire.subarray(5, 5 + seed.length).equals(Buffer.from(seed))).toBe(true);
    response.emit("close");
    session.close();
  });

  test("an AVCC seed that resolves after the first H.264 chunk is dropped", async () => {
    let resolveSnapshot!: (jpeg: Uint8Array) => void;
    let snapshotRequested = false;
    const chunk = new Uint8Array([0, 0, 0, 2, 0x01, 0x42]);
    const session = new DeviceSession("TEST-UDID", dependencies({
      snapshotJpeg: () => {
        snapshotRequested = true;
        return new Promise((resolve) => { resolveSnapshot = resolve; });
      },
      subscribeAvcc: async (callback) => {
        await callback({ data: chunk, width: 10, height: 20, isDescription: true, isKeyframe: false });
        return () => {};
      },
    }));
    await session.start();
    const response = new FakeServerResponse();
    session.handleAvcc({} as IncomingMessage, response as unknown as ServerResponse);
    await waitFor(() => snapshotRequested && response.chunks.length > 0);
    resolveSnapshot(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(Buffer.concat(response.chunks).equals(Buffer.from(chunk))).toBe(true);
    response.emit("close");
    session.close();
  });
});

class FakeServerResponse extends EventEmitter {
  writableLength = 0;
  writableEnded = false;
  destroyed = false;
  writableNeedDrain = false;
  headersSent = false;
  headers: Record<string, string> = {};
  readonly chunks: Buffer[] = [];
  onWrite?: (chunk: Buffer) => boolean | undefined;

  writeHead(_status = 200, headers: Record<string, string> = {}): this {
    this.headers = headers;
    this.headersSent = true;
    return this;
  }

  write(chunk: Uint8Array | string, callback?: (error?: Error | null) => void): boolean {
    const buffer = Buffer.from(chunk);
    this.chunks.push(buffer);
    if (callback) process.nextTick(callback);
    const accepted = this.onWrite?.(buffer);
    if (accepted != null) return accepted;
    return !this.writableNeedDrain;
  }

  end(chunk?: Uint8Array | string): this {
    if (chunk) this.chunks.push(Buffer.from(chunk));
    this.writableEnded = true;
    this.emit("close");
    return this;
  }

  destroy(): this {
    this.destroyed = true;
    this.emit("close");
    return this;
  }
}

/**
 * Models Node's socket write queue: `write()` accepts every chunk (a large
 * highWaterMark, as in runtime.ts) but keeps it BY REFERENCE until `flush()`
 * hands it to the "kernel", which is when write callbacks fire.
 */
class SlowSocketServerResponse extends FakeServerResponse {
  private queued: Array<{ chunk: Uint8Array; callback?: (error?: Error | null) => void }> = [];
  readonly wire: Buffer[] = [];

  override write(chunk: Uint8Array | string, callback?: (error?: Error | null) => void): boolean {
    this.queued.push({ chunk: typeof chunk === "string" ? Buffer.from(chunk) : chunk, callback });
    return true;
  }

  flush(): void {
    for (const { chunk, callback } of this.queued.splice(0)) {
      this.wire.push(Buffer.from(chunk));
      callback?.();
    }
  }

  override destroy(): this {
    this.queued = [];
    return super.destroy();
  }
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("DeviceSession hardware keyboard HID", () => {
  function keyboardSession(
    { saved = null, visible = async () => null }: {
      saved?: boolean | null;
      visible?: () => Promise<boolean | null>;
    } = {},
  ) {
    const calls: boolean[] = [];
    const writes: Array<boolean | null> = [];
    const control = { accept: true, probes: 0, keyDelivered: true };
    const session = new DeviceSession("TEST-UDID", {
      ...dependencies(),
      hid: {
        ...dependencies().hid,
        key: async () => (control.keyDelivered ? undefined : false),
        hardwareKeyboard: async (enabled) => {
          calls.push(enabled);
          return control.accept;
        },
      },
      hardwareKeyboardState: {
        read: () => (writes.length ? writes.at(-1)! : saved),
        write: (_udid, enabled) => { writes.push(enabled); },
        clear: () => { writes.push(null); },
      },
      softwareKeyboardVisible: () => {
        control.probes++;
        return visible();
      },
    });
    let receive!: (data: Buffer) => void;
    session.attachHidSocket({ send() {}, close() {}, on(event, cb) { if (event === "message") receive = cb as (data: Buffer) => void; } });
    const send = (tag: number, payload: object) => receive(Buffer.concat([Buffer.from([tag]), Buffer.from(JSON.stringify(payload))]));
    return {
      session, calls, writes, control,
      toggle: () => send(0x0f, {}),
      key: (usage: number) => { send(0x06, { type: "down", usage }); send(0x06, { type: "up", usage }); },
      keyUp: (usage: number) => send(0x06, { type: "up", usage }),
    };
  }

  test("a visible software keyboard makes the first toggle connect", async () => {
    const k = keyboardSession({ visible: async () => true });
    k.key(0x04);
    k.toggle();
    await waitFor(() => k.calls.length === 1);
    expect(k.calls).toEqual([true]);
    expect(k.writes).toEqual([true]);
    k.session.close();
  });

  test("a hidden software keyboard makes the first toggle disconnect", async () => {
    const k = keyboardSession({ visible: async () => false });
    k.toggle();
    await waitFor(() => k.calls.length === 1);
    expect(k.calls).toEqual([false]);
    expect(k.writes).toEqual([false]);
    k.session.close();
  });

  test("when AX fails and nothing was typed, the first toggle connects", async () => {
    const k = keyboardSession({ visible: async () => { throw new Error("ax unavailable"); } });
    k.toggle();
    await waitFor(() => k.calls.length === 1);
    expect(k.calls).toEqual([true]);
    k.session.close();
  });

  test("when AX can't tell after a forwarded letter, the first toggle disconnects", async () => {
    const k = keyboardSession();
    k.key(0x04);
    k.toggle();
    await waitFor(() => k.calls.length === 1);
    expect(k.calls).toEqual([false]);
    k.session.close();
  });

  test("modifier-only keys do not count as typing in the fallback", async () => {
    const k = keyboardSession();
    k.key(0xe3);
    k.key(0xe1);
    k.toggle();
    await waitFor(() => k.calls.length === 1);
    expect(k.calls).toEqual([true]);
    k.session.close();
  });

  test("a typing key the injector could not deliver does not count as typing in the fallback", async () => {
    const k = keyboardSession();
    k.control.keyDelivered = false;
    k.key(0x04);
    k.toggle();
    await waitFor(() => k.calls.length === 1);
    expect(k.calls).toEqual([true]);
    k.session.close();
  });

  test("only a key down counts as typing in the fallback, not a stray key up", async () => {
    const k = keyboardSession();
    k.keyUp(0x04);
    k.toggle();
    await waitFor(() => k.calls.length === 1);
    expect(k.calls).toEqual([true]);
    k.session.close();
  });

  test("a same-boot explicit value wins and AX is not called", async () => {
    const k = keyboardSession({ saved: false, visible: async () => false });
    k.toggle();
    await waitFor(() => k.calls.length === 1);
    expect(k.calls).toEqual([true]);
    expect(k.control.probes).toBe(0);
    k.session.close();
  });

  test("back-to-back toggles alternate after the first", async () => {
    const k = keyboardSession({ visible: async () => false });
    k.toggle();
    k.toggle();
    k.toggle();
    await waitFor(() => k.calls.length === 3);
    expect(k.calls).toEqual([false, true, false]);
    expect(k.writes).toEqual([false, true, false]);
    expect(k.control.probes).toBe(1);
    k.session.close();
  });

  test("explicit sets connect or disconnect regardless of the current state", async () => {
    const k = keyboardSession({ saved: true });
    expect(await k.session.setHardwareKeyboard(true)).toBe(true);
    expect(await k.session.setHardwareKeyboard(false)).toBe(true);
    expect(await k.session.setHardwareKeyboard(false)).toBe(true);
    expect(k.calls).toEqual([true, false, false]);
    expect(k.writes).toEqual([true, false, false]);
    expect(k.control.probes).toBe(0);
    k.session.close();
  });

  test("a failed explicit set reports false and keeps the saved state", async () => {
    const k = keyboardSession({ saved: true });
    k.control.accept = false;
    expect(await k.session.setHardwareKeyboard(false)).toBe(false);
    expect(k.writes).toEqual([]);
    expect(await k.session.hardwareKeyboardEnabled()).toBe(true);
    k.session.close();
  });

  test("a failed explicit connect clears the saved state so status re-derives from AX", async () => {
    // Native connects as disconnect-then-connect; if only the connect fails
    // the guest is left disconnected, so a saved "on" would be stale.
    const k = keyboardSession({ saved: true, visible: async () => true });
    k.control.accept = false;
    expect(await k.session.setHardwareKeyboard(true)).toBe(false);
    expect(k.writes).toEqual([null]);
    expect(await k.session.hardwareKeyboardEnabled()).toBe(false);
    expect(k.control.probes).toBe(1);
    k.session.close();
  });

  test("a status estimate that outlasts its budget publishes the late settled value", async () => {
    clearEventLogForTests();
    let settle!: (visible: boolean) => void;
    const k = keyboardSession({ visible: () => new Promise<boolean | null>((resolve) => { settle = resolve; }) });
    // No saved state, nothing typed: the fallback guess is "disconnected".
    expect(await k.session.hardwareKeyboardEstimate(20)).toBe(false);
    const keyboardEvents = () => readEventLog({ device: "TEST-UDID" }).filter((e) => e.kind === "hardware-keyboard");
    expect(keyboardEvents()).toEqual([]);
    settle(false);
    await waitFor(() => keyboardEvents().length === 1);
    expect(keyboardEvents()[0]!.action).toBe("connect");
    expect(k.writes).toEqual([]);
    k.session.close();
  });

  test("a late settled value matching the returned guess publishes nothing", async () => {
    clearEventLogForTests();
    let settle!: (visible: boolean) => void;
    const k = keyboardSession({ visible: () => new Promise<boolean | null>((resolve) => { settle = resolve; }) });
    expect(await k.session.hardwareKeyboardEstimate(20)).toBe(false);
    settle(true);
    expect(await k.session.hardwareKeyboardEnabled()).toBe(false);
    expect(readEventLog({ device: "TEST-UDID" }).filter((e) => e.kind === "hardware-keyboard")).toEqual([]);
    k.session.close();
  });

  test("reading the state matches what the next toggle flips from", async () => {
    const read = async (k: ReturnType<typeof keyboardSession>) => {
      try {
        return await k.session.hardwareKeyboardEnabled();
      } finally {
        k.session.close();
      }
    };
    expect(await read(keyboardSession({ saved: false }))).toBe(false);
    expect(await read(keyboardSession({ visible: async () => true }))).toBe(false);
    expect(await read(keyboardSession({ visible: async () => false }))).toBe(true);
    expect(await read(keyboardSession())).toBe(false);
    const typed = keyboardSession();
    typed.key(0x04);
    expect(await read(typed)).toBe(true);
  });

  test("a read queued behind a toggle sees the toggled value", async () => {
    const k = keyboardSession({ saved: true });
    k.toggle();
    expect(await k.session.hardwareKeyboardEnabled()).toBe(false);
    expect(k.calls).toEqual([false]);
    k.session.close();
  });

  test("the status estimate answers with the settled state when it is quick", async () => {
    const k = keyboardSession({ visible: async () => false });
    expect(await k.session.hardwareKeyboardEstimate(1_000)).toBe(true);
    k.session.close();
  });

  test("the status estimate doesn't wait out a slow AX check", async () => {
    const k = keyboardSession({ visible: () => new Promise<boolean | null>(() => {}) });
    k.key(0x04);
    const started = Date.now();
    // No saved state: falls back to the forwarded-typing guess.
    expect(await k.session.hardwareKeyboardEstimate(20)).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_000);
    k.session.close();
  });

  test("the status estimate doesn't wait behind a toggle in flight", async () => {
    const k = keyboardSession({ saved: false });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    // Stand-in for a toggle whose native call is still running.
    const held = (k.session as unknown as { enqueueHardwareKeyboard(task: () => Promise<void>): Promise<void> })
      .enqueueHardwareKeyboard(() => gate);
    expect(await k.session.hardwareKeyboardEstimate(20)).toBe(false);
    release();
    await held;
    k.session.close();
  });

  test("a failed native call writes nothing and does not flip", async () => {
    const k = keyboardSession({ visible: async () => true });
    k.control.accept = false;
    k.toggle();
    await waitFor(() => k.calls.length === 1);
    expect(k.writes).toEqual([]);
    k.control.accept = true;
    k.toggle();
    await waitFor(() => k.calls.length === 2);
    expect(k.calls).toEqual([true, true]);
    expect(k.writes).toEqual([true]);
    k.session.close();
  });
});

describe("DeviceSession fold pose HID", () => {
  test("tag 0x0e named pose injects hinge and follows the active panel", async () => {
    const poses: string[] = [];
    const sizes: Array<[number, number]> = [];
    const hid = dependencies().hid;
    const session = new DeviceSession("TEST-UDID", {
      capture: {
        ...dependencies().capture,
        setPreferredScreenSize: async (width, height) => {
          sizes.push([width, height]);
        },
      },
      hid: {
        ...hid,
        pose: async (name) => {
          poses.push(name);
          return true;
        },
      },
    });

    const listeners = new Map<string, Array<(data: Buffer) => void>>();
    session.attachHidSocket({
      send() {},
      on(event, cb) {
        listeners.set(event, [...(listeners.get(event) ?? []), cb as (data: Buffer) => void]);
      },
      close() {},
    });

    const payload = Buffer.from(JSON.stringify({ pose: "open" }));
    const frame = Buffer.concat([Buffer.from([0x0e]), payload]);
    for (const cb of listeners.get("message") ?? []) cb(frame);
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(poses).toEqual(["open"]);
    expect(sizes).toEqual([[2007, 2853]]);
  });

  test("pose requests serialize across sockets and acknowledge completed capture selection", async () => {
    const events: string[] = [];
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const session = new DeviceSession("TEST-UDID", {
      ...dependencies(),
      capture: { ...dependencies().capture, setPreferredScreenSize: async (width) => { events.push(`capture:${width}`); } },
      hid: { ...dependencies().hid, pose: async (name) => {
        events.push(name);
        if (name === "open") await pending;
        return true;
      } },
    });
    for (const name of ["open", "closed"]) {
      let receive!: (data: Buffer) => void;
      session.attachHidSocket({
        send(frame) { events.push(`reply:${JSON.parse(frame.subarray(1).toString()).ok}`); },
        close() {},
        on(event, cb) { if (event === "message") receive = cb as (data: Buffer) => void; },
      });
      receive(Buffer.concat([Buffer.from([0x0e]), Buffer.from(JSON.stringify({ pose: name }))]));
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(events).toEqual(["open"]);
    release();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(events).toEqual(["open", "capture:2007", "reply:true", "closed", "capture:1398", "reply:true"]);
  });

  test("live hinge readback continues while a named pose is sweeping", async () => {
    let update!: (state: import("../duo-state").DuoState) => void;
    let receive!: (data: Buffer) => void;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const starts: number[] = [];
    const session = new DeviceSession("TEST-UDID", {
      ...dependencies(),
      hid: { ...dependencies().hid, isFoldable: async () => true,
        pose: async (_name, from) => { starts.push(from!); await pending; return true; } },
      createDuoMonitor: (_udid, onState) => { update = onState; return { close() {}, refreshOrientation() {} }; },
    });
    await session.start();
    update({ hingeDegrees: 20, orientations: {} });
    await waitFor(() => session.screenConfig().hingeDegrees === 20);
    session.attachHidSocket({ send() {}, close() {}, on(event, cb) {
      if (event === "message") receive = cb as (data: Buffer) => void;
    } });
    receive(Buffer.concat([Buffer.from([0x0e]), Buffer.from(JSON.stringify({ pose: "open" }))]));
    await waitFor(() => starts.length === 1);
    update({ hingeDegrees: 65, orientations: {} });
    try {
      await waitFor(() => session.screenConfig().hingeDegrees === 65);
      expect(starts).toEqual([20]);
    } finally {
      release();
      await session.close();
    }
  });

  test("failed and invalid poses do not switch the captured panel", async () => {
    const sizes: number[] = [];
    const poses: string[] = [];
    const replies: boolean[] = [];
    const hinges: number[] = [];
    const session = new DeviceSession("TEST-UDID", {
      ...dependencies(),
      capture: { ...dependencies().capture, setPreferredScreenSize: async (w) => { sizes.push(w); } },
      hid: { ...dependencies().hid,
        pose: async (name) => { poses.push(name); return false; },
        hinge: async (degrees) => { hinges.push(degrees); return false; },
      },
    });
    const listeners: Array<(data: Buffer) => void> = [];
    session.attachHidSocket({ send(frame) { replies.push(JSON.parse(frame.subarray(1).toString()).ok); }, close() {}, on(event, cb) {
      if (event === "message") listeners.push(cb as (data: Buffer) => void);
    } });
    for (const payload of [{ pose: "open" }, { pose: "invalid" }, { hinge: 90 }, { hinge: -1 }, { hinge: 181 }]) {
      for (const cb of listeners) cb(Buffer.concat([Buffer.from([0x0e]), Buffer.from(JSON.stringify(payload))]));
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(poses).toEqual(["open"]);
    expect(hinges).toEqual([90]);
    expect(sizes).toEqual([]);
    expect(replies).toEqual([false, false, false, false, false]);
  });

  test("tag 0x0e raw hinge uses the cover framebuffer below 90°", async () => {
    const hinges: number[] = [];
    const sizes: Array<[number, number]> = [];
    const session = new DeviceSession("TEST-UDID", {
      capture: {
        ...dependencies().capture,
        setPreferredScreenSize: async (width, height) => {
          sizes.push([width, height]);
        },
      },
      hid: {
        ...dependencies().hid,
        hinge: async (degrees) => {
          hinges.push(degrees);
          return true;
        },
      },
    });

    const listeners = new Map<string, Array<(data: Buffer) => void>>();
    session.attachHidSocket({
      send() {},
      on(event, cb) {
        listeners.set(event, [...(listeners.get(event) ?? []), cb as (data: Buffer) => void]);
      },
      close() {},
    });

    const payload = Buffer.from(JSON.stringify({ hinge: 0 }));
    const frame = Buffer.concat([Buffer.from([0x0e]), payload]);
    for (const cb of listeners.get("message") ?? []) cb(frame);
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(hinges).toEqual([0]);
    expect(sizes).toEqual([[1398, 2034]]);
  });
});

test("only a Duo's state monitor gets the launchable-helper resolver (#193)", async () => {
  const monitors: Array<() => string> = [];
  const createDuoMonitor: DeviceSessionDependencies["createDuoMonitor"] = (_udid, _onState, duoHelper) => {
    monitors.push(duoHelper);
    return { close() {}, refreshOrientation() {} };
  };
  for (const foldable of [false, true]) {
    const session = new DeviceSession("TEST-UDID", {
      ...dependencies(),
      hid: { ...dependencies().hid, isFoldable: async () => foldable },
      createDuoMonitor,
    });
    await session.start();
    session.close();
  }
  // Passed uncalled: resolving runs `codesign`, which the monitor defers to the hinge reader.
  expect(monitors).toEqual([duoHidHelperPath]);
});

test("3D attach and hinge updates render cached frames; stale worker failures cannot close a replacement", async () => {
  const frames: Array<(frame: { data: Uint8Array; width: number; height: number }) => Promise<void>> = [];
  let update!: (state: import("../duo-state").DuoState) => void;
  const workers: Array<{ closeCalls: number; angles: number[]; reject?: (error: Error) => void }> = [];
  const session = new DeviceSession("TEST-UDID", {
    ...dependencies({ subscribeMjpeg: async (cb) => { frames.push(cb); return () => {}; } }),
    hid: { ...dependencies().hid, isFoldable: async () => true },
    createDuoMonitor: (_udid, onState) => { update = onState; return { close() {}, refreshOrientation() {} }; },
    createDuoRenderer: () => {
      const state: (typeof workers)[number] = { closeCalls: 0, angles: [] };
      workers.push(state);
      return {
        close() { state.closeCalls++; },
        render: async (_jpeg, panel, hingeDegrees) => {
          state.angles.push(hingeDegrees);
          if (workers.indexOf(state) === 0) await new Promise<void>((_resolve, reject) => { state.reject = reject; });
          return { jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), projection: { width: 1000, height: 900, panel, hingeDegrees, pieces: [] } };
        },
      };
    },
  });
  await session.start();
  update({ hingeDegrees: 130, orientations: {} });
  await frames[0]!({ data: new Uint8Array([1, 2, 3]), width: 2007, height: 2853 });
  const first = new FakeServerResponse();
  session.handleDuoMjpeg({ url: "/stream.3d.mjpeg?raw=1" } as IncomingMessage, first as unknown as ServerResponse);
  await waitFor(() => workers[0]?.angles.length === 1);
  // Headers wait for the first PNG so setup failures can still become a 503.
  expect(first.headersSent).toBe(false);
  first.destroy();
  const second = new FakeServerResponse();
  session.handleDuoMjpeg({} as IncomingMessage, second as unknown as ServerResponse);
  await waitFor(() => second.chunks.length > 0);
  expect(second.headers["Content-Type"]).toBe("multipart/x-mixed-replace; boundary=frame");
  workers[0]!.reject!(new Error("old worker exited"));
  update({ hingeDegrees: 140, orientations: {} });
  await waitFor(() => workers[1]!.angles.includes(140));
  expect(workers[0]!.angles).toEqual([130]);
  expect(workers[1]!.closeCalls).toBe(0);
  expect(second.destroyed).toBe(false);
  const delivered = second.chunks.length;
  second.writableLength = 1;
  update({ hingeDegrees: 145, orientations: {} });
  await waitFor(() => workers[1]!.angles.includes(145));
  expect(second.chunks.length).toBe(delivered);
  second.writableLength = 0;
  update({ hingeDegrees: 150, orientations: {} });
  await waitFor(() => second.chunks.length > delivered);
  session.close();
  expect(second.destroyed).toBe(true);
});

test("Duo rotation redraws a static frame in all four orientations and ignores rejected input", async () => {
  let frame!: (value: { data: Uint8Array; width: number; height: number }) => Promise<void>;
  let update!: (state: import("../duo-state").DuoState) => void;
  let message!: (data: Buffer) => void;
  let accepted = true;
  const orientationCommands: number[] = [];
  const rolls: number[] = [];
  const qualities: boolean[] = [];
  const session = new DeviceSession("TEST-UDID", {
    ...dependencies({ subscribeMjpeg: async (cb) => { frame = cb; return () => {}; } }),
    hid: { ...dependencies().hid, isFoldable: async () => true, orientation: async (value) => { orientationCommands.push(value); return accepted; } },
    createDuoMonitor: (_udid, onState) => { update = onState; return { close() {}, refreshOrientation() {} }; },
    createDuoRenderer: () => ({
      close() {},
      render: async (_jpeg, panel, hingeDegrees, roll, fullResolution = false) => {
        qualities.push(fullResolution);
        rolls.push(roll);
        return { jpeg: Buffer.from([1]), projection: { width: 3000, height: 2700, panel, hingeDegrees, pieces: [] } };
      },
    }),
  });
  await session.start();
  session.attachHidSocket({ send() {}, close() {}, on(event, cb) { if (event === "message") message = cb; } });
  const response = new FakeServerResponse();
  try {
    update({ hingeDegrees: 180, primaryPanel: "inner", orientations: { inner: "portrait" } });
    await frame({ data: new Uint8Array([1]), width: 2007, height: 2853 });
    session.handleDuoMjpeg({} as IncomingMessage, response as unknown as ServerResponse);
    await waitFor(() => rolls.length > 0);
    expect(rolls.at(-1)).toBe(0);
    for (const [orientation, roll] of [["landscape_left", -90], ["portrait_upside_down", -180], ["landscape_right", 90], ["portrait", 0]] as const) {
      const count = rolls.length;
      message(Buffer.concat([Buffer.from([0x07]), Buffer.from(JSON.stringify({ orientation }))]));
      await waitFor(() => rolls.length > count && rolls.at(-1) === roll);
      expect(rolls.slice(count).some((value) => value !== roll)).toBe(true);
      expect(rolls.at(-1)).toBe(roll);
      expect(session.screenConfig().duoViewOrientation).toBe(orientation);
      expect(session.screenConfig().orientation).toBe("portrait");
    }
    expect(orientationCommands).toEqual([4, 2, 3, 1]);
    accepted = false;
    message(Buffer.concat([Buffer.from([0x07]), Buffer.from('{"orientation":"landscape_left"}')]));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(session.screenConfig().orientation).toBe("portrait");
    expect(rolls.at(-1)).toBe(0);
    // Folding changes the active panel and guest orientation, never the view roll.
    for (const [hingeDegrees, primaryPanel, width, height] of [[130, "inner", 2007, 2853], [0, "cover", 1398, 2034], [180, "inner", 2007, 2853]] as const) {
      const count = rolls.length;
      update({ hingeDegrees, primaryPanel, orientations: { inner: "landscape_right", cover: "portrait" } });
      await frame({ data: new Uint8Array([1]), width, height });
      await waitFor(() => rolls.length > count);
      expect(rolls.at(-1)).toBe(0);
      expect(session.screenConfig().duoViewOrientation).toBe("portrait");
    }
    // Rotate still works when the requested orientation matches guest readback.
    accepted = true;
    const count = rolls.length;
    message(Buffer.concat([Buffer.from([0x07]), Buffer.from('{"orientation":"landscape_right"}')]));
    await waitFor(() => rolls.length > count && rolls.at(-1) === 90);
    expect(rolls.at(-1)).toBe(90);
    expect(qualities.at(-1)).toBe(false);
    const countBeforeFrame = qualities.length;
    await frame({ data: new Uint8Array([2]), width: 2007, height: 2853 });
    await waitFor(() => qualities.length > countBeforeFrame);
    // A new capture is a motion frame. The one-shot settle sharpen is covered
    // in duo-preview-stream.test.ts and must not be the frame just requested.
    expect(qualities.at(-1)).toBe(false);
  } finally { session.close(); }
});

test("guest primary panel wins over hinge heuristics in both fold directions", async () => {
  let update!: (state: import("../duo-state").DuoState) => void;
  const sizes: number[] = [];
  const session = new DeviceSession("TEST-UDID", {
    ...dependencies({ setPreferredScreenSize: async (width) => { sizes.push(width); } }),
    hid: { ...dependencies().hid, isFoldable: async () => true },
    createDuoMonitor: (_udid, onState) => { update = onState; return { close() {}, refreshOrientation() {} }; },
  });
  await session.start();
  update({ hingeDegrees: 0, primaryPanel: "cover", orientations: {} });
  update({ hingeDegrees: 130, primaryPanel: "cover", orientations: {} });
  update({ hingeDegrees: 180, primaryPanel: "inner", orientations: {} });
  update({ hingeDegrees: 80, primaryPanel: "inner", orientations: {} });
  update({ hingeDegrees: 0, primaryPanel: "cover", orientations: {} });
  await waitFor(() => sizes.length === 3);
  expect(sizes).toEqual([1398, 2007, 1398]);
  session.close();
});

function dependencies(
  captureOverrides: Partial<DeviceSessionDependencies["capture"]> = {},
): DeviceSessionDependencies {
  return {
    capture: {
      start: async () => {},
      stop: async () => {},
      subscribeMjpeg: async () => () => {},
      subscribeAvcc: async () => () => {},
      subscribeSize: async () => () => {},
      snapshotJpeg: async () => null,
      setPreferredScreenSize: async () => {},
      ...captureOverrides,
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

async function serve(session: DeviceSession): Promise<string> {
  const server = createServer((req, res) => {
    if (req.url === "/health") session.handleHealth(req, res);
    else session.handleMjpeg(req, res);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

test.each([true, false])("fold frames advance between sparse readbacks and settle on command result %s", async (accepted) => {
  let frame!: (value: { data: Uint8Array; width: number; height: number }) => Promise<void>;
  let update!: (state: import("../duo-state").DuoState) => void;
  let receive!: (data: Buffer) => void;
  let release!: (accepted: boolean) => void;
  const angles: number[] = [];
  const session = new DeviceSession("TEST-UDID", {
    ...dependencies({ subscribeMjpeg: async (cb) => { frame = cb; return () => {}; } }),
    hid: { ...dependencies().hid, isFoldable: async () => true,
      pose: () => new Promise<boolean>((resolve) => { release = resolve; }) },
    createDuoMonitor: (_udid, onState) => { update = onState; return { close() {}, refreshOrientation() {} }; },
    createDuoRenderer: () => ({ close() {}, render: async (_jpeg, panel, hingeDegrees) => {
      angles.push(hingeDegrees);
      return { jpeg: Buffer.from([1]), projection: { width: 1500, height: 1350, panel, hingeDegrees, pieces: [] } };
    } }),
  });
  await session.start();
  update({ hingeDegrees: 130, primaryPanel: "inner", orientations: {} });
  await frame({ data: new Uint8Array([1]), width: 2007, height: 2853 });
  session.attachHidSocket({ send() {}, close() {}, on(event, cb) { if (event === "message") receive = cb; } });
  session.handleDuoMjpeg({} as IncomingMessage, new FakeServerResponse() as unknown as ServerResponse);
  try {
    await waitFor(() => angles.length > 0);
    receive(Buffer.concat([Buffer.from([0x0e]), Buffer.from('{"pose":"open"}')]));
    await waitFor(() => release != null);
    // The preview clock starts with the command. Samples do not have to arrive first.
    await waitFor(() => angles.some((angle) => angle > 130 && angle < 180));
    expect(session.screenConfig().hingeDegrees).toBe(130);
    update({ hingeDegrees: 140, orientations: {} });
    await waitFor(() => angles.some((angle) => angle > 145 && angle < 180));
    expect(session.screenConfig().hingeDegrees).toBe(140);
    // A delayed sample must not rewind the visual trajectory.
    const last = angles.at(-1)!;
    update({ hingeDegrees: 141, orientations: {} });
    await waitFor(() => angles.at(-1)! > last);
    release(accepted);
    await waitFor(() => angles.at(-1) === (accepted ? 180 : 141));
    expect(session.screenConfig().hingeDegrees).toBe(accepted ? 180 : 141);
  } finally { release?.(false); session.close(); }
});

describe("DeviceSession Device Hub input shadow", () => {
  test("probes the guest flag on a non-foldable iPhone and reports it in diagnostics", async () => {
    const probed: string[] = [];
    let probedDone!: () => void;
    const seen = new Promise<void>((resolve) => { probedDone = resolve; });
    const session = new DeviceSession("PHONE-UDID", {
      ...dependencies(),
      readDeviceHubInputShadowed: async (udid) => {
        probed.push(udid);
        probedDone();
        return true;
      },
    });
    await session.start();
    await seen;
    const hid = (await session.diagnostics()).hid as { device_hub_input_shadowed: boolean | null };
    expect(probed).toEqual(["PHONE-UDID"]);
    expect(hid.device_hub_input_shadowed).toBe(true);
    session.close();
  });

  test("start resolves even when the Device Hub probe never settles", async () => {
    const session = new DeviceSession("PHONE-UDID", {
      ...dependencies(),
      readDeviceHubInputShadowed: () => new Promise(() => {}),
    });
    await Promise.race([
      session.start(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("start hung on the Device Hub probe")), 50)),
    ]);
    session.close();
  });
});
