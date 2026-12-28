import { describe, expect, test } from "bun:test";
import { TouchPacer } from "../touch-pacer";

function harness() {
  let now = 0;
  let timers: Array<{ at: number; fn: () => void }> = [];
  const ran: Array<[string, number]> = [];
  const pacer = new TouchPacer({
    now: () => now,
    setTimeout: (fn, ms) => { const timer = { at: now + ms, fn }; timers.push(timer); return timer; },
    clearTimeout: (id) => { timers = timers.filter((timer) => timer !== id); },
  });
  return {
    pacer,
    ran,
    touch: (type: string, t: number) => pacer.push(() => ran.push([type, now]), { type, t }),
    advanceTo(ms: number) {
      for (;;) {
        const next = timers.sort((a, b) => a.at - b.at)[0];
        if (!next || next.at > ms) break;
        timers.shift();
        now = next.at;
        next.fn();
      }
      now = ms;
    },
  };
}

describe("TouchPacer", () => {
  test("touches that arrive on time are not delayed", () => {
    const h = harness();
    for (const [type, t] of [["begin", 1000], ["move", 1016], ["end", 1032]] as const) {
      h.advanceTo(t - 1000);
      h.touch(type, t);
    }
    expect(h.ran).toEqual([["begin", 0], ["move", 16], ["end", 32]]);
  });

  test("a swipe delivered in one burst plays back at the finger's pace", () => {
    const h = harness();
    h.advanceTo(400);
    h.touch("begin", 0);
    for (let t = 10; t <= 50; t += 10) h.touch("move", t);
    h.touch("end", 60);
    h.advanceTo(1000);
    expect(h.ran.map(([, at]) => at)).toEqual([400, 410, 420, 430, 440, 450, 460]);
  });

  test("a long-press delivered in one burst is still a long-press", () => {
    const h = harness();
    h.touch("begin", 0);
    h.touch("end", 700);
    h.advanceTo(1000);
    expect(h.ran).toEqual([["begin", 0], ["end", 700]]);
  });

  test("a drag that stalls midway catches up instead of trailing the finger", () => {
    const h = harness();
    h.touch("begin", 0);
    h.advanceTo(1000);
    for (let t = 10; t <= 1000; t += 10) h.touch("move", t);
    h.advanceTo(5000);
    const last = h.ran.at(-1)![1];
    expect(last).toBeGreaterThan(1400);
    expect(last).toBeLessThan(1600); // half of the 990 ms backlog
  });

  test("idle time between gestures is not replayed", () => {
    const h = harness();
    h.advanceTo(5000);
    h.touch("begin", 0);
    h.touch("end", 40);
    h.touch("begin", 4000);
    h.advanceTo(9000);
    expect(h.ran.map(([, at]) => at)).toEqual([5000, 5040, 5090]);
  });

  test("other input keeps its order behind paced touches, and clear drops the rest", () => {
    const h = harness();
    h.touch("begin", 0);
    h.touch("end", 30);
    h.pacer.push(() => h.ran.push(["key", 30]));
    h.advanceTo(100);
    expect(h.ran.map(([name]) => name)).toEqual(["begin", "end", "key"]);
    h.touch("begin", 200);
    h.touch("end", 260);
    h.pacer.clear();
    h.advanceTo(1000);
    expect(h.ran.map(([name]) => name)).toEqual(["begin", "end", "key", "begin"]);
  });

  test("a client clock that restarts (page reload) does not stall input", () => {
    const h = harness();
    h.touch("begin", 90_000);
    h.touch("end", 5);
    expect(h.ran).toHaveLength(2);
  });
});
