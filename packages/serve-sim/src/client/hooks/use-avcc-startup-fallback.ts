import { useEffect } from "react";
import {
  AVCC_FRAME_TIMEOUT_MS,
  AVCC_REMOTE_FRAME_TIMEOUT_MS,
  avccStartupFallbackAllowed,
  type AvccFallbackEvent,
} from "../avcc-fallback";
import { AVCC_WS_HANDSHAKE_TIMEOUT_MS } from "../simulator/use-avcc-stream";

/**
 * The AVCC startup window for a page served from `pageHostname`. On loopback a
 * hung WebSocket upgrade (up to {@link AVCC_WS_HANDSHAKE_TIMEOUT_MS}) doesn't
 * count against it, so the GET fallback still gets the full
 * {@link AVCC_FRAME_TIMEOUT_MS} to paint its seed. Remote pages get the long
 * {@link AVCC_REMOTE_FRAME_TIMEOUT_MS} safety net.
 */
export function avccStartupWindowMs(pageHostname: string): number {
  return avccStartupFallbackAllowed(pageHostname)
    ? AVCC_WS_HANDSHAKE_TIMEOUT_MS + AVCC_FRAME_TIMEOUT_MS
    : AVCC_REMOTE_FRAME_TIMEOUT_MS;
}

/**
 * One-shot AVCC startup window: while `active`, dispatch `"timeout"` after
 * {@link avccStartupWindowMs} (the reducer ignores it once a frame landed, so a
 * stream that is painting never falls back). Re-armed when `streamUrl` changes.
 */
export function useAvccStartupFallback({
  active,
  streamUrl,
  pageHostname,
  dispatch,
}: {
  active: boolean;
  streamUrl: string | undefined;
  pageHostname: string;
  dispatch: (event: AvccFallbackEvent) => void;
}): void {
  const windowMs = avccStartupWindowMs(pageHostname);
  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(() => dispatch("timeout"), windowMs);
    return () => clearTimeout(timer);
  }, [active, windowMs, streamUrl, dispatch]);
}
