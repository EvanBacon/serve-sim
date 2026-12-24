import { expect, test } from "bun:test";
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { isDeviceHubInputShadowed, repairDeviceHubInput, servicePid } from "../device-hub-input";
import { simctlArguments } from "../simctl";

const noSleep = async () => {};

test("Device Hub input detection requires its exact active state", () => {
  expect(isDeviceHubInputShadowed("com.apple.coredevice.dtuhidd.active 1\n")).toBe(true);
  for (const value of ["", "com.apple.coredevice.dtuhidd.active 0", "another.key 1", "com.apple.coredevice.dtuhidd.active 10"]) {
    expect(isDeviceHubInputShadowed(value)).toBe(false);
  }
});

test("servicePid extracts running PIDs from launchctl list output", () => {
  const output = [
    "12345\t0\tcom.apple.SpringBoard",
    "-\t-9\tcom.apple.AccessibilityUIServer",
    "67890\t0\tcom.apple.backboardd",
    "99999\t0\tcom.apple.SpringBoard.helper",
  ].join("\n");
  expect(servicePid(output, "com.apple.SpringBoard")).toBe("12345");
  expect(servicePid(output, "com.apple.AccessibilityUIServer")).toBeNull();
  expect(servicePid(output, "com.apple.backboardd")).toBe("67890");
  expect(servicePid(output, "com.apple.nosuch")).toBeNull();
  expect(servicePid("", "com.apple.SpringBoard")).toBeNull();
});

test("input recovery clears suppression before restarting the guest service", async () => {
  const calls: string[][] = [];
  let listCalls = 0;
  const launchctlList = (axPid: string) => [
    `${axPid}\t0\tcom.apple.SpringBoard`,
    `${axPid}\t0\tcom.apple.AccessibilityUIServer`,
    `99999\t0\tcom.apple.backboardd`,
  ].join("\n");

  expect(await repairDeviceHubInput("DEVICE", async (args) => {
    calls.push(args);
    const joined = args.join(" ");
    if (joined.includes("notifyutil -g")) return "com.apple.coredevice.dtuhidd.active 1";
    if (joined.includes("notifyutil -s")) return "";
    if (joined.includes("launchctl kickstart")) return "";
    if (joined.includes("launchctl list")) {
      listCalls++;
      // First list: services up with PID 11111
      if (listCalls <= 3) return launchctlList("11111");
      // After kill: new PID 22222
      return launchctlList("22222");
    }
    if (joined.includes("launchctl kill")) return "";
    return "";
  }, noSleep)).toBe(true);

  // The first three calls are the original repair sequence.
  expect(calls.slice(0, 3)).toEqual([
    simctlArguments(["spawn", "DEVICE", "notifyutil", "-g", "com.apple.coredevice.dtuhidd.active"]),
    simctlArguments(["spawn", "DEVICE", "notifyutil", "-s", "com.apple.coredevice.dtuhidd.active", "0"]),
    simctlArguments(["spawn", "DEVICE", "launchctl", "kickstart", "-k", "system/com.apple.backboardd"]),
  ]);
  // After kickstart: polled launchctl list and killed AccessibilityUIServer.
  expect(calls.some((c) => c.join(" ").includes("launchctl kill SIGTERM system/com.apple.AccessibilityUIServer"))).toBe(true);
});

test("input recovery leaves an unshadowed simulator running", async () => {
  let calls = 0;
  expect(await repairDeviceHubInput("DEVICE", async () => {
    calls++;
    return "com.apple.coredevice.dtuhidd.active 0";
  }, noSleep)).toBe(false);
  expect(calls).toBe(1);
});

test("a failed suppression reset never restarts SpringBoard", async () => {
  let calls = 0;
  await expect(repairDeviceHubInput("DEVICE", async () => {
    if (++calls === 2) throw new Error("reset failed");
    return "com.apple.coredevice.dtuhidd.active 1";
  }, noSleep)).rejects.toThrow("reset failed");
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
  const err = await repairDeviceHubInput("DEVICE", stalledSimctl, noSleep).catch((e: Error) => e);
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toBe("simctl timed out after 15 s; nothing was changed. Try again.");
});

