#!/usr/bin/env node
import WebSocket from "ws";
import { Command, InvalidArgumentError } from "commander";
import { execFile, execFileSync, execSync, spawn as nodeSpawn, type ChildProcess } from "child_process";
import { existsSync, mkdirSync, openSync, closeSync, readSync, readFileSync, statSync, unlinkSync, writeFileSync } from "fs";
import { createHash, randomBytes } from "crypto";
import { networkInterfaces, tmpdir } from "os";
import { basename, dirname, join, resolve } from "path";
import { promisify } from "util";
import {
  STATE_DIR,
  stateFileForDevice,
  listStateFiles,
  inProcessServeSimState,
  readExecTokenFile,
  removeExecTokenFile,
  writeExecTokenFile,
  writeServeSimState,
  type ServeSimDeviceState,
} from "./state";
import { textToKeyEvents, UnsupportedCharacterError, sendKeyEventsToWs, type KeyEvent } from "./text-to-keys";
import { PASTEBOARD_TEXT_LIMIT_BYTES, PASTE_KEY_EVENTS } from "./pasteboard";
import { gestureStepFrames, parseGestureSteps, type GestureStep } from "./gesture-steps";
import { dirnameOf, isPortFree, servePreview } from "./runtime";
import { killPortHolder } from "./ports";
import { findBootedDevice, isInDeviceSet, resolveDevice } from "./device";
import { deviceState } from "./device-state";
import {
  authTokenFingerprint,
  classifyStaleState,
  collectKillPids,
  dropStateFileIfDead,
  formatListPayload,
  parseDeviceState,
  persistRecoveredState,
  resolveLiveHelperState,
  reuseAuthMismatch,
  reuseExecMismatch,
  startSimulatorShutdownWatch,
  stopProcess,
} from "./helper-lifecycle";
import { permissions } from "./permissions";
import { setUiOption, uiSettings } from "./ui-settings";
import { debugCli, debugHelper, debugState } from "./debug";
import type { EventLogEntry } from "./event-log";
import { formatEventLogLine } from "./event-log-format";
import {
  AxCliError,
  axAgentUrlForWsUrl,
  axUrlForWsUrl,
  fetchAxSnapshot,
  formatAgentSnapshotText,
  parseTapTarget,
  parseTimeoutOption,
  requestAxAgent,
  type AxAgentPath,
} from "./ax-cli";
import type { AgentSnapshot } from "./ax-refs";
import { AUTH_TOKEN_ENV, resolveAuthToken } from "./request-trust";
import { MAX_BITRATE_ENV, TUNNEL_DEFAULT_MAX_BITRATE_MBPS, applyMaxBitrateOption, parseMaxBitrateMbps, resolveMaxBitrate } from "./max-bitrate";
import { shareHost } from "./share-host";
import {
  MAX_RECORDING_MS,
  RECORDING_SUMMARY_HEADER,
  clampRecordingDuration,
  parseRecordingDuration,
  recordingFileName,
  recordingPollOutcome,
  recordingUrlForWsUrl,
  uniqueRecordingFileName,
} from "./recording";
import { saveRecordingBody } from "./record-file";
import { recordingIndexPath } from "./recording-index";
import { RECORD_INSPECT_VERBS, recordInspect, recordInspectArgv } from "./record-inspect";
import { cliInputOrientation, configUrlForWsUrl, displayTouchToRaw } from "./touch-remap";
import type { SimulatorOrientation } from "./client/types";

import {
  REMOTE_URL_ENV,
  describeRemoteUrlSource,
  loadRemoteProfile,
  resolveRemoteUrl,
} from "./remote-profile";
import { connectCommand, disconnectCommand, openUrlCommand, screenshotCommand } from "./remote-commands";
import { planTunnel, tunnelOnListening } from "./tunnel";
import {
  parsePreviewPanes,
  parseSimulatorTheme,
  type PreviewInitialState,
  type SimulatorTheme,
} from "./preview-initial-state";
import {
  CAMERA_STATE_DIR as SIMCAM_STATE_DIR,
  cameraLaunchEnv,
  cameraHelperBundlesFile as helperBundlesFile,
  cameraHelperPidFile as helperPidFile,
  cameraHelperSocketFile as helperSocketFile,
  isCameraHelperAlive as isHelperAlive,
  readCameraStatus,
  readInjectedCameraBundles as readInjectedBundles,
  sendCameraHelperCommand as sendHelperCommand,
} from "./camera-helper";
import { type CamSourceKind, spawnCameraHelper, stopExistingHelper } from "./camera-helper-process";
import { resolveDeviceSet, sameDeviceSet, simctlArguments, simctlBootStatusArguments } from "./simctl";
import { execCommandLine } from "./shell-quote";
import { reExecArgs, selfServeSimBin } from "./self-bin";
import {
  buildDiagnosticsBundle,
  collectDeviceDiagnostics,
  collectHostDiagnostics,
  diagnosticsUrlForState,
  findSimulatorCrashReports,
  formatDiagnosticsSummary,
  type DiagnosticsBundle,
} from "./doctor";
import { redactHome } from "./diagnostics-redact";
import { BUFFER_VERBS, runBufferCommand, startBufferOnReusedServer, type BufferCliOptions, type BufferVerb } from "./buffer-cli";
import { ROLLING_BUFFER_ENV, parseRollingBufferEnv } from "./rolling-buffer";
import { runCliMain } from "./control-protocol";
import { installCommand } from "./install-command";

// `import.meta.dir` is Bun-only; resolve once via fileURLToPath so the bundled
// CLI works under plain `node` too.
const __dirname = dirnameOf(import.meta.url);
const execFileAsync = promisify(execFile);

