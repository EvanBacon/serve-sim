import { DuoThreeDView } from "./components/duo-three-d-view";
import type { DuoProjection } from "../duo-renderer";
import { DeviceHingeControls } from "./components/device-hinge-controls";
import { createRoot } from "react-dom/client";
import {
  useCallback,
  useEffect,
  useReducer,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  SimulatorView,
  digitalCrownDeltaFromWheel,
  displayStreamConfig,
  fallbackScreenSize,
  screenBorderRadius,
  SimulatorToolbar,
  getDeviceType,
  simulatorAspectRatio,
  simulatorMaxWidth,
  ROTATE_LEFT_CYCLE,
  ROTATE_RIGHT_CYCLE,
  type DeviceType,
  type SimulatorOrientation,
  type StreamConfig,
} from "./simulator";

import { Globe, Maximize2, PanelRight, Upload } from "lucide-react";
import { ReloadIcon } from "./icons";
import { AxDomOverlay } from "./components/ax-dom-overlay";
import { AxStateProvider } from "./components/ax-state-provider";
import { AxToolbarButton } from "./components/ax-toolbar-button";
import { ChromeToolbarButton } from "./components/chrome-toolbar-button";
import { DeviceSidebarToggle } from "./components/device-sidebar-toggle";
import { DevicePlaceholder } from "./components/device-placeholder";
import { DeviceKitChrome, type ChromeButtonPress } from "./components/device-chrome-frame";
import { DeviceRotor, DeviceRotorScreen, useDeviceRotationInFlight } from "./components/device-rotor";
import { deviceChromeLayout, deviceRotationDegrees, isOrientationConfirmed } from "./utils/device-rotation";
import { usePrefersReducedMotion } from "./hooks/use-prefers-reduced-motion";
import { GridPanel } from "./components/grid-panel";
import { ResizeHandle } from "./components/resize-handle";
import { SimulatorResizeCornerHandle } from "./components/simulator-resize-corner-handle";
import { toast } from "sonner";
import { ServeSimToaster } from "./components/app-toasts";
import { SimulatorResizeSizeBadge } from "./components/simulator-resize-size-badge";
import { SimulatorStatusBadge } from "./components/simulator-status-badge";
import { ToolsPanel } from "./components/tools-panel";
import {
  CODEC_PREFERENCE_STORAGE_KEY,
  type CodecPreference,
} from "./components/stream-settings-tool";
import { WebKitDevtoolsPanel } from "./components/webkit-devtools-panel";
import { PhoneKeyboardButton, PhoneKeyboardField, usePhoneKeyboard } from "./components/phone-keyboard";
import { ImmersiveControls } from "./components/immersive-controls";
import { useImmersive } from "./hooks/use-immersive";
import { useMediaDrop } from "./hooks/use-media-drop";
import { useMediaQuery } from "./hooks/use-media-query";
import { useMjpegStream } from "./hooks/use-mjpeg-stream";
import { STREAM_READ_IDLE_MS, type StreamError } from "./utils/stream-retry";
import { useAvccStream } from "./hooks/use-avcc-stream";
import { useResizableWidth } from "./hooks/use-resizable-width";
import { useRecordingToast, useScreenshotToast } from "./hooks/use-screenshot-toast";
import { useScreenRecording } from "./hooks/use-screen-recording";
import { RecordToolbarButton } from "./components/record-toolbar-button";
import {
  PHONE_ACTIONS_BUTTONS_STYLE, PHONE_ACTIONS_PILL_STYLE,
  PHONE_ACTIONS_ROW_CLASS,
  SIM_ACTIONS_BUTTONS_STYLE,
  SIM_ACTIONS_PILL_STYLE,
  SIM_ACTIONS_ROW_CLASS,
} from "./utils/simulator-actions-layout";
import { useSimulatorResize } from "./hooks/use-simulator-resize";
import { useUploadToasts } from "./hooks/use-upload-toasts";
import { useWebKitDevtools } from "./hooks/use-webkit-devtools";
import { useGridDevices } from "./hooks/use-grid-devices";
import type { DeviceDisplayDescriptor, DeviceKitChromeDescriptor } from "./utils/grid";
import { matchDeviceDisplay, screenshotDisplayName } from "../device-displays";
import {
  avccFallbackReducer,
  initialAvccFallback,
} from "./avcc-fallback";
import { useAvccStartupFallback } from "./hooks/use-avcc-startup-fallback";
import { fileExtension } from "./utils/drop";
import { hostAction, noHostShell, openHostEventStream } from "./utils/exec";
import { hidUsageForCode } from "./utils/hid";
import { requestMetroReload } from "./utils/metro-reload-request";
import { PASTE_EVENT_GRACE_MS, PASTE_KEY_EVENTS, isPasteShortcut, stageGuestPasteboard } from "./utils/paste-bridge";
import { canReloadApp, reloadAction } from "./utils/reload-action";
import {
  createSimKeyState,
  isFormControlTarget,
  isHardwareKeyboardShortcut,
  isInteractiveTarget,
  isReloadShortcut,
  isSoftwareKeyboardShortcut,
  keepsNativeButtonKey,
  releaseFocusToSim,
} from "./utils/sim-keyboard";
import {
  DEVICE_SIDEBAR_WIDTH,
  DEVTOOLS_PANEL_WIDTH,
  PANEL_WIDTH,
} from "./utils/panel-widths";
import {
  persistChromeHiddenPreference,
  readChromeHiddenPreference,
  shouldUseDeviceChrome,
  shouldWrapDeviceChrome,
} from "./utils/chrome-visibility";
import { TOUCH_POINTER_QUERY, installBrowserGestureGuard } from "./utils/browser-gesture-guard";
import { openInputSocket, type InputSocket } from "./utils/input-socket";
import { IMMERSIVE_EXIT_SPACE, PHONE_QUERY, immersiveLayout, phoneFrameWidth } from "./utils/phone-layout";
import { proxyPreviewConfigForBrowser } from "./utils/preview-config";
import { selectInitialRightPane } from "../preview-initial-state";
import { simEndpoint, streamConfigFrom } from "./utils/sim-endpoint";
import {
  bindSelectedConfigStream,
  fetchSelectedStreamConfig,
} from "./utils/selected-stream-config";
import {
  SIMULATOR_RESIZE_PAGE_TRANSITION,
  getSimulatorFrameMaxWidth,
  simulatorFrameLayoutTransition,
} from "./utils/simulator-resize";
import {
  flushWsMessageQueue,
  sendOrQueueWsMessage,
  WS_OPEN_READY_STATE,
  type QueuedWsMessage,
} from "./utils/ws-send-queue";

// ─── App ───

type PreviewConfig = NonNullable<Window["__SIM_PREVIEW__"]>;

function previewConfigKey(config: PreviewConfig | null): string {
  return config
    ? `${config.device}:${config.pid}:${config.streamUrl}:${config.wsUrl}`
    : "";
}

