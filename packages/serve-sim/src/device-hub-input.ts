import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { simctlArguments } from "./simctl";

const exec = promisify(execFile);
type Run = (args: string[]) => Promise<string>;

// Default for quick probes (readDeviceHubInputShadowed).
const DEFAULT_TIMEOUT_MS = 5_000;
// repair-input may run several sequential spawns on a busy host.
const REPAIR_TIMEOUT_MS = 15_000;

function makeRun(timeout: number): Run {
  return async (args) => (await exec("/usr/bin/xcrun", args, { timeout })).stdout;
}

const run = makeRun(DEFAULT_TIMEOUT_MS);
const key = "com.apple.coredevice.dtuhidd.active";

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

/** Explicit recovery only: restarting backboardd also terminates running apps. */
export async function repairDeviceHubInput(udid: string, invoke: Run = makeRun(REPAIR_TIMEOUT_MS)): Promise<boolean> {
  const args = simctlArguments(["spawn", udid]);
  try {
    if (!isDeviceHubInputShadowed(await invoke([...args, "notifyutil", "-g", key]))) return false;
    // Order is essential: the replacement backboardd must start with state zero.
    await invoke([...args, "notifyutil", "-s", key, "0"]);
    await invoke([...args, "launchctl", "kickstart", "-k", "system/com.apple.backboardd"]);
    return true;
  } catch (err: any) {
    const timedOut = err?.killed || /ETIMEDOUT|timeout/i.test(String(err?.message || err));
    if (timedOut) {
      throw new Error(`simctl timed out after ${REPAIR_TIMEOUT_MS / 1000} s; try again when the host is less busy`);
    }
    throw err;
  }
}
