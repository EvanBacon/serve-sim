import { useEffect, useState, type CSSProperties } from "react";
import { inkText } from "../utils/theme.js";

export const STREAM_FADE_MS = 320;

/**
 * Covers the screen with a shimmer until the first picture, then fades out over
 * it. The picture itself is never faded, so nothing dims on the way in. The
 * sweep lives in global.css (`.stream-shimmer`), where reduced motion stops it.
 */
export function StreamLoader({ ready, style }: { ready: boolean; style?: CSSProperties }) {
  const [gone, setGone] = useState(ready);
  useEffect(() => {
    if (!ready) {
      setGone(false);
      return;
    }
    const timer = setTimeout(() => setGone(true), STREAM_FADE_MS);
    return () => clearTimeout(timer);
  }, [ready]);

  if (ready && gone) return null;
  return (
    <div
      className="stream-shimmer"
      data-testid="stream-loader"
      role="status"
      style={{
        ...style,
        position: "absolute",
        inset: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        opacity: ready ? 0 : 1,
        transition: `opacity ${STREAM_FADE_MS}ms ease-out`,
        // Once there is a picture, touches belong to it.
        pointerEvents: ready ? "none" : undefined,
      }}
    >
      <span style={{ position: "relative", color: inkText(0.55), fontSize: 14 }}>Connecting…</span>
    </div>
  );
}
