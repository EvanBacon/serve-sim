import createDebug from "debug";

/**
 * `DEBUG=serve-sim:loop` logs when the preview server's event loop was blocked.
 * Every HTTP route, WebSocket ack and stream frame shares that loop, so a stall
 * looks like a hung CLI or a viewer stuck on "Connecting…". On the macos-26 CI
 * runner `/api` took 1.7s to over 3s right after a simulator reboot; this says
 * whether the loop or something downstream was slow.
 */
export const debugLoop = createDebug("serve-sim:loop");

export const LOOP_STALL_TICK_MS = 250;
export const LOOP_STALL_REPORT_MS = 1_000;

/** How long past its due time a tick ran, when that is at least `reportMs`; otherwise undefined. */
export function loopStallMs(expectedAt: number, firedAt: number, reportMs = LOOP_STALL_REPORT_MS): number | undefined {
  const late = firedAt - expectedAt;
  return late >= reportMs ? late : undefined;
}

/** Start the stall log if `serve-sim:loop` is enabled. Returns a stop function. */
export function startEventLoopStallLog(
  log: (stalledMs: number) => void = (ms) => debugLoop("event loop was blocked for %dms", ms),
  enabled: boolean = debugLoop.enabled,
  now: () => number = Date.now,
): () => void {
  if (!enabled) return () => {};
  let expectedAt = now() + LOOP_STALL_TICK_MS;
  const timer = setInterval(() => {
    const firedAt = now();
    const stalled = loopStallMs(expectedAt, firedAt);
    if (stalled !== undefined) log(stalled);
    expectedAt = firedAt + LOOP_STALL_TICK_MS;
  }, LOOP_STALL_TICK_MS);
  timer.unref();
  return () => clearInterval(timer);
}
