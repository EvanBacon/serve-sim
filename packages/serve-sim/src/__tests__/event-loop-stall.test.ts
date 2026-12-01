import { expect, test } from "bun:test";
import { loopStallMs, startEventLoopStallLog } from "../event-loop-stall";

test("a tick under the report threshold is not a stall", () => {
  expect(loopStallMs(1_000, 1_999)).toBeUndefined();
});

test("a tick at least the threshold late reports how late it ran", () => {
  expect(loopStallMs(1_000, 2_000)).toBe(1_000);
  expect(loopStallMs(1_000, 4_500)).toBe(3_500);
});

test("disabled, it schedules nothing and logs nothing", () => {
  const logged: number[] = [];
  const stop = startEventLoopStallLog((ms) => logged.push(ms), false);
  stop();
  expect(logged).toEqual([]);
});

test("enabled, a blocked loop is logged once it can run again", async () => {
  const logged: number[] = [];
  const stop = startEventLoopStallLog((ms) => logged.push(ms), true);
  const until = Date.now() + 1_400;
  while (Date.now() < until) {} // block the loop
  await new Promise((r) => setTimeout(r, 400));
  stop();
  // A loaded runner can add another stall during the wait; the block itself must be first.
  expect(logged.length).toBeGreaterThanOrEqual(1);
  expect(logged[0]).toBeGreaterThanOrEqual(1_000);
});
