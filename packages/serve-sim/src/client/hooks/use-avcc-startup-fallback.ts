import { useEffect } from "react";
import {
  AVCC_FRAME_TIMEOUT_MS,
  avccStartupFallbackAllowed,
  type AvccFallbackEvent,
} from "../avcc-fallback";

/**
 * One-shot AVCC startup window: while `active`, dispatch `"timeout"` after
 * {@link AVCC_FRAME_TIMEOUT_MS} (the reducer ignores it once a frame landed).
 * Re-armed when `streamUrl` changes. Only on a loopback page — through a
 * tunnel/proxy the first frames can arrive late and MJPEG is the worse path,
 * so AVCC keeps retrying there instead (see {@link avccStartupFallbackAllowed}).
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
  const allowed = avccStartupFallbackAllowed(pageHostname);
  useEffect(() => {
    if (!active || !allowed) return;
    const timer = setTimeout(() => dispatch("timeout"), AVCC_FRAME_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [active, allowed, streamUrl, dispatch]);
}
