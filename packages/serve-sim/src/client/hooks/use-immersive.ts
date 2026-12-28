import { useCallback, useEffect, useState } from "react";

type FullscreenRoot = HTMLElement & { webkitRequestFullscreen?: () => void };
type FullscreenDocument = Document & { webkitFullscreenElement?: Element | null; webkitExitFullscreen?: () => void };

function fullscreenElement(): Element | null {
  const doc = document as FullscreenDocument;
  return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
}

/**
 * Fullscreen for the simulator. `immersive` always maximizes the device in the
 * page; the Fullscreen API additionally hides the browser UI where it exists
 * (iPhone Safari has none for elements, so there the page layout is all of it).
 */
export function useImmersive(): { immersive: boolean; enter: () => void; exit: () => void } {
  const [immersive, setImmersive] = useState(false);

  const enter = useCallback(() => {
    setImmersive(true);
    const root = document.documentElement as FullscreenRoot;
    // A refusal is fine: the in-page layout still applies.
    if (root.requestFullscreen) void root.requestFullscreen({ navigationUI: "hide" }).catch(() => {});
    else root.webkitRequestFullscreen?.();
  }, []);

  const exit = useCallback(() => {
    setImmersive(false);
    if (!fullscreenElement()) return;
    const doc = document as FullscreenDocument;
    if (doc.exitFullscreen) void doc.exitFullscreen().catch(() => {});
    else doc.webkitExitFullscreen?.();
  }, []);

  // Leaving through the browser (Android back, Esc) leaves immersive too.
  useEffect(() => {
    const onChange = () => { if (!fullscreenElement()) setImmersive(false); };
    const events = ["fullscreenchange", "webkitfullscreenchange"];
    for (const type of events) document.addEventListener(type, onChange);
    return () => { for (const type of events) document.removeEventListener(type, onChange); };
  }, []);

  return { immersive, enter, exit };
}