// Stamped in at build time (see build.ts), mirroring __PREVIEW_HTML_B64__. In
// the un-bundled dev run the define is absent, so fall back to reading the
// package.json that sits next to the source / dist bin.
declare const __SERVE_SIM_VERSION__: string | undefined;
function resolveVersion(): string {
  if (typeof __SERVE_SIM_VERSION__ === "string") return __SERVE_SIM_VERSION__;
  try {
    const pkg = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf-8"));
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

// Embed the Swift helper so `bun build --compile` produces a self-contained
// `serve-sim` binary. In dev / the un-compiled ESM bin the returned path is a
// real file on disk; inside a compiled binary it points at bun's virtual FS
// and we extract the bytes to a cached location on first use.

type ServerState = ServeSimDeviceState;

function ensureStateDir() {
  if (!existsSync(STATE_DIR)) {
    mkdirSync(STATE_DIR, { recursive: true });
  }
}

function readState(udid?: string): ServerState | null {
  if (udid) {
    const state = readStateFile(stateFileForDevice(udid));
    return state && inThisDeviceSet(state) ? state : null;
  }
  // No udid: the first live preview of this device set.
  for (const file of listStateFiles()) {
    const state = readStateFile(file);
    if (state && inThisDeviceSet(state)) return state;
  }
  return null;
}

/**
 * Previews in every device set share the state folder; a command acts only
 * on a preview of its own set.
 */
function inThisDeviceSet(state: ServerState): boolean {
  return sameDeviceSet(state.deviceSet, resolveDeviceSet());
}

/**
 * Snapshot simctl's boot state for `--detach` reuse and the shutdown watch.
 */
async function queryBootedUdids(): Promise<Set<string> | null> {
  try {
    const { stdout: output } = await execFileAsync("xcrun", simctlArguments(["list", "devices", "booted", "-j"]), {
      encoding: "utf-8",
      timeout: 3_000,
    });
    const data = JSON.parse(output) as {
      devices: Record<string, Array<{ udid: string; state: string }>>;
    };
    const booted = new Set<string>();
    for (const runtime of Object.values(data.devices)) {
      for (const device of runtime) {
        if (device.state === "Booted") booted.add(device.udid);
      }
    }
    return booted;
  } catch {
    // simctl lookup failed (Xcode offline, etc.) — we can't prove the device
    // is shutdown, so don't treat as stale. Returns null so caller skips the
    // booted check for this invocation.
    return null;
  }
}

let bootedSnapshot: Promise<Set<string> | null> | null = null;
let bootedSnapshotAt: number | null = null;

/** Share in-flight lookups, then cache successful snapshots for 1 second. */
function getBootedUdids(): Promise<Set<string> | null> {
  if (
    bootedSnapshot &&
    (bootedSnapshotAt === null || Date.now() - bootedSnapshotAt < 1000)
  ) {
    return bootedSnapshot;
  }
  bootedSnapshotAt = null;
  bootedSnapshot = queryBootedUdids().then((booted) => {
    if (booted) {
      bootedSnapshotAt = Date.now();
    } else {
      bootedSnapshot = null;
    }
    return booted;
  });
  return bootedSnapshot;
}

function readStateFile(file: string): ServerState | null {
  try {
    if (!existsSync(file)) {
      debugState("state file missing %s", file);
      return null;
    }
    const recorded = parseDeviceState(readFileSync(file, "utf-8"));
    if (!recorded) {
      debugState("malformed state %s", file);
      dropStateFileIfDead(file);
      return null;
    }
    const live = resolveLiveHelperState(recorded);
    if (!live) {
      debugState("helper pid %d dead, removing stale state %s", recorded.pid, file);
      dropStateFileIfDead(file);
      return null;
    }
    if (live.pid !== recorded.pid) persistRecoveredState(live);
    debugState("state ok pid=%d device=%s port=%d", live.pid, live.device, live.port);
    return live;
  } catch (err) {
    debugState("readStateFile threw for %s: %o", file, err);
    return null;
  }
}

/**
 * Existing helper we can reuse for `--detach` / follow. A live process bound
 * to a simulator that is no longer booted is recycled (stopped, then replaced)
 * instead of being treated as a working stream. A live server started with a
 * different `--auth-token` (or none), or a different `--allow-exec` opt-in,
 * is never reused: that is an error.
 */
async function readReusableState(udid: string, allowExec: boolean): Promise<ServerState | null> {
  const state = readState(udid);
  if (!state) return null;
  const action = classifyStaleState(state, await getBootedUdids(), process.pid, resolveDeviceSet());
  if (action === "keep") {
    const mismatch =
      reuseAuthMismatch(state, resolveAuthToken(undefined)) ?? reuseExecMismatch(state, allowExec);
    if (mismatch) {
      console.error(mismatch);
      process.exit(1);
    }
    return state;
  }
  debugState(
    "recycling %s helper pid=%d for unbooted device %s",
    action,
    state.pid,
    state.device,
  );
  if (action === "recycle-helper") {
    for (const pid of collectKillPids(state)) stopProcess(pid);
    killPortHolder(state.port);
  }
  clearState(udid);
  return null;
}

/** `--buffer` (or SERVE_SIM_BUFFER) with a reused server: start the buffer there too. */
async function applyBufferToReusedServer(state: ServerState): Promise<void> {
  if (!parseRollingBufferEnv(process.env, () => {})) return;
  const token = resolveAuthToken(undefined);
  await startBufferOnReusedServer(process.env[ROLLING_BUFFER_ENV]!, {
    wsUrl: state.wsUrl,
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    fetch: (input, init) => fetch(input, init),
    error: (line) => console.error(line),
  });
}

function readAllStates(): ServerState[] {
  const states: ServerState[] = [];
  for (const file of listStateFiles()) {
    const state = readStateFile(file);
    if (state) states.push(state);
  }
  return states;
}

function writeState(state: ServerState) {
  writeServeSimState(state);
  debugState("wrote state pid=%d device=%s port=%d", state.pid, state.device, state.port);
}

function clearState(udid?: string) {
  if (udid) {
    debugState("clearState device=%s", udid);
    try { unlinkSync(stateFileForDevice(udid)); } catch {}
  } else {
    debugState("clearState (all)");
    for (const file of listStateFiles()) {
      try { unlinkSync(file); } catch {}
    }
  }
}

// ─── Device helpers ───

/**
 * Pick a sensible default device to boot when the user runs `serve-sim` with
 * no booted simulator. Prefers an available iPhone on the newest iOS runtime.
 */
function pickDefaultDevice(): { udid: string; name: string } | null {
  try {
    const output = execFileSync("xcrun", simctlArguments(["list", "devices", "-j"]), { encoding: "utf-8" });
    const data = JSON.parse(output) as {
      devices: Record<string, Array<{ udid: string; name: string; state: string; isAvailable?: boolean }>>;
    };
    const iosRuntimes = Object.keys(data.devices)
      .filter((k) => /SimRuntime\.iOS-/i.test(k))
      .sort((a, b) => {
        const va = (a.match(/iOS-(\d+)-(\d+)/) ?? []).slice(1).map(Number);
        const vb = (b.match(/iOS-(\d+)-(\d+)/) ?? []).slice(1).map(Number);
        return (vb[0] ?? 0) - (va[0] ?? 0) || (vb[1] ?? 0) - (va[1] ?? 0);
      });
    for (const runtime of iosRuntimes) {
      const devices = data.devices[runtime] ?? [];
      const iphone = devices.find(
        (d) => d.isAvailable !== false && /^iPhone\b/i.test(d.name),
      );
      if (iphone) return { udid: iphone.udid, name: iphone.name };
    }
  } catch {}
  return null;
}

function getDeviceName(udid: string): string | null {
  return readDeviceNamesByUdid().get(udid) ?? null;
}

function readDeviceNamesByUdid(): Map<string, string> {
  const names = new Map<string, string>();
  try {
    const output = execFileSync("xcrun", simctlArguments(["list", "devices", "-j"]), { encoding: "utf-8" });
    const data = JSON.parse(output) as {
      devices: Record<string, Array<{ udid: string; name: string; state: string }>>;
    };
    for (const runtime of Object.values(data.devices)) {
      for (const device of runtime) {
        names.set(device.udid, device.name);
      }
    }
  } catch {}
  return names;
}

function isDeviceBooted(udid: string): boolean {
  try {
    const output = execFileSync("xcrun", simctlArguments(["list", "devices", "-j"]), { encoding: "utf-8" });
    const data = JSON.parse(output) as {
      devices: Record<string, Array<{ udid: string; state: string }>>;
    };
    for (const runtime of Object.values(data.devices)) {
      for (const device of runtime) {
        if (device.udid === udid) return device.state === "Booted";
      }
    }
  } catch {}
  return false;
}

function bootDevice(udid: string): void {
  if (!isDeviceBooted(udid)) {
    try {
      execFileSync("xcrun", simctlArguments(["boot", udid]), { encoding: "utf-8", stdio: "pipe" });
    } catch (err: any) {
      const msg = (err.stderr ?? err.message ?? "").toLowerCase();
      if (!msg.includes("booted") && !msg.includes("current state")) {
        throw new Error(`Failed to boot device ${udid}: ${err.stderr || err.message}`);
      }
    }
  }
  // Ensure Simulator.app is running so the display/framebuffer pipeline is
  // wired up. `-g` = don't bring to foreground; safe to call even if already
  // running. A short timeout keeps us from hanging on headless macOS hosts
  // (e.g. GitHub Actions runners) where `open` can block indefinitely waiting
  // for a window server that never arrives — in that environment the test
  // harness is expected to have already driven the sim via simctl.
  // Simulator.app shows only Xcode's default device set, so it has nothing to
  // wire up for a simulator in a `--device-set` of its own.
  if (!sameDeviceSet(resolveDeviceSet(), undefined)) return;
  try {
    execSync("open -ga Simulator", {
      encoding: "utf-8",
      stdio: "pipe",
      timeout: 3_000,
    });
  } catch {}
}

function getLocalNetworkIP(): string | null {
  const interfaces = networkInterfaces();
  for (const ifaces of Object.values(interfaces)) {
    for (const iface of ifaces ?? []) {
      if (iface.family === "IPv4" && !iface.internal) return iface.address;
    }
  }
  return null;
}

async function findAvailablePort(start: number): Promise<number> {
  const usedPorts = new Set(readAllStates().map((s) => s.port));
  for (let port = start; port < start + 100; port++) {
    if (usedPorts.has(port)) continue;
    if (await isPortFree(port)) return port;
  }
  throw new Error(`No available port found in range ${start}-${start + 99}`);
}

async function ensureBooted(udid: string): Promise<void> {
  // `simctl bootstatus` waits for a boot transition. On a device that is
  // already Booted (CI boots before the suite) that wait runs until its
  // timeout, and `--detach` callers give up first. Only monitor a boot we
  // just requested.
  const wasBooted = isDeviceBooted(udid);
  bootDevice(udid);
  if (wasBooted) return;
  // Passing `-b` redundantly can remain blocked on Xcode 27 even after the
  // device is Booted. Monitor the existing transition; bootstatus still waits
  // for services, not merely the state flag.
  try {
    execFileSync("xcrun", simctlBootStatusArguments(udid), {
      encoding: "utf-8",
      stdio: "pipe",
      timeout: 60_000,
    });
  } catch (err: any) {
    if (!isDeviceBooted(udid)) {
      console.error(`Device ${udid} failed to reach booted state: ${err.stderr || err.message}`);
      process.exit(1);
    }
  }
}

// ─── Preview server lifecycle ───

/** Poll for the state file a re-exec'd preview server writes once it's serving. */
async function waitForStateFile(udid: string, timeoutMs = 150_000): Promise<ServerState | null> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const state = readState(udid);
    if (state) return state;
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}

/**
 * Start a preview server that streams `udid` in-process — it re-execs this CLI
 * in `serve` mode rather than spawning the old Swift helper. Detached + unref'd
 * for daemon mode (`--detach`); attached otherwise so the caller can monitor it.
 */
async function startHelper(
  udid: string,
  port: number,
  opts: { detach: boolean; allowExec: boolean },
): Promise<{ pid: number; child?: ChildProcess }> {
  debugHelper("startHelper udid=%s port=%d detach=%s", udid, port, opts.detach);

  const host = "127.0.0.1";
  ensureStateDir();
  clearState(udid); // don't read a stale state file from a previous run
  killPortHolder(port);

  const logFile = join(STATE_DIR, `server-${udid}.log`);
  const logFd = openSync(logFile, "w");
  const { command, args } = reExecArgs([
    udid,
    "--port",
    String(port),
    "--host",
    host,
    "--exit-on-simulator-shutdown",
    ...(opts.allowExec ? ["--allow-exec"] : []),
  ]);
  const child = nodeSpawn(command, args, {
    detached: opts.detach,
    stdio: ["ignore", logFd, logFd],
  });
  closeSync(logFd);
  if (opts.detach) child.unref();

  // The child boots the sim then writes its state once it's bound + serving.
  const state = await waitForStateFile(udid);
  if (!state) {
    if (child.pid) stopProcess(child.pid);
    let log = "";
    try { log = readFileSync(logFile, "utf-8").trim(); } catch {}
    console.error(log ? `Preview server failed:\n${log}` : "Preview server failed to start");
    process.exit(1);
  }
  return opts.detach ? { pid: state.pid } : { pid: state.pid, child };
}

// ─── Commands ───

/** Foreground follow mode (default). Stays attached, cleans up on Ctrl+C. */
async function follow(devices: string[], startPort: number, quiet: boolean, allowExec: boolean) {
  debugCli("follow devices=%o startPort=%d", devices, startPort);
  const udids = devices.length > 0
    ? devices.map(resolveDevice)
    : (() => {
        const booted = findBootedDevice();
        if (booted) return [booted];
        const fallback = pickDefaultDevice();
        if (!fallback) {
          console.error("No device specified and no available iOS simulator found.");
          process.exit(1);
        }
        if (!quiet) {
          console.log(`No booted simulator — booting ${fallback.name}...`);
        }
        return [fallback.udid];
      })();

  const children = new Map<string, ChildProcess>();
  const states: ServerState[] = [];
  let port = startPort;

  for (const udid of udids) {
    // Return existing server if already running (and still bound to a booted sim)
    const existing = await readReusableState(udid, allowExec);
    if (existing) {
      if (!quiet) {
        const name = getDeviceName(udid) ?? udid;
        if (udids.length > 1) console.log(`\n==> ${name} (${udid}) <==`);
        console.log(`  Already running on port ${existing.port}`);
        console.log(`  Stream:    ${existing.streamUrl}`);
        console.log(`  WebSocket: ${existing.wsUrl}`);
      }
      await applyBufferToReusedServer(existing);
      states.push(existing);
      continue;
    }

    port = await findAvailablePort(port);
    const { child } = await startHelper(udid, port, { detach: false, allowExec });

    if (child) {
      children.set(udid, child);
    }

    // The re-exec'd preview server wrote its own in-process state (same-origin
    // /helper URLs); reuse it rather than reconstructing helper-port URLs.
    const state = readState(udid) ?? inProcessServeSimState(udid, port, "/", "127.0.0.1");
    states.push(state);

    if (!quiet) {
      const name = getDeviceName(udid) ?? udid;
      if (udids.length > 1) console.log(`\n==> ${name} (${udid}) <==`);
      console.log(`  Stream:    ${state.streamUrl}`);
      console.log(`  WebSocket: ${state.wsUrl}`);
      console.log(`  Port:      ${port}`);
    }

    port++;
  }

  // Machine-readable JSON to stdout
  if (states.length === 1) {
    const s = states[0]!;
    console.log(JSON.stringify({
      url: s.url, streamUrl: s.streamUrl, wsUrl: s.wsUrl, port: s.port, device: s.device,
    }));
  } else {
    console.log(JSON.stringify({
      devices: states.map((s) => ({
        url: s.url, streamUrl: s.streamUrl, wsUrl: s.wsUrl, port: s.port, device: s.device,
      })),
    }));
  }

  // If no new children were spawned (all already running), exit
  if (children.size === 0) return;

  let shuttingDown = false;

  const cleanup = (exitCode: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (!quiet) console.log("\nShutting down...");
    for (const [udid, child] of children) {
      const pid = child.pid;
      if (pid) stopProcess(pid);
      clearState(udid);
    }
    children.clear();
    process.exit(exitCode);
  };

  // Monitor children — exit when all die (helper crashed / exited on its own)
  for (const [udid, child] of children) {
    child.on("exit", (code) => {
      debugHelper("child exit udid=%s pid=%d code=%s", udid, child.pid, code);
      if (shuttingDown) return;
      if (!quiet) console.error(`[${udid}] Helper exited (code ${code})`);
      clearState(udid);
      children.delete(udid);
      if (children.size === 0) cleanup(code ?? 1);
    });
  }

  // Clean shutdown on signal
  process.on("SIGINT", () => cleanup(0));
  process.on("SIGTERM", () => cleanup(0));
  process.on("SIGHUP", () => cleanup(0));

  // Last-resort synchronous cleanup if something else exits the process
  process.on("exit", () => {
    for (const [udid, child] of children) {
      try { if (child.pid) process.kill(child.pid, "SIGTERM"); } catch {}
      try { clearState(udid); } catch {}
    }
  });

  // Block forever
  await new Promise(() => {});
}

/** Detach mode (--detach). Spawns helpers and returns their states. */
async function detach(devices: string[], startPort: number, allowExec: boolean): Promise<ServerState[]> {
  debugCli("detach devices=%o startPort=%d", devices, startPort);
  const udids = devices.length > 0
    ? devices.map(resolveDevice)
    : (() => {
        const booted = findBootedDevice();
        if (booted) return [booted];
        const fallback = pickDefaultDevice();
        if (!fallback) {
          console.error("No device specified and no available iOS simulator found.");
          process.exit(1);
        }
        return [fallback.udid];
      })();

  const states: ServerState[] = [];
  let port = startPort;

  for (const udid of udids) {
    const existing = await readReusableState(udid, allowExec);
    if (existing) {
      await applyBufferToReusedServer(existing);
      states.push(existing);
      continue;
    }

    port = await findAvailablePort(port);
    await startHelper(udid, port, { detach: true, allowExec });

    // Reuse the detached server's own in-process state (same-origin /helper URLs).
    states.push(readState(udid) ?? inProcessServeSimState(udid, port, "/", "127.0.0.1"));

    port++;
  }

  return states;
}

function printStatesJSON(states: ServerState[]) {
  if (states.length === 1) {
    const s = states[0]!;
    console.log(JSON.stringify({
      url: s.url, streamUrl: s.streamUrl, wsUrl: s.wsUrl, port: s.port, device: s.device,
    }));
  } else {
    console.log(JSON.stringify({
      devices: states.map((s) => ({
        url: s.url, streamUrl: s.streamUrl, wsUrl: s.wsUrl, port: s.port, device: s.device,
      })),
    }));
  }
}

/** List running streams (--list). Alive helpers stay visible even if the sim is down. */
function listStreams(deviceArg?: string) {
  const udid = deviceArg ? resolveDevice(deviceArg) : undefined;
  const states = udid ? [readState(udid)].filter((s): s is ServerState => s != null) : readAllStates();
  console.log(JSON.stringify(formatListPayload(states, udid)));
}

function killHelperState(state: ServerState): void {
  for (const pid of collectKillPids(state)) stopProcess(pid);
  killPortHolder(state.port);
  clearState(state.device);
  removeExecTokenFile(state.port);
}

/** Kill running streams (--kill). Uses the pidfile plus the recorded listen port. */
function killStreams(deviceArg?: string) {
  if (deviceArg) {
    const udid = resolveDevice(deviceArg);
    const state = readState(udid);
    if (!state) {
      console.log(JSON.stringify({ disconnected: true, device: udid }));
      return;
    }
    killHelperState(state);
    console.log(JSON.stringify({ disconnected: true, device: state.device }));
    return;
  }
  const states = readAllStates();
  if (states.length === 0) {
    console.log(JSON.stringify({ disconnected: true, devices: [] }));
    return;
  }
  const devices: string[] = [];
  for (const state of states) {
    killHelperState(state);
    devices.push(state.device);
  }
  console.log(JSON.stringify({ disconnected: true, devices }));
}

/** Options shared by the input subcommands for driving a remote server. */
let remoteInputOptions: { url?: string; authToken?: string } = {};

/** `--url`, then `SERVE_SIM_URL`, then the `serve-sim connect` profile; undefined = local. */
function remoteInputTarget() {
  return resolveRemoteUrl({ flag: remoteInputOptions.url, env: process.env, profile: () => loadRemoteProfile() });
}

function remoteInputUrl(): string | undefined {
  return remoteInputTarget()?.url;
}

/** A server the input subcommands can reach, local or remote. */
interface InputTarget {
  device: string;
  /** Preview base URL (no trailing slash). */
  url: string;
  wsUrl: string;
  headers: Record<string, string>;
  /** The server sends input delivery acks (#136) for touch/button; older servers don't. */
  inputAck: boolean;
  /** The server also acks key frames; pre-keyAck servers advertised only inputAck. */
  keyAck: boolean;
}

/**
 * Resolve where an input subcommand sends its frames. Without `--url` /
 * `SERVE_SIM_URL` / a `serve-sim connect` profile this reads the local state
 * file in `$TMPDIR/serve-sim`.
 * With one, it asks the remote preview's `/api` which simulator it serves
 * (pass a UDID with `-d` to pick one) and connects to
 * `<url>/helper/<udid>/ws`, sending `--auth-token` / `SERVE_SIM_AUTH_TOKEN`
 * as a bearer token.
 */
async function resolveInputTarget(deviceArg?: string): Promise<InputTarget> {
  const token = resolveAuthToken(remoteInputOptions.authToken);
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  const remote = remoteInputTarget();
  if (!remote) {
    const state = readState(deviceArg);
    if (!state) {
      console.error("No serve-sim server running. Run `serve-sim` first.");
      process.exit(1);
    }
    return { device: state.device, url: state.url, wsUrl: state.wsUrl, headers, inputAck: state.inputAck === true, keyAck: state.keyAck === true };
  }

  let base: URL;
  try {
    base = new URL(remote.url.endsWith("/") ? remote.url : `${remote.url}/`);
  } catch {
    console.error(`Invalid remote URL from ${describeRemoteUrlSource(remote.source)}: ${remote.url}`);
    process.exit(1);
  }
  const api = new URL("api", base);
  if (deviceArg) api.searchParams.set("device", deviceArg);
  let res: Response;
  try {
    res = await fetch(api, { headers });
  } catch (err) {
    console.error(
      `Failed to reach serve-sim at ${base.origin} (from ${describeRemoteUrlSource(remote.source)}): ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }
  if (res.status === 401 || res.status === 403) {
    console.error(
      `serve-sim at ${base.origin} refused the request (HTTP ${res.status}). ` +
        `Pass --auth-token or set ${AUTH_TOKEN_ENV} to the server's token.`,
    );
    process.exit(1);
  }
  if (!res.ok) {
    console.error(`serve-sim at ${base.origin} returned HTTP ${res.status} for /api`);
    process.exit(1);
  }
  const config = await res.json().catch(() => null) as { device?: string; inputAck?: unknown; keyAck?: unknown } | null;
  const device = config?.device;
  if (!device) {
    console.error(
      deviceArg
        ? `serve-sim at ${base.origin} is not serving ${deviceArg}. Pass the simulator UDID with -d.`
        : `serve-sim at ${base.origin} is not serving a simulator.`,
    );
    process.exit(1);
  }
  const ws = new URL(`helper/${encodeURIComponent(device)}/ws`, base);
  ws.protocol = base.protocol === "https:" ? "wss:" : "ws:";
  return {
    device,
    url: base.toString().replace(/\/$/, ""),
    wsUrl: ws.toString(),
    headers,
    inputAck: config.inputAck === true,
    keyAck: config.keyAck === true,
  };
}

/**
 * `serve-sim exec`: POST /exec on the local server. The token comes from the
 * owner-only file the server wrote at start (`--allow-exec`); no HTTP route
 * ever returns it.
 */
async function execCommand(command: string, deviceArg?: string) {
  const state = readState(deviceArg ? resolveDevice(deviceArg) : undefined);
  if (!state) {
    console.error("No serve-sim server running. Run `serve-sim --allow-exec` first.");
    process.exit(1);
  }
  const token = readExecTokenFile(state.port);
  if (!token) {
    console.error(
      `exec is disabled on the serve-sim server on port ${state.port}. ` +
        `Restart it with --allow-exec (\`serve-sim -k ${state.device}\` first).`,
    );
    process.exit(1);
  }
  const origin = `http://127.0.0.1:${state.port}`;
  let res: Response;
  try {
    res = await fetch(`${origin}/exec`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, Origin: origin },
      body: JSON.stringify({ command }),
    });
  } catch (err) {
    console.error(`Failed to reach serve-sim at ${origin}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  const body = await res.json().catch(() => null) as
    | { stdout?: string; stderr?: string; exitCode?: number; error?: string }
    | null;
  if (!res.ok) {
    console.error(`serve-sim exec failed (HTTP ${res.status}): ${body?.error ?? body?.stderr ?? "unknown error"}`);
    process.exit(1);
  }
  if (body?.stdout) process.stdout.write(body.stdout);
  if (body?.stderr) process.stderr.write(body.stderr);
  process.exitCode = body?.exitCode ?? 1;
}

async function eventLog(
  deviceArg?: string,
  opts: { json?: boolean; limit?: string } = {},
) {
  const remote = remoteInputUrl() !== undefined;
  const udid = deviceArg ? (remote ? deviceArg : resolveDevice(deviceArg)) : undefined;
  const state = await resolveInputTarget(udid);

  const url = new URL("api/event-log", state.url.endsWith("/") ? state.url : `${state.url}/`);
  if (udid) url.searchParams.set("device", state.device);
  const limit = parseEventLogLimit(opts.limit);
  if (limit != null) url.searchParams.set("limit", String(limit));

  let payload: { events: EventLogEntry[] };
  try {
    const res = await fetch(url, { headers: state.headers });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    payload = await res.json() as { events: EventLogEntry[] };
  } catch (err) {
    console.error(`Failed to read event log: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  if (opts.json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  if (payload.events.length === 0) {
    console.log("No events.");
    return;
  }
  const deviceLabels = deviceLabelsForEvents(payload.events);
  for (const entry of payload.events) {
    console.log(formatEventLogLine(entry, {
      deviceLabel: entry.device ? deviceLabels.get(entry.device) : null,
    }));
  }
}

async function doctor(deviceArg: string | undefined, opts: { json?: boolean; out?: string }) {
  const udid = deviceArg ? resolveDevice(deviceArg) : undefined;
  const state = readState(udid);
  let bundle: DiagnosticsBundle | undefined;
  let serverError: string | undefined;
  if (state) {
    // The running server's view wins: its DEVELOPER_DIR and live stream state
    // are what the browser saw.
    const url = diagnosticsUrlForState(state);
    if (udid) url.searchParams.set("device", state.device);
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      bundle = { ...(await res.json() as DiagnosticsBundle), server: { reachable: true, url: state.url } };
    } catch (err) {
      serverError = err instanceof Error ? err.message : String(err);
    }
  }
  if (!bundle) {
    const [host, devices] = await Promise.all([
      collectHostDiagnostics(),
      udid ? Promise.all([collectDeviceDiagnostics(udid)]) : Promise.resolve([]),
    ]);
    bundle = buildDiagnosticsBundle({ host, devices, server: { reachable: false, ...(serverError ? { error: serverError } : {}) } });
  }
  // Crash logs live on this Mac regardless of which process collected the rest.
  bundle.crash_reports = redactHome(findSimulatorCrashReports());
  const json = JSON.stringify(bundle, null, 2);
  if (opts.out) {
    writeFileSync(opts.out, json + "\n");
    console.error(`Wrote diagnostics to ${opts.out}`);
  }
  if (opts.json) console.log(json);
  else if (!opts.out) console.log(formatDiagnosticsSummary(bundle));
}

function parseEventLogLimit(value: string | undefined): number | undefined {
  if (value == null) return undefined;
  const limit = Number(value);
  if (!Number.isFinite(limit) || limit <= 0) {
    console.error("event-log --limit must be a positive number");
    process.exit(1);
  }
  return Math.floor(limit);
}

function deviceLabelsForEvents(events: EventLogEntry[]): Map<string, string> {
  const devices = [...new Set(events.map((event) => event.device).filter((device): device is string => !!device))];
  const names = new Map<string, string>();
  const deviceNames = readDeviceNamesByUdid();
  for (const device of devices) {
    names.set(device, deviceNames.get(device) ?? device.slice(0, 8));
  }

  const counts = new Map<string, number>();
  for (const name of names.values()) {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }

  const labels = new Map<string, string>();
  for (const [device, name] of names) {
    labels.set(device, counts.get(name)! > 1 ? `${name} (${device.slice(0, 8)})` : name);
  }
  return labels;
}

/**
 * Orientation to remap CLI touches by. `SimHID.touch` reads x/y in the native
 * portrait frame even after the UI rotates, so a point taken from a landscape
 * screenshot must be converted the same way the web viewer does. Returns
 * undefined (send as-is) for portrait, foldables, `--raw`, or when /config is
 * unreachable. /config is fetched with the same auth headers as the HID
 * socket; a 401/403 is reported rather than silently sending unmapped coords.
 */
async function touchInputOrientation(
  target: InputTarget,
  raw: boolean | undefined,
): Promise<SimulatorOrientation | undefined> {
  if (raw) return undefined;
  const url = configUrlForWsUrl(target.wsUrl);
  if (!url) return undefined;
  try {
    const res = await fetch(url, { headers: target.headers, signal: AbortSignal.timeout(2000) });
    if (res.status === 401 || res.status === 403) {
      console.error(
        `Warning: serve-sim refused ${url} (HTTP ${res.status}); landscape remap skipped, ` +
          `coordinates sent unmapped. Pass --auth-token (or set ${AUTH_TOKEN_ENV}) to remap, ` +
          `or --raw to send native portrait coordinates.`,
      );
      return undefined;
    }
    if (!res.ok) return undefined;
    return cliInputOrientation(await res.json());
  } catch (err) {
    debugCli("touch orientation lookup failed for %s: %o", url, err);
    return undefined;
  }
}

// Server→client input ack ([0x84]{ ack, ok }), sent by servers that support
// #136 (they advertise `inputAck` in their state / `/api`) for frames carrying
// an `ack` id. Older servers never reply, so input to them stays
// fire-and-forget. INPUT_ACK_TIMEOUT_MS covers HID setup plus the new-client
// settle delay on a session's first input; a missing ack within it warns on
// stderr and exits 0.
const WS_MSG_INPUT_ACK = 0x84;
const INPUT_ACK_TIMEOUT_MS = 4_000;

/**
 * Send input frames and wait for the server to say whether they were
 * delivered. Each frame goes out `delayMs` after the previous one regardless
 * of acks (a tap's begin/end spacing must not stretch into a long-press).
 * When the server reports a frame was not delivered, or closes the socket
 * before acknowledging, prints why and sets exit code 1. A server that
 * doesn't advertise acks gets the frames untagged and the socket closes
 * 50ms after the last one, as before #136.
 */
function sendAckedInput(
  target: InputTarget,
  what: string,
  frames: Array<{ tag: number; payload: object; delayMs?: number }>,
): Promise<boolean> {
  if (frames.length === 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve, reject) => {
    const ws = new WebSocket(target.wsUrl, { headers: target.headers });
    ws.binaryType = "arraybuffer";
    const pending = new Set<number>();
    let sentAll = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (failure?: string, delivered = !failure) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      ws.onclose = null;
      ws.close();
      if (failure) {
        console.error(failure);
        process.exitCode = 1;
      }
      resolve(delivered);
    };
    const undelivered = () => (
      `serve-sim could not deliver the ${what} to simulator ${target.device}: the HID injector ` +
        `reported it was not sent (simulator not booted, HID setup failed, or unsupported input). ` +
        `See the serve-sim server log; restart with \`serve-sim --kill ${target.device}\` and start it again.`
    );
    ws.onmessage = ({ data }) => {
      const frame = Buffer.from(data as ArrayBuffer);
      if (frame[0] !== WS_MSG_INPUT_ACK) return;
      let reply: { ack?: unknown; ok?: unknown; error?: unknown };
      try { reply = JSON.parse(frame.subarray(1).toString()); } catch { return; }
      if (typeof reply.ack !== "number" || !pending.delete(reply.ack)) return;
      if (reply.ok !== true) {
        const detail = typeof reply.error === "string" && reply.error.trim() ? reply.error.trim() : undelivered();
        return finish(detail.startsWith("serve-sim") ? detail : `serve-sim: ${detail}`);
      }
      if (sentAll && pending.size === 0) finish();
    };
    ws.onclose = () => {
      finish(`serve-sim closed the connection before the ${what} reached simulator ${target.device}.`);
    };
    ws.onerror = () => {
      if (settled) return;
      console.error("Failed to connect to serve-sim server at", target.wsUrl);
      settled = true;
      if (timer) clearTimeout(timer);
      reject(new Error("WebSocket connection failed"));
    };
    ws.onopen = () => {
      let ack = 0;
      const sendNext = (index: number) => {
        if (settled) return;
        const { tag, payload } = frames[index]!;
        if (target.inputAck) {
          ack += 1;
          pending.add(ack);
          sendHid(ws, tag, { ...payload, ack });
        } else {
          sendHid(ws, tag, payload);
        }
        const next = frames[index + 1];
        if (next) {
          // Held in `timer` so finish()/onerror cancel it: a failed sequence must
          // not keep the CLI alive for the rest of a long step delay.
          timer = setTimeout(() => sendNext(index + 1), next.delayMs ?? 0);
          return;
        }
        sentAll = true;
        if (!target.inputAck) {
          timer = setTimeout(() => finish(), 50);
          return;
        }
        timer = setTimeout(() => {
          debugCli("no input ack from %s after %dms", target.wsUrl, INPUT_ACK_TIMEOUT_MS);
          console.error(
            `serve-sim: no delivery confirmation within ${INPUT_ACK_TIMEOUT_MS / 1000}s; ` +
              `input may not have reached ${target.device}`,
          );
          finish(undefined, false);
        }, INPUT_ACK_TIMEOUT_MS);
      };
      sendNext(0);
    };
  });
}

