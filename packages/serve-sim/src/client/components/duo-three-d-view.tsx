import { useMjpegStream } from "../hooks/use-mjpeg-stream";
import { useEffect, useRef, useState } from "react";
import type { DuoProjection } from "../../duo-renderer";
import { pointOnDuoScreen } from "../utils/duo-projection";

import { duoHardwarePositions, duoPoseKey } from "../utils/duo-controls-position";
import { duoHardwareKeys, HardwareKey } from "./duo-hardware-controls";

import type { StreamConfig } from "../types";
import { beginDuoTouch } from "../utils/duo-home-gesture";
import { TouchContacts, type MultiTouch, type SingleTouch } from "../utils/touch-contacts";
import type { StreamError } from "../utils/stream-retry";
import { StreamLoader } from "../simulator/stream-loader";
import { StreamErrorPanel } from "./stream-error-panel";
import { simEndpoint } from "../utils/sim-endpoint";
export function DuoThreeDView({ url, projection, onTouch, onMultiTouch, onError, onHardwarePress, onStreamingChange, onStreamError, screenConfig, children }: {
  children?: React.ReactNode;
  /** Latest stream failure (503 reason, empty response), or null once frames flow. */
  onStreamError?: (error: StreamError | null) => void;
  screenConfig: StreamConfig;
  onError?: () => void;
  onStreamingChange: (streaming: boolean) => void;
  onHardwarePress: React.ComponentProps<typeof HardwareKey>["onPress"];
  url: string; projection: DuoProjection | null;
  onTouch: (event: SingleTouch) => void;
  onMultiTouch: (event: MultiTouch) => void;
}) {
  const hardwarePositions = duoHardwarePositions(projection);
  const poseKey = duoPoseKey(projection);
  const [settledPose, setSettledPose] = useState<string | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => setSettledPose(poseKey), 220);
    return () => clearTimeout(timer);
  }, [poseKey]);
  const controlsVisible = projection != null && settledPose === poseKey;
  const image = useRef<HTMLImageElement | null>(null);
  const { subscribeFrame, error: streamError } = useMjpegStream(url, onStreamingChange);
  const streamErrorHandler = useRef(onStreamError);
  streamErrorHandler.current = onStreamError;
  useEffect(() => { streamErrorHandler.current?.(streamError); }, [streamError]);
  // Unmounting (leaving a foldable) must not leave the last error showing.
  useEffect(() => () => streamErrorHandler.current?.(null), []);
  // The stream whose picture has decoded; a blob URL alone is not a picture yet.
  const [pictureUrl, setPictureUrl] = useState<string | null>(null);
  const hasPicture = pictureUrl === url;
  const errorHandler = useRef(onError);
  errorHandler.current = onError;
  useEffect(() => {
    let currentUrl: string | null = null;
    const watchdog = setTimeout(() => errorHandler.current?.(), 12000);
    const unsubscribe = subscribeFrame((blobUrl) => {
      clearTimeout(watchdog);
      const previous = currentUrl;
      currentUrl = blobUrl;
      if (image.current) image.current.src = blobUrl;
      if (previous) URL.revokeObjectURL(previous);
    });
    return () => {
      clearTimeout(watchdog);
      unsubscribe();
      if (currentUrl) URL.revokeObjectURL(currentUrl);
    };
  }, [subscribeFrame, url]);
  const senders = useRef({ single: onTouch, multi: onMultiTouch });
  senders.current = { single: onTouch, multi: onMultiTouch };
  const [contacts] = useState(() => new TouchContacts({
    single: (touch) => senders.current.single(touch),
    multi: (touch) => senders.current.multi(touch),
  }));
  useEffect(() => () => contacts.liftOthers([]), [contacts]);
  const point = (event: React.PointerEvent<HTMLDivElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    return pointOnDuoScreen(projection, (event.clientX - bounds.left) / bounds.width, (event.clientY - bounds.top) / bounds.height);
  };
  const end = (event: React.PointerEvent<HTMLDivElement>) => {
    contacts.lift([event.pointerId], event.timeStamp);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };
  return <div aria-label="Interactive 3D iPhone Duo" className="relative w-full h-full bg-transparent select-none" style={{ touchAction: "none", cursor: "pointer", userSelect: "none", WebkitUserSelect: "none" }}
    onPointerDown={(event) => {
      if (event.button !== 0) return;
      const hit = point(event);
      if (!hit) return;
      event.preventDefault();
      // Only a lone finger can swipe home.
      contacts.press(event.pointerId, contacts.points.length === 0 ? beginDuoTouch(hit, screenConfig) : hit, event.timeStamp);
      event.currentTarget.setPointerCapture(event.pointerId);
    }}
    onPointerMove={(event) => {
      if (!contacts.get(event.pointerId)) return;
      const hit = point(event);
      if (hit) contacts.move([[event.pointerId, hit]], event.timeStamp);
    }} onPointerUp={end} onPointerCancel={end}>
    {/* No picture until the first frame: hide the element so a failure shows the reason, not a broken image.
        Keyed so a late load from the previous stream can't count for this one. */}
    <img key={url} ref={image} onLoad={() => setPictureUrl(url)} onError={onError} alt="Live 3D iPhone Duo" draggable={false} className="block w-full h-full object-contain pointer-events-none bg-transparent" style={hasPicture ? undefined : { visibility: "hidden" }} />
    {!streamError && <StreamLoader ready={hasPicture} style={{ borderRadius: 32 }} />}
    {streamError && <StreamErrorPanel
      title="3D view unavailable"
      error={streamError}
      diagnosticsEndpoint={window.__SIM_PREVIEW__?.diagnosticsEndpoint ?? simEndpoint("api/diagnostics")}
    />}
    {children}
    {controlsVisible && hardwarePositions.map((position) => <div
      key={position.key}
      className="duo-hardware-anchor"
      style={{ left: `${position.x * 100}%`, top: `${position.y * 100}%`, transform: `rotate(${position.angle}deg)` }}
    >
      <div className="duo-hardware-region">
        <HardwareKey value={duoHardwareKeys[position.key]!} iconRotation={-position.angle} onPress={onHardwarePress} />
      </div>
    </div>)}
  </div>;
}