function App() {
  const initialState = window.__SIM_PREVIEW__?.initialState;
  const initialRightPane = selectInitialRightPane(initialState?.panes);
  const [config, setConfig] = useState<PreviewConfig | null>(() =>
    proxyPreviewConfigForBrowser(streamConfigFrom(window.__SIM_PREVIEW__), window.location)
  );
  const [streaming, setStreaming] = useState(false);
  // The device the user wants to view. Selecting a row in the sidebar updates
  // this and re-subscribes the SSE below — the main view swaps streams instantly
  // (or shows a Start placeholder) without a full page reload.
  const [selectedUdid, setSelectedUdid] = useState<string | null>(() => {
    const c = streamConfigFrom(window.__SIM_PREVIEW__);
    if (c) return c.device;
    return new URLSearchParams(window.location.search).get("device");
  });
  const [axOverlayEnabled, setAxOverlayEnabled] = useState(false);
  const [devtoolsOpen, setDevtoolsOpen] = useState(initialRightPane === "devtools");
  // Open the sidebar by default when the viewport has room for it beside the
  // simulator; narrow windows keep it collapsed so the device isn't squeezed.
  const [gridOpen, setGridOpen] = useState(() => {
    if (initialState?.panes) return initialState.panes.includes("devices");
    // A phone in landscape is wide enough, but there the sidebar is an overlay.
    if (typeof window === "undefined" || window.matchMedia(PHONE_QUERY).matches) return false;
    return window.innerWidth >= DEVICE_SIDEBAR_WIDTH + 520;
  });
  const phone = useMediaQuery(PHONE_QUERY);
  const fullscreen = useImmersive();
  const { width: gridPanelWidth, onPointerDown: onGridResize } = useResizableWidth(
    "serve-sim:device-sidebar-width",
    DEVICE_SIDEBAR_WIDTH,
    240,
    640,
    "right",
  );
  const [selectedDevtoolsTargetId, setSelectedDevtoolsTargetId] = useState<string | null>(null);

  // Grid device list + boot/shutdown actions, shared by the sidebar and the
  // main placeholder. Endpoints resolve from simEndpoint so this also works in
  // the no-helper empty state (the grid routes are always served).
  const preview = window.__SIM_PREVIEW__;
  const gridApiEndpoint = preview?.gridApiEndpoint ?? simEndpoint("grid/api");
  const gridStartEndpoint = preview?.gridStartEndpoint ?? simEndpoint("grid/api/start");
  const gridShutdownEndpoint = preview?.gridShutdownEndpoint ?? simEndpoint("grid/api/shutdown");
  const [starting, setStarting] = useState<Record<string, boolean>>({});
  const [shuttingDown, setShuttingDown] = useState<Record<string, boolean>>({});
  const [actionErrors, setActionErrors] = useState<Record<string, string | null>>({});
  // Devices we booted from the UI run the npm-published serve-sim helper, which
  // (unlike the local build serving this page) may not serve `/stream.avcc`.
  // Skip the H.264 path for them so the stream paints over MJPEG immediately
  // instead of stalling on the 4s AVCC-fallback window.
  const [uiStarted, setUiStarted] = useState<Set<string>>(() => new Set());
  const hasPending =
    Object.values(starting).some(Boolean) || Object.values(shuttingDown).some(Boolean);
  const {
    devices: gridDevices,
    total: gridTotal,
    refresh: refreshGrid,
    loadMore: loadMoreGrid,
    loadAll: loadAllGrid,
    resetPage: resetGridPage,
    hasMore: gridHasMore,
  } = useGridDevices(gridApiEndpoint, true, hasPending);
  // Re-subscribe the stream SSE the instant the selected device gains (or loses)
  // a helper, so its config lands as soon as it boots rather than waiting on the
  // next filesystem-watch tick — the stream appears sooner after boot.
  const selectedHasHelper = !!(
    selectedUdid && gridDevices?.find((d) => d.device === selectedUdid)?.helper
  );

  const selectDevice = useCallback((udid: string) => {
    setSelectedUdid(udid);
    // On a phone the sidebar covers the device that was just picked.
    if (phone) setGridOpen(false);
    try {
      const u = new URL(window.location.href);
      u.searchParams.set("device", udid);
      window.history.replaceState(null, "", u.toString());
    } catch {}
  }, [phone]);

  const waitForHelper = useCallback(
    async (udid: string, timeoutMs = 20_000): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        try {
          const res = await fetch(gridApiEndpoint, { cache: "no-store" });
          const json = await res.json();
          if ((json.devices ?? []).some((d: any) => d.device === udid && d.helper)) return true;
        } catch {}
        await new Promise((r) => setTimeout(r, 400));
      }
      return false;
    },
    [gridApiEndpoint],
  );

  const startDevice = useCallback(
    async (udid: string) => {
      setStarting((p) => ({ ...p, [udid]: true }));
      setActionErrors((e) => ({ ...e, [udid]: null }));
      try {
        const res = await fetch(gridStartEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ udid }),
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok || !json.ok) {
          setActionErrors((e) => ({ ...e, [udid]: json.error ?? `HTTP ${res.status}` }));
          return;
        }
        setUiStarted((s) => (s.has(udid) ? s : new Set(s).add(udid)));
        // The helper registers asynchronously; once it does, the SSE (subscribed
        // to this udid) delivers its config and the main view starts streaming.
        await waitForHelper(udid);
      } catch (err: any) {
        setActionErrors((e) => ({ ...e, [udid]: err?.message ?? "Request failed" }));
      } finally {
        setStarting((p) => ({ ...p, [udid]: false }));
        refreshGrid();
      }
    },
    [gridStartEndpoint, waitForHelper, refreshGrid],
  );

  const shutdownDevice = useCallback(
    async (udid: string) => {
      setShuttingDown((s) => ({ ...s, [udid]: true }));
      setActionErrors((e) => ({ ...e, [udid]: null }));
      try {
        const res = await fetch(gridShutdownEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ udid }),
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok || !json.ok) {
          setActionErrors((e) => ({ ...e, [udid]: json.error ?? `HTTP ${res.status}` }));
        }
      } catch (err: any) {
        setActionErrors((e) => ({ ...e, [udid]: err?.message ?? "Request failed" }));
      } finally {
        setShuttingDown((s) => ({ ...s, [udid]: false }));
        refreshGrid();
      }
    },
    [gridShutdownEndpoint, refreshGrid],
  );

  // Pick a sensible default device once the grid loads and nothing is selected:
  // prefer a live helper, then a booted sim, then the first available.
  useEffect(() => {
    if (selectedUdid) return;
    if (config?.device) {
      setSelectedUdid(config.device);
      return;
    }
    if (!gridDevices || gridDevices.length === 0) return;
    const pick =
      gridDevices.find((d) => d.helper) ??
      gridDevices.find((d) => d.state === "Booted") ??
      gridDevices[0];
    if (pick) setSelectedUdid(pick.device);
  }, [selectedUdid, config?.device, gridDevices]);

  const applyConfig = useCallback((next: PreviewConfig | null) => {
    setConfig((prev) => {
      next = proxyPreviewConfigForBrowser(streamConfigFrom(next), window.location);
      if (previewConfigKey(prev) === previewConfigKey(next)) return prev;
      if (next) {
        window.__SIM_PREVIEW__ = next;
      } else if (window.__SIM_PREVIEW__) {
        // Keep the minimal injection: the empty state still routes through
        // simEndpoint (basePath) and gates host-shell features (allowExec).
        const { basePath, allowExec } = window.__SIM_PREVIEW__;
        window.__SIM_PREVIEW__ = { basePath, allowExec } as Window["__SIM_PREVIEW__"];
      }
      return next;
    });
  }, []);

  // Subscribe to the selected device's stream config. Re-runs on selection
  // change so switching devices swaps the stream without reloading the page.
  useEffect(() => {
    const eventsUrl = `${simEndpoint("api/events")}${selectedUdid ? `?device=${encodeURIComponent(selectedUdid)}` : ""}`;

    // Server pushes the serve-sim state only when it actually changes (helper
    // boot/shutdown or device selection), so there's no polling loop here.
    const es = openHostEventStream(eventsUrl);
    return bindSelectedConfigStream(es, selectedUdid, applyConfig);
  }, [selectedUdid, selectedHasHelper, applyConfig]);

  // A helper can become visible in the grid before a queued state-stream chunk
  // reaches this selection. Recover directly from /api only while that mismatch
  // exists; healthy streams never poll, and a missed transition self-heals
  // without asking the user to reload.
  useEffect(() => {
    if (!selectedUdid || !selectedHasHelper || config?.device === selectedUdid) return;

    const controller = new AbortController();
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let retryDelay = 750;
    const recover = async () => {
      try {
        const next = await fetchSelectedStreamConfig(simEndpoint("api"), selectedUdid, {
          signal: controller.signal,
        });
        if (!cancelled && next) {
          applyConfig(next);
          return;
        }
      } catch {
        // The next delayed retry handles transient boot/control-channel races.
      }
      if (!cancelled) {
        retryTimer = setTimeout(recover, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 5_000);
      }
    };
    void recover();

    return () => {
      cancelled = true;
      controller.abort();
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [selectedUdid, selectedHasHelper, config?.device, applyConfig]);

  // Selection drives the view: stream when the selected device's helper config
  // has arrived, otherwise a placeholder (connecting / boot-and-start).
  const effectiveUdid = selectedUdid ?? config?.device ?? null;
  const selectedDevice = gridDevices?.find((d) => d.device === effectiveUdid) ?? null;
  const isStreaming = !!config && config.device === effectiveUdid;

  let mainView: ReactNode;
  if (isStreaming && config) {
    mainView = (
      <AppWithConfig
        config={config}
        deviceName={selectedDevice?.name ?? null}
        deviceRuntime={selectedDevice?.runtime ?? null}
        chrome={selectedDevice?.chrome ?? null}
        displays={selectedDevice?.displays ?? null}
        preferMjpeg={uiStarted.has(config.device)}
        axOverlayEnabled={axOverlayEnabled}
        setAxOverlayEnabled={setAxOverlayEnabled}
        devtoolsOpen={devtoolsOpen}
        setDevtoolsOpen={setDevtoolsOpen}
        gridOpen={gridOpen}
        setGridOpen={setGridOpen}
        gridPanelWidth={gridPanelWidth}
        phone={phone}
        fullscreen={fullscreen}
        selectedDevtoolsTargetId={selectedDevtoolsTargetId}
        setSelectedDevtoolsTargetId={setSelectedDevtoolsTargetId}
        streaming={streaming}
        setStreaming={setStreaming}
      />
    );
  } else {
    // Sidebar floats 12px off the left edge; keep a 24px gap to the placeholder.
    // Closed inset matches the right page margin so neither side leaves a rail.
    const leftPad = gridOpen && !phone ? 12 + gridPanelWidth + 24 : 24;
    mainView = (
      <div
        className="h-dvh flex flex-col items-center justify-center gap-3 bg-page font-system box-border [transition:padding_0.25s_ease]"
        style={{ paddingLeft: leftPad, paddingRight: 24 }}
      >
        {selectedDevice ? (
          <DevicePlaceholder
            name={selectedDevice.name}
            runtime={selectedDevice.runtime}
            chrome={selectedDevice.chrome ?? null}
            placeholderAsset={selectedDevice.placeholderAsset ?? null}
            busy={!!selectedDevice.helper || !!starting[selectedDevice.device]}
            busyLabel={selectedDevice.helper ? "Connecting…" : "Starting…"}
            error={actionErrors[selectedDevice.device] ?? null}
            onStart={() => startDevice(selectedDevice.device)}
          />
        ) : (
          <div className="flex flex-col items-center gap-3 text-center">
            <h1 className="text-[18px] m-0 text-ink-90">No simulators available</h1>
            <p className="text-ink-55 text-[14px] max-w-120">
              Create a simulator in Xcode, or start one with{" "}
              <code className="bg-ink/10 px-1.5 py-0.5 rounded text-[13px]">bunx serve-sim --detach</code>.
            </p>
          </div>
        )}
      </div>
    );
  }

  return (
    <>
      {mainView}
      <ServeSimToaster />
      {/* Persistent left device sidebar — overlays every main view so swapping
          streams never remounts (and refetches) the picker. */}
      <GridPanel
        open={gridOpen}
        onClose={() => setGridOpen(false)}
        width={gridPanelWidth}
        side="left"
        devices={gridDevices}
        total={gridTotal}
        hasMore={gridHasMore}
        onLoadMore={loadMoreGrid}
        onLoadAll={loadAllGrid}
        onResetPage={resetGridPage}
        selectedUdid={effectiveUdid}
        onSelect={selectDevice}
        starting={starting}
        shuttingDown={shuttingDown}
        onShutdown={shutdownDevice}
      />
      <ResizeHandle
        panelWidth={gridPanelWidth}
        visible={gridOpen && !phone}
        onPointerDown={onGridResize}
        ariaLabel="Resize simulators sidebar"
        side="left"
      />
      <DeviceSidebarToggle phone={phone} open={gridOpen || (isStreaming && fullscreen.immersive)} onClick={() => setGridOpen(true)} />
    </>
  );
}

interface AppWithConfigProps {
  config: PreviewConfig;
  deviceName: string | null;
  deviceRuntime: string | null;
  chrome: DeviceKitChromeDescriptor | null;
  displays: DeviceDisplayDescriptor[] | null;
  preferMjpeg: boolean;
  axOverlayEnabled: boolean;
  setAxOverlayEnabled: React.Dispatch<React.SetStateAction<boolean>>;
  devtoolsOpen: boolean;
  setDevtoolsOpen: React.Dispatch<React.SetStateAction<boolean>>;
  gridOpen: boolean;
  setGridOpen: React.Dispatch<React.SetStateAction<boolean>>;
  gridPanelWidth: number;
  phone: boolean;
  fullscreen: ReturnType<typeof useImmersive>;
  selectedDevtoolsTargetId: string | null;
  setSelectedDevtoolsTargetId: React.Dispatch<React.SetStateAction<string | null>>;
  streaming: boolean;
  setStreaming: (v: boolean) => void;
}

function AppWithConfig({
  config,
  deviceName,
  deviceRuntime,
  chrome,
  displays,
  preferMjpeg,
  axOverlayEnabled,
  setAxOverlayEnabled,
  devtoolsOpen,
  setDevtoolsOpen,
  gridOpen,
  setGridOpen,
  gridPanelWidth,
  phone,
  fullscreen: { immersive, enter: enterImmersive, exit: exitImmersive },
  selectedDevtoolsTargetId,
  setSelectedDevtoolsTargetId,
  streaming,
  setStreaming,
}: AppWithConfigProps) {
  const initialState = config.initialState;
  const initialRightPane = selectInitialRightPane(initialState?.panes);
  useEffect(() => {
    document.title = deviceName ? `Simulator - ${deviceName}` : "Simulator Preview";
  }, [deviceName]);

  const deviceType: DeviceType = getDeviceType(deviceName);
  const devtools = useWebKitDevtools(config.devtoolsEndpoint ?? simEndpoint("devtools"), devtoolsOpen);

  useEffect(() => {
    if (!devtoolsOpen) return;
    if (selectedDevtoolsTargetId && devtools.targets.some((target) => target.id === selectedDevtoolsTargetId)) return;
    setSelectedDevtoolsTargetId(devtools.targets.length === 1 ? devtools.targets[0]!.id : null);
  }, [devtoolsOpen, devtools.targets, selectedDevtoolsTargetId, setSelectedDevtoolsTargetId]);

  useEffect(() => {
    setSelectedDevtoolsTargetId(null);
  }, [config.device, setSelectedDevtoolsTargetId]);

  // Prefer H.264 (AVCC via WebCodecs) when the browser supports it; otherwise
  // fall back to MJPEG. The MJPEG reader stays dormant (null url) under AVCC so
  // we never pull both streams at once. The AVCC frames are decoded view-side
  // by SimulatorView's `useAvccStream`; this hook just reports browser support.
  //
  // Browser support is necessary but not sufficient: the helper may not serve
  // `/stream.avcc` at all. A device started from the UI is spawned via
  // `bunx serve-sim --detach`, which runs the published `serve-sim` — older
  // versions predate H.264 and 404 the endpoint (cross-origin that 404 is
  // opaque to fetch, so "no frame arrived" is the only reliable signal).
  // `avccFallback` drives a startup timeout: if AVCC paints nothing in time,
  // drop to MJPEG, which every helper serves. See avcc-fallback.ts.
  const avcc = useAvccStream();
  const [avccFallback, dispatchAvccFallback] = useReducer(
    avccFallbackReducer,
    initialAvccFallback,
  );
  // `?codec=mjpeg` forces the JPEG fallback path even where WebCodecs exists —
  // an escape hatch for browsers whose H.264 decode misbehaves, and the way to
  // exercise the MJPEG pipeline in a browser that would otherwise pick AVCC.
  const [forceMjpeg] = useState(
    () => new URLSearchParams(window.location.search).get("codec") === "mjpeg",
  );
  // User-selectable codec preference (Video section of the tools panel). "mjpeg"
  // forces the software path; the H.264 hardware decoder shares the GPU's
  // VideoToolbox pipeline with screen recorders, so MJPEG is the fix when the
  // stream stutters/drops while recording the browser window. Persisted so the
  // choice survives reloads.
  const [codecPreference, setCodecPreference] = useState<CodecPreference>(
    () => (window.localStorage.getItem(CODEC_PREFERENCE_STORAGE_KEY) === "mjpeg" ? "mjpeg" : "auto"),
  );
  useEffect(() => {
    window.localStorage.setItem(CODEC_PREFERENCE_STORAGE_KEY, codecPreference);
  }, [codecPreference]);
  // Viewer opt-out for DeviceKit chrome. Default stays framed; the toolbar /
  // tools toggle hides the bezel without restarting the helper. A leftover
  // `?chrome=0` is stripped and ignored so it cannot keep the frame off.
  const [hideChrome, setHideChrome] = useState(() =>
    readChromeHiddenPreference({
      storage: window.localStorage,
    }),
  );
  useEffect(() => {
    persistChromeHiddenPreference(hideChrome, {
      storage: window.localStorage,
      location: window.location,
      replaceState: (url) => window.history.replaceState(null, "", url),
    });
  }, [hideChrome]);
  const foldable = (displays?.length ?? 0) > 1;
  const touchPointer = useMediaQuery(TOUCH_POINTER_QUERY);
  // A bezel inside a phone's own bezel only shrinks the touch targets.
  const bareScreen = hideChrome || phone || immersive;
  // The server can pin the stream codec (`serve-sim --codec mjpeg`) for hosts
  // whose hardware can't encode H.264 — e.g. VMs lacking the high/low-latency
  // H.264 profiles. Treat that as a hard override the viewer can't switch off.
  const serverForcesMjpeg = config.codec === "mjpeg";
  const useAvccVideo =
    !serverForcesMjpeg && avcc.supported && !avccFallback.fellBack && !preferMjpeg && !forceMjpeg && codecPreference !== "mjpeg";
  const mjpeg = useMjpegStream(foldable || useAvccVideo ? null : config.streamUrl, undefined, STREAM_READ_IDLE_MS);
  const [duoStreamError, setDuoStreamError] = useState<StreamError | null>(null);
  const streamError = foldable ? duoStreamError : useAvccVideo ? null : mjpeg.error;

  // Re-arm AVCC and drop any stale Duo stream error whenever the target stream
  // changes (device switch / reconnect).
  useEffect(() => {
    setStreaming(false);
    setDuoStreamError(null);
    dispatchAvccFallback("reset");
  }, [config.streamUrl, setStreaming]);
  // `streaming` flips true on the first painted AVCC frame (JPEG seed decodes
  // sub-second on a healthy helper), which cancels the fallback.
  useEffect(() => {
    if (useAvccVideo && streaming) dispatchAvccFallback("frame");
  }, [useAvccVideo, streaming]);
  // One-shot startup window; on expiry fall back unless a frame already landed.
  // Short on loopback; through a tunnel/proxy a long safety net instead.
  useAvccStartupFallback({
    active: useAvccVideo,
    streamUrl: config.streamUrl,
    pageHostname: window.location.hostname,
    dispatch: dispatchAvccFallback,
  });
  const [duoProjection, setDuoProjection] = useState<DuoProjection | null>(null);
  const [liveStreamConfig, setLiveStreamConfig] = useState<StreamConfig | null>(null);
  // Screen config now arrives over the input WebSocket (pushed by the helper on
  // connect + on every dimension/orientation change) instead of a 1s /config poll.
  const [wsStreamConfig, setWsStreamConfig] = useState<StreamConfig | null>(null);
  const streamConfig = wsStreamConfig;
  const activeStreamConfig = liveStreamConfig ?? streamConfig ?? fallbackScreenSize(deviceType, deviceName);
  const matchedDisplay = matchDeviceDisplay(
    displays,
    activeStreamConfig.width,
    activeStreamConfig.height,
  );
  const activeChrome = matchedDisplay?.chrome ?? chrome;
  const imgBorderRadius = screenBorderRadius(deviceType, activeStreamConfig);
  const frameMaxWidth = simulatorMaxWidth(deviceType, activeStreamConfig);
  const frameAspectRatio = simulatorAspectRatio(activeStreamConfig);
  const frameDisplayConfig = displayStreamConfig(activeStreamConfig);
  const frameAspectRatioValue = frameDisplayConfig
    ? frameDisplayConfig.width / frameDisplayConfig.height
    : 1;

  // DeviceKit chrome wraps the live stream in the real device bezel (with
  // working hardware buttons). It's authored portrait, so other orientations
  // turn the whole device (bezel + screen) on the page — the same thing
  // Simulator.app shows — and animate that turn (see DeviceRotor). Viewers can
  // also hide it (toolbar or tools panel) — default stays framed
  // so desktop previews match Simulator.app. Foldables never ask: the 3D model
  // is their frame.
  // When chromed, the on-screen container is the full frame (bezel + screen):
  // `chromeScale` is how much bigger the frame is than the screen, so we scale
  // the container up by it while keeping the *screen* at the same comfortable
  // size — and resize / panel-collision math all operate on the frame dimensions.
  const activeOrientation = (activeStreamConfig as { orientation?: SimulatorOrientation }).orientation;
  const deviceDegrees = foldable ? 0 : deviceRotationDegrees(activeOrientation);
  // An orientation-less landscape config can't be posed, so it gets the bare
  // screen (the wrapper stays mounted, like hideChrome).
  const chromeLayoutCandidate = activeChrome
    ? deviceChromeLayout(activeChrome, {
      width: activeStreamConfig.width,
      height: activeStreamConfig.height,
      orientation: activeOrientation,
    })
    : null;
  const useChrome = !foldable && !!chromeLayoutCandidate && shouldUseDeviceChrome({
    hasChrome: !!activeChrome,
    hideChrome: bareScreen,
  });
  // Wrap whenever chrome *could* be shown. Toggling hideChrome or rotating
  // only fades the bezel / turns the device — remounting DeviceKitChrome would
  // tear down SimulatorView and flash "Connecting…". A phone never shows it, and
  // the chrome arrives after the stream, so wrapping there would only cost a
  // reconnect on every load.
  const wrapChrome = !foldable && !(phone && touchPointer) && shouldWrapDeviceChrome({
    hasChrome: !!activeChrome,
  });
  const chromeLayout = useChrome ? chromeLayoutCandidate : null;
  const chromeScale = chromeLayout?.chromeScale ?? 1;
  // While the device turns, the container snaps to its new size and the rotor
  // carries the motion; a width / aspect tween here would squash the bezel.
  const rotationInFlight = useDeviceRotationInFlight(deviceDegrees);
  // Until a config that carries an orientation arrives for this stream,
  // `deviceDegrees` is a 0° guess (portrait fallback, or a size-only MJPEG
  // frame report); the rotor must not spin into the real orientation.
  const orientationConfirmed = isOrientationConfirmed(liveStreamConfig, streamConfig);
  const reducedMotion = usePrefersReducedMotion();
  const duoAspect = duoProjection && duoProjection.width > 0 && duoProjection.height > 0
    ? duoProjection.width / duoProjection.height
    : 10 / 9;
  const containerDefaultWidth = foldable
    ? Math.max(frameMaxWidth, duoProjection?.width ?? 0)
    : frameMaxWidth * chromeScale;
  const containerAspectRatioValue = foldable
    ? duoAspect
    : chromeLayout
      ? chromeLayout.aspectRatio
      : frameAspectRatioValue;
  const containerAspectRatio = foldable
    ? String(duoAspect)
    : chromeLayout
      ? chromeLayout.aspectRatioCss
      : frameAspectRatio;

  // Touch/button relay via direct WebSocket
  const wsRef = useRef<WebSocket | null>(null);
  const inputSocketRef = useRef<InputSocket | null>(null);
  const [inputReady, setInputReady] = useState(false);
  const pendingWsMessagesRef = useRef<QueuedWsMessage[]>([]);
  useEffect(() => {
    pendingWsMessagesRef.current = [];
    const input = openInputSocket({
      url: config.wsUrl,
      onSocket: (ws) => {
        wsRef.current = ws;
        setInputReady(false);
      },
      onOpen: (ws) => {
        setInputReady(true);
        pendingWsMessagesRef.current = flushWsMessageQueue(
          ws,
          pendingWsMessagesRef.current,
        );
      },
      onMessage: (ev) => {
        // Server -> client screen-config push (tag 0x82): [tag][JSON].
        if (!(ev.data instanceof ArrayBuffer)) return;
        const bytes = new Uint8Array(ev.data);
        if (bytes[0] === 0x83) {
          try { setDuoProjection(JSON.parse(new TextDecoder().decode(bytes.subarray(1)))); } catch {}
          return;
        }
        if (bytes[0] === 0x0e) {
          try {
            const reply = JSON.parse(new TextDecoder().decode(bytes.subarray(1)));
            if (reply.ok === false) { setPendingHinge(null); toast.error("Could not change the simulator fold pose."); }
          } catch {}
          return;
        }
        if (bytes[0] === 0x84) {
          // Only a refusal has a reason (e.g. Device Hub owns the simulator's input).
          try {
            const { error } = JSON.parse(new TextDecoder().decode(bytes.subarray(1)));
            if (error) toast.error(error, { id: "input-refused" });
          } catch {}
          return;
        }
        if (bytes.length < 1 || bytes[0] !== 0x82) return;
        try {
          const cfg = JSON.parse(new TextDecoder().decode(bytes.subarray(1))) as StreamConfig;
          if (cfg.width <= 0 || cfg.height <= 0) return;
          setWsStreamConfig((prev) =>
            prev &&
            prev.width === cfg.width &&
            prev.height === cfg.height &&
            prev.orientation === cfg.orientation && prev.hingeDegrees === cfg.hingeDegrees && prev.duoViewOrientation === cfg.duoViewOrientation
              ? prev
              : cfg,
          );
        } catch {}
      },
    });
    inputSocketRef.current = input;
    return () => {
      inputSocketRef.current = null;
      input.close();
    };
  }, [config.wsUrl]);

  const sendWs = useCallback((tag: number, payload: object) => {
    pendingWsMessagesRef.current = sendOrQueueWsMessage(
      wsRef.current,
      pendingWsMessagesRef.current,
      tag,
      payload,
    );
  }, []);

  // `t` lets the server replay touches a slow network bunched together at the
  // finger's own pace. `ack` on the first one reports input the simulator refuses.
  const sendTouch = useCallback((tag: number, data: { type: string; t?: number }) => {
    const begin = data.type === "begin";
    sendWs(tag, { ...data, t: data.t ?? performance.now(), ...(begin ? { ack: 1 } : {}) });
    if (begin) inputSocketRef.current?.check();
  }, [sendWs]);
  const onStreamTouch = useCallback((data: { type: string; t?: number }) => sendTouch(0x03, data), [sendTouch]);
  const onStreamMultiTouch = useCallback((data: { type: string; t?: number }) => sendTouch(0x05, data), [sendTouch]);
  const onStreamButton = useCallback((button: string) => sendWs(0x04, { button }), [sendWs]);
  // Duo fold: pinch / Alt-drag / ctrl-wheel. Plain swipes and scroll stay with the sim.
  const [pendingHinge, setPendingHinge] = useState<number | null>(null);
  const hingeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestHinge = useRef<number | null>(null);
  const setHinge = useCallback((angle: number) => {
    setPendingHinge(angle === streamConfig?.hingeDegrees ? null : angle);
    latestHinge.current = angle;
    if (hingeTimer.current) return;
    hingeTimer.current = setTimeout(() => {
      hingeTimer.current = null;
      sendWs(0x0e, { hinge: latestHinge.current });
    }, 50);
  }, [sendWs, streamConfig?.hingeDegrees]);
  const setPose = useCallback((pose: string) => {
    if (hingeTimer.current) clearTimeout(hingeTimer.current);
    hingeTimer.current = null;
    setPendingHinge(null);
    sendWs(0x0e, { pose });
  }, [sendWs]);
  useEffect(() => () => { if (hingeTimer.current) clearTimeout(hingeTimer.current); }, []);
  useEffect(() => {
    if (streamConfig?.hingeDegrees != null) {
      setPendingHinge((pending) => pending != null && Math.abs(pending - streamConfig.hingeDegrees!) < 0.6 ? null : pending);
    }
  }, [streamConfig?.hingeDegrees]);
  const hingeAngle = pendingHinge ?? streamConfig?.hingeDegrees ?? (matchedDisplay?.role === "inner" ? 180 : 0);
  // A hardware button on the device chrome was pressed/released. Forward its HID
  // (page, usage) so the helper injects it via arbitrary HID — `down`/`up` phases
  // let power / side buttons be held for their long-press menus.
  const handleChromeButton = useCallback(
    ({ phase, button }: ChromeButtonPress) => {
      if (button.usagePage == null || button.usage == null) return;
      sendWs(0x04, {
        button: button.name,
        page: button.usagePage,
        usage: button.usage,
        phase,
      });
    },
    [sendWs],
  );
  const onDuoHardwarePress = useCallback((key: { name: string; page: number; usage: number }, phase: "down" | "up" | "press") => {
    sendWs(0x04, { button: key.name, page: key.page, usage: key.usage, phase });
  }, [sendWs]);
  const onStreamDigitalCrown = useCallback((delta: number) => sendWs(0x0a, { delta }), [sendWs]);
  const onStreamScroll = useCallback((data: { dx: number; dy: number; x: number; y: number }) => sendWs(0x0b, data), [sendWs]);
  const onScreenConfigChange = useCallback((next: StreamConfig) => {
    setLiveStreamConfig((prev) =>
      prev &&
      prev.width === next.width &&
      prev.height === next.height &&
      prev.orientation === next.orientation
        ? prev
        : next,
    );
  }, []);
  const rotateDevice = useCallback((orientation: SimulatorOrientation) => {
    sendWs(0x07, { orientation });
  }, [sendWs]);
  const currentOrientation =
    (activeStreamConfig as StreamConfig).duoViewOrientation ?? (activeStreamConfig as { orientation?: SimulatorOrientation }).orientation ?? "portrait";
  const canRotate = deviceType !== "watch" && deviceType !== "vision";
  const rotateBy = useCallback(
    (direction: "left" | "right") => {
      if (!canRotate) return;
      const next = (direction === "left" ? ROTATE_LEFT_CYCLE : ROTATE_RIGHT_CYCLE)[currentOrientation];
      rotateDevice(next);
    },
    [canRotate, currentOrientation, rotateDevice],
  );

  useEffect(() => {
    setLiveStreamConfig(null);
    setWsStreamConfig(null);
    setDuoProjection(null);
    setPendingHinge(null);
  }, [config.streamUrl]);

  useEffect(() => {
    const confirmedConfig = streamConfig;
    if (!confirmedConfig) return;
    setLiveStreamConfig((prev) =>
      prev &&
      prev.width === confirmedConfig.width &&
      prev.height === confirmedConfig.height &&
      prev.orientation === confirmedConfig.orientation
        ? prev
        : null,
    );
  }, [streamConfig, streamConfig?.width, streamConfig?.height, streamConfig?.orientation]);

  const sendKey = useCallback((type: "down" | "up", usage: number) => {
    sendWs(0x06, { type, usage });
  }, [sendWs]);

  // Subscribe to app-state SSE.
  const [currentApp, setCurrentApp] = useState<{ bundleId: string; isReactNative: boolean; pid?: number } | null>(null);
  // Start with the tools panel open when the viewport has room for it beside
  // the simulator (typical device frame ≈ 420px plus page/panel gutters);
  // smaller windows keep it closed so the device isn't squeezed on load.
  const [panelOpen, setPanelOpen] = useState(() => {
    if (initialState?.panes) return initialRightPane === "tools";
    if (typeof window === "undefined" || phone) return false;
    const stored = Number(window.localStorage.getItem("serve-sim:tools-panel-width"));
    const panelWidth = Number.isFinite(stored) && stored > 0 ? stored : PANEL_WIDTH;
    return window.innerWidth >= panelWidth + 480;
  });
  const { width: toolsPanelWidth, onPointerDown: onToolsResize } = useResizableWidth(
    "serve-sim:tools-panel-width",
    PANEL_WIDTH,
    240,
    720,
  );
  const { width: devtoolsPanelWidth, onPointerDown: onDevtoolsResize } = useResizableWidth(
    "serve-sim:devtools-panel-width",
    DEVTOOLS_PANEL_WIDTH,
    420,
    1400,
  );
  const [viewportWidth, setViewportWidth] = useState(
    () => (typeof window !== "undefined" ? window.innerWidth : 0),
  );
  const [viewportHeight, setViewportHeight] = useState(
    () => (typeof window !== "undefined" ? window.innerHeight : 0),
  );
  useEffect(() => {
    const onResize = () => {
      setViewportWidth(window.innerWidth);
      setViewportHeight(window.innerHeight);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  useEffect(() => {
    const es = openHostEventStream(config.appStateEndpoint ?? simEndpoint("appstate"));
    let timer: ReturnType<typeof setTimeout> | null = null;
    es.onmessage = (e) => {
      try {
        const next = JSON.parse(e.data) as { bundleId: string; pid?: number; isReactNative: boolean };
        if (timer) clearTimeout(timer);
        const delay = next?.isReactNative ? 0 : 600;
        timer = setTimeout(() => setCurrentApp(next), delay);
      } catch {}
    };
    return () => { if (timer) clearTimeout(timer); es.close(); };
  }, [config.appStateEndpoint]);

  // Keys the sim currently holds; see createSimKeyState.
  const [simKeys] = useState(createSimKeyState);
  const currentAppRef = useRef(currentApp);
  useEffect(() => {
    currentAppRef.current = currentApp;
  }, [currentApp]);

  // Reload the RN/Expo bundle. Prefer asking the app's Metro server (works
  // with a text field focused, where an R tap would just type "r"). Tap R
  // only when the server reports it sent nothing (Expo Go, no Metro, Metro
  // shared with other devices; see metro-reload.ts): Metro doesn't confirm
  // reloads, so tapping after a sent or timed-out request could reload twice.
  // RN handles the R tap when nothing is first responder.
  // expo-go https://github.com/expo/expo/blob/f043020ffffd39fabb7684d52937d349f1ddc148/apps/expo-go/ios/Exponent/Kernel/DevSupport/EXKernelDevKeyCommands.m#L236
  // dev-client https://github.com/expo/expo/blob/f043020ffffd39fabb7684d52937d349f1ddc148/packages/expo-dev-menu/ios/Interceptors/DevMenuKeyCommandsInterceptor.swift#L46
  // react-native https://github.com/react/react-native/blob/c1652651c09506b8dda0b9515b5f0e5829220f0d/packages/react-native/React/Base/RCTKeyCommands.m#L69-L74
  const reloadEndpoint =
    config.reloadEndpoint ?? `${simEndpoint("reload")}?device=${encodeURIComponent(config.device)}`;
  const sendReactNativeReload = useCallback(async () => {
    const bundleId = currentAppRef.current?.bundleId;
    if (bundleId && (await requestMetroReload(reloadEndpoint, bundleId)) !== "not-sent") return;
    const { release, tap } = simKeys.reloadEvents();
    for (const ev of release) sendKey(ev.type, ev.usage);
    sendKey("down", tap);
    await new Promise((r) => setTimeout(r, 30));
    sendKey("up", tap);
    for (const ev of simKeys.restoreEvents()) sendKey(ev.type, ev.usage);
  }, [sendKey, simKeys, reloadEndpoint]);
  // Apps without a JS bundle to reload (or any app on Shift-click) are
  // terminated and launched again.
  const relaunchApp = useCallback(() => {
    const bundleId = currentAppRef.current?.bundleId;
    if (!bundleId) return;
    const failed = () => toast.error("Could not relaunch the app.");
    hostAction("relaunchApp", { udid: config.device, bundleId })
      .then((r) => { if (r.exitCode !== 0) failed(); })
      .catch(failed);
  }, [config.device]);

  const simContainerRef = useRef<HTMLDivElement | null>(null);
  // The action toolbar under the device (reload, home, ...) is sim chrome:
  // clicking it must not move keyboard focus away from the simulator.
  const simActionsRef = useRef<HTMLDivElement | null>(null);
  const [deviceRenderedWidth, setDeviceRenderedWidth] = useState(0);
  const [deviceRenderedHeight, setDeviceRenderedHeight] = useState(0);
  useEffect(() => {
    const el = simContainerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      setDeviceRenderedWidth(rect?.width ?? 0);
      setDeviceRenderedHeight(rect?.height ?? 0);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const [simFocused, setSimFocused] = useState(true);
  const simFocusedRef = useRef(true);
  simFocusedRef.current = simFocused;

  useEffect(() => {
    if (simFocused) return;
    for (const ev of simKeys.releaseAll()) sendWs(0x06, ev);
  }, [simFocused, sendWs, simKeys]);

  // Keyups that happen while the window is in the background never reach
  // us (e.g. Cmd+Tab away), so lift everything the sim holds on blur.
  useEffect(() => {
    const onBlur = () => {
      for (const ev of simKeys.releaseAll()) sendWs(0x06, ev);
    };
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, [sendWs, simKeys]);

  // Browser paste → guest (#174). Cmd/Ctrl+V is left to the browser so it
  // fires `paste` with the host clipboard; that text is staged on the guest
  // pasteboard (server-verified readback), then Cmd+V is tapped in the guest.
  // A browser that fires no paste event (nothing editable focused, non-text
  // clipboard) gets the plain guest Cmd+V it always did.
  const pasteboardEndpoint = `${simEndpoint("pasteboard")}?device=${encodeURIComponent(config.device)}`;
  const pendingPasteRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tapGuestPaste = useCallback(() => {
    // Lift whatever the user holds (e.g. Ctrl from Ctrl+V) so the guest sees a clean Cmd+V.
    for (const ev of simKeys.releaseAll()) sendKey(ev.type, ev.usage);
    for (const ev of PASTE_KEY_EVENTS) sendKey(ev.type, ev.usage);
  }, [sendKey, simKeys]);
  useEffect(() => {
    if (simFocused) return;
    if (pendingPasteRef.current) {
      clearTimeout(pendingPasteRef.current);
      pendingPasteRef.current = null;
    }
  }, [simFocused]);
  /** The simulator pastes go to; null once this view is gone. */
  const pasteEndpointRef = useRef<string | null>(null);
  useEffect(() => {
    pasteEndpointRef.current = pasteboardEndpoint;
    return () => { pasteEndpointRef.current = null; };
  }, [pasteboardEndpoint]);
  /** Resolves to whether the text was pasted; not if `isWanted()` is false by the time it could be. */
  const pasteText = useCallback(async (text: string, isWanted: () => boolean, beforePaste?: () => Promise<boolean>) => {
    const outcome = await stageGuestPasteboard(pasteboardEndpoint, text);
    if (pasteEndpointRef.current !== pasteboardEndpoint || !isWanted()) return false;
    if (outcome.ok) {
      // A closed socket would queue the Backspaces and lose some of them.
      if (beforePaste && wsRef.current?.readyState !== WS_OPEN_READY_STATE) {
        toast.error("Could not paste into the simulator (not connected).");
        return false;
      }
      if (beforePaste && !(await beforePaste())) return false;
      tapGuestPaste();
    } else toast.error(`Could not paste into the simulator (${outcome.error}).`);
    return outcome.ok;
  }, [pasteboardEndpoint, tapGuestPaste]);
  // A phone has no physical keys: its on-screen keyboard edits a hidden field, replayed here.
  const phoneKeyboard = usePhoneKeyboard({ sendKey, paste: pasteText });
  const { field: phoneField, caretMoved: phoneCaretMoved, paste: phonePaste } = phoneKeyboard;
  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      const inSim = !!simContainerRef.current?.contains(target);
      if (inSim) {
        phoneCaretMoved();
        // Leaves the phone's keyboard up.
        if (!phoneField.current || document.activeElement !== phoneField.current) releaseFocusToSim(document);
      }
      const inside =
        inSim ||
        (!!simActionsRef.current?.contains(target) && !isFormControlTarget(target));
      setSimFocused(inside);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [phoneCaretMoved, phoneField]);
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const fromPhone = e.target != null && e.target === phoneField.current;
      // The phone's field types into the simulator whenever it has the focus.
      if (!fromPhone && (!simFocusedRef.current || isFormControlTarget(e.target))) return;
      if (pendingPasteRef.current) clearTimeout(pendingPasteRef.current);
      pendingPasteRef.current = null;
      const text = e.clipboardData?.getData("text/plain") ?? "";
      e.preventDefault();
      if (!text) {
        tapGuestPaste();
        return;
      }
      if (fromPhone) phonePaste(text);
      else void pasteText(text, () => simFocusedRef.current);
    };
    window.addEventListener("paste", onPaste);
    return () => {
      window.removeEventListener("paste", onPaste);
      if (pendingPasteRef.current) clearTimeout(pendingPasteRef.current);
    };
  }, [pasteText, tapGuestPaste, phonePaste, phoneField]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent, type: "down" | "up") => {
      if (!simFocusedRef.current) return;
      // A focused form control (e.g. the Duo hinge slider) keeps its keys.
      if (isFormControlTarget(e.target)) return;
      // A focused button or link (toolbar or elsewhere) keeps Enter/Space/Tab.
      if (keepsNativeButtonKey(e.code) && isInteractiveTarget(e.target)) return;
      if (e.code === "KeyH" && e.metaKey && e.shiftKey) {
        e.preventDefault();
        if (type === "down" && !e.repeat) sendWs(0x04, { button: "home" });
        return;
      }
      if ((e.code === "ArrowLeft" || e.code === "ArrowRight") && e.metaKey && !e.shiftKey && !e.altKey && !e.ctrlKey) {
        e.preventDefault();
        if (type === "down" && !e.repeat) {
          rotateBy(e.code === "ArrowLeft" ? "left" : "right");
        }
        return;
      }
      if (e.code === "KeyA" && e.metaKey && e.shiftKey) {
        e.preventDefault();
        if (type === "down" && !e.repeat) {
          hostAction("toggleAppearance", { udid: config.device }).catch(() => {});
        }
        return;
      }
      if (isSoftwareKeyboardShortcut(e)) {
        e.preventDefault();
        if (type === "down" && !e.repeat) sendWs(0x0c, {});
        return;
      }
      if (isHardwareKeyboardShortcut(e)) {
        e.preventDefault();
        if (type === "down" && !e.repeat) sendWs(0x0f, {});
        return;
      }
      if (isReloadShortcut(e) && currentAppRef.current?.isReactNative) {
        e.preventDefault();
        if (type === "down" && !e.repeat) void sendReactNativeReload();
        return;
      }
      if (isPasteShortcut(e)) {
        // No preventDefault: the browser's paste event carries the text.
        if (type === "down" && !e.repeat) {
          if (pendingPasteRef.current) clearTimeout(pendingPasteRef.current);
          pendingPasteRef.current = setTimeout(() => {
            pendingPasteRef.current = null;
            tapGuestPaste();
          }, PASTE_EVENT_GRACE_MS);
        }
        return;
      }
      const usage = hidUsageForCode(e.code);
      if (usage == null) return;
      e.preventDefault();
      for (const ev of simKeys.forward(type, usage)) sendWs(0x06, ev);
    };
    const down = (e: KeyboardEvent) => onKey(e, "down");
    const up = (e: KeyboardEvent) => onKey(e, "up");
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
    };
  }, [sendWs, config.device, rotateBy, sendReactNativeReload, simKeys, tapGuestPaste]);

  const uploads = useUploadToasts();
  const screenshot = useScreenshotToast(config.device, screenshotDisplayName(matchedDisplay?.role ?? duoProjection?.panel));
  const recordingToast = useRecordingToast();
  const screenRecording = useScreenRecording(config.device, {
    onDownloaded: recordingToast.show,
  });
  const mediaDrop = useMediaDrop({
    host: hostAction,
    udid: config.device,
    enabled: streaming,
    onUploadStart: uploads.add,
    onUploadProgress: uploads.setProgress,
    onUploadEnd: (id, ok, message) =>
      uploads.update(id, { status: ok ? "success" : "error", message }),
    onUnsupported: (file) => {
      const id = uploads.add(file.name, "media");
      uploads.update(id, {
        status: "error",
        message: `Unsupported: ${file.type || fileExtension(file)}`,
      });
    },
    onHostPathDrop: screenshot.dismiss,
  });

  const simulatorResize = useSimulatorResize({
    defaultWidth: containerDefaultWidth,
    viewportWidth,
    viewportHeight,
    aspectRatio: containerAspectRatioValue,
    initialFit: foldable || initialState?.fit === true,
    onStart: () => setSimFocused(false),
  });
  const rightPanelWidthPx = devtoolsOpen
    ? devtoolsPanelWidth
    : panelOpen
    ? toolsPanelWidth
    : 0;
  const visibleHeight = Math.min(viewportHeight, phoneKeyboard.height ?? viewportHeight);
  const immersiveFit = immersiveLayout(viewportWidth, visibleHeight, containerAspectRatioValue);
  // Duo never exposes corner-resize — always the largest frame that fits the viewport.
  const simulatorFrameWidth = immersive
    ? immersiveFit.width
    : phone
    ? phoneFrameWidth(viewportWidth, visibleHeight, containerAspectRatioValue)
    : foldable || phoneKeyboard.height != null
    ? getSimulatorFrameMaxWidth(
        containerDefaultWidth,
        Math.max(240, viewportWidth - (gridOpen ? gridPanelWidth : 0) - rightPanelWidthPx - 96),
        visibleHeight,
        containerAspectRatioValue,
      )
    : simulatorResize.width;

  // Only shift the simulator when a panel would otherwise collide with it.
  // Tools/DevTools float on the right and the device sidebar floats on the
  // left, both inset by PANEL_EDGE_OFFSET, so each pushes the centered
  // simulator the opposite way.
  const PANEL_EDGE_OFFSET = 12;
  const PANEL_GAP = 24;
  const deviceWidth = deviceRenderedWidth > 0
    ? Math.min(deviceRenderedWidth, simulatorFrameWidth)
    : simulatorFrameWidth;
  // Shift needed to clear a floating panel of `panelWidthPx` on the given side
  // without ever pushing the device under the opposite edge.
  const shiftToClear = (panelWidthPx: number): number => {
    if (panelWidthPx <= 0) return 0;
    const panelInnerEdge = viewportWidth - PANEL_EDGE_OFFSET - panelWidthPx;
    const deviceEdgeAtCenter = viewportWidth / 2 + deviceWidth / 2;
    const overlap = deviceEdgeAtCenter - (panelInnerEdge - PANEL_GAP);
    if (overlap <= 0) return 0;
    const shiftNeeded = 2 * overlap;
    return shiftNeeded <= panelWidthPx + PANEL_GAP ? shiftNeeded : 0;
  };
  const panelsOverlay = phone || immersive;
  const shiftForRightPanel = panelsOverlay ? 0 : foldable ? rightPanelWidthPx : shiftToClear(rightPanelWidthPx);
  const shiftForLeftPanel = panelsOverlay ? 0 : foldable ? (gridOpen ? gridPanelWidth : 0) : shiftToClear(gridOpen ? gridPanelWidth : 0);

  return (
    <AxStateProvider endpoint={axOverlayEnabled ? config?.axEndpoint : undefined}>
    <div
      className="flex flex-col items-center justify-center h-dvh bg-page gap-3 font-system box-border"
      style={{
        height: phoneKeyboard.height ?? undefined,
        paddingTop: immersive ? 0 : phone ? 12 : 24,
        paddingBottom: immersive ? (immersiveFit.exit === "below" ? IMMERSIVE_EXIT_SPACE : 0) : phone ? 12 : 24,
        paddingLeft: immersive ? 0 : phone ? 12 : 24 + shiftForLeftPanel,
        paddingRight: immersive ? 0 : phone ? 12 : 24 + shiftForRightPanel,
        background: immersive ? "#000" : undefined,
        // No padding slide while the device turns: the rotor carries the motion.
        transition:
          simulatorResize.isResizing || simulatorResize.isInertia || rotationInFlight
            ? "none"
            : SIMULATOR_RESIZE_PAGE_TRANSITION,
      }}
    >
      <div
        className="flex flex-col items-center gap-3 min-w-0"
        style={{
          width: simulatorFrameWidth,
          transition: rotationInFlight ? "none" : simulatorFrameLayoutTransition(simulatorResize),
        }}
      >
        {!immersive && <SimulatorStatusBadge
          exec={noHostShell}
          onRotate={rotateDevice}
          orientation={currentOrientation}
          deviceUdid={config.device}
          deviceName={deviceName}
          deviceRuntime={deviceRuntime}
          streaming={streaming}
          live={streaming && inputReady}
          error={streamError}
          sidebarOpen={gridOpen}
          onToggleSidebar={() => setGridOpen((o) => !o)}
        />}
        <div
          ref={simContainerRef}
          className="relative max-h-full select-none"
          data-device-chrome={useChrome ? "on" : "off"}
          data-sim-frame
          style={{
            width: simulatorFrameWidth,
            aspectRatio: containerAspectRatio,
            transition: rotationInFlight ? "none" : simulatorFrameLayoutTransition(simulatorResize),
            willChange:
              simulatorResize.isResizing || simulatorResize.isInertia ? "width" : undefined,
          }}
          {...mediaDrop.dropZoneProps}
        >
          {(() => {
            if (foldable) return <DuoThreeDView url={config.streamUrl.replace("stream.mjpeg", "stream.3d.mjpeg")}
              projection={duoProjection} screenConfig={activeStreamConfig} onStreamingChange={setStreaming} onStreamError={setDuoStreamError} onHardwarePress={onDuoHardwarePress} onTouch={onStreamTouch} onMultiTouch={onStreamMultiTouch}
              onError={() => toast.error("Device rendering is unavailable. Check the selected Xcode and server log.")}>
              {axOverlayEnabled && duoProjection && <AxDomOverlay projection={duoProjection} screenConfig={activeStreamConfig} />}
            </DuoThreeDView>;
            const streamView = (
              <SimulatorView
                url={config.url}
                wsUrl={config.wsUrl}
                style={{
                  width: "100%",
                  height: "100%",
                  border: "none",
                  pointerEvents:
                    simulatorResize.isResizing || simulatorResize.isInertia ? "none" : undefined,
                }}
                imageStyle={{
                  // With chrome the screen slot clips (rounded) and the bezel
                  // provides the edge, so the stream itself is square + flush.
                  // Without chrome, round the screen and add a subtle bezel as an
                  // INSET shadow (not a border): a 1px border sits outside the
                  // content and, on the <canvas> path, composites its
                  // semi-transparent white against the black page as a visible
                  // outline. An inset shadow paints over the (opaque) video edge.
                  borderRadius: useChrome ? 0 : imgBorderRadius,
                  cornerShape: useChrome ? undefined : "superellipse(1.3)",
                  ...(useChrome
                    ? {}
                    : { boxShadow: "inset 0 0 0 1px rgba(255, 255, 255, 0.2)" }),
                } as CSSProperties}
                hideControls
                onStreamingChange={setStreaming}
                onStreamTouch={onStreamTouch}
                onStreamMultiTouch={onStreamMultiTouch}
                onStreamButton={onStreamButton}
                onStreamDigitalCrown={onStreamDigitalCrown}
                onStreamScroll={onStreamScroll}
                codec={useAvccVideo ? "avcc" : "mjpeg"}
                onAvccError={() => dispatchAvccFallback("error")}
                subscribeFrame={useAvccVideo ? undefined : mjpeg.subscribeFrame}
                streamStats={useAvccVideo ? undefined : mjpeg.stats}
                streamFrame={useAvccVideo ? undefined : mjpeg.frame}
                streamConfig={activeStreamConfig}
                enableDigitalCrown={deviceType === "watch"}
                onScreenConfigChange={onScreenConfigChange}
              />
            );
            const screenContent = (
              <>
                {streamView}
                {axOverlayEnabled && <AxDomOverlay />}
              </>
            );
            // The device turns as one unit (bezel + screen) inside DeviceRotor;
            // DeviceRotorScreen turns the screen content back so the stream and
            // input layer are axis-aligned at rest. Same tree in every
            // orientation, so rotating never remounts the stream.
            const turnedScreen = (
              <DeviceRotorScreen degrees={deviceDegrees}>{screenContent}</DeviceRotorScreen>
            );
            if (!wrapChrome) {
              return (
                <DeviceRotor
                  degrees={deviceDegrees}
                  reducedMotion={reducedMotion}
                  confirmed={orientationConfirmed}
                  streamKey={config.streamUrl}
                >
                  {turnedScreen}
                </DeviceRotor>
              );
            }
            // The screen slot is the bezel's true opening; the stream letterboxes
            // (contains) inside it, filling the constraining axis and leaving a
            // thin black margin on the other — the device's own black screen
            // border. Containing (not covering) keeps the stream from ever
            // overflowing past the bezel. `framed` hides that chrome without
            // swapping this wrapper (and the stream inside it).
            return (
              <DeviceRotor
                degrees={deviceDegrees}
                reducedMotion={reducedMotion}
                confirmed={orientationConfirmed}
                streamKey={config.streamUrl}
              >
                <DeviceKitChrome
                  chrome={activeChrome!}
                  framed={useChrome}
                  interactive={useChrome}
                  onButton={handleChromeButton}
                  onCrownWheel={(deltaY, deltaMode) => {
                    const delta = digitalCrownDeltaFromWheel(
                      deltaY,
                      deltaMode,
                      deviceRenderedHeight || 1,
                    );
                    if (delta != null) onStreamDigitalCrown(delta);
                  }}
                  screen={turnedScreen}
                />
              </DeviceRotor>
            );
          })()}
          {mediaDrop.isDragOver && (
            <div
              // No backdrop-blur here: the canvas underneath repaints every
              // stream frame, and backdrop-filter forces a full re-blur per
              // frame for the whole drag — the tint alone stays cheap.
              className="absolute inset-0 flex flex-col items-center justify-center gap-2 border-2 border-dashed border-[#a5b4fc] bg-[rgba(99,102,241,0.18)] text-[#a5b4fc] pointer-events-none z-20"
              style={{ borderRadius: useChrome ? undefined : imgBorderRadius }}
            >
              <Upload size={32} strokeWidth={1.5} />
              <span className="text-[13px] font-medium">Drop media or .ipa</span>
            </div>
          )}
          {!foldable && !phone && !immersive && (
            <>
              <SimulatorResizeCornerHandle
                simulatorResize={simulatorResize}
                deviceType={deviceType}
                streamConfig={activeStreamConfig}
                containerWidth={deviceRenderedWidth || simulatorFrameWidth}
                containerHeight={
                  deviceRenderedHeight ||
                  (containerAspectRatioValue > 0 ? simulatorFrameWidth / containerAspectRatioValue : 0)
                }
              />
              <SimulatorResizeSizeBadge
                width={deviceRenderedWidth || simulatorFrameWidth}
                height={
                  deviceRenderedHeight ||
                  (containerAspectRatioValue > 0 ? simulatorFrameWidth / containerAspectRatioValue : 0)
                }
                visible={simulatorResize.isResizing || simulatorResize.isInertia}
              />
            </>
          )}
        </div>
        {!immersive && <div ref={simActionsRef} className={foldable && !phone ? "inline-flex items-center justify-center gap-2" : phone ? PHONE_ACTIONS_ROW_CLASS : SIM_ACTIONS_ROW_CLASS}>
          <SimulatorToolbar
            exec={noHostShell}
            onRotate={rotateDevice}
            orientation={currentOrientation}
            deviceUdid={config.device}
            deviceName={deviceName}
            deviceRuntime={deviceRuntime}
            streaming={streaming}
            aria-label="Simulator actions"
            style={foldable && !phone
              ? {
                  alignSelf: "center",
                  minWidth: 0,
                  justifyContent: "center",
                  padding: "6px 8px",
                  borderRadius: 18,
                  flexWrap: "nowrap",
                  width: "max-content",
                  maxWidth: "none",
                }
              : phone ? PHONE_ACTIONS_PILL_STYLE : SIM_ACTIONS_PILL_STYLE}
          >
            <SimulatorToolbar.Actions style={foldable && !phone ? undefined : phone && !foldable ? PHONE_ACTIONS_BUTTONS_STYLE : SIM_ACTIONS_BUTTONS_STYLE}>
              {/* Relaunching is a host action, which a phone on a tunnel cannot use. */}
              {canReloadApp(currentApp) && (!phone || currentApp?.isReactNative) && (
                <SimulatorToolbar.Button
                  aria-label={currentApp?.isReactNative ? "Reload React Native bundle" : "Relaunch app"}
                  title={currentApp?.isReactNative ? "Reload (R, ⌘R) · ⇧-click to restart app" : "Relaunch app"}
                  onClick={(e) => {
                    const isReactNative = !!currentAppRef.current?.isReactNative;
                    if (reloadAction({ isReactNative, shiftKey: e.shiftKey }) === "js-reload") void sendReactNativeReload();
                    else relaunchApp();
                  }}
                >
                  <ReloadIcon />
                </SimulatorToolbar.Button>
              )}
              <SimulatorToolbar.HomeButton
                title="Home"
                onClick={(e) => {
                  e.preventDefault();
                  // Host actions are refused through a tunnel; the input socket is not.
                  // Only a watch needs the host's Simulator.app menu.
                  if (deviceType === "watch") void hostAction("home", { udid: config.device, watch: true });
                  else sendWs(0x04, { button: "home" });
                }}
              />
              {!phone && (
                <>
                  <SimulatorToolbar.ScreenshotButton
                    title="Screenshot"
                    onClick={(e) => { e.preventDefault(); void screenshot.capture(); }}
                  />
                  <RecordToolbarButton state={screenRecording.state} onToggle={screenRecording.toggle} />
                </>
              )}
              <SimulatorToolbar.RotateButton title="Rotate device" />
              {touchPointer && <PhoneKeyboardButton keyboard={phoneKeyboard} />}
              {(phone || touchPointer) && (
                <SimulatorToolbar.Button aria-label="Fullscreen" title="Fullscreen" onClick={enterImmersive}>
                  <Maximize2 size={18} strokeWidth={2} />
                </SimulatorToolbar.Button>
              )}
              {!foldable && !phone && !!activeChrome && (
                <ChromeToolbarButton
                  hideChrome={hideChrome}
                  onToggle={() => setHideChrome((hidden) => !hidden)}
                />
              )}
              {foldable && (
                <>
                  {!phone && <AxToolbarButton
                    overlayEnabled={axOverlayEnabled}
                    streaming={streaming}
                    onToggleOverlay={() => setAxOverlayEnabled((enabled) => !enabled)}
                  />}
                  <span aria-hidden className="mx-1 h-4 w-px shrink-0 bg-ink/15" />
                  <DeviceHingeControls
                    orientation={currentOrientation}
                    angle={hingeAngle}
                    onChange={setHinge}
                    onPose={setPose}
                  />
                </>
              )}
            </SimulatorToolbar.Actions>
          </SimulatorToolbar>
          {!foldable && !phone && (
            <SimulatorToolbar
              exec={noHostShell}
              onRotate={rotateDevice}
              orientation={currentOrientation}
              deviceUdid={config.device}
              deviceName={deviceName}
              deviceRuntime={deviceRuntime}
              streaming={streaming}
              aria-label="Accessibility overlay"
              style={{
                flexShrink: 0,
                width: "auto",
                minWidth: 0,
                justifyContent: "center",
                padding: 6,
                borderRadius: 22,
              }}
            >
              <AxToolbarButton
                overlayEnabled={axOverlayEnabled}
                streaming={streaming}
                onToggleOverlay={() => setAxOverlayEnabled((enabled) => !enabled)}
              />
            </SimulatorToolbar>
          )}
        </div>}
      </div>
      {touchPointer && <PhoneKeyboardField keyboard={phoneKeyboard} />}
      {immersive && <ImmersiveControls containerRef={simActionsRef} placement={immersiveFit.exit} keyboard={touchPointer ? phoneKeyboard : undefined} onExit={exitImmersive} />}

      {/* The left device sidebar + its rail live in App so they persist across
          stream swaps; AppWithConfig only renders the streaming-specific UI. */}

      {/* Right-edge rail: tools + WebKit DevTools. */}
      <div
        className={`fixed ${phone ? "bottom-3 right-1" : "top-3 right-3 pointer-coarse:top-0.5 pointer-coarse:right-1"} flex flex-col gap-1 p-1 bg-panel-bg border border-ink/8 rounded-[10px] backdrop-blur-[12px] [-webkit-backdrop-filter:blur(12px)] [transition:opacity_0.18s_ease] z-40 ${phone ? "border-transparent! bg-transparent! backdrop-blur-none!" : ""} ${(panelOpen || devtoolsOpen || immersive || (phone && gridOpen)) ? "opacity-0 pointer-events-none" : "opacity-100 pointer-events-auto"}`}
      >
        <button
          onClick={() => {
            setDevtoolsOpen(false);
            setPanelOpen((o) => !o);
          }}
          className="w-[30px] h-[30px] pointer-coarse:size-11 flex items-center justify-center bg-transparent border-none rounded-md text-icon cursor-pointer [transition:background_0.15s_ease,color_0.15s_ease] hover:bg-ink/8 hover:text-ink"
          aria-label="Open tools panel"
          aria-pressed={panelOpen}
          title="Tools"
        >
          <PanelRight size={18} strokeWidth={1.75} />
        </button>
        {!phone && <button
          onClick={() => {
            setPanelOpen(false);
            setDevtoolsOpen((o) => !o);
          }}
          className="w-[30px] h-[30px] pointer-coarse:size-11 flex items-center justify-center bg-transparent border-none rounded-md text-icon cursor-pointer [transition:background_0.15s_ease,color_0.15s_ease] hover:bg-ink/8 hover:text-ink"
          aria-label="Open WebKit DevTools"
          aria-pressed={devtoolsOpen}
          title="WebKit DevTools"
        >
          <Globe size={18} strokeWidth={1.75} />
        </button>}
      </div>

      <ToolsPanel
        open={panelOpen}
        onClose={() => setPanelOpen(false)}
        udid={config.device}
        deviceRuntime={deviceRuntime}
        currentApp={currentApp}
        eventLogEventsEndpoint={config.eventLogEventsEndpoint}
        axOverlayEnabled={axOverlayEnabled}
        onToggleAxOverlay={() => setAxOverlayEnabled((enabled) => !enabled)}
        codecPreference={codecPreference}
        onCodecPreferenceChange={setCodecPreference}
        activeCodec={useAvccVideo ? "h264" : "mjpeg"}
        avccSupported={avcc.supported}
        chromeAvailable={!!activeChrome && !foldable && !phone}
        hideChrome={hideChrome}
        onHideChromeChange={setHideChrome}
        width={toolsPanelWidth}
      />
      <ResizeHandle
        panelWidth={toolsPanelWidth}
        visible={panelOpen && !phone}
        onPointerDown={onToolsResize}
        ariaLabel="Resize tools panel"
      />

      <WebKitDevtoolsPanel
        open={devtoolsOpen}
        onClose={() => setDevtoolsOpen(false)}
        udid={config.device}
        targets={devtools.targets}
        selectedTargetId={selectedDevtoolsTargetId}
        onSelectTarget={setSelectedDevtoolsTargetId}
        loading={devtools.loading}
        error={devtools.error}
        onRefresh={() => void devtools.refresh()}
        width={devtoolsPanelWidth}
      />
      <ResizeHandle
        panelWidth={devtoolsPanelWidth}
        visible={devtoolsOpen && !phone}
        onPointerDown={onDevtoolsResize}
        ariaLabel="Resize WebKit DevTools panel"
      />
    </div>
    </AxStateProvider>
  );
}

installBrowserGestureGuard();
createRoot(document.getElementById("root")!).render(<App />);