/** Key events use the delivery-ack path only when the server advertises `keyAck`. */
function sendKeyedInput(
  target: InputTarget,
  what: string,
  events: ReadonlyArray<KeyEvent>,
  perEventDelayMs: number,
): Promise<boolean> {
  if (events.length === 0) return Promise.resolve(true);
  if (!target.keyAck) {
    return sendKeyEventsToWs(target.wsUrl, events, perEventDelayMs, target.headers).then(() => true);
  }
  return sendAckedInput(target, what, events.map((payload, index) => ({
    tag: 0x06,
    payload,
    delayMs: index === 0 ? 0 : perEventDelayMs,
  })));
}

/** Print a failed `/ax/*` call to stderr (code: message) and exit 1. */
function exitAxAgentError(err: unknown): never {
  if (err instanceof AxCliError) {
    console.error(`serve-sim: ${err.code ? `${err.code}: ` : ""}${err.message}`);
  } else {
    console.error(`serve-sim: ${err instanceof Error ? err.message : String(err)}`);
  }
  process.exit(1);
}

async function axAgentCall(
  deviceArg: string | undefined,
  path: AxAgentPath,
  opts: { params?: Record<string, string>; body?: unknown } = {},
): Promise<unknown> {
  const target = await resolveAxTarget(deviceArg);
  const url = axAgentUrlForWsUrl(target.wsUrl, path, opts.params);
  if (!url) {
    console.error(`Cannot derive the accessibility endpoint from ${target.wsUrl}`);
    process.exit(1);
  }
  try {
    return await requestAxAgent(url, { headers: target.headers, body: opts.body });
  } catch (err) {
    exitAxAgentError(err);
  }
}

/** `serve-sim ax --refs [--all] [--text]`: snapshot with @eN refs. */
async function axRefs(deviceArg: string | undefined, opts: { all?: boolean; text?: boolean }) {
  const snapshot = await axAgentCall(deviceArg, "snapshot", { params: opts.all ? { all: "1" } : {} }) as AgentSnapshot;
  console.log(opts.text ? formatAgentSnapshotText(snapshot) : JSON.stringify(snapshot));
}

function timeoutOrExit(value: string | undefined): number | undefined {
  try {
    return parseTimeoutOption(value);
  } catch (err) {
    console.error(`serve-sim: ${(err as Error).message}`);
    process.exit(1);
  }
}

/** `serve-sim settle [--timeout ms]`: wait for quiet, print {settle, diff} vs the last snapshot. */
async function settleCmd(deviceArg: string | undefined, timeout: string | undefined) {
  const timeoutMs = timeoutOrExit(timeout);
  const params: Record<string, string> = timeoutMs === undefined ? {} : { timeoutMs: String(timeoutMs) };
  console.log(JSON.stringify(await axAgentCall(deviceArg, "settle", { params })));
}

/**
 * `serve-sim tap @e2 [--settle] [--timeout ms]` or the original
 * `serve-sim tap <x> <y>` (unchanged; `--settle` then waits afterwards).
 */
async function tapCmd(
  first: string,
  second: string | undefined,
  opts: { device?: string; raw?: boolean; settle?: boolean; timeout?: string },
) {
  const target = parseTapTarget(first, second);
  if (target.kind === "error") {
    console.error(`serve-sim: ${target.message}`);
    process.exit(1);
  }
  const timeoutMs = timeoutOrExit(opts.timeout);
  if (timeoutMs !== undefined && !opts.settle) {
    console.error("serve-sim: --timeout only applies with --settle");
    process.exit(1);
  }
  if (target.kind === "point") {
    if (target.y === undefined) {
      // Formerly commander's "missing required argument 'y'"; never let a
      // lone x tap the top edge.
      console.error("Usage: serve-sim tap <x> <y> [-d udid]   or   serve-sim tap @e2 [--settle]");
      console.error("  x, y are normalized 0..1 of the simulator screen; @eN refs come from `serve-sim ax --refs`");
      process.exit(1);
    }
    await tap(target.x, target.y, opts.device, opts.raw);
    if (opts.settle) await settleCmd(opts.device, opts.timeout);
    return;
  }
  if (opts.raw) {
    console.error("serve-sim: --raw does not apply to element refs (the server picks the tap point)");
    process.exit(1);
  }
  const body = { ref: target.ref, settle: opts.settle === true, ...(timeoutMs === undefined ? {} : { timeoutMs }) };
  console.log(JSON.stringify(await axAgentCall(opts.device, "act", { body })));
}

/**
 * Where every accessibility command (`ax`, `ax --refs`, `tap @eN`, `settle`)
 * goes: the same local-or-`--url` target as the input commands. Locally a
 * simulator name is accepted too (resolved to its UDID, as `ax -d` always
 * did); a remote preview is asked for the device as given.
 */
function resolveAxTarget(deviceArg: string | undefined): Promise<InputTarget> {
  const local = !remoteInputUrl();
  return resolveInputTarget(local && deviceArg ? resolveDevice(deviceArg) : deviceArg);
}