test("a stall after clearing the flag tells you how to finish the repair", async () => {
  let calls = 0;
  const err = await repairDeviceHubInput("DEVICE", async () => {
    if (++calls === 3) return stalledSimctl();
    return "com.apple.coredevice.dtuhidd.active 1";
  }, noSleep).catch((e: Error) => e);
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

test("repair still returns true when services are slow to come up", async () => {
  let listCalls = 0;
  const invoke = async (args: string[]): Promise<string> => {
    const joined = args.join(" ");
    if (joined.includes("notifyutil -g")) return "com.apple.coredevice.dtuhidd.active 1";
    if (joined.includes("notifyutil -s") || joined.includes("kickstart") || joined.includes("kill")) return "";
    if (joined.includes("launchctl list")) {
      listCalls++;
      // Services not up for the first few polls.
      if (listCalls <= 2) return "-\t-9\tcom.apple.SpringBoard\n-\t-9\tcom.apple.AccessibilityUIServer";
      if (listCalls <= 4) return "111\t0\tcom.apple.SpringBoard\n-\t-9\tcom.apple.AccessibilityUIServer";
      if (listCalls <= 5) return "111\t0\tcom.apple.SpringBoard\n222\t0\tcom.apple.AccessibilityUIServer";
      return "111\t0\tcom.apple.SpringBoard\n333\t0\tcom.apple.AccessibilityUIServer";
    }
    return "";
  };
  expect(await repairDeviceHubInput("DEVICE", invoke, noSleep)).toBe(true);
  expect(listCalls).toBeGreaterThan(4);
});

test("post-SIGTERM polling gets fresh budget when pre-kill loops exhaust the shared poll counter", async () => {
  const calls: string[][] = [];
  let listCalls = 0;
  const sleepMs: number[] = [];
  const invoke = async (args: string[]): Promise<string> => {
    calls.push(args);
    const joined = args.join(" ");
    if (joined.includes("notifyutil -g")) return "com.apple.coredevice.dtuhidd.active 1";
    if (joined.includes("notifyutil -s") || joined.includes("kickstart")) return "";
    if (joined.includes("launchctl list")) {
      listCalls++;
      const sb = "111\t0\tcom.apple.SpringBoard";
      // AX appears very late, nearly exhausting the shared polls budget.
      if (listCalls < 29) return `${sb}\n-\t-9\tcom.apple.AccessibilityUIServer`;
      // Old AX PID appears at poll 29 of 30.
      if (listCalls < 33) return `${sb}\n111\t0\tcom.apple.AccessibilityUIServer`;
      // Replacement PID after several post-kill polls.
      return `${sb}\n222\t0\tcom.apple.AccessibilityUIServer`;
    }
    if (joined.includes("launchctl kill")) return "";
    return "";
  };

  expect(await repairDeviceHubInput("DEVICE", invoke, async (ms) => { sleepMs.push(ms); })).toBe(true);

  expect(calls.some((c) => c.join(" ").includes("launchctl kill SIGTERM system/com.apple.AccessibilityUIServer"))).toBe(true);
  // Replacement-PID polling continued past the original shared budget.
  expect(listCalls).toBeGreaterThanOrEqual(33);
  // Full 2-second settle was applied, not clipped to zero.
  expect(sleepMs[sleepMs.length - 1]).toBe(2000);
});

test("repair proceeds even when AccessibilityUIServer never appears", async () => {
  const invoke = async (args: string[]): Promise<string> => {
    const joined = args.join(" ");
    if (joined.includes("notifyutil -g")) return "com.apple.coredevice.dtuhidd.active 1";
    if (joined.includes("notifyutil -s") || joined.includes("kickstart")) return "";
    if (joined.includes("launchctl list")) return "111\t0\tcom.apple.SpringBoard\n-\t-9\tcom.apple.AccessibilityUIServer";
    return "";
  };
  expect(await repairDeviceHubInput("DEVICE", invoke, noSleep)).toBe(true);
});
