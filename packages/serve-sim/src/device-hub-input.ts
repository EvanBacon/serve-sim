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

/** Explicit recovery only: restarting backboardd also terminates running apps. */
export async function repairDeviceHubInput(udid: string, invoke: Run = runWithTimeout(REPAIR_TIMEOUT_MS)): Promise<boolean> {
  const args = simctlArguments(["spawn", udid]);
  const kickstart = [...args, "launchctl", "kickstart", "-k", "system/com.apple.backboardd"];
  let changing = false;
  try {
    if (!isDeviceHubInputShadowed(await invoke([...args, "notifyutil", "-g", key]))) return false;
    changing = true;
    // Order is essential: the replacement backboardd must start with state zero.
    await invoke([...args, "notifyutil", "-s", key, "0"]);
    await invoke(kickstart);
    return true;
  } catch (err) {
    // execFile's timeout kills the child and sets `killed`; the message carries no hint.
    if ((err as { killed?: unknown } | null)?.killed !== true) throw err;
    const limit = `simctl timed out after ${REPAIR_TIMEOUT_MS / 1000} s`;
    // Once the flag may be cleared, a rerun reads 0 and skips the backboardd restart.
    throw new Error(changing
      ? `${limit} mid-repair. Run repair-input again; if it reports input is not shadowed, finish with: xcrun ${kickstart.map(shellQuote).join(" ")}`
      : `${limit}; nothing was changed. Try again.`);
  }
}