async function axDump(deviceArg?: string) {
  const target = await resolveAxTarget(deviceArg);
  const url = axUrlForWsUrl(target.wsUrl);
  if (!url) {
    console.error(`Cannot derive the accessibility endpoint from ${target.wsUrl}`);
    process.exit(1);
  }

  try {
    const snapshot = await fetchAxSnapshot(url, target.headers);
    console.log(JSON.stringify(snapshot));
  } catch (err) {
    console.error(`Failed to read accessibility tree: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

async function gesture(jsonStr: string, deviceArg?: string, raw?: boolean) {
  // Validate before touching the server so bad input fails fast, naming the step.
  let steps: GestureStep[];
  try {
    steps = parseGestureSteps(jsonStr);
  } catch (error) {
    console.error(`serve-sim: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  const state = await resolveInputTarget(deviceArg);
  const orientation = await touchInputOrientation(state, raw);
  // All steps ride one acked send: split across CLI invocations, the finger
  // stays down between calls and the held `begin` reads as a long-press.
  await sendAckedInput(state, "gesture", gestureStepFrames(steps, orientation));
}

async function tap(xArg: string, yArg: string, deviceArg?: string, raw?: boolean) {
  const x = Number(xArg);
  const y = Number(yArg);
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
    console.error("Usage: serve-sim tap <x> <y> [-d udid]");
    console.error("  x, y are normalized 0..1 of the simulator screen");
    console.error("  Example: serve-sim tap 0.5 0.9   # near bottom-center");
    process.exit(1);
  }
  const state = await resolveInputTarget(deviceArg);
  const orientation = await touchInputOrientation(state, raw);
  await sendAckedInput(state, "tap", [
    { tag: 0x03, payload: displayTouchToRaw({ type: "begin", x, y }, orientation) },
    { tag: 0x03, payload: displayTouchToRaw({ type: "end", x, y }, orientation), delayMs: 40 },
  ]);
}

/**
 * `serve-sim record`: start a native screen recording on the running server,
 * stop on Ctrl+C (or after --duration), and save the MP4 the server returns.
 */
async function record(
  deviceArg: string | undefined,
  opts: { output?: string; duration?: string; codec?: string; fps?: string; bitrate?: string; index?: boolean },
) {
  let durationMs: number | undefined;
  if (opts.duration != null) {
    const parsed = parseRecordingDuration(opts.duration);
    if (parsed == null) {
      console.error("record --duration must be a positive duration, e.g. 10, 10s, 1.5m, 500ms");
      process.exit(1);
    }
    durationMs = clampRecordingDuration(parsed);
    if (durationMs < parsed) {
      console.error(`record --duration is capped at the server's ${MAX_RECORDING_MS / 60_000} min recording limit`);
    }
  }
  // Fail before recording rather than after, when the file is in hand.
  const outputPath = opts.output ? resolve(opts.output) : undefined;
  if (outputPath) {
    const dir = dirname(outputPath);
    let isDir = false;
    try { isDir = statSync(dir).isDirectory(); } catch {}
    if (!isDir) {
      console.error(`record --output: directory ${dir} does not exist`);
      process.exit(1);
    }
  }
  const target = await resolveInputTarget(deviceArg);
  const startUrl = recordingUrlForWsUrl(target.wsUrl, "start");
  const stopUrl = recordingUrlForWsUrl(target.wsUrl, "stop");
  const statusUrl = recordingUrlForWsUrl(target.wsUrl);
  const indexUrl = recordingUrlForWsUrl(target.wsUrl, "index");
  if (!startUrl || !stopUrl || !statusUrl) {
    console.error(`Cannot derive the recording endpoint from ${target.wsUrl}`);
    process.exit(1);
  }
  const query = new URL(startUrl);
  if (opts.codec) query.searchParams.set("codec", opts.codec);
  if (opts.fps) query.searchParams.set("fps", opts.fps);
  if (opts.bitrate) query.searchParams.set("bitrate", opts.bitrate);
  // Ask for the index sidecar; servers that predate it ignore the param.
  const wantIndex = opts.index !== false;
  if (wantIndex) query.searchParams.set("index", "1");

  const failed = async (what: string, res: Response): Promise<never> => {
    const body = await res.json().catch(() => null) as { message?: string; error?: string } | null;
    console.error(`${what} failed (HTTP ${res.status}): ${body?.message ?? body?.error ?? res.statusText}`);
    process.exit(1);
  };

  // Own SIGINT/SIGTERM from before the start request until the file is
  // saved: Ctrl+C during the start still stops (rather than orphaning a
  // server-side recording), and Ctrl+C while saving doesn't drop the file.
  let stopRequested = false;
  let saving = false;
  let abandonArmed = false;
  // Set while the MP4 streams to disk, so abandoning doesn't leave half a file.
  let partialOut: string | undefined;
  let wake: (() => void) | undefined;
  const onSignal = () => {
    if (saving) {
      if (abandonArmed) {
        if (partialOut) try { unlinkSync(partialOut); } catch {}
        process.exit(130);
      }
      abandonArmed = true;
      console.error("Saving the recording… press Ctrl+C again to abandon it.");
      return;
    }
    stopRequested = true;
    wake?.();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  let out: string;
  let stopRes: Response;
  let token: string | undefined;
  try {
    const startRes = await fetch(query, { method: "POST", headers: target.headers }).catch((err) => {
      console.error(`Failed to reach serve-sim: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
    if (!startRes.ok) await failed("Starting the recording", startRes);
    const started = await startRes.json().catch(() => ({})) as { token?: string; startedAt?: string };
    token = started.token;
    const { startedAt } = started;

    if (!stopRequested) {
      await new Promise<void>((resolveStop) => {
        // Signal listeners don't keep the event loop alive; this timer does
        // (and doubles as the --duration stop).
        const timer = setTimeout(() => wake?.(), durationMs ?? 2 ** 31 - 1);
        // At the server's duration cap the file is finalized and held for
        // us (the token holder): notice and collect it. Any client may stop
        // a running recording (e.g. the toolbar), taking the file with it:
        // say so rather than keep "recording" until Ctrl+C fails.
        const poll = setInterval(() => {
          void fetch(statusUrl, { headers: target.headers })
            .then((res) => res.ok ? res.json() as Promise<Parameters<typeof recordingPollOutcome>[0]> : null)
            .then((status) => {
              if (!wake) return;
              const outcome = recordingPollOutcome(status, startedAt);
              if (outcome === "limit") {
                console.error(`Reached the server's ${MAX_RECORDING_MS / 60_000} min recording limit; saving.`);
                wake();
              } else if (outcome === "stopped-elsewhere") {
                console.error("The recording was stopped elsewhere (another client such as the serve-sim toolbar, or the device session closed); nothing was saved here.");
                process.exit(1);
              }
            })
            .catch(() => {});
        }, 1_000);
        wake = () => {
          wake = undefined;
          clearTimeout(timer);
          clearInterval(poll);
          resolveStop();
        };
        if (durationMs != null) {
          console.error(`Recording ${target.device} for ${durationMs / 1000}s… (Ctrl+C to stop early)`);
        } else {
          console.error(`Recording ${target.device}… press Ctrl+C to stop.`);
        }
      });
    }

    saving = true;
    const stopQuery = new URL(stopUrl);
    if (token) stopQuery.searchParams.set("token", token);
    stopRes = await fetch(stopQuery, { method: "POST", headers: target.headers }).catch((err) => {
      console.error(`Failed to reach serve-sim: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
    if (!stopRes.ok) await failed("Stopping the recording", stopRes);
    // Don't clobber a recording saved earlier in the same second.
    // With the index, its sidecar name must be free too (a leftover
    // `<name>.index.jsonl` from a deleted MP4 would fail the exclusive save).
    out = outputPath ?? resolve(uniqueRecordingFileName(
      recordingFileName(),
      (name) => existsSync(resolve(name)) || (wantIndex && existsSync(resolve(recordingIndexPath(name)))),
    ));
    try {
      if (!stopRes.body) throw new Error("empty response");
      // Streamed, not buffered: a long recording can be several GB.
      const savePath = out;
      await saveRecordingBody(stopRes.body, out, { exclusive: !outputPath, onOpen: () => { partialOut = savePath; } });
      partialOut = undefined;
    } catch (err) {
      const reason = (err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : String(err));
      console.error(`Could not save the recording to ${out} (${reason}); the server has already discarded it.`);
      process.exit(1);
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
  let summary: { width?: number; height?: number; fps?: number; frames?: number; duration?: number } = {};
  try { summary = JSON.parse(stopRes.headers.get(RECORDING_SUMMARY_HEADER) ?? "{}"); } catch {}
  const detail = summary.width
    ? ` (${summary.width}x${summary.height} @ ${summary.fps} fps, ${summary.frames} frames, ${summary.duration?.toFixed(2)}s)`
    : "";
  console.log(`Saved ${out}${detail}`);
  if (wantIndex) await saveRecordingIndex(indexUrl, token, out, { exclusive: !outputPath, headers: target.headers });
}

/**
 * Fetch the `.index.jsonl` sidecar for the recording just saved and write it
 * next to the MP4. Best effort: the MP4 is already saved. A server that
 * predates indexes (no token, 404/405 without `index_not_found`) is skipped
 * silently, so its output is as before; an expired or evicted index and other
 * failures warn on stderr.
 */
async function saveRecordingIndex(
  indexUrl: string | null,
  token: string | undefined,
  mp4Path: string,
  { exclusive, headers }: { exclusive: boolean; headers: Record<string, string> },
): Promise<void> {
  if (!indexUrl || !token) return;
  const url = new URL(indexUrl);
  url.searchParams.set("token", token);
  url.searchParams.set("file", basename(mp4Path));
  const indexPath = recordingIndexPath(mp4Path);
  try {
    const res = await fetch(url, { headers });
    if (!res.ok || !res.body) {
      if (res.status === 404 && await isIndexNotFound(res)) {
        // A server with indexes that no longer has this one (TTL or eviction).
        console.error("Could not fetch the recording index (expired or evicted); saved the MP4 only.");
        return;
      }
      await res.body?.cancel().catch(() => {});
      if (res.status !== 404 && res.status !== 405) {
        console.error(`Could not fetch the recording index (HTTP ${res.status}); saved the MP4 only.`);
      }
      return;
    }
    await saveRecordingBody(res.body, indexPath, { exclusive });
    console.error(`Saved index ${indexPath}`);
  } catch (err) {
    const reason = (err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : String(err));
    console.error(`Could not save the recording index to ${indexPath} (${reason}).`);
  }
}

/** Whether a 404 body is the index route's own `{"error":"index_not_found"}`. */
async function isIndexNotFound(res: Response): Promise<boolean> {
  try {
    const body = await res.json() as { error?: unknown } | null;
    return body?.error === "index_not_found";
  } catch {
    return false;
  }
}

async function typeText(
  positional: string[],
  opts: { device?: string; stdin?: boolean; file?: string },
) {
  const deviceArg = opts.device;
  const useStdin = opts.stdin ?? false;
  const inputFile = opts.file;

  const sourceCount = [positional.length > 0, useStdin, inputFile != null].filter(Boolean).length;
  if (sourceCount === 0 || sourceCount > 1) {
    console.error("Usage: serve-sim type <text> [-d udid]");
    console.error("       serve-sim type --stdin [-d udid]");
    console.error("       serve-sim type --file <path> [-d udid]");
    console.error("");
    console.error("Only US-keyboard ASCII characters are supported (A-Z, a-z, 0-9,");
    console.error("space, newline, tab, and standard punctuation).");
    process.exit(1);
  }

  let text: string;
  if (useStdin) {
    text = readFileSync(0, "utf8");
  } else if (inputFile) {
    try {
      text = readFileSync(inputFile, "utf8");
    } catch (err) {
      console.error(`Failed to read file '${inputFile}': ${(err as Error).message}`);
      process.exit(1);
    }
  } else {
    text = positional.join(" ");
  }

  let events;
  try {
    events = textToKeyEvents(text);
  } catch (err) {
    if (err instanceof UnsupportedCharacterError) {
      console.error(err.message);
      console.error("Supported: A-Z, a-z, 0-9, space, newline, tab, and standard punctuation.");
      process.exit(1);
    }
    throw err;
  }

  const state = await resolveInputTarget(deviceArg);
  await sendKeyedInput(state, "keystrokes", events, 4);
}

/**
 * `serve-sim paste`: any Unicode text, via the server's `POST /pasteboard`
 * (CoreDevice pasteboard copy + exact readback), then Cmd+V into the focused
 * guest field unless `--no-insert`. `type` stays HID keys for US ASCII.
 */
async function pasteText(
  positional: string[],
  opts: { device?: string; stdin?: boolean; file?: string; insert?: boolean },
) {
  const sourceCount = [positional.length > 0, opts.stdin ?? false, opts.file != null].filter(Boolean).length;
  if (sourceCount !== 1) {
    console.error("Usage: serve-sim paste <text> [-d udid] [--no-insert]");
    console.error("       serve-sim paste --stdin [-d udid] [--no-insert]");
    console.error("       serve-sim paste --file <path> [-d udid] [--no-insert]");
    console.error("");
    console.error("Stages any Unicode text on the simulator pasteboard (verified by readback),");
    console.error("then presses Cmd+V in the focused field unless --no-insert.");
    process.exit(1);
  }

  let text: string;
  if (opts.stdin) {
    try {
      text = readFileSync(0, "utf8");
    } catch (err) {
      console.error(`Failed to read stdin: ${(err as Error).message}`);
      process.exit(1);
    }
  } else if (opts.file) {
    try {
      text = readFileSync(opts.file, "utf8");
    } catch (err) {
      console.error(`Failed to read file '${opts.file}': ${(err as Error).message}`);
      process.exit(1);
    }
  } else {
    text = positional.join(" ");
  }
  if (text === "") {
    console.error("Nothing to paste.");
    process.exit(1);
  }
  if (Buffer.byteLength(text, "utf8") > PASTEBOARD_TEXT_LIMIT_BYTES) {
    console.error(`Text is larger than ${PASTEBOARD_TEXT_LIMIT_BYTES / 1024} KiB of UTF-8.`);
    process.exit(1);
  }

  const state = await resolveInputTarget(opts.device);
  const url = new URL("pasteboard", state.url.endsWith("/") ? state.url : `${state.url}/`);
  url.searchParams.set("device", state.device);
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { ...state.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
  } catch (err) {
    console.error(`Failed to reach serve-sim at ${url.origin}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  const body = await res.json().catch(() => null) as
    | { ok?: boolean; verified?: boolean; bytes?: number; error?: string; detail?: string }
    | null;
  if (!res.ok || body?.ok !== true || body.verified !== true) {
    const reason = [body?.error ?? `HTTP ${res.status}`, body?.detail].filter(Boolean).join(": ");
    console.error(`Could not stage the simulator pasteboard (${reason}).`);
    process.exit(1);
  }
  if (opts.insert === false) {
    console.log(`Copied ${body.bytes} bytes to the simulator pasteboard (verified). Paste in the guest to insert it.`);
    return;
  }
  try {
    const delivered = await sendKeyedInput(state, "paste", PASTE_KEY_EVENTS, 20);
    if (!delivered) {
      console.error("Pasteboard staged, but Cmd+V was not delivered.");
      return;
    }
  } catch (err) {
    console.error(`Pasteboard staged, but Cmd+V failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  console.log(`Pasted ${body.bytes} bytes (pasteboard verified, Cmd+V sent).`);
}

function openHidSocket(wsUrl: string, headers: Record<string, string> = {}): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { headers });
    ws.binaryType = "arraybuffer";
    ws.onopen = () => resolve(ws);
    ws.onerror = () => {
      console.error("Failed to connect to serve-sim server at", wsUrl);
      reject(new Error("WebSocket connection failed"));
    };
  });
}

function sendHid(ws: WebSocket, tag: number, payload: object): void {
  const json = new TextEncoder().encode(JSON.stringify(payload));
  const msg = new Uint8Array(1 + json.length);
  msg[0] = tag;
  msg.set(json, 1);
  ws.send(msg);
}

async function fold(hinge: number, deviceArg?: string) {
  const state = await resolveInputTarget(deviceArg);
  const ws = await openHidSocket(state.wsUrl, state.headers);
  const FOLD_TAG = 0x0e;
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      ws.close();
      if (error) reject(error); else resolve();
    };
    const timeout = setTimeout(() => finish(new Error("Timed out waiting for the simulator fold.")), 10000);
    ws.onmessage = ({ data }) => {
      const frame = Buffer.from(data as ArrayBuffer);
      if (frame[0] !== FOLD_TAG) return;
      try {
        const reply = JSON.parse(frame.subarray(1).toString());
        finish(reply.ok === true ? undefined : new Error("Simulator rejected the fold. An iPhone Duo with guest HID support is required. If this is an iPhone Duo, the guest helper (serve-sim-duo-hid) failed to start or reply; the serve-sim server log shows why."));
      } catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
    };
    ws.onclose = () => finish(new Error("Connection closed before the simulator acknowledged the fold."));
    sendHid(ws, FOLD_TAG, { hinge });
  });
}

async function rotate(orientation: string, deviceArg?: string) {

  const valid = new Set([
    "portrait",
    "portrait_upside_down",
    "landscape_left",
    "landscape_right",
  ]);
  if (!orientation || !valid.has(orientation)) {
    console.error(
      `Usage: serve-sim rotate <${[...valid].join("|")}> [-d udid]`,
    );
    process.exit(1);
  }

  const state = await resolveInputTarget(deviceArg);
  const ws = await openHidSocket(state.wsUrl, state.headers);
  sendHid(ws, 0x07, { orientation });
  setTimeout(() => { ws.close(); }, 50);
}

// HID (page, usage) codes for hardware buttons not backed by a named idb event
// source, mirroring DeviceKit chrome.json's per-input `usagePage`/`usage`. The
// helper injects these through IndigoHIDMessageForHIDArbitrary.
const HID_BUTTON_CODES: Record<string, { page: number; usage: number }> = {
  power: { page: 12, usage: 48 },
  "volume-up": { page: 12, usage: 233 },
  "volume-down": { page: 12, usage: 234 },
  action: { page: 11, usage: 45 },
  "side-button": { page: 12, usage: 149 },
  "digital-crown": { page: 12, usage: 64 },
  "left-side-button": { page: 65281, usage: 512 },
};

async function button(buttonName = "home", deviceArg?: string) {
  const state = await resolveInputTarget(deviceArg);

  const hid = HID_BUTTON_CODES[buttonName];
  const payload = hid ? { button: buttonName, ...hid } : { button: buttonName };

  await sendAckedInput(state, `${buttonName} button press`, [{ tag: 0x04, payload }]);
}

// Send a CoreAnimation debug option toggle to the helper, which invokes
// -[SimDevice setCADebugOption:enabled:] (CoreSimulator private category).
// The known option strings are the ones Simulator.app uses: see Protocol.swift.
async function caDebug(option: string, stateRaw: string, deviceArg?: string) {
  const stateArg = (stateRaw ?? "").toLowerCase();
  const enabled = stateArg === "on" || stateArg === "1" || stateArg === "true";
  const aliases: Record<string, string> = {
    blended: "debug_color_blended",
    copies: "debug_color_copies",
    copied: "debug_color_copies",
    misaligned: "debug_color_misaligned",
    offscreen: "debug_color_offscreen",
    "slow-animations": "debug_slow_animations",
    slow: "debug_slow_animations",
  };
  const resolved = option ? (aliases[option] ?? option) : undefined;
  if (!resolved || !["on", "off", "1", "0", "true", "false"].includes(stateArg)) {
    console.error(
      `Usage: serve-sim ca-debug <option> <on|off> [-d udid]\n  option shortcuts: ${Object.keys(aliases).join(", ")}`,
    );
    process.exit(1);
  }

  const stateFile = await resolveInputTarget(deviceArg);

  return new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(stateFile.wsUrl, { headers: stateFile.headers });
    ws.binaryType = "arraybuffer";
    ws.onopen = () => {
      const json = new TextEncoder().encode(JSON.stringify({ option: resolved, enabled }));
      const msg = new Uint8Array(1 + json.length);
      msg[0] = 0x08;
      msg.set(json, 1);
      ws.send(msg);
      setTimeout(() => { ws.close(); resolve(); }, 50);
    };
    ws.onerror = () => {
      console.error("Failed to connect to serve-sim server at", stateFile.wsUrl);
      reject(new Error("WebSocket connection failed"));
    };
  });
}

// Ask the helper to invoke -[SimDevice simulateMemoryWarning].
async function memoryWarning(deviceArg?: string) {
  const stateFile = await resolveInputTarget(deviceArg);
  return new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(stateFile.wsUrl, { headers: stateFile.headers });
    ws.binaryType = "arraybuffer";
    ws.onopen = () => {
      ws.send(new Uint8Array([0x09]));
      setTimeout(() => { ws.close(); resolve(); }, 50);
    };
    ws.onerror = () => {
      console.error("Failed to connect to serve-sim server at", stateFile.wsUrl);
      reject(new Error("WebSocket connection failed"));
    };
  });
}

// ─── Camera injection ───

/**
 * Resolve the path to the SimCameraInjector dylib. The dev/source layout
 * places it under packages/serve-sim/dist/simcam/; the published npm tarball
 * ships the same file at <package>/dist/simcam/.
 */
function locateCameraDylib(): string | null {
  const candidates = [
    join(__dirname, "..", "dist", "simcam", "libSimCameraInjector.dylib"),
    join(__dirname, "simcam", "libSimCameraInjector.dylib"),
    join(__dirname, "..", "Sources", "SimCameraInjector", "build",
         "libSimCameraInjector.dylib"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return resolve(p);
  }
  return null;
}

function buildCameraDylib(): string {
  const buildScript = join(__dirname, "..", "Sources", "SimCameraInjector", "build.sh");
  if (!existsSync(buildScript)) {
    throw new Error(
      "SimCameraInjector source not found — this build of serve-sim does not " +
      "include camera support sources. Reinstall from a recent release.",
    );
  }
  console.error("[serve-sim] building libSimCameraInjector.dylib (one-time)…");
  execSync(`bash "${buildScript}"`, { stdio: "inherit" });
  const out = locateCameraDylib();
  if (!out) throw new Error("Build succeeded but dylib not found.");
  return out;
}

function locateCameraHelper(): string | null {
  const candidates = [
    join(__dirname, "..", "dist", "simcam", "serve-sim-camera-helper"),
    join(__dirname, "simcam", "serve-sim-camera-helper"),
  ];
  for (const p of candidates) if (existsSync(p)) return resolve(p);
  return null;
}

function buildCameraHelper(): string {
  const buildScript = join(__dirname, "..", "Sources", "SimCameraHelper", "build.sh");
  if (!existsSync(buildScript)) {
    throw new Error(
      "SimCameraHelper source not found — webcam support requires building " +
      "from a checkout that includes Sources/SimCameraHelper.",
    );
  }
  console.error("[serve-sim] building serve-sim-camera-helper (one-time)…");
  execSync(`bash "${buildScript}"`, { stdio: "inherit" });
  const out = locateCameraHelper();
  if (!out) throw new Error("Build succeeded but helper binary not found.");
  return out;
}

function shmNameForUdid(udid: string): string {
  // POSIX shm names on macOS have a 31-char limit. Hash the UDID short.
  const short = createHash("sha1").update(udid).digest("hex").slice(0, 8);
  return `/serve-sim-cam-${short}`;
}

function recordInjectedBundle(udid: string, bundleId: string, helperPid: number): void {
  const existing = readInjectedBundles(udid);
  const bundleIds = existing.includes(bundleId) ? existing : [...existing, bundleId];
  const next = { helperPid, bundleIds };
  if (!existsSync(SIMCAM_STATE_DIR)) mkdirSync(SIMCAM_STATE_DIR, { recursive: true });
  writeFileSync(helperBundlesFile(udid), JSON.stringify(next));
}

interface ResolvedSource { kind: CamSourceKind; arg?: string }

// Tell image/video apart from a path. We sniff the file's magic bytes
// rather than trusting the extension because:
//   1) the file may have arrived via the in-page drop zone, where it
//      lands at /tmp/<uuid> with no meaningful suffix; and
//   2) callers pass real-world paths like .heic / .mov / .gif that
//      shouldn't need a separate flag in the CLI surface.
const VIDEO_EXTS = new Set([
  "mp4", "m4v", "mov", "qt", "avi", "mkv", "webm", "mpg", "mpeg",
  "3gp", "3g2", "ts", "wmv",
]);
const IMAGE_EXTS = new Set([
  "png", "jpg", "jpeg", "gif", "heic", "heif", "webp", "bmp", "tif", "tiff",
]);

function detectMediaKind(filePath: string): "image" | "video" | null {
  const ext = filePath.toLowerCase().split(".").pop() ?? "";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (IMAGE_EXTS.has(ext)) return "image";

  // Magic-byte sniff — covers files renamed without an extension, plus
  // common containers we didn't enumerate above. Read a 16-byte header.
  let header: Buffer;
  try {
    const fd = openSync(filePath, "r");
    header = Buffer.alloc(16);
    readSync(fd, header, 0, header.length, 0);
    closeSync(fd);
  } catch {
    return null;
  }

  // ISO base media: bytes 4..8 are an "ftyp" box. Catches mp4/mov/m4v/3gp.
  if (header.length >= 8 && header.slice(4, 8).toString("ascii") === "ftyp") {
    return "video";
  }
  // RIFF (WebP / AVI). WEBP / AVI distinguishes via bytes 8..12.
  if (header.slice(0, 4).toString("ascii") === "RIFF" && header.length >= 12) {
    const tag = header.slice(8, 12).toString("ascii");
    if (tag === "AVI ") return "video";
    if (tag === "WEBP") return "image";
  }
  // Matroska / WebM EBML.
  if (header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3) {
    return "video";
  }
  // PNG.
  if (header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47) {
    return "image";
  }
  // JPEG.
  if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) return "image";
  // GIF.
  if (header.slice(0, 6).toString("ascii").startsWith("GIF8")) return "image";
  // BMP.
  if (header[0] === 0x42 && header[1] === 0x4d) return "image";
  return null;
}

function resolveSourceArg(opts: {
  file?: string;
  webcam?: string | true;
}): ResolvedSource {
  if (opts.file) {
    const abs = resolve(opts.file);
    const kind = detectMediaKind(abs);
    if (!kind) {
      throw new Error(`Could not detect image/video type for: ${abs}`);
    }
    return { kind, arg: abs };
  }
  if (opts.webcam) {
    return { kind: "webcam", arg: typeof opts.webcam === "string" ? opts.webcam : undefined };
  }
  return { kind: "placeholder" };
}

async function ensureHelperWithSource(opts: {
  udid: string;
  source: ResolvedSource;
  forceBuild: boolean;
}): Promise<{ helperPid: number | null; shmName: string; relaunched: boolean }> {
  const shmName = shmNameForUdid(opts.udid);
  const sockPath = helperSocketFile(opts.udid);
  if (isHelperAlive(opts.udid)) {
    // Hot-swap source via control socket — no relaunch needed.
    const reply = await sendHelperCommand(opts.udid, {
      action: "switch",
      source: opts.source.kind,
      arg: opts.source.arg,
    });
    if (!reply.ok) throw new Error(reply.error || "helper rejected switch");
    return {
      helperPid: Number(readFileSync(helperPidFile(opts.udid), "utf-8").trim()),
      shmName,
      relaunched: false,
    };
  }
  // Need to start a fresh helper. Pre-emptively reap any stale state.
  stopExistingHelper(opts.udid);
  const helper = (!opts.forceBuild && locateCameraHelper()) || buildCameraHelper();
  const pid = await spawnCameraHelper({
    udid: opts.udid,
    helperBin: helper,
    shmName,
    socketPath: sockPath,
    source: opts.source.kind,
    arg: opts.source.arg,
  });
  return { helperPid: pid, shmName, relaunched: true };
}

/**
 * The simulator a camera subcommand acts on: `-d`, or the booted one. The
 * camera helper is keyed by UDID alone, so with `--device-set` a UDID the set
 * does not list exits here, before any branch reaches another set's helper.
 */
function cameraTarget(deviceArg: string | undefined): string | null {
  const udid = deviceArg ? resolveDevice(deviceArg) : findBootedDevice();
  if (udid && resolveDeviceSet() && !isInDeviceSet(udid)) {
    console.error(`${udid} is not in the selected device set.`);
    process.exit(1);
  }
  return udid;
}

/**
 * `serve-sim camera <bundle-id> [-d udid] [source-options] [--build]`
 *
 * Launches a simulator app with SimCameraInjector loaded via
 * DYLD_INSERT_LIBRARIES. The host-side helper streams BGRA frames into a
 * POSIX shared-memory region the dylib mmaps; this function picks the source
 * (placeholder / webcam / image), spawns or reuses the helper, and then
 * launches the app. If the helper is already running, source changes are
 * hot-swapped through its control socket without relaunching the app.
 */
async function camera(args: string[]) {
  let deviceArg: string | undefined;
  let filePath: string | undefined;
  let webcam: string | true | undefined;
  let stopWebcam = false;
  let listWebcams = false;
  let forceBuild = false;
  let quiet = false;
  let mirror: "auto" | "on" | "off" = "auto";
  const filtered: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--device" || a === "-d") { deviceArg = args[++i]; continue; }
    if (a === "--file" || a === "-f" || a === "--image" || a === "-i" || a === "--video") {
      // --image / --video are kept as silent aliases so existing scripts
      // and the in-page client can land on `--file` without a flag day.
      filePath = args[++i];
      continue;
    }
    if (a === "--webcam") {
      const next = args[i + 1];
      if (next && !next.startsWith("-")) { webcam = next; i++; }
      else { webcam = true; }
      continue;
    }
    if (a === "--list-webcams") { listWebcams = true; continue; }
    if (a === "--stop-webcam") { stopWebcam = true; continue; }
    if (a === "--build") { forceBuild = true; continue; }
    if (a === "--quiet" || a === "-q") { quiet = true; continue; }
    if (a === "--mirror") {
      const next = args[i + 1];
      if (next === "on" || next === "off" || next === "auto") {
        mirror = next; i++;
      } else {
        mirror = "on";
      }
      continue;
    }
    if (a === "--no-mirror") { mirror = "off"; continue; }
    if (a === "--help" || a === "-h") {
      console.log(`Usage: serve-sim camera <bundle-id> [-d udid] [source-options] [--build]
       serve-sim camera switch <placeholder|webcam|file> [arg] [-d udid]
       serve-sim camera mirror <auto|on|off> [-d udid]
       serve-sim camera --list-webcams
       serve-sim camera --stop-webcam [-d udid]

Launches the simulator app with a synthetic camera feed injected. The
host helper streams BGRA frames (default: an animated placeholder) into
shared memory; the dylib swizzles AVFoundation so the app reads them.

If the helper is already running for the device, source flags hot-swap
the feed without relaunching the app.

Source options (pick one; default is placeholder):
  -f, --file <path>          Image or video file (kind auto-detected)
      --webcam [name]        Live host webcam (default: built-in front camera)

Other:
  -d, --device <udid|name>   Target a specific simulator (default: booted)
      --mirror [on|off|auto] Override preview mirroring (default: auto =
                             front mirrored, back not). Data-output buffers
                             are never auto-mirrored, matching AVF defaults.
      --no-mirror            Shortcut for --mirror off
      --build                Rebuild dylib + helper from source
      --list-webcams         List host camera devices (with --webcam values)
      --stop-webcam          Stop the running camera helper for the device
  -q, --quiet                JSON-only output

Examples:
  serve-sim camera com.acme.MyApp                            # placeholder feed
  serve-sim camera com.acme.MyApp --webcam                   # default webcam
  serve-sim camera com.acme.MyApp --webcam "MacBook Pro Camera"
  serve-sim camera com.acme.MyApp --file ~/Pictures/face.png # static image
  serve-sim camera com.acme.MyApp --file ~/Movies/loop.mp4   # looping video
  serve-sim camera switch webcam                             # hot-swap to webcam
  serve-sim camera switch placeholder                        # back to placeholder
  serve-sim camera switch ~/Movies/loop.mp4                  # hot-swap to file
  serve-sim camera --list-webcams
  serve-sim camera --stop-webcam`);
      return;
    }
    filtered.push(a!);
  }

  if (listWebcams) {
    const helper = locateCameraHelper() ?? buildCameraHelper();
    execSync(`"${helper}" --list`, { stdio: "inherit" });
    return;
  }

  if (stopWebcam) {
    const udid = cameraTarget(deviceArg);
    if (!udid) { console.error("No booted simulator."); process.exit(1); }
    const injectedBundles = readInjectedBundles(udid);
    const terminated: string[] = [];
    for (const b of injectedBundles) {
      try {
        execFileSync("xcrun", simctlArguments(["terminate", udid, b]), { stdio: "ignore" });
        terminated.push(b);
      } catch {}
    }
    stopExistingHelper(udid);
    if (quiet) console.log(JSON.stringify({ udid, stopped: true, terminated }));
    else {
      console.log(`Stopped camera helper for ${udid}`);
      if (terminated.length > 0) console.log(`Terminated injected apps: ${terminated.join(", ")}`);
    }
    return;
  }

  // `serve-sim camera mirror <auto|on|off> [-d udid]`
  // Hot-swap the preview-layer mirror mode without touching the app.
  if (filtered[0] === "mirror") {
    const udid = cameraTarget(deviceArg);
    if (!udid) { console.error("No booted simulator."); process.exit(1); }
    const mode = filtered[1];
    if (mode !== "auto" && mode !== "on" && mode !== "off") {
      console.error("Usage: serve-sim camera mirror <auto|on|off> [-d udid]");
      process.exit(1);
    }
    if (!isHelperAlive(udid)) {
      console.error("camera helper not running for this device — run `serve-sim camera <bundle-id>` first.");
      process.exit(1);
    }
    try {
      const reply = await sendHelperCommand(udid, { action: "setMirror", mode });
      if (!reply.ok) {
        console.error(`mirror failed: ${reply.error ?? "?"}`);
        process.exit(1);
      }
      if (quiet) console.log(JSON.stringify({ udid, mirror: mode, ok: true }));
      else console.log(`📷 Mirror → ${mode} on ${udid}`);
    } catch (e: any) {
      console.error(`mirror failed: ${e?.message ?? e}`);
      process.exit(1);
    }
    return;
  }

  // `serve-sim camera switch <source> [arg] [-d udid]`
  // Hot-swap the helper's source without touching the simulator app.
  if (filtered[0] === "switch") {
    const udid = cameraTarget(deviceArg);
    if (!udid) { console.error("No booted simulator."); process.exit(1); }
    let wanted = filtered[1];
    let arg: string | undefined = filtered[2];
    // `camera switch /path/to/clip.mov` — sniff the file and pick the kind.
    if (wanted && wanted !== "placeholder" && wanted !== "webcam"
        && wanted !== "image" && wanted !== "video"
        && wanted !== "file") {
      const candidate = resolve(wanted);
      if (existsSync(candidate)) { arg = candidate; wanted = "file"; }
    }
    if (wanted === "file") {
      if (!arg) {
        console.error("camera switch file <path>");
        process.exit(1);
      }
      arg = resolve(arg);
      const detected = detectMediaKind(arg);
      if (!detected) {
        console.error(`Could not detect image/video type for: ${arg}`);
        process.exit(1);
      }
      wanted = detected;
    }
    if (!wanted || (wanted !== "placeholder" && wanted !== "webcam" && wanted !== "image" && wanted !== "video")) {
      console.error("Usage: serve-sim camera switch <placeholder|webcam|file> [arg] [-d udid]");
      process.exit(1);
    }
    if ((wanted === "image" || wanted === "video") && arg) arg = resolve(arg);
    if (!isHelperAlive(udid)) {
      console.error("camera helper not running for this device — run `serve-sim camera <bundle-id>` first.");
      process.exit(1);
    }
    try {
      const reply = await sendHelperCommand(udid, { action: "switch", source: wanted, arg });
      if (!reply.ok) {
        console.error(`switch failed: ${reply.error ?? "?"}`);
        process.exit(1);
      }
      if (quiet) console.log(JSON.stringify({ udid, ...reply }));
      else console.log(`📷 Switched ${udid} → ${reply.source}${reply.arg ? ` (${reply.arg})` : ""}`);
    } catch (e: any) {
      console.error(`switch failed: ${e?.message ?? e}`);
      process.exit(1);
    }
    return;
  }

  // `serve-sim camera status [-d udid]` — JSON probe for scripts and humans.
  // The preview UI reads the same shared implementation through middleware.
  if (filtered[0] === "status") {
    const udid = cameraTarget(deviceArg);
    if (!udid) {
      console.log(JSON.stringify({ alive: false, error: "no booted simulator" }));
      return;
    }
    console.log(JSON.stringify(await readCameraStatus(udid)));
    return;
  }

  const bundleId = filtered[0];
  if (!bundleId) {
    console.error("Usage: serve-sim camera <bundle-id> [--image <path>] [-d udid]");
    process.exit(1);
  }

  const udid = cameraTarget(deviceArg);
  if (!udid) {
    console.error("No booted simulator. Boot one or pass -d <udid|name>.");
    process.exit(1);
  }

  let dylib = forceBuild ? null : locateCameraDylib();
  if (!dylib) {
    try { dylib = buildCameraDylib(); }
    catch (e: any) {
      console.error(`Failed to obtain camera dylib: ${e?.message ?? e}`);
      process.exit(1);
    }
  }

  if (filePath && webcam) {
    console.error("Pick one source: --file or --webcam, not both.");
    process.exit(1);
  }

  if (filePath) {
    filePath = resolve(filePath);
    if (!existsSync(filePath)) {
      console.error(`File not found: ${filePath}`);
      process.exit(1);
    }
  }

  // Default source is the animated placeholder. The helper always runs so
  // the dylib reads from a single shm wire format regardless of source.
  let source: ResolvedSource;
  try {
    source = resolveSourceArg({ file: filePath, webcam });
  } catch (e: any) {
    console.error(e?.message ?? String(e));
    process.exit(1);
  }
  const helperRes = await ensureHelperWithSource({ udid, source, forceBuild });
  const shmName = helperRes.shmName;
  const helperPid = helperRes.helperPid;

  // Mirror lives in the shm header so it can hot-swap. Push every time —
  // the dylib watches the byte each frame and re-applies the layer
  // transform when it differs from the last seen value.
  if (mirror !== "auto" || !helperRes.relaunched) {
    try {
      await sendHelperCommand(udid, { action: "setMirror", mode: mirror });
    } catch {} // non-fatal; dylib falls back to env or default
  }

  // Always (re)launch the named bundle with the dylib. The helper feeds a
  // single shm region keyed by udid, so multiple apps on the same simulator
  // can attach to the same camera stream — but each one has to be launched
  // with DYLD_INSERT_LIBRARIES, which means a terminate+relaunch every time
  // we want to bring a new app into the set. Source-only hot-swaps go
  // through `camera switch`, not this path.
  try {
    execFileSync("xcrun", simctlArguments(["privacy", udid, "grant", "camera", bundleId]), {
      stdio: "ignore",
    });
  } catch {}
  try {
    execFileSync("xcrun", simctlArguments(["terminate", udid, bundleId]), { stdio: "ignore" });
  } catch {}

  const env = cameraLaunchEnv(process.env, dylib, shmName, mirror);

  let stdoutBuf = "";
  try {
    stdoutBuf = execFileSync("xcrun", simctlArguments(["launch", udid, bundleId]), {
      env,
      encoding: "utf-8",
    });
  } catch (e: any) {
    console.error(`simctl launch failed: ${e?.stderr ?? e?.message ?? e}`);
    process.exit(1);
  }

  const pidMatch = stdoutBuf.trim().match(/:\s*(\d+)\s*$/);
  const pid = pidMatch ? Number(pidMatch[1]) : null;

  if (helperPid) recordInjectedBundle(udid, bundleId, helperPid);

  const result = {
    udid,
    bundleId,
    pid,
    dylib,
    source: source.kind,
    arg: source.arg ?? null,
    shm: shmName,
    helperPid,
    mirror,
    hotSwapped: false,
    helperRelaunched: helperRes.relaunched,
  };
  if (quiet) {
    console.log(JSON.stringify(result));
  } else {
    const verb = helperRes.relaunched ? "Injected" : "Attached";
    console.log(`📷 ${verb} camera into ${bundleId} (pid ${pid ?? "?"}) on ${udid}`);
    console.log(`   source: ${source.kind}${source.arg ? ` (${source.arg})` : ""}`);
    if (helperPid) console.log(`   helper pid: ${helperPid}  (shm ${shmName})`);
    console.log(`   dylib: ${dylib}`);
  }
}

// ─── Serve preview ───

/** Resolve which simulators to stream, without spawning anything. */
function resolveTargetDevices(devices: string[]): string[] {
  if (devices.length > 0) return devices.map(resolveDevice);
  const existing = readAllStates().filter(inThisDeviceSet);
  if (existing.length > 0) return [existing[0]!.device];
  const booted = findBootedDevice();
  if (booted) return [booted];
  const fallback = pickDefaultDevice();
  if (!fallback) {
    console.error("No device specified and no available iOS simulator found.");
    process.exit(1);
  }
  return [fallback.udid];
}

async function serve(
  servePort: number,
  devices: string[],
  portExplicit: boolean,
  host: string,
  codec: string | undefined,
  initialState: PreviewInitialState | undefined,
  theme: SimulatorTheme | undefined,
  exitOnSimulatorShutdown = false,
  allowExec = false,
  onListening?: (port: number) => Promise<void>,
  requireTokenOnLoopback = false,
) {
  // Boot the target simulators; the preview server streams them in-process
  // (no spawned helper). Sessions are created lazily on the first stream request.
  const targetDevices = resolveTargetDevices(devices);
  if (devices.length === 0 && !readAllStates().some(inThisDeviceSet)) {
    console.log("Starting simulator stream...");
  }
  for (const udid of targetDevices) await ensureBooted(udid);
  if (theme) {
    for (const udid of targetDevices) await setUiOption(udid, "appearance", theme);
  }
  const targetDevice = targetDevices[0];

  const { simMiddleware } = await import("./middleware");
  // Standalone serve-sim owns its HTTP server and wires WebSocket upgrades, so
  // it can route helper/DevTools sockets through the single preview port.
  // The exec token reaches `serve-sim exec` only through an owner-only file,
  // never through HTTP.
  const execToken = randomBytes(32).toString("base64url");
  const middleware = simMiddleware({
    basePath: "/",
    device: targetDevice,
    codec,
    initialState,
    proxyHelpers: true,
    allowExec,
    execToken,
    requireTokenOnLoopback,
    // Host RPCs re-run this CLI; never let the middleware guess from argv.
    serveSimBin: selfServeSimBin(),
  });

  // Try requested port; if busy and the user didn't pin it, scan forward.
  const maxScan = portExplicit ? 1 : 50;
  let boundPort = servePort;
  let lastErr: unknown;
  let bound = false;
  for (let i = 0; i < maxScan; i++) {
    const p = servePort + i;
    try {
      await bindPreviewServer(p, middleware, host);
      boundPort = p;
      bound = true;
      break;
    } catch (err: any) {
      lastErr = err;
      if (err?.code !== "EADDRINUSE") break;
    }
  }
  if (!bound) {
    if ((lastErr as any)?.code === "EADDRINUSE") {
      if (portExplicit) {
        console.error(`Port ${servePort} is already in use. Pass a different --port or stop the other process.`);
      } else {
        console.error(`No available port found in range ${servePort}-${servePort + maxScan - 1}.`);
      }
    } else {
      console.error(`Failed to start preview server: ${(lastErr as any)?.message ?? lastErr}`);
    }
    process.exit(1);
  }

  // Record in-process state so the preview/grid enumerate these devices and the
  // CLI input subcommands can reach the same-origin /helper ws.
  const authTokenSha256 = authTokenFingerprint(resolveAuthToken(undefined));
  for (const udid of targetDevices) {
    writeState({
      ...inProcessServeSimState(udid, boundPort, "/", host),
      ...(authTokenSha256 ? { authTokenSha256 } : {}),
      ...(allowExec ? { allowExec: true } : {}),
    });
  }
  // `--buffer`: open each device's session now (they're otherwise created by
  // the first viewer or command), so the buffer covers the time before that.
  if (parseRollingBufferEnv(process.env, () => {})) {
    const { getDeviceSession } = await import("./device-session");
    for (const udid of targetDevices) {
      try { getDeviceSession(udid); } catch {}
    }
  }
  // Drop any token a previous (killed) server left for this port.
  removeExecTokenFile(boundPort);
  const execTokenFile = allowExec ? writeExecTokenFile(boundPort, execToken) : undefined;
  const clearAll = () => {
    for (const udid of targetDevices) {
      try { clearState(udid); } catch {}
    }
    if (execTokenFile) removeExecTokenFile(boundPort);
  };
  process.on("exit", clearAll);

  const exposedToLan = host !== "127.0.0.1" && host !== "localhost" && host !== "::1";
  const networkIP = getLocalNetworkIP();
  console.log("");
  // `--tunnel` prints its own Local/Public/Viewer block once the tunnel is up.
  if (!onListening) console.log(`  - Local:   http://localhost:${boundPort}`);
  if (exposedToLan && networkIP) {
    console.log(`  - Network: http://${networkIP}:${boundPort}`);
  } else if (onListening) {
    // Loopback only: reachable through the tunnel, not the LAN.
  } else if (networkIP) {
    console.log(`  - Network: \x1b[2muse --host 0.0.0.0 to expose on http://${networkIP}:${boundPort}\x1b[0m`);
  } else {
    console.log("  - Network: \x1b[2muse --host 0.0.0.0 to expose on the LAN\x1b[0m");
  }
  if (onListening) {
    console.log("  - Remote:  every tunneled request requires the auth token");
  } else if (resolveAuthToken(undefined)) {
    console.log("  - Remote:  non-loopback requests require the auth token");
    // The token rides in the fragment, which browsers never send: it stays
    // out of request lines and server/proxy logs.
    const linkHost = shareHost({ host, exposedToLan, networkIP });
    console.log(`  - Share:   http://${linkHost}:${boundPort}/#token=<token> \x1b[2m(never ?token=)\x1b[0m`);
  } else if (exposedToLan) {
    console.log("  - Remote:  \x1b[33mrefused (no --auth-token); only this machine can connect\x1b[0m");
  }
  if (execTokenFile) {
    console.log(`  - Exec:    \x1b[33menabled (--allow-exec)\x1b[0m; \`serve-sim exec\` token in ${execTokenFile}`);
  }
  console.log("");

  // Exit cleanly on Ctrl+C
  process.on("SIGINT", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));
  if (onListening) await onListening(boundPort);

  // Detached / --no-preview helpers should not sit forever as PPID-1 orphans
  // after `simctl shutdown`. The interactive preview omits this flag so the
  // grid can boot another device without tearing down the HTTP server.
  if (exitOnSimulatorShutdown) {
    startSimulatorShutdownWatch(targetDevices, {
      checkBooted: queryBootedUdids,
      onExit: () => {
        const label = targetDevices.join(", ");
        console.error(
          `[serve-sim] Target simulator ${label} is no longer booted — exiting.`,
        );
        process.exit(0);
      },
    });
  }

  await new Promise(() => {});
}

function bindPreviewServer(port: number, middleware: ReturnType<typeof import("./middleware").simMiddleware>, host: string) {
  return servePreview({ port, middleware, host });
}

// ─── Main ───

const program = new Command();

program
  .name("serve-sim")
  .description("Stream iOS Simulator to the browser")
  .version(resolveVersion(), "-v, --version", "Output the serve-sim version")
  .helpOption("-h, --help", "Show this help")
  // The default command: start the preview server (or stream / list / kill).
  .argument("[devices...]", "Simulator(s) to target (udid or name; default: booted)")
  .option("-p, --port <port>", "Starting port (preview default: 3200; helper default: 3100)", (v) => parseInt(v, 10))
  .option(
    "--host <addr>",
    "Interface to bind the preview server to. Use 0.0.0.0 to expose on the " +
      "LAN. Non-loopback clients need --auth-token; the host shell route is " +
      "loopback-only and off unless --allow-exec.",
    "127.0.0.1",
  )
  .option(
    "--auth-token <token>",
    `Token required for any non-loopback or proxied request (LAN, tunnels). Also read from ${AUTH_TOKEN_ENV}.`,
  )
  .option(
    "--allow-exec",
    "Enable the host shell (/exec, {command} frames on /exec-ws, `serve-sim exec`) " +
      "and .ipa installs from the preview. Off by default; other preview tools " +
      "don't need it. `serve-sim exec` reads its token from an owner-only file. " +
      "--detach/--no-preview won't reuse a running server whose --allow-exec differs.",
  )
  .option(
    "--tunnel",
    "Expose the preview through a free Cloudflare quick tunnel (needs `cloudflared`) and print a " +
      "copy-paste `serve-sim connect` recipe. Generates an auth token unless --auth-token is set. " +
      "Stays bound to 127.0.0.1. See docs/remote.md.",
  )
  .option(
    "--public-origin <url>",
    "With --tunnel: you already run a tunnel/proxy (cloudflared, ngrok, Tailscale) to this port; " +
      "skip starting cloudflared and print URLs for this origin.",
  )
  .option("--detach", "Spawn helper and exit (daemon mode)")
  .option(
    "--exit-on-simulator-shutdown",
    "Exit this process when its target simulator is no longer booted (used by --detach helpers)",
  )
  .option("-q, --quiet", "Suppress human-readable output, JSON only")
  .option("--no-preview", "Skip the web preview server; stream in foreground only")
  .option(
    "--panes <panes>",
    "Initially open preview panes: devices, tools, devtools, or none",
    (value) => {
      try {
        return parsePreviewPanes(value);
      } catch (error) {
        throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
      }
    },
  )
  .option("--fit", "Initially size the simulator to fit the preview viewport")
  .option(
    "--theme <theme>",
    "Set simulator appearance before opening the preview: light or dark",
    (value) => {
      try {
        return parseSimulatorTheme(value);
      } catch (error) {
        throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
      }
    },
  )
  .option(
    "--codec <codec>",
    "Stream codec for the preview UI: 'auto' (H.264 when the browser can decode " +
      "it) or 'mjpeg' (force software JPEG — e.g. on VMs without H.264 encode).",
    (value) => {
      const v = value.toLowerCase();
      const allowed = ["auto", "h264", "mjpeg"];
      if (!allowed.includes(v)) {
        throw new InvalidArgumentError(`Unsupported codec '${value}'. Supported: ${allowed.join(", ")}.`);
      }
      return v;
    },
  )
  .option(
    "--max-bitrate <Mbps>",
    "Cap the H.264 stream bitrate in Mbps (default scales with screen size, " +
      `6-30 Mbps; ${TUNNEL_DEFAULT_MAX_BITRATE_MBPS} Mbps with --tunnel/--public-origin). Also read from ${MAX_BITRATE_ENV}.`,
    (value) => {
      try {
        return parseMaxBitrateMbps(value);
      } catch (error) {
        throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
      }
    },
  )
  .option(
    "--buffer [seconds]",
    "Keep a rolling buffer of the last N seconds (default 20, max 60) of small frames for every " +
      `device (off by default; see \`serve-sim buffer\`). Also read from ${ROLLING_BUFFER_ENV}. ` +
      "Put a device after the value, not right after the flag: --buffer=20 <device>.",
  )
  .option(
    "--device-set <path>",
    "Use this CoreSimulator device set instead of Xcode's default (simctl --set). " +
      "Applies to subcommands too. Also read from SERVE_SIM_DEVICE_SET.",
  )
  .option("-l, --list [device]", "List running streams")
  .option("-k, --kill [device]", "Kill running stream(s)")
  .addHelpText(
    "after",
    `
Examples:
  serve-sim                              Open simulator preview at localhost:3200
  serve-sim -p 8080                      Preview on a custom port
  serve-sim --codec mjpeg                Force MJPEG (e.g. on VMs without H.264 encode)
  serve-sim --max-bitrate 8              Cap the H.264 stream at 8 Mbps
  serve-sim --panes devices,tools --fit  Open panes and fit the simulator to the viewport
  serve-sim --theme dark                 Start the simulator in Dark Mode
  serve-sim --device-set <path> <udid>   Preview a simulator of another device set
  serve-sim --buffer 30                  Keep the last 30 s of small frames (serve-sim buffer list)
  serve-sim --no-preview                 Auto-detect booted sim, stream in foreground
  serve-sim --no-preview "iPhone 16 Pro" Stream a specific device (no preview)
  serve-sim --allow-exec                 Enable \`serve-sim exec\` and .ipa drag-to-install
  serve-sim --tunnel                     Share over a cloudflared quick tunnel; prints token + connect recipe
  serve-sim --tunnel --public-origin https://sim.example.com   Reuse a tunnel you already run

Remote (another Mac, Linux, a cloud agent; see docs/remote.md):
  export SERVE_SIM_AUTH_TOKEN=<token>
  serve-sim connect https://<tunnel>     Route input commands there (token is never saved)
  serve-sim tap 0.5 0.5 && serve-sim screenshot shot.png && serve-sim open https://example.com
  serve-sim disconnect                   Back to the local simulator
  serve-sim --detach                     Start streaming in background (daemon)
  serve-sim --list                       Show all running streams
  serve-sim --kill                       Stop all streams`,
  )
  .action(async (devices: string[], opts) => {
    // Hand the token to the middleware (and to a --detach child) through the
    // environment so it never appears in `ps` output of the spawned server.
    if (typeof opts.authToken === "string" && opts.authToken.trim() !== "") {
      process.env[AUTH_TOKEN_ENV] = opts.authToken.trim();
    }
    const tunneled = !!opts.tunnel || opts.publicOrigin !== undefined;
    const bitrate = resolveMaxBitrate({ flagMbps: opts.maxBitrate, tunnel: tunneled });
    if (bitrate.source !== "env") applyMaxBitrateOption(bitrate.mbps);
    if (opts.buffer !== undefined) {
      // Same route as --max-bitrate: the env reaches in-process sessions and a --detach child.
      const value = opts.buffer === true ? "on" : String(opts.buffer);
      if (!parseRollingBufferEnv({ [ROLLING_BUFFER_ENV]: value }, (message) => console.error(message))) {
        console.error("--buffer expects a whole number of seconds from 1 to 60, e.g. --buffer 20");
        process.exit(1);
      }
      process.env[ROLLING_BUFFER_ENV] = value;
    }
    if (opts.list !== undefined) {
      listStreams(typeof opts.list === "string" ? opts.list : undefined);
      return;
    }
    if (opts.kill !== undefined) {
      killStreams(typeof opts.kill === "string" ? opts.kill : undefined);
      return;
    }
    const startPort: number | undefined = opts.port;
    let onListening: ((port: number) => Promise<void>) | undefined;
    if (tunneled) {
      if (opts.detach || opts.preview === false) {
        console.error("--tunnel runs the preview in the foreground; drop --detach / --no-preview.");
        process.exit(1);
      }
      if (opts.host !== "127.0.0.1" && opts.host !== "localhost" && opts.host !== "::1") {
        console.error(`warning: --tunnel binds 127.0.0.1; ignoring --host ${opts.host}.`);
      }
      opts.host = "127.0.0.1";
      if (opts.allowExec) {
        console.error("warning: --allow-exec on a tunneled server. The host shell stays loopback-only, but .ipa installs are enabled.");
      }
      let plan;
      try {
        plan = planTunnel({ publicOrigin: opts.publicOrigin, env: process.env, tokenEnv: AUTH_TOKEN_ENV });
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
      }
      const startTunnel = tunnelOnListening(plan, {
        host: opts.host,
        tunnelBitrateMbps: bitrate.source === "tunnel" ? bitrate.mbps : undefined,
        log: (text) => console.log(text),
        onExit: (handler) => process.on("exit", handler),
        onTunnelLost: (message) => {
          console.error(`[serve-sim] ${message}`);
          process.exit(1);
        },
      });
      onListening = async (port) => {
        try {
          await startTunnel(port);
        } catch (error) {
          console.error(`[serve-sim] ${error instanceof Error ? error.message : String(error)}`);
          process.exit(1);
        }
      };
    }
    if (opts.detach) {
      const states = await detach(devices, startPort ?? 3100, !!opts.allowExec);
      printStatesJSON(states);
    } else if (opts.preview === false) {
      await follow(devices, startPort ?? 3100, !!opts.quiet, !!opts.allowExec);
    } else {
      const initialState: PreviewInitialState | undefined =
        opts.panes !== undefined || opts.fit ? {
          ...(opts.panes !== undefined ? { panes: opts.panes } : {}),
          ...(opts.fit ? { fit: true } : {}),
        } : undefined;
      await serve(
        startPort ?? 3200,
        devices,
        startPort !== undefined,
        opts.host,
        opts.codec,
        initialState,
        opts.theme,
        !!opts.exitOnSimulatorShutdown,
        !!opts.allowExec,
        onListening,
        tunneled,
      );
    }
  });

const deviceOpt = ["-d, --device <udid>", "Target a specific simulator (udid or name)"] as const;
const rawOpt = [
  "--raw",
  "Send coords in the device's native portrait frame (skip landscape remapping)",
] as const;

program
  .command("gesture")
  .description("Send a touch gesture — one event, or an array of steps replayed on one socket (drag/swipe/scroll)")
  .argument(
    "<json>",
    'Touch JSON: \'{"type":"begin","x":0.5,"y":0.5}\' or a sequence \'[{"type":"begin","x":0.5,"y":0.8},{"type":"move","x":0.5,"y":0.4},{"type":"end","x":0.5,"y":0.4}]\' (per-step optional "delayMs", default 16)',
  )
  .option(...deviceOpt)
  .option(...rawOpt)
  .action((json: string, opts) => gesture(json, opts.device, opts.raw));

program
  .command("tap")
  .description("Tap at normalized 0..1 coords, or an element ref (@e2) from `ax --refs`")
  .argument("<x>", "X coord, normalized 0..1 — or an element ref like @e2")
  .argument("[y]", "Y coord, normalized 0..1 (omit for a ref)")
  .option(...deviceOpt)
  .option(...rawOpt)
  .option("--settle", "Wait for the screen to settle; with a ref, print the diff")
  .option("--timeout <ms>", "Settle timeout in ms (default 3000)")
  .action((x: string, y: string | undefined, opts) => tapCmd(x, y, opts));

program
  .command("settle")
  .description("Wait until the screen settles; print the diff vs the last `ax --refs` snapshot as JSON")
  .option(...deviceOpt)
  .option("--timeout <ms>", "Give up after this many ms (default 3000)")
  .action((opts) => settleCmd(opts.device, opts.timeout));

const recordCommand = program
  .command("record")
  .description("Record the simulator screen to an MP4 (native resolution, 60 fps H.264); Ctrl+C stops")
  .option(...deviceOpt)
  .option("-o, --output <file>", "Output file (default: ./serve-sim-recording-<timestamp>.mp4)")
  .option("-t, --duration <time>", "Stop automatically after this long, e.g. 10s, 1.5m, 500ms")
  .option("--codec <codec>", "h264 (default) or hevc")
  .option("--fps <fps>", "Constant output frame rate (default 60)")
  .option("--bitrate <bps>", "Average bitrate in bits/s (default scales with resolution)")
  .option("--no-index", "Skip the <name>.index.jsonl sidecar (per-frame changed flags + input events)")
  .action((opts) => record(opts.device, opts));

// Offline inspection of a finished recording. Passthrough like `camera`: the
// verb parses its own arguments from argv, since commander hands `record`
// the -o/-t meant for the verb before dispatching (see recordInspectArgv).
const RECORD_INSPECT_DESCRIPTIONS: Record<(typeof RECORD_INSPECT_VERBS)[number], string> = {
  frame: "Write the frame nearest a time as a PNG: frame <mp4> -t <seconds> [-o out.png]",
  diff: "Highlight what changed between two times: diff <mp4> --from <s> --to <s> [-o out.png]",
  changes: "List changed frames and nearby input from the sidecar: changes <mp4> [--from <s>] [--to <s>]",
};
for (const verb of RECORD_INSPECT_VERBS) {
  recordCommand
    .command(verb)
    .description(RECORD_INSPECT_DESCRIPTIONS[verb])
    .allowUnknownOption(true)
    .helpOption(false)
    .argument("[args...]")
    .action(async () => {
      const { readVideoFrame, readVideoInfo } = await import("./native");
      process.exitCode = await recordInspect(verb, recordInspectArgv(process.argv, verb), {
        videoInfo: readVideoInfo,
        videoFrame: readVideoFrame,
        log: (line) => console.log(line),
        error: (line) => console.error(line),
        writeStdout: (bytes) => process.stdout.write(bytes),
        stdoutIsTTY: process.stdout.isTTY === true,
      });
    });
}

program
  .command("button")
  .description("Send a hardware button press")
  .argument("[name]", "Button name", "home")
  .option(...deviceOpt)
  .action((name: string, opts) => button(name, opts.device));

program
  .command("type")
  .description("Type text (US keyboard only)")
  .argument("[text...]", "Text to type")
  .option(...deviceOpt)
  .option("--stdin", "Read text from stdin")
  .option("--file <path>", "Read text from a file")
  .action((text: string[], opts) =>
    typeText(text, { device: opts.device, stdin: opts.stdin, file: opts.file }),
  );

program
  .command("paste")
  .description("Paste any Unicode text via the simulator pasteboard (verified), then Cmd+V")
  .argument("[text...]", "Text to paste")
  .option(...deviceOpt)
  .option("--stdin", "Read text from stdin")
  .option("--file <path>", "Read text from a file")
  .option("--no-insert", "Only stage the pasteboard; don't press Cmd+V")
  .action((text: string[], opts) =>
    pasteText(text, { device: opts.device, stdin: opts.stdin, file: opts.file, insert: opts.insert }),
  );

program
  .command("rotate")
  .description(
    "Set device orientation " +
      "(portrait|portrait_upside_down|landscape_left|landscape_right)",
  )
  .argument("<orientation>")
  .option(...deviceOpt)
  .action((orientation: string, opts) => rotate(orientation, opts.device));

program
  .command("repair-input")
  .description("Repair Device Hub input; restarts SpringBoard and closes running apps")
  .option(...deviceOpt)
  .action(async (opts) => {
    const udid = opts.device ? resolveDevice(opts.device) : findBootedDevice();
    if (!udid) throw new Error("No booted simulator found.");
    const { repairDeviceHubInput } = await import("./device-hub-input");
    let repaired: boolean;
    try {
      repaired = await repairDeviceHubInput(udid);
    } catch (err) {
      console.error(`serve-sim: ${(err instanceof Error ? err.message : String(err)).trim()}`);
      process.exit(1);
    }
    console.log(repaired ? "Input repaired. Restart serve-sim to reconnect its guest services, then reopen your app." : "Input is not shadowed by Device Hub; no restart needed.");
  });

program
  .command("fold")
  .description("Set the iPhone Duo hinge angle in degrees (0 closed, 180 fully open)")
  .argument("<deg>", "Hinge angle from 0 to 180", (raw: string) => {
    const degrees = Number(raw);
    if (!raw.trim() || !Number.isFinite(degrees) || degrees < 0 || degrees > 180) {
      throw new InvalidArgumentError("Hinge angle must be between 0 and 180 degrees.");
    }
    return degrees;
  })
  .option(...deviceOpt)
  .action((degrees: number, opts) => fold(degrees, opts.device));

program
  .command("ca-debug")
  .description(
    "Toggle a CoreAnimation debug render flag " +
      "(blended|copies|misaligned|offscreen|slow-animations)",
  )
  .argument("<option>")
  .argument("<state>", "on|off")
  .option(...deviceOpt)
  .action((option: string, state: string, opts) => caDebug(option, state, opts.device));

program
  .command("memory-warning")
  .description("Simulate a memory warning on the device")
  .option(...deviceOpt)
  .action((opts) => memoryWarning(opts.device));

program
  .command("exec")
  .description(
    "Run a shell command through a local server started with --allow-exec. " +
      'One argument is a shell command line (`exec "xcrun simctl list | head"`); ' +
      "several are quoted as one argv (`exec ls \"my dir\"`).",
  )
  .argument("<command...>", "Shell command line, or argv words to quote")
  .option(...deviceOpt)
  .action((command: string[], opts) => execCommand(execCommandLine(command), opts.device));

program
  .command("state")
  .description("Print device state as JSON (lock state, frontmost app)")
  .option(...deviceOpt)
  .action((opts) => deviceState(opts.device));

program
  .command("event-log")
  .description("Show recent simulator events")
  .option(...deviceOpt)
  .option("-j, --json", "Print JSON")
  .option("-n, --limit <count>", "Maximum number of events")
  .action((opts) => eventLog(opts.device, { json: opts.json, limit: opts.limit }));

program
  .command("ax")
  .description("Dump the current accessibility tree as JSON (--refs: compact nodes with @eN refs for tap)")
  .option(...deviceOpt)
  .option("--refs", "Compact agent snapshot with element refs, in device points")
  .option("--all", "With --refs, include offscreen elements")
  .option("--text", "With --refs, print one line per element instead of JSON")
  .action((opts) => {
    if ((opts.all || opts.text) && !opts.refs) {
      console.error("serve-sim: --all and --text need --refs");
      process.exit(1);
    }
    return opts.refs ? axRefs(opts.device, { all: opts.all, text: opts.text }) : axDump(opts.device);
  });

const bufferCommand = program
  .command("buffer")
  .description("Opt-in rolling buffer of recent small frames: what just happened? (off until `buffer start`)");
const BUFFER_DESCRIPTIONS: Record<BufferVerb, string> = {
  status: "Show whether the buffer is on, its options and memory use (JSON)",
  start: "Start buffering the last N seconds of downscaled JPEG frames",
  stop: "Stop the buffer and free its frames",
  list: "List changed frames and input events in the buffer, relative to now",
  frame: "Write one buffered JPEG (latest, --id, or --ago); stdout when piped",
  dump: "Write every buffered frame plus buffer.json to a directory (a new temp dir by default)",
};
for (const verb of BUFFER_VERBS) {
  const sub = bufferCommand
    .command(verb, verb === "status" ? { isDefault: true } : {})
    .description(BUFFER_DESCRIPTIONS[verb])
    .option(...deviceOpt)
    .option("--url <url>", `Remote serve-sim preview URL (or ${REMOTE_URL_ENV}); pass a UDID with -d`)
    .option("--auth-token <token>", `Auth token for the remote preview (or ${AUTH_TOKEN_ENV})`);
  if (verb === "start") {
    sub
      .option("--seconds <n>", "Window length in seconds, 1-60 (default 20)")
      .option("--fps <n>", "Frames sampled per second, 1-10 (default 4)")
      .option("--size <px>", "Long edge of stored frames in px, 64-1280 (default 640)")
      .option("--quality <q>", "JPEG quality 0.1-0.95 (default 0.6)")
      .option("--max-mb <n>", "Memory cap for stored frames in MiB, 1-64 (default 24)");
  }
  if (verb === "list" || verb === "dump") sub.option("--since <time>", "Only the last N seconds, e.g. 5, 2.5s, 500ms");
  if (verb === "list") sub.option("-j, --json", "Print the raw JSON view (samples, frames, events)");
  if (verb === "frame") {
    sub
      .option("--id <n>", "Frame id from `buffer list`")
      .option("--ago <time>", "The frame on screen this long ago, e.g. 2s")
      .option("-o, --output <file>", "Write the JPEG here (- for stdout)");
  }
  if (verb === "dump") sub.option("-o, --output <dir>", "Write into this (new or empty) directory");
  sub.action(async (opts: BufferCliOptions & { device?: string }, command: Command) => {
    const o = command.optsWithGlobals() as { url?: string; authToken?: string };
    remoteInputOptions = { url: o.url, authToken: o.authToken };
    const remote = remoteInputUrl() !== undefined;
    const target = await resolveInputTarget(opts.device ? (remote ? opts.device : resolveDevice(opts.device)) : undefined);
    process.exitCode = await runBufferCommand(verb, opts, {
      wsUrl: target.wsUrl,
      headers: target.headers,
      fetch: (input, init) => fetch(input, init),
      log: (line) => console.log(line),
      error: (line) => console.error(line),
      writeStdout: (bytes) => process.stdout.write(bytes),
      stdoutIsTTY: process.stdout.isTTY === true,
      tmpdir,
    });
  });
}

program
  .command("screenshot")
  .description("Save one frame of the simulator screen on this machine (works against a remote server)")
  .argument("[file]", "Output file (.png → PNG, otherwise JPEG; default: serve-sim-screenshot-<time>.jpg, or stdout when piped)")
  .option("-o, --out <file>", "Output file (same as the positional argument)")
  .option("--format <format>", "png (full resolution, simctl) or jpeg (live capture frame)")
  .option(...deviceOpt)
  .action(async (file: string | undefined, opts: { out?: string; format?: string; device?: string }) => {
    const target = await resolveAxTarget(opts.device);
    const out = opts.out ?? file;
    process.exitCode = await screenshotCommand(target, {
      file: out === "-" ? undefined : out,
      format: opts.format,
      toStdout: out === "-" || (out === undefined && !process.stdout.isTTY),
    });
  });

program
  .command("open")
  .description("Open a URL or deep link in the simulator (simctl openurl on the host; works remotely)")
  .argument("<url>", "e.g. https://example.com or myapp://path")
  .option(...deviceOpt)
  .action(async (url: string, opts: { device?: string }) => {
    const target = await resolveAxTarget(opts.device);
    process.exitCode = await openUrlCommand(target, url);
  });

program
  .command("connect")
  .description("Remember a remote serve-sim URL so input commands go there (the token is never saved)")
  .argument("[url]", "Preview URL printed by `serve-sim --tunnel`; omit to show the current one")
  .option("--auth-token <token>", `Token to check the connection with (or ${AUTH_TOKEN_ENV}); not saved`)
  .option("--no-check", "Save the URL without checking /api")
  .addHelpText(
    "after",
    `
Example:
  export ${AUTH_TOKEN_ENV}=<token>
  serve-sim connect https://example.trycloudflare.com
  serve-sim tap 0.5 0.5
  serve-sim disconnect

--url and ${REMOTE_URL_ENV} still override the saved URL.`,
  )
  .action(async (url: string | undefined, opts: { check?: boolean }, command: Command) => {
    const o = command.optsWithGlobals() as { authToken?: string };
    process.exitCode = await connectCommand(url, { token: resolveAuthToken(o.authToken), check: opts.check });
  });

program
  .command("disconnect")
  .description("Forget the URL saved by `serve-sim connect`; commands go back to the local simulator")
  .action(() => {
    process.exitCode = disconnectCommand();
  });

// Input subcommands can drive a remote preview (e.g. through an
// authenticated tunnel) instead of the local state file.
const REMOTE_INPUT_COMMANDS = new Set([
  "gesture", "tap", "button", "type", "paste", "rotate", "fold", "ca-debug", "memory-warning", "event-log", "record", "settle", "ax",
  "screenshot", "open",
]);
for (const cmd of program.commands) {
  if (!REMOTE_INPUT_COMMANDS.has(cmd.name())) continue;
  cmd
    .option("--url <url>", `Remote serve-sim preview URL (or ${REMOTE_URL_ENV}); pass a UDID with -d`)
    .option("--auth-token <token>", `Auth token for the remote preview (or ${AUTH_TOKEN_ENV})`)
    .hook("preAction", (_command, action) => {
      // The root command also declares --auth-token (for `serve`), and
      // commander lets root options match after the subcommand name, so read
      // the merged view rather than only this command's options.
      const o = action.optsWithGlobals() as { url?: string; authToken?: string };
      remoteInputOptions = { url: o.url, authToken: o.authToken };
    });
}


program
  .command("install")
  .description("Install an .ipa on a physical iPhone from anywhere (OTA over a cloudflared quick tunnel; no simulator)")
  .argument("<path>", "Signed .ipa (Ad Hoc, Development or Enterprise); a .app or .xcarchive is zipped for you on macOS")
  .option("--public-origin <url>", "Serve through an https tunnel/proxy you already run to this port instead of cloudflared")
  .option("-p, --port <port>", "Local port (default: first free from 3412; bound to 127.0.0.1)", (v) => parseInt(v, 10))
  .option("--ttl <duration>", "How long the link works, e.g. 30m, 2h (default 30m, max 24h)")
  .option("--once", "Revoke the link after one full download of the .ipa, then exit 60s later")
  .option("--udid <udid>", "Check whether this device is in the provisioning profile")
  .option("--json", "Print one JSON object (URLs, expiry, app info, warnings) instead of the QR banner")
  .addHelpText(
    "after",
    `
Examples:
  serve-sim install MyApp.ipa                 Prints a QR code; scan it with the iPhone Camera
  serve-sim install MyApp.ipa --once --ttl 10m
  serve-sim install build/MyApp.xcarchive --udid 00008101-001A2B3C4D5E6F70

The build must be Ad Hoc / Development with the phone's UDID in its profile (or Enterprise).
Anyone with the link can download the .ipa while it's live. See docs/install.md.`,
  )
  .action(async (path: string, _opts, command: Command) => {
    // Root -p / --public-origin also match after the subcommand name. This is
    // only safe while those root options have no default: a root default would
    // show up here and count as an explicit install --port (strict, no fallback).
    const o = command.optsWithGlobals() as { publicOrigin?: string; port?: number; ttl?: string; once?: boolean; json?: boolean; udid?: string };
    process.exitCode = await installCommand(path, o);
  });

program
  .command("doctor")
  .description("Collect redacted diagnostics for bug reports (Xcode, displays, encoders, streams, Duo renderer)")
  .option(...deviceOpt)
  .option("-j, --json", "Print the full JSON bundle")
  .option("-o, --out <file>", "Write the JSON bundle to a file")
  .action((opts) => doctor(opts.device, { json: opts.json, out: opts.out }));

// `camera` and `permissions` keep their own dedicated argument parsers (the
// camera verb has nested sub-verbs and source flags; permissions has a
// unit-tested parser module). Register them as passthrough commands so they
// still appear in `--help` and route to those parsers verbatim.
program
  .command("camera")
  .description("Inject a synthetic camera feed and launch an app (see `camera --help`)")
  .allowUnknownOption(true)
  .helpOption(false)
  .argument("[args...]")
  .action((args: string[]) => camera(args));

program
  .command("permissions")
  .description("Manage app permissions (see `permissions` with no args for usage)")
  .allowUnknownOption(true)
  .helpOption(false)
  .argument("[args...]")
  .action((args: string[]) => permissions(args));

program
  .command("ui")
  .description("Get or set simulator-wide UI options (see `ui --help`)")
  .allowUnknownOption(true)
  .helpOption(false)
  .argument("[args...]")
  .action((args: string[]) => uiSettings(args));

// Handled by the node bin (src/bin.ts) before this bundle loads; registered
// here so it shows in --help and explains itself in other builds.
program
  .command("control")
  .description("Persistent control process that keeps short commands fast (status|start|stop)")
  .allowUnknownOption(true)
  .helpOption(false)
  .argument("[args...]")
  .action(() => {
    console.error("serve-sim: the control process is only available from the node bin (dist/serve-sim.js).");
    process.exit(1);
  });

// Settle the device set before any command runs. Commander matches the root
// --device-set after a subcommand's name too.
program.hook("preAction", () => {
  try {
    resolveDeviceSet(program.opts().deviceSet);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
});
await runCliMain(() => program.parseAsync(process.argv));
