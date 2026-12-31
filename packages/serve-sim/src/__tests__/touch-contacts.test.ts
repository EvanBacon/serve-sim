import { describe, expect, test } from "bun:test";
import { TouchContacts, type MultiTouch, type SingleTouch } from "../client/utils/touch-contacts";

function setup() {
  const sent: Array<SingleTouch | MultiTouch> = [];
  const push = (touch: SingleTouch | MultiTouch) => { sent.push(touch); };
  return { contacts: new TouchContacts({ single: push, multi: push }), sent };
}
const at = (x: number, y = 0.5) => ({ x, y });
const ids = (touch: SingleTouch | MultiTouch) => "touches" in touch ? touch.touches!.map(({ id }) => id) : null;

describe("TouchContacts", () => {
  test("a second finger joins without lifting the first", () => {
    const { contacts, sent } = setup();
    contacts.press(70, at(0.4), 1);
    contacts.press(71, at(0.6), 2);
    contacts.move([[70, at(0.3)], [71, at(0.7)]], 3);
    expect(sent).toEqual([
      { type: "begin", x: 0.4, y: 0.5, t: 1 },
      { type: "move", x1: 0.4, y1: 0.5, x2: 0.6, y2: 0.5, touches: [{ id: 1, x: 0.4, y: 0.5 }, { id: 2, x: 0.6, y: 0.5 }], t: 2 },
      { type: "move", x1: 0.3, y1: 0.5, x2: 0.7, y2: 0.5, touches: [{ id: 1, x: 0.3, y: 0.5 }, { id: 2, x: 0.7, y: 0.5 }], t: 3 },
    ]);
  });

  test("the finger left over keeps its id and keeps dragging until it lifts", () => {
    const { contacts, sent } = setup();
    contacts.press(1, at(0.4));
    contacts.press(2, at(0.6));
    contacts.lift([1]);
    contacts.move([[2, at(0.7)]]);
    contacts.lift([2]);
    expect(sent.slice(2).map((touch) => [touch.type, ids(touch)])).toEqual([["end", [2]], ["end", [2]], ["end", []]]);
    // The next touch is an ordinary one.
    contacts.press(3, at(0.1));
    expect(sent.at(-1)).toEqual({ type: "begin", x: 0.1, y: 0.5 });
  });

  test("a finger that comes back takes the free id, never a held one", () => {
    const { contacts, sent } = setup();
    contacts.press(1, at(0.4));
    contacts.press(2, at(0.6));
    contacts.lift([1]);
    contacts.press(3, at(0.2));
    expect(ids(sent.at(-1)!)!.sort()).toEqual([1, 2]);
    expect(sent.at(-1)!.type).toBe("move");
  });

  test("a two-finger drag reported one finger at a time is sent as one movement", async () => {
    const { contacts, sent } = setup();
    contacts.press(1, at(0.4, 0.5), 1);
    contacts.press(2, at(0.6, 0.5), 2);
    sent.length = 0;
    for (let i = 1; i <= 3; i++) {
      contacts.move([[1, at(0.4, 0.5 - i / 10)]], i * 16);
      contacts.move([[2, at(0.6, 0.5 - i / 10)]], i * 16 + 1);
    }
    expect(sent.map((touch) => (touch as MultiTouch).touches!.map(({ y }) => y))).toEqual([[0.4, 0.4], [0.3, 0.3], [0.2, 0.2]]);
    expect(sent.map(({ t }) => t)).toEqual([17, 33, 49]);
    await Bun.sleep(30);
    expect(sent).toHaveLength(3);
  });

  // iOS Safari dispatches each finger's touchmove on its own when they reach the
  // phone separately: in one frame, a frame apart, or later on a busy page.
  test.each([0, 17, 35])("fingers reported %d ms apart still move together", async (gap) => {
    const { contacts, sent } = setup();
    contacts.press(1, at(0.4, 0.5));
    contacts.press(2, at(0.6, 0.5));
    sent.length = 0;
    for (let i = 1; i <= 4; i++) {
      contacts.move([[1, at(0.4, 0.5 - i / 10)]]);
      await Bun.sleep(gap);
      contacts.move([[2, at(0.6, 0.5 - i / 10)]]);
      await Bun.sleep(gap);
    }
    const ys = sent.map((touch) => (touch as MultiTouch).touches!.map(({ y }) => y));
    expect(ys).toHaveLength(4);
    expect(ys.every(([a, b]) => a === b)).toBe(true);
  });

  test("a finger moving beside one that holds still is not held up by it", () => {
    const { contacts, sent } = setup();
    contacts.press(1, at(0.4));
    contacts.press(2, at(0.6));
    sent.length = 0;
    for (let i = 1; i <= 4; i++) contacts.move([[2, at(0.6 + i / 100)]], i);
    // The first one waits: the other finger may be about to move too.
    expect(sent.map(({ t }) => t)).toEqual([2, 3, 4]);
    // Once it does, they move together again.
    contacts.move([[1, at(0.3)]], 5);
    expect(sent).toHaveLength(3);
    contacts.move([[2, at(0.7)]], 6);
    expect(sent.slice(3).map((touch) => [(touch as MultiTouch).x1, (touch as MultiTouch).x2])).toEqual([[0.3, 0.7]]);
  });

  test("a last move with no other to follow is still sent", async () => {
    const { contacts, sent } = setup();
    contacts.press(1, at(0.4));
    contacts.press(2, at(0.6));
    sent.length = 0;
    contacts.move([[2, at(0.7)]]);
    await Bun.sleep(80);
    expect(sent.map((touch) => (touch as MultiTouch).x2)).toEqual([0.7]);
    // The other finger is known to hold still now: a slow drag beside it does not wait each time.
    contacts.move([[2, at(0.8)]]);
    expect(sent).toHaveLength(2);
  });

  test("a move still waiting goes out before the lift, never after it", async () => {
    const { contacts, sent } = setup();
    contacts.press(1, at(0.4));
    contacts.press(2, at(0.6));
    sent.length = 0;
    contacts.move([[1, at(0.3)]]);
    contacts.lift([1]);
    contacts.lift([2]);
    await Bun.sleep(30);
    expect(sent.map((touch) => [(touch as MultiTouch).x1, ids(touch)])).toEqual([[0.3, [1, 2]], [0.6, [2]], [0.6, []]]);
  });

  test("a lift that was never reported is made up", () => {
    const { contacts, sent } = setup();
    contacts.press(1, at(0.4));
    contacts.liftOthers([]);
    contacts.liftOthers([]);
    expect(sent.map(({ type }) => type)).toEqual(["begin", "end"]);
  });

  test("an edge swipe keeps its edge", () => {
    const { contacts, sent } = setup();
    contacts.press(1, { ...at(0.5, 0.99), edge: 3 });
    contacts.move([[1, at(0.5, 0.6)]]);
    contacts.lift([1]);
    expect(sent.map((touch) => (touch as SingleTouch).edge)).toEqual([3, 3, 3]);
  });

  test("no more fingers than one hand", () => {
    const { contacts } = setup();
    for (let i = 0; i < 8; i++) contacts.press(i, at(i / 10));
    expect(contacts.points).toHaveLength(5);
  });
});
