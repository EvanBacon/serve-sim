import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { Window } from "happy-dom";
import { WS_MSG_PING, openInputSocket, type InputSocket } from "../client/utils/input-socket";

const GLOBALS = ["window", "document", "WebSocket"] as const;
let sockets: FakeSocket[] = [];

class FakeSocket {
  static readonly OPEN = 1;
  readyState = 0;
  binaryType = "blob";
  sent: number[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((ev: { data: ArrayBuffer }) => void) | null = null;
  constructor(readonly url: string) { sockets.push(this); }
  send(data: ArrayBuffer) { this.sent.push(new Uint8Array(data)[0]!); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.(); }
  receive(tag: number) { this.onmessage?.({ data: new Uint8Array([tag]).buffer }); }
}

let dom: Window;
let previous: Map<string, unknown>;
let input: InputSocket;
let current: unknown;
let messages: number;

beforeEach(() => {
  dom = new Window({ url: "https://example.trycloudflare.com/" });
  previous = new Map(GLOBALS.map((name) => [name, (globalThis as Record<string, unknown>)[name]]));
  Object.assign(globalThis, { window: dom, document: dom.document, WebSocket: FakeSocket });
  jest.useFakeTimers();
  sockets = [];
  messages = 0;
  input = openInputSocket({
    url: "wss://example/ws",
    onSocket: (ws) => { current = ws; },
    onOpen: () => {},
    onMessage: () => { messages++; },
  });
});

afterEach(async () => {
  input.close();
  jest.useRealTimers();
  await dom.happyDOM.abort();
  for (const [name, value] of previous) (globalThis as Record<string, unknown>)[name] = value;
});

describe("openInputSocket", () => {
  test("replaces a socket whose handshake never completes", () => {
    jest.advanceTimersByTime(4_999);
    expect(sockets).toHaveLength(1);
    jest.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);
    expect(current).toBe(sockets[1]);
  });

  test("replaces an open socket that stops answering", () => {
    sockets[0]!.open();
    sockets[0]!.receive(WS_MSG_PING);
    jest.advanceTimersByTime(5_000); // heartbeat
    expect(sockets[0]!.sent).toEqual([WS_MSG_PING, WS_MSG_PING]);
    jest.advanceTimersByTime(4_000);
    expect(sockets).toHaveLength(2);
  });

  test("a touch on a dead socket finds out within two seconds", () => {
    sockets[0]!.open();
    sockets[0]!.receive(WS_MSG_PING);
    input.check();
    jest.advanceTimersByTime(2_000);
    expect(sockets).toHaveLength(2);
  });

  test("keeps a socket that answers", () => {
    sockets[0]!.open();
    for (let i = 0; i < 20; i++) {
      sockets[0]!.receive(WS_MSG_PING);
      jest.advanceTimersByTime(1_000);
    }
    expect(sockets).toHaveLength(1);
    expect(messages).toBe(0); // pongs are not passed on
  });

  test("does not churn against a server that never learned to answer", () => {
    sockets[0]!.open();
    jest.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(1);
  });

  test("reconnects after a close, at once when the network returns, and not after close()", () => {
    sockets[0]!.open();
    sockets[0]!.onclose?.();
    expect(current).toBeNull();
    dom.dispatchEvent(new dom.Event("online"));
    expect(sockets).toHaveLength(2);
    sockets[1]!.onclose?.();
    jest.advanceTimersByTime(1_000);
    expect(sockets).toHaveLength(3);
    input.close();
    jest.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(3);
  });
});
