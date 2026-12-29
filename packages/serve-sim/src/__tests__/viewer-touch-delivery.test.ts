import { describe, expect, test } from "bun:test";
import { DeviceSession, type DeviceSessionDependencies } from "../device-session";

// Browser viewers stamp touches with `t`. Unlike CLI frames, theirs are paced,
// and a finger left down by a vanished viewer is lifted.

type Hid = DeviceSessionDependencies["hid"];

function setup() {
  const touches: Array<[string, number]> = [];
  const pairs: string[] = [];
  const contacts: Array<[down: boolean, ...fingers: Array<[id: number, x: number]>]> = [];
  /** Whether the guest gets a multi-touch frame. */
  const delivery = { touches: (_down: boolean) => true };
  const hid = {
    touch: async (type: string, x: number) => { touches.push([type, x]); return true; },
    multiTouch: async (type: string) => { pairs.push(type); return true; },
    touches: async (fingers: Array<{ id: number; x: number }>, down: boolean) => {
      contacts.push([down, ...fingers.map(({ id, x }): [number, number] => [id, x])]);
      return delivery.touches(down);
    },
  } as unknown as Hid;
  const session = new DeviceSession("VIEWER-UDID", {
    capture: {
      start: async () => {},
      stop: async () => {},
      subscribeMjpeg: async () => () => {},
      subscribeAvcc: async () => () => {},
      subscribeSize: async () => () => {},
      snapshotJpeg: async () => null,
      setPreferredScreenSize: async () => {},
    },
    hid,
    readDeviceHubInputShadowed: async () => null,
  });
  const connect = () => {
    const handlers: Record<string, (data: Buffer) => void> = {};
    const sent: Buffer[] = [];
    session.attachHidSocket({
      send: (frame: Buffer) => { sent.push(frame); },
      close() {},
      on: (event: string, cb: (data: Buffer) => void) => { handlers[event] = cb; },
    } as never);
    return {
      sent,
      send: (tag: number, body: object) =>
        handlers.message!(Buffer.concat([Buffer.from([tag]), Buffer.from(JSON.stringify(body))])),
      drop: () => handlers.close!(Buffer.alloc(0)),
    };
  };
  return { connect, touches, pairs, contacts, delivery };
}

const wait = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

