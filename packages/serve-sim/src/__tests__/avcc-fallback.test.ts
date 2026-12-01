import { describe, expect, test } from "bun:test";
import {
  avccFallbackReducer,
  avccStartupFallbackAllowed,
  initialAvccFallback,
  type AvccFallbackState,
} from "../client/avcc-fallback";

/** Apply a sequence of events from the initial state. */
function run(events: Parameters<typeof avccFallbackReducer>[1][]): AvccFallbackState {
  return events.reduce(avccFallbackReducer, initialAvccFallback);
}

describe("avccFallbackReducer", () => {
  test("starts on AVCC (no fallback) until told otherwise", () => {
    expect(initialAvccFallback).toEqual({ streamed: false, fellBack: false });
  });

  test("timeout without a frame falls back to MJPEG", () => {
    // The repro: helper has no /stream.avcc route, so no frame ever arrives.
    expect(run(["timeout"]).fellBack).toBe(true);
  });

  test("a frame before timeout keeps AVCC", () => {
    // Healthy helper paints its JPEG seed first, cancelling the fallback.
    const state = run(["frame", "timeout"]);
    expect(state.streamed).toBe(true);
    expect(state.fellBack).toBe(false);
  });

  test("a late stall does not downgrade a stream that already worked", () => {
    // frame → working; a later timeout (e.g. transient stall) must not flip us
    // to MJPEG permanently.
    expect(run(["frame", "timeout", "timeout"]).fellBack).toBe(false);
  });

  test("error downgrades a working stream where timeout does not", () => {
    // The one behaviour that distinguishes the two: a transient stall (timeout)
    // keeps a stream that already painted frames, but a fatal decoder error
    // (e.g. a screen recorder starving VideoToolbox) downgrades it to MJPEG.
    expect(run(["frame", "timeout"]).fellBack).toBe(false);
    expect(run(["frame", "error"]).fellBack).toBe(true);
  });

  test("reset re-arms AVCC after a device switch / reconnect", () => {
    const fellBack = run(["timeout"]);
    expect(fellBack.fellBack).toBe(true);
    expect(avccFallbackReducer(fellBack, "reset")).toEqual(initialAvccFallback);
  });

  test("once fallen back, further timeouts are idempotent", () => {
    const once = run(["timeout"]);
    expect(avccFallbackReducer(once, "timeout")).toEqual(once);
  });
});

describe("avccStartupFallbackAllowed", () => {
  test("a loopback page gets the short startup window", () => {
    for (const host of ["localhost", "127.0.0.1", "127.0.0.2", "[::1]", "app.localhost", "localhost.", "app.localhost.", "LOCALHOST."]) {
      expect(avccStartupFallbackAllowed(host)).toBe(true);
    }
  });

  test("a tunneled or proxied page does not", () => {
    // Cloudflare quick tunnels can hold the first frames past the startup
    // window; MJPEG over the same tunnel is the worse path.
    for (const host of ["calm-dog.trycloudflare.com", "sim.example.com", "192.168.1.20", "mac.tail1234.ts.net", "sim.example.com.", "localhost..", "notlocalhost."]) {
      expect(avccStartupFallbackAllowed(host)).toBe(false);
    }
  });
});
