import { describe, expect, test } from "bun:test";
import { HEARTBEAT_MS, MAX_QUEUE_MS, ViewerAckWindow } from "../viewer-ack-window";

/** `tick`: how far the clock moves on every read, as a real one does. */
function setup(tick = 0) {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const window = new ViewerAckWindow({
    now: () => (now += tick),
    setTimeout: (fn, ms) => { timers.set(nextId, { at: now + ms, fn }); return nextId++; },
    clearTimeout: (id) => { timers.delete(id as number); },
  });
  const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
  return {
    window,
    async advance(ms: number) {
      now += ms;
      for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.fn(); }
      await flush();
    },
    /** Whether a frame may go now. */
    async open() {
      let ready = false;
      void window.ready().then(() => { ready = true; });
      await flush();
      return ready;
    },
  };
}

describe("ViewerAckWindow", () => {
  test("a viewer that never acknowledges is not held back", async () => {
    const { window, advance, open } = setup();
    for (let i = 0; i < 2_000; i++) window.sent(1_000);
    await advance(10_000);
    expect(await open()).toBe(true);
    expect(window.scale).toBe(1);
  });

  test("frames within the round trip flow; a queue past it holds them until an ack", async () => {
    const { window, advance, open } = setup();
    window.ack(0);
    window.sent(1_000);
    await advance(40);
    window.ack(1); // 40 ms round trip
    window.sent(1_000);
    await advance(40 + MAX_QUEUE_MS);
    expect(await open()).toBe(true);
    await advance(1);
    let ready = false;
    void window.ready().then(() => { ready = true; });
    await advance(50);
    expect(ready).toBe(false);
    window.ack(2);
    await advance(0);
    expect(ready).toBe(true);
  });

  test("a stalled link still gets a heartbeat frame", async () => {
    const { window, advance } = setup();
    window.ack(0);
    window.sent(1_000);
    await advance(5_000);
    let ready = false;
    void window.ready().then(() => { ready = true; });
    await advance(HEARTBEAT_MS - 1);
    expect(ready).toBe(false);
    await advance(1);
    expect(ready).toBe(true);
  });

  test("closing releases a held frame", async () => {
    const { window, advance } = setup();
    window.ack(0);
    window.sent(1_000);
    await advance(5_000);
    let ready = false;
    void window.ready().then(() => { ready = true; });
    window.close();
    await advance(0);
    expect(ready).toBe(true);
  });

  test("its own queue does not inflate the round trip, but a slower route does", async () => {
    const { window, advance, open } = setup();
    window.ack(0);
    window.sent(100);
    await advance(20);
    window.ack(1);
    // Queued behind another message: not a measure of the route.
    window.sent(100);
    window.sent(100);
    await advance(400);
    window.ack(3);
    window.sent(100);
    await advance(20 + MAX_QUEUE_MS + 1);
    const held = window.ready();
    window.ack(4);
    await held;
    // Alone in the pipe and still slow, repeatedly: the route changed.
    for (let i = 5; i < 15; i++) {
      window.sent(100);
      await advance(200);
      window.ack(i);
    }
    window.sent(100);
    await advance(200 + MAX_QUEUE_MS);
    expect(await open()).toBe(true);
  });

  test("the bitrate drops on a link that keeps holding frames and recovers after", async () => {
    const { window, advance } = setup();
    window.ack(0);
    let n = 0;
    const frame = async (latency: number) => {
      window.sent(1_000);
      const ready = window.ready();
      await advance(latency);
      window.ack(++n);
      await ready;
    };
    await frame(20);
    for (let i = 0; i < 10; i++) {
      window.sent(20_000); // too big to pass for a slower route
      await advance(200);
      const ready = window.ready();
      await advance(100);
      window.ack(++n);
      await ready;
    }
    const congested = window.scale;
    expect(congested).toBeLessThan(0.5);
    for (let i = 0; i < 300; i++) await frame(16);
    expect(window.scale).toBeGreaterThan(congested);
  });

  test("time passing inside an open window is not a hold, so the full bitrate returns", async () => {
    const { window, advance } = setup(0.001);
    window.ack(0);
    window.sent(100);
    window.ack(1);
    window.sent(20_000);
    await advance(400);
    const held = window.ready();
    await advance(600);
    window.ack(2);
    await held;
    expect(window.scale).toBeLessThan(1);
    for (let i = 0; i < 50; i++) {
      await advance(100);
      await window.ready();
    }
    expect(window.scale).toBe(1);
  });
});
