import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { simctlArguments } from "./simctl";

const exec = promisify(execFile);
type Run = (args: string[]) => Promise<string>;
const runWithTimeout = (timeout: number): Run => async (args) => (await exec("/usr/bin/xcrun", args, { timeout })).stdout;
const run = runWithTimeout(5000);
// `simctl spawn` can take ~10 s on a busy host (#265); repair is explicit, so wait longer.
const REPAIR_TIMEOUT_MS = 15_000;
const key = "com.apple.coredevice.dtuhidd.active";

const SETTLE_TIMEOUT_MS = 15_000;
const SETTLE_POLL_MS = 500;
const SETTLE_MAX_POLLS = Math.ceil(SETTLE_TIMEOUT_MS / SETTLE_POLL_MS);
const ACCESSIBILITY_SETTLE_MS = 2_000;

/** POSIX-quotes an argument for a copy-paste hint; simple ones stay bare. */
function shellQuote(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;
}

export function isDeviceHubInputShadowed(output: string): boolean {
  return output.trim() === `${key} 1`;
}

/** Human-readable recovery for logs, delivery acks, and `serve-sim doctor`. */
export function deviceHubInputShadowedMessage(udid: string): string {
  return `Device Hub has disconnected legacy input. Run serve-sim repair-input -d ${udid} before using touch or keyboard. Repair restarts SpringBoard and closes running apps.`;
}

/** Raw guest flag for diagnostics: true/false, or null when unreadable. */
export async function readDeviceHubInputShadowed(udid: string, invoke: Run = run): Promise<boolean | null> {
  try {
    return isDeviceHubInputShadowed(await invoke(simctlArguments(["spawn", udid, "notifyutil", "-g", key])));
  } catch {
    return null;
  }
}

/** Extract the PID of a named service from `launchctl list` output, or null if not running. */
export function servicePid(launchctlOutput: string, label: string): string | null {
  for (const line of launchctlOutput.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts[2] === label && parts[0] && parts[0] !== "-") return parts[0];
  }
  return null;
}

type Sleep = (ms: number) => Promise<void>;
const defaultSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Explicit recovery only: restarting backboardd also terminates running apps.
 *
 * After the kickstart, waits for SpringBoard and AccessibilityUIServer to
 * come back, then restarts AccessibilityUIServer so it reconnects to the
 * new backboardd with clean XPC channels. Without this, accessibility
 * queries return 0 elements in a 0x0 AX space until a full sim reboot (#264).
 */
export async function repairDeviceHubInput(
  udid: string,
  invoke: Run = runWithTimeout(REPAIR_TIMEOUT_MS),
  sleep: Sleep = defaultSleep,
): Promise<boolean> {
  const args = simctlArguments(["spawn", udid]);
  const kickstart = [...args, "launchctl", "kickstart", "-k", "system/com.apple.backboardd"];
  let changing = false;
  try {
    if (!isDeviceHubInputShadowed(await invoke([...args, "notifyutil", "-g", key]))) return false;
    changing = true;
    // Order is essential: the replacement backboardd must start with state zero.
    await invoke([...args, "notifyutil", "-s", key, "0"]);
    await invoke(kickstart);
  } catch (err) {
    // execFile's timeout kills the child and sets `killed`; the message carries no hint.
    if ((err as { killed?: unknown } | null)?.killed !== true) throw err;
    const limit = `simctl timed out after ${REPAIR_TIMEOUT_MS / 1000} s`;
    // Once the flag may be cleared, a rerun reads 0 and skips the backboardd restart.
    throw new Error(changing
      ? `${limit} mid-repair. Run repair-input again; if it reports input is not shadowed, finish with: xcrun ${kickstart.map(shellQuote).join(" ")}`
      : `${limit}; nothing was changed. Try again.`);
  }

  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  const expired = () => Date.now() >= deadline;
  const list = () => invoke([...args, "launchctl", "list"]);
  let polls = 0;

  // Wait for SpringBoard to come back (implies backboardd is up).
  while (!expired() && ++polls <= SETTLE_MAX_POLLS) {
    try { if (servicePid(await list(), "com.apple.SpringBoard")) break; } catch {}
    await sleep(SETTLE_POLL_MS);
  }

  // Wait for the auto-restarted AccessibilityUIServer.
  let axPid: string | null = null;
  while (!expired() && ++polls <= SETTLE_MAX_POLLS) {
    try { axPid = servicePid(await list(), "com.apple.AccessibilityUIServer"); } catch {}
    if (axPid) break;
    await sleep(SETTLE_POLL_MS);
  }

  // Restart AccessibilityUIServer so it picks up the new backboardd's
  // accessibility XPC channels instead of holding stale ones from the
  // pre-kickstart backboardd.
  if (axPid) {
    try {
      await invoke([...args, "launchctl", "kill", "SIGTERM", "system/com.apple.AccessibilityUIServer"]);
    } catch { /* may already be gone */ }
    // Fresh budget: pre-kill loops may have exhausted the shared deadline
    // and polls counter, but we must wait for the replacement PID regardless.
    const postKillDeadline = Date.now() + SETTLE_TIMEOUT_MS;
    const postKillExpired = () => Date.now() >= postKillDeadline;
    let postKillPolls = 0;
    while (!postKillExpired() && ++postKillPolls <= SETTLE_MAX_POLLS) {
      try {
        const newPid = servicePid(await list(), "com.apple.AccessibilityUIServer");
        if (newPid && newPid !== axPid) break;
      } catch {}
      await sleep(SETTLE_POLL_MS);
    }
  }

  await sleep(ACCESSIBILITY_SETTLE_MS);
  return true;
}
