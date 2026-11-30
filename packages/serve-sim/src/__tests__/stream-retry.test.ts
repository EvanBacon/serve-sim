import { describe, expect, test } from "bun:test";
import { abortableSleep, readStreamError, runStreamWithRetry, streamRetryDelay, type StreamError } from "../client/utils/stream-retry";

describe("stream retry backoff", () => {
  test("doubles from 500 ms and caps at 10 s", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 20].map((attempt) => streamRetryDelay(attempt))).toEqual([500, 1000, 2000, 4000, 8000, 10000, 10000, 10000]);
  });

  test("reads the 3D renderer 503 body, and falls back for non-JSON bodies", async () => {
    expect(await readStreamError(new Response(JSON.stringify({
      error: "duo_renderer_unavailable", reason: "The selected Xcode does not include the iPhone Duo 3D model.", stage: "model_lookup", details: { model_path: "~/x" },
    }), { status: 503 }))).toEqual({
      status: 503,
      error: "duo_renderer_unavailable",
      reason: "The selected Xcode does not include the iPhone Duo 3D model.",
      stage: "model_lookup",
      details: { model_path: "~/x" },
    });
    expect(await readStreamError(new Response(JSON.stringify({ error: "capture_unavailable", message: "Device not booted" }), { status: 503 })))
      .toMatchObject({ error: "capture_unavailable", reason: "Device not booted" });
    expect(await readStreamError(new Response("Bad Gateway", { status: 502 }))).toEqual({ status: 502, error: "http_502", reason: "Bad Gateway" });
  });

  test("reports each failure with its reason, backs off, and resets after frames flow", async () => {
    const controller = new AbortController();
    const errors: StreamError[] = [];
    const sleeps: number[] = [];
    let opens = 0;
    const chunks: number[] = [];
    const responses: Array<() => Response | Promise<Response>> = [
      () => new Response(JSON.stringify({ error: "duo_renderer_unavailable", reason: "no model", stage: "model_lookup" }), { status: 503 }),
      () => Promise.reject(new TypeError("Failed to fetch")),
      () => new Response(JSON.stringify({ error: "duo_renderer_unavailable", reason: "no model", stage: "model_lookup" }), { status: 503 }),
      () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
      () => new Response("{}", { status: 503 }),
    ];
    await runStreamWithRetry({
      url: "http://x/stream.3d.mjpeg?raw=1",
      signal: controller.signal,
      fetch: (async () => {
        const next = responses.shift();
        if (!next) { controller.abort(); throw new DOMException("aborted", "AbortError"); }
        return next();
      }) as unknown as typeof fetch,
      sleep: async (ms) => { sleeps.push(ms); },
      connect: () => (chunk) => chunks.push(...chunk),
      onOpen: () => opens++,
      onError: (error) => errors.push(error),
    });
    expect(errors.map((error) => [error.error, error.stage ?? null, error.retryInMs])).toEqual([
      ["duo_renderer_unavailable", "model_lookup", 500],
      ["no_response", null, 1000],
      ["duo_renderer_unavailable", "model_lookup", 2000],
      ["stream_ended", null, 500],
      ["http_503", null, 1000],
    ]);
    expect(errors[1]!.reason).toContain("Failed to fetch");
    expect(sleeps).toEqual([500, 1000, 2000, 500, 1000]);
    expect(opens).toBe(1);
    expect(chunks).toEqual([1, 2, 3]);
  });

  test("abortableSleep removes its abort listener after each sleep (no buildup over retries)", async () => {
    const controller = new AbortController();
    const signal = controller.signal;
    let live = 0;
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    const tracked = new Set<unknown>();
    signal.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: AddEventListenerOptions | boolean) => {
      if (type === "abort" && !tracked.has(listener)) { tracked.add(listener); live++; }
      add(type, listener, opts);
    }) as typeof signal.addEventListener;
    signal.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: EventListenerOptions | boolean) => {
      if (type === "abort" && tracked.delete(listener)) live--;
      remove(type, listener, opts);
    }) as typeof signal.removeEventListener;

    for (let i = 0; i < 50; i++) await abortableSleep(0, signal);
    expect(live).toBe(0);

    const pending = abortableSleep(60_000, signal);
    expect(live).toBe(1);
    controller.abort();
    await pending;
  });

  test("an injected sleep that rejects on abort ends the loop without an unhandled rejection", async () => {
    const controller = new AbortController();
    await runStreamWithRetry({
      url: "http://x/stream.mjpeg",
      signal: controller.signal,
      fetch: (async () => new Response("{}", { status: 503 })) as unknown as typeof fetch,
      connect: () => () => {},
      onError: () => {},
      sleep: async () => {
        controller.abort();
        throw new DOMException("Aborted", "AbortError");
      },
    });
    expect(controller.signal.aborted).toBe(true);
  });

  test("a throwing parser cancels the body reader before retrying", async () => {
    const controller = new AbortController();
    let cancelled = 0;
    const errors: StreamError[] = [];
    await runStreamWithRetry({
      url: "http://x/stream.mjpeg",
      signal: controller.signal,
      fetch: (async () => new Response(new ReadableStream<Uint8Array>({
        pull(c) { c.enqueue(new Uint8Array([1])); },
        cancel() { cancelled++; throw new Error("cancel failed"); },
      }), { status: 200 })) as unknown as typeof fetch,
      connect: () => () => { throw new Error("bad frame"); },
      onError: (error) => errors.push(error),
      sleep: async () => { controller.abort(); },
    });
    expect(cancelled).toBe(1);
    expect(errors.map((e) => e.error)).toEqual(["stream_interrupted"]);
  });

  describe("read-idle window (#103)", () => {
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    /** A body that sends `first` and then stays open without bytes, like a half-dead socket. */
    const silentBody = (counter: { cancelled: number }, signal?: AbortSignal | null) => new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([0xff, 0xd8]));
        signal?.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")), { once: true });
      },
      cancel() { counter.cancelled++; },
    });

    test("cancels a connection that goes silent and reconnects through the backoff path", async () => {
      const controller = new AbortController();
      const counter = { cancelled: 0 };
      const errors: StreamError[] = [];
      const sleeps: number[] = [];
      let fetches = 0;
      let opens = 0;
      await runStreamWithRetry({
        url: "http://x/stream.mjpeg?raw=1",
        signal: controller.signal,
        readIdleMs: 30,
        fetch: (async () => {
          fetches++;
          if (fetches === 1) return new Response(silentBody(counter), { status: 200 });
          // The fresh connection is healthy; end the test once it delivers.
          controller.abort();
          return new Response(new Uint8Array([1]), { status: 200 });
        }) as unknown as typeof fetch,
        sleep: async (ms) => { sleeps.push(ms); },
        connect: () => () => {},
        onOpen: () => opens++,
        onError: (error) => errors.push(error),
      });
      expect(counter.cancelled).toBe(1);
      expect(fetches).toBe(2);
      expect(opens).toBe(2);
      expect(errors.map((e) => [e.error, e.retryInMs])).toEqual([["stream_idle", 500]]);
      expect(sleeps).toEqual([500]);
    });

    test("keeps one connection while bytes keep flowing slower than the window allows", async () => {
      const controller = new AbortController();
      const errors: StreamError[] = [];
      let fetches = 0;
      let chunks = 0;
      await runStreamWithRetry({
        url: "http://x/stream.mjpeg?raw=1",
        signal: controller.signal,
        readIdleMs: 60,
        fetch: (async () => {
          fetches++;
          // Like the server's static-screen idle replay: a chunk every 25 ms
          // (well inside the 60 ms window) for ~300 ms, then the server ends it.
          let sent = 0;
          return new Response(new ReadableStream<Uint8Array>({
            async pull(c) {
              await wait(25);
              if (++sent > 12) c.close(); else c.enqueue(new Uint8Array([sent]));
            },
          }), { status: 200 });
        }) as unknown as typeof fetch,
        sleep: async () => { controller.abort(); },
        connect: () => () => { chunks++; },
        onError: (error) => errors.push(error),
      });
      expect(fetches).toBe(1);
      expect(chunks).toBe(12);
      expect(errors.map((e) => e.error)).toEqual(["stream_ended"]);
    });

    test("is off when unset, so streams without a keepalive (Duo 3D) are never cut", async () => {
      const controller = new AbortController();
      const counter = { cancelled: 0 };
      let fetches = 0;
      const run = runStreamWithRetry({
        url: "http://x/stream.3d.mjpeg?raw=1",
        signal: controller.signal,
        fetch: (async (_url: string, init?: RequestInit) => { fetches++; return new Response(silentBody(counter, init?.signal), { status: 200 }); }) as unknown as typeof fetch,
        sleep: async () => {},
        connect: () => () => {},
        onError: () => {},
      });
      await wait(80);
      expect(fetches).toBe(1);
      expect(counter.cancelled).toBe(0);
      controller.abort();
      await run;
    });

    test("aborting while a read is pending clears the idle timer (no late cancel or reconnect)", async () => {
      const controller = new AbortController();
      const counter = { cancelled: 0 };
      const errors: StreamError[] = [];
      let fetches = 0;
      // Track the 40 ms idle timers: each must be cleared, not left to fire.
      const realSetTimeout = globalThis.setTimeout;
      const realClearTimeout = globalThis.clearTimeout;
      const idleTimers = new Set<unknown>();
      globalThis.setTimeout = ((fn: () => void, ms?: number) => {
        const handle = realSetTimeout(fn, ms);
        if (ms === 40) idleTimers.add(handle);
        return handle;
      }) as typeof setTimeout;
      globalThis.clearTimeout = ((handle?: Parameters<typeof clearTimeout>[0]) => {
        idleTimers.delete(handle);
        realClearTimeout(handle);
      }) as typeof clearTimeout;
      const run = runStreamWithRetry({
        url: "http://x/stream.mjpeg?raw=1",
        signal: controller.signal,
        readIdleMs: 40,
        fetch: (async (_url: string, init?: RequestInit) => { fetches++; return new Response(silentBody(counter, init?.signal), { status: 200 }); }) as unknown as typeof fetch,
        sleep: async () => {},
        connect: () => () => {},
        onError: (error) => errors.push(error),
      });
      try {
        await wait(10);
        controller.abort();
        await run;
      } finally {
        globalThis.setTimeout = realSetTimeout;
        globalThis.clearTimeout = realClearTimeout;
      }
      expect(idleTimers.size).toBe(0);
      await wait(80);
      expect(fetches).toBe(1);
      expect(counter.cancelled).toBe(0);
      expect(errors).toEqual([]);
    });
  });
});
