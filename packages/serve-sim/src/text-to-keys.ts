// Sends the key events of us-keyboard.ts to a serve-sim WS endpoint.

import WebSocket from "ws";
import type { KeyEvent } from "./us-keyboard";

export { textToKeyEvents, UnsupportedCharacterError, type KeyEvent } from "./us-keyboard";

/** Send a sequence of key events to a serve-sim WS endpoint using the 0x06
 *  (WS_MSG_KEY) opcode. Each event is sent as one binary frame. */
export async function sendKeyEventsToWs(
  wsUrl: string,
  events: ReadonlyArray<KeyEvent>,
  // iOS coalesces events that arrive in the same tick, so a small gap keeps
  // long strings reliable without making the command noticeably slow.
  perEventDelayMs = 4,
  headers: Record<string, string> = {},
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { headers });
    ws.binaryType = "arraybuffer";

    ws.onopen = async () => {
      try {
        for (const ev of events) {
          const json = new TextEncoder().encode(JSON.stringify(ev));
          const msg = new Uint8Array(1 + json.length);
          msg[0] = 0x06; // WS_MSG_KEY
          msg.set(json, 1);
          ws.send(msg);
          if (perEventDelayMs > 0) {
            await new Promise((r) => setTimeout(r, perEventDelayMs));
          }
        }
        setTimeout(() => { ws.close(); resolve(); }, 50);
      } catch (err) {
        ws.close();
        reject(err);
      }
    };

    ws.onerror = () => {
      reject(new Error(`WebSocket connection failed: ${wsUrl}`));
    };
  });
}
