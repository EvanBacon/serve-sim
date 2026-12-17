import { expect, test } from "bun:test";
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { isDeviceHubInputShadowed, repairDeviceHubInput } from "../device-hub-input";
import { simctlArguments } from "../simctl";

test("Device Hub input detection requires its exact active state", () => {
  expect(isDeviceHubInputShadowed("com.apple.coredevice.dtuhidd.active 1\n")).toBe(true);
  for (const value of ["", "com.apple.coredevice.dtuhidd.active 0", "another.key 1", "com.apple.coredevice.dtuhidd.active 10"]) {
    expect(isDeviceHubInputShadowed(value)).toBe(false);
  }
});

test("input recovery clears suppression before restarting the guest service", async () => {
  const calls: string[][] = [];
  expect(await repairDeviceHubInput("DEVICE", async (args) => {
    calls.push(args);
    return "com.apple.coredevice.dtuhidd.active 1";
  })).toBe(true);
  // simctlArguments adds `--set <dir>` when SERVE_SIM_DEVICE_SET is configured.
  expect(calls).toEqual([
    simctlArguments(["spawn", "DEVICE", "notifyutil", "-g", "com.apple.coredevice.dtuhidd.active"]),
    simctlArguments(["spawn", "DEVICE", "notifyutil", "-s", "com.apple.coredevice.dtuhidd.active", "0"]),
    simctlArguments(["spawn", "DEVICE", "launchctl", "kickstart", "-k", "system/com.apple.backboardd"]),
  ]);
});

test("input recovery leaves an unshadowed simulator running", async () => {
  let calls = 0;
  expect(await repairDeviceHubInput("DEVICE", async () => {
    calls++;
    return "com.apple.coredevice.dtuhidd.active 0";
  })).toBe(false);
  expect(calls).toBe(1);
});

test("a failed suppression reset never restarts SpringBoard", async () => {
  let calls = 0;
  await expect(repairDeviceHubInput("DEVICE", async () => {
    if (++calls === 2) throw new Error("reset failed");
    return "com.apple.coredevice.dtuhidd.active 1";
  })).rejects.toThrow("reset failed");
  expect(calls).toBe(2);
});

// #265: a slow `simctl spawn` hit execFile's timeout and the raw error escaped
// as an unhandled stack trace. Use a real timed-out execFile so the test sees
// the error shape Node produces (killed: true, signal: SIGTERM, code: null).
const exec = promisify(execFile);
async function stalledSimctl(): Promise<string> {
  return (await exec("/bin/sleep", ["5"], { timeout: 20 })).stdout;
}

test("a stalled Device Hub probe fails with a one-line timeout error", async () => {
  const err = await repairDeviceHubInput("DEVICE", stalledSimctl).catch((e: Error) => e);
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toBe("simctl timed out after 15 s; nothing was changed. Try again.");
});

test("a stall after clearing the flag tells you how to finish the repair", async () => {
  let calls = 0;
  const err = await repairDeviceHubInput("DEVICE", async () => {
    if (++calls === 3) return stalledSimctl();
    return "com.apple.coredevice.dtuhidd.active 1";
  }).catch((e: Error) => e);
  const [prefix, command] = (err as Error).message.split("finish with: ");
  expect(prefix).toBe(
    "simctl timed out after 15 s mid-repair. Run repair-input again; if it reports input is not shadowed, ",
  );
  // Compare parsed argv, not raw text: production shell-quotes a configured
  // SERVE_SIM_DEVICE_SET, which may contain spaces or quotes.
  expect(shellWords(command!)).toEqual([
    "xcrun", ...simctlArguments(["spawn", "DEVICE", "launchctl", "kickstart", "-k", "system/com.apple.backboardd"]),
  ]);
  expect(calls).toBe(3);
});

// Let /bin/sh parse a command line and return each resulting word.
function shellWords(command: string): string[] {
  const parsed = spawnSync("/bin/sh", ["-c", `set -- ${command}; printf '%s\\0' "$@"`], { encoding: "utf8" });
  expect(parsed.status).toBe(0);
  return parsed.stdout.split("\0").slice(0, -1);
}

// The mid-repair hint is meant to be pasted into a shell, so a device set
// whose path has spaces or quotes must survive POSIX word splitting intact.
test("the mid-repair hint is a shell command that keeps the device set path whole", () => {
  const parent = mkdtempSync(join(tmpdir(), "serve-sim-hint-"));
  try {
    const set = join(parent, "Device Pool's set");
    mkdirSync(set);
    const module = join(import.meta.dir, "..", "device-hub-input.ts");
    const script =
      `const m = await import(${JSON.stringify(module)});` +
      `let calls = 0;` +
      `const err = await m.repairDeviceHubInput("DEVICE", async () => {` +
      `  if (++calls === 3) throw Object.assign(new Error("timed out"), { killed: true });` +
      `  return "com.apple.coredevice.dtuhidd.active 1";` +
      `}).catch((e) => e);` +
      `console.log(err.message);`;
    const child = spawnSync("bun", ["-e", script], {
      encoding: "utf8",
      env: { ...process.env, SERVE_SIM_DEVICE_SET: set },
    });
    expect(child.status).toBe(0);
    const command = child.stdout.trim().split("finish with: ")[1];
    expect(command).toStartWith("xcrun simctl --set ");
    expect(shellWords(command!)).toEqual([
      "xcrun", "simctl", "--set", set, "spawn", "DEVICE", "launchctl", "kickstart", "-k", "system/com.apple.backboardd",
    ]);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