describe("viewer touch delivery", () => {
  test("a dropped viewer's finger is lifted where it was", async () => {
    const { connect, touches } = setup();
    const ws = connect();
    ws.send(0x03, { type: "begin", x: 0.2, y: 0.5, t: 0 });
    ws.send(0x03, { type: "move", x: 0.3, y: 0.5, t: 0 });
    await wait();
    ws.drop();
    await wait();
    expect(touches).toEqual([["begin", 0.2], ["move", 0.3], ["end", 0.3]]);
  });

  test("a reconnected viewer's touch first lifts the finger its old socket left down", async () => {
    const { connect, touches } = setup();
    const old = connect();
    old.send(0x03, { type: "begin", x: 0.2, y: 0.5, t: 0 });
    await wait();
    connect().send(0x03, { type: "begin", x: 0.8, y: 0.5, t: 0 });
    await wait();
    old.drop(); // the dead socket's close arrives late and must not end the new touch
    await wait();
    expect(touches).toEqual([["begin", 0.2], ["end", 0.2], ["begin", 0.8]]);
  });

  test("two fingers are lifted too, and a finished touch is not lifted twice", async () => {
    const { connect, pairs, touches } = setup();
    const ws = connect();
    ws.send(0x03, { type: "begin", x: 0.2, y: 0.5, t: 0 });
    ws.send(0x03, { type: "end", x: 0.2, y: 0.5, t: 0 });
    ws.send(0x05, { type: "begin", x1: 0.2, y1: 0.5, x2: 0.8, y2: 0.5, t: 0 });
    await wait();
    ws.drop();
    await wait();
    expect(pairs).toEqual(["begin", "end"]);
    expect(touches.map(([type]) => type)).toEqual(["begin", "end"]);
  });

  test("fingers join and leave a gesture on their own", async () => {
    const { connect, touches, contacts } = setup();
    const ws = connect();
    const pair = { x1: 0, y1: 0, x2: 0, y2: 0, t: 0 };
    ws.send(0x03, { type: "begin", x: 0.4, y: 0.5, t: 0 });
    ws.send(0x05, { type: "move", ...pair, touches: [{ id: 1, x: 0.4, y: 0.5 }, { id: 2, x: 0.6, y: 0.5 }] });
    ws.send(0x05, { type: "end", ...pair, touches: [{ id: 2, x: 0.7, y: 0.5 }] });
    ws.send(0x05, { type: "end", ...pair, touches: [] });
    await wait();
    expect(touches).toEqual([["begin", 0.4]]); // never lifted by the join
    expect(contacts).toEqual([
      [true, [1, 0.4], [2, 0.6]],
      [true, [2, 0.7]],
      // Finger 1 left first, but unless the last lift names it too the guest
      // keeps it, and the next pinch is a pan.
      [false, [2, 0.7], [1, 0.4]],
    ]);
    ws.drop();
    await wait();
    expect(contacts).toHaveLength(3);
  });

  test("a viewer that vanishes with one finger of a pinch still down has it lifted", async () => {
    const { connect, contacts } = setup();
    const ws = connect();
    const pair = { x1: 0, y1: 0, x2: 0, y2: 0, t: 0 };
    ws.send(0x03, { type: "begin", x: 0.4, y: 0.5, t: 0 });
    ws.send(0x05, { type: "move", ...pair, touches: [{ id: 1, x: 0.4, y: 0.5 }, { id: 2, x: 0.6, y: 0.5 }] });
    ws.send(0x05, { type: "end", ...pair, touches: [{ id: 2, x: 0.7, y: 0.5 }] });
    await wait();
    ws.drop();
    await wait();
    expect(contacts.at(-1)).toEqual([false, [2, 0.7], [1, 0.4]]);
  });

  const pair = { x1: 0, y1: 0, x2: 0, y2: 0 };
  const one = { id: 1, x: 0.4, y: 0.5 };
  const two = { id: 2, x: 0.6, y: 0.5 };
  const acks = (sent: Buffer[]) => sent
    .filter((frame) => frame[0] === 0x84)
    .map((frame) => (JSON.parse(frame.subarray(1).toString()) as { ok: boolean }).ok);

  test("a failed lift is not forgotten: trying again reaches the guest", async () => {
    const { connect, contacts, touches, delivery } = setup();
    const ws = connect();
    ws.send(0x05, { type: "move", ...pair, touches: [one, two], ack: 1 });
    await wait();
    delivery.touches = () => false;
    ws.send(0x05, { type: "end", ...pair, touches: [], ack: 2 });
    await wait();
    // The first finger is also lifted on its own, with the plain touch message.
    expect(touches).toEqual([["end", 0.4]]);
    delivery.touches = () => true;
    ws.send(0x05, { type: "end", ...pair, touches: [], ack: 3 });
    await wait();
    expect(contacts.at(-1)).toEqual([false, [1, 0.4], [2, 0.6]]);
  });

  test("a finger is released even when multi-touch frames never reach the guest", async () => {
    const { connect, touches, contacts, delivery } = setup();
    delivery.touches = () => false;
    const ws = connect();
    ws.send(0x03, { type: "begin", x: 0.4, y: 0.5, t: 0 });
    await wait();
    ws.send(0x05, { type: "move", ...pair, t: 0, touches: [one, two] });
    await wait();
    ws.send(0x05, { type: "end", ...pair, t: 0, touches: [] });
    await wait();
    // Finger 1, which the guest really holds, comes first.
    expect(contacts.at(-1)).toEqual([false, [1, 0.4], [2, 0.6]]);
    expect(touches).toEqual([["begin", 0.4], ["end", 0.4]]);
  });

  test("a late release never ends a touch that began after it", async () => {
    const { connect, touches, delivery } = setup();
    const ws = connect();
    ws.send(0x05, { type: "move", ...pair, touches: [one, two] });
    await wait();
    delivery.touches = () => false;
    ws.send(0x05, { type: "end", ...pair, touches: [] });
    ws.send(0x03, { type: "begin", x: 0.8, y: 0.5 });
    await wait();
    expect(touches).toEqual([["begin", 0.8]]);
  });

  test("contacts the digitizer cannot hold are refused and leave the others tracked", async () => {
    const { connect, contacts, pairs } = setup();
    const ws = connect();
    ws.send(0x05, { type: "move", ...pair, touches: [one] });
    const six = [1, 2, 3, 4, 5, 5].map((id) => ({ ...one, id }));
    const bad = [[{ ...one, id: 6 }], [{ ...one, id: 0 }], [{ ...one, id: 1.5 }], [one, one], six, [null], "x"];
    bad.forEach((touches, i) => ws.send(0x05, { type: "move", ...pair, touches, ack: i + 1 }));
    await wait();
    expect(acks(ws.sent)).toEqual(bad.map(() => false));
    ws.send(0x05, { type: "end", ...pair, touches: [] });
    await wait();
    expect(contacts).toEqual([[true, [1, 0.4]], [false, [1, 0.4]]]);
    expect(pairs).toEqual([]);
  });

  test("CLI touches (no `t`) may still span connections", async () => {
    const { connect, touches } = setup();
    const ws = connect();
    ws.send(0x03, { type: "begin", x: 0.2, y: 0.5 });
    await wait();
    ws.drop();
    await wait();
    expect(touches).toEqual([["begin", 0.2]]);
  });

  test("a burst is spread out over the gesture's own duration", async () => {
    const { connect, touches } = setup();
    const ws = connect();
    ws.send(0x03, { type: "begin", x: 0.2, y: 0.5, t: 0 });
    ws.send(0x03, { type: "end", x: 0.2, y: 0.5, t: 80 });
    await wait(20);
    expect(touches).toHaveLength(1);
    await wait(120);
    expect(touches).toHaveLength(2);
  });

  test("pings are echoed", () => {
    const { connect } = setup();
    const ws = connect();
    ws.send(0x10, {});
    expect(ws.sent.at(-1)![0]).toBe(0x10);
  });
});
