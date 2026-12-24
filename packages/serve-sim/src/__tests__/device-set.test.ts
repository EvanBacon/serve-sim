import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { join } from "path";
import { eventLogEventForCommand } from "../event-log";
import { previewConfigForState, rewriteStateForRequestHost, type ServeSimState } from "../middleware";
import { sameDeviceSet } from "../simctl";

// `--device-set <path>` / SERVE_SIM_DEVICE_SET: simulators a tool keeps in a
// CoreSimulator set of its own. Every simctl call gets `--set <path>` and the
// per-simulator data folders live under the set instead of Xcode's default.

const DEVICE_SET_ENV = "SERVE_SIM_DEVICE_SET";
const simctlModule = join(import.meta.dir, "..", "simctl.ts");
// Inside a folder of this run's own, so no other process can create it.
const missingSetParent = mkdtempSync(join(tmpdir(), "serve-sim-missing-set-"));
const MISSING_SET = join(missingSetParent, "no-such-set");
afterAll(() => rmSync(missingSetParent, { recursive: true, force: true }));

/**
 * Runs `body` in a fresh process, where the device set is not settled yet and
 * SERVE_SIM_DEVICE_SET is only what `env` sets (this file's process settles
 * it once, from whatever it inherited). `body` sees
 * `module` (default: simctl) as `m` and returns what it observed.
 */
function inFreshProcess(
  body: string,
  { env = {}, cwd, module = simctlModule }: { env?: Record<string, string>; cwd?: string; module?: string } = {},
): { ok: true; value: unknown } | { ok: false; error: string } {
  const script =
    `const m = await import(${JSON.stringify(module)});` +
    `try { console.log(JSON.stringify({ ok: true, value: await (async () => { ${body} })() })); }` +
    `catch (error) { console.log(JSON.stringify({ ok: false, error: String(error.message) })); }`;
  const base = { ...process.env };
  delete base[DEVICE_SET_ENV];
  const result = spawnSync("bun", ["-e", script], { encoding: "utf8", env: { ...base, ...env }, cwd });
  if (result.status !== 0) throw new Error(result.stderr);
  return JSON.parse(result.stdout);
}

function withSet<T>(run: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "serve-sim-set-"));
  try {
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("simctlArguments", () => {
  test("targets Xcode's default set when none is configured", () => {
    expect(inFreshProcess(`return m.simctlArguments(["list", "devices", "-j"]);`)).toEqual({
      ok: true,
      value: ["simctl", "list", "devices", "-j"],
    });
    expect(inFreshProcess(`return m.simctlArguments(["list"]);`, { env: { [DEVICE_SET_ENV]: " " } })).toEqual({
      ok: true,
      value: ["simctl", "list"],
    });
  });

  test("puts the configured set before the verb", () => {
    withSet((dir) => {
      expect(
        inFreshProcess(`return [m.simctlArguments(["launch", "UDID", "com.example"]), m.simctlBootStatusArguments("UDID")];`, {
          env: { [DEVICE_SET_ENV]: dir },
        }),
      ).toEqual({
        ok: true,
        value: [
          ["simctl", "--set", dir, "launch", "UDID", "com.example"],
          ["simctl", "--set", dir, "bootstatus", "UDID"],
        ],
      });
    });
    expect(inFreshProcess(`return m.simctlBootStatusArguments("UDID");`)).toEqual({
      ok: true,
      value: ["simctl", "bootstatus", "UDID"],
    });
  });

  test("the iPhone Duo hinge reader runs in the configured set", () => {
    // Every Duo monitor process goes through simctl; the hinge reader is the
    // one that spawns serve-sim-duo-hid inside the simulator.
    const readerArgs = `
      const child = { stdin: { on() {}, end() {} }, stdout: { setEncoding() {}, on() {} }, stderr: { setEncoding() {}, on() {} }, on() {}, once() {}, kill() {} };
      const calls = [];
      const monitor = new m.DuoStateMonitor("UDID", () => {}, {
        duoHelper: () => "/helper",
        spawn: (command, args) => { calls.push(args); return child; },
        execFile: (command, args) => { calls.push(args); return child; },
      });
      monitor.close();
      return { reader: calls.find((args) => args.at(-1) === "watch-angle"), all: calls.every((args) => args[0] === "simctl") };`;
    const duoState = join(import.meta.dir, "..", "duo-state.ts");
    withSet((dir) => {
      expect(inFreshProcess(readerArgs, { env: { [DEVICE_SET_ENV]: dir }, module: duoState })).toEqual({
        ok: true,
        value: { reader: ["simctl", "--set", dir, "spawn", "UDID", "/helper", "watch-angle"], all: true },
      });
    });
    expect(inFreshProcess(readerArgs, { module: duoState })).toEqual({
      ok: true,
      value: { reader: ["simctl", "spawn", "UDID", "/helper", "watch-angle"], all: true },
    });
  });

  test("every iPhone Duo monitor process runs in the configured set, with the caller's Xcode", () => {
    // Panel `log stream`, its `log show` seed, `io enumerate` and the hinge
    // reader each go through xcrun; one without `--set` would watch a
    // same-UDID simulator in Xcode's default set, and one with its own env
    // would drop the DEVELOPER_DIR that picks the Xcode serving this set.
    const developerDir = "/Applications/Xcode-serve-sim-test.app/Contents/Developer";
    const monitorCalls = `
      const child = { stdin: { on() {}, end() {} }, stdout: { setEncoding() {}, on() {} }, stderr: { setEncoding() {}, on() {} }, on() {}, once() {}, kill() {} };
      const calls = [];
      const record = (command, args, options) => {
        calls.push({ command, args, developerDir: (options?.env ?? process.env).DEVELOPER_DIR ?? null });
        return child;
      };
      const monitor = new m.DuoStateMonitor("UDID", () => {}, { duoHelper: () => "/helper", spawn: record, execFile: record });
      monitor.close();
      return calls;`;
    const duoState = join(import.meta.dir, "..", "duo-state.ts");
    const predicate = 'process == "SpringBoard" AND category == "DisplayContentMode" AND (eventMessage CONTAINS ".cover:pri" OR eventMessage CONTAINS ".inner:pri")';
    withSet((dir) => {
      const simctl = (...args: string[]) => ({
        command: "/usr/bin/xcrun",
        args: ["simctl", "--set", dir, ...args],
        developerDir,
      });
      expect(inFreshProcess(monitorCalls, { env: { [DEVICE_SET_ENV]: dir, DEVELOPER_DIR: developerDir }, module: duoState })).toEqual({
        ok: true,
        value: [
          simctl("spawn", "UDID", "log", "stream", "--style", "compact", "--predicate", predicate),
          simctl("spawn", "UDID", "log", "show", "--last", "boot", "--style", "compact", "--predicate", predicate),
          simctl("spawn", "UDID", "/helper", "watch-angle"),
          simctl("io", "UDID", "enumerate"),
        ],
      });
    });
  });

  test("Device Hub probe and `repair-input` restart the simulator in the configured set", () => {
    // A probe or kickstart without `--set` would read, or restart
    // SpringBoard on, a same-UDID lookup in Xcode's default set instead.
    const repairArgs = `
      const calls = [];
      let listCalls = 0;
      const invoke = async (args) => {
        calls.push(args);
        const joined = args.join(" ");
        if (joined.includes("launchctl list")) {
          return (++listCalls > 2)
            ? "111\\t0\\tcom.apple.SpringBoard\\n222\\t0\\tcom.apple.AccessibilityUIServer"
            : "111\\t0\\tcom.apple.SpringBoard\\n111\\t0\\tcom.apple.AccessibilityUIServer";
        }
        if (joined.includes("launchctl kill")) return "";
        return "com.apple.coredevice.dtuhidd.active 1";
      };
      const noSleep = async () => {};
      const shadowed = await m.readDeviceHubInputShadowed("UDID", invoke);
      const repaired = await m.repairDeviceHubInput("UDID", invoke, noSleep);
      return { shadowed, repaired, calls };`;
    const deviceHub = join(import.meta.dir, "..", "device-hub-input.ts");
    const assertSetInAllCalls = (prefix: string[], result: ReturnType<typeof inFreshProcess>) => {
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const { shadowed, repaired, calls } = result.value as { shadowed: boolean; repaired: boolean; calls: string[][] };
      expect(shadowed).toBe(true);
      expect(repaired).toBe(true);
      expect(calls.length).toBeGreaterThanOrEqual(4);
      for (const call of calls) {
        expect(call.slice(0, prefix.length)).toEqual(prefix);
      }
    };
    withSet((dir) => {
      assertSetInAllCalls(
        ["simctl", "--set", dir],
        inFreshProcess(repairArgs, { env: { [DEVICE_SET_ENV]: dir }, module: deviceHub }),
      );
    });
    assertSetInAllCalls(["simctl"], inFreshProcess(repairArgs, { module: deviceHub }));
  });
});

describe("resolveDeviceSet", () => {
  test("reads ~ and relative paths from SERVE_SIM_DEVICE_SET as the CLI does, for embedders that never run it", () => {
    withSet((dir) => {
      mkdirSync(join(dir, "pool"));
      const resolve = `return m.resolveDeviceSet();`;
      expect(inFreshProcess(resolve, { env: { [DEVICE_SET_ENV]: "pool/" }, cwd: dir })).toEqual({
        ok: true,
        value: join(realpathSync(dir), "pool"),
      });
      expect(inFreshProcess(resolve, { env: { [DEVICE_SET_ENV]: ` ${dir}/ ` } })).toEqual({ ok: true, value: dir });
      expect(inFreshProcess(resolve, { env: { [DEVICE_SET_ENV]: "~" } })).toEqual({ ok: true, value: homedir() });
    });
  });

  test("resolves --device-set to an absolute directory", () => {
    withSet((dir) => {
      expect(inFreshProcess(`return m.resolveDeviceSet(".");`, { cwd: dir })).toEqual({ ok: true, value: realpathSync(dir) });
      expect(inFreshProcess(`return m.resolveDeviceSet("~");`)).toEqual({ ok: true, value: homedir() });
    });
  });

  test("rejects an empty value and a missing directory, naming where it came from", () => {
    const missing = MISSING_SET;
    for (const [body, env, source] of [
      [`return m.resolveDeviceSet("");`, {}, "--device-set"],
      [`return m.resolveDeviceSet(${JSON.stringify(missing)});`, {}, "--device-set"],
      [`return m.resolveDeviceSet();`, { [DEVICE_SET_ENV]: missing }, DEVICE_SET_ENV],
    ] as const) {
      const result = inFreshProcess(body, { env });
      expect(result.ok).toBe(false);
      expect(result.ok ? "" : result.error).toStartWith(`${source}: `);
    }
  });

  test("takes --device-set over SERVE_SIM_DEVICE_SET, even a missing one", () => {
    withSet((dir) => {
      expect(
        inFreshProcess(`return m.resolveDeviceSet(${JSON.stringify(dir)});`, {
          env: { [DEVICE_SET_ENV]: MISSING_SET },
        }),
      ).toEqual({ ok: true, value: dir });
    });
  });

  test("hands the set to the processes serve-sim starts, and leaves no variable for the default set", () => {
    withSet((dir) => {
      expect(
        inFreshProcess(`m.resolveDeviceSet(${JSON.stringify(dir)}); return process.env.${DEVICE_SET_ENV};`),
      ).toEqual({ ok: true, value: dir });
      expect(
        inFreshProcess(`m.resolveDeviceSet(); return "${DEVICE_SET_ENV}" in process.env;`, { env: { [DEVICE_SET_ENV]: " " } }),
      ).toEqual({ ok: true, value: false });
    });
  });

  test("settles once: later calls keep the first answer, and a late --device-set throws", () => {
    withSet((dir) => {
      expect(
        inFreshProcess(`m.simctlArguments(["list"]); process.env.${DEVICE_SET_ENV} = ${JSON.stringify(dir)}; return m.resolveDeviceSet() ?? null;`),
      ).toEqual({ ok: true, value: null });
      const late = inFreshProcess(`m.simctlArguments(["list"]); return m.resolveDeviceSet(${JSON.stringify(dir)});`);
      expect(late.ok ? "" : late.error).toContain("--device-set arrived after the device set was settled");
    });
  });
});

describe("sameDeviceSet", () => {
  test("matches one set through a symlink, and only the default with the default", () => {
    const dir = mkdtempSync(join(tmpdir(), "serve-sim-set-"));
    const link = `${dir}-link`;
    try {
      symlinkSync(dir, link);
      expect(sameDeviceSet(link, realpathSync(dir))).toBe(true);
      expect(sameDeviceSet(dir, join(dir, "other"))).toBe(false);
      expect(sameDeviceSet(undefined, undefined)).toBe(true);
      expect(sameDeviceSet(undefined, dir)).toBe(false);
    } finally {
      rmSync(link, { force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("takes Xcode's default folder named explicitly for the default set", () => {
    const xcodeDefault = join(homedir(), "Library/Developer/CoreSimulator/Devices");
    expect(sameDeviceSet(undefined, xcodeDefault)).toBe(true);
    expect(sameDeviceSet(`${xcodeDefault}/`, undefined)).toBe(true);
  });
});

describe("simulatorDevicesDir", () => {
  test("is Xcode's default folder, or the set itself", () => {
    expect(inFreshProcess(`return m.simulatorDevicesDir();`)).toEqual({
      ok: true,
      value: join(homedir(), "Library/Developer/CoreSimulator/Devices"),
    });
    withSet((dir) => {
      expect(inFreshProcess(`return m.simulatorDevicesDir();`, { env: { [DEVICE_SET_ENV]: dir } })).toEqual({ ok: true, value: dir });
    });
  });
});

describe("readServeSimStates", () => {
  test("lists only the previews of this process's device set", () => {
    // A scratch state folder (STATE_DIR is under TMPDIR), so other previews'
    // states are neither read nor recycled; labels, not UDIDs, so neither
    // state here is recycled as shut down.
    withSet((scratch) => {
      const stateDir = join(scratch, "serve-sim");
      mkdirSync(stateDir);
      const record = (device: string, deviceSet?: string) =>
        JSON.stringify({ pid: process.pid, port: 1, device, url: "", streamUrl: "", wsUrl: "", ...(deviceSet ? { deviceSet } : {}) });
      writeFileSync(join(stateDir, "server-OURS.json"), record("OURS"));
      writeFileSync(join(stateDir, "server-THEIRS.json"), record("THEIRS", scratch));
      expect(
        inFreshProcess(`return (await m.readServeSimStates()).map((state) => state.device);`, {
          env: { TMPDIR: scratch },
          module: join(import.meta.dir, "..", "middleware.ts"),
        }),
      ).toEqual({ ok: true, value: ["OURS"] });
      expect(
        inFreshProcess(`return (await m.readServeSimStates()).map((state) => state.device);`, {
          env: { TMPDIR: scratch, [DEVICE_SET_ENV]: scratch },
          module: join(import.meta.dir, "..", "middleware.ts"),
        }),
      ).toEqual({ ok: true, value: ["THEIRS"] });
    });
  });
});

describe("served state", () => {
  test("keeps the host's device-set path out of what the page and /api send", () => {
    const state: ServeSimState = {
      pid: 1, port: 3200, device: "UDID", url: "", streamUrl: "", wsUrl: "", deviceSet: "/Users/me/pool",
    };
    for (const value of [
      previewConfigForState(state, "", "serve-sim", true),
      rewriteStateForRequestHost(state, "127.0.0.1:3200"),
      rewriteStateForRequestHost(state, "192.168.1.5:3200", "/.sim", "https", true),
    ]) {
      expect(JSON.stringify(value)).not.toContain("/Users/me/pool");
    }
  });
});

describe("event log", () => {
  test("reads the verb after a device set", () => {
    const event = eventLogEventForCommand("xcrun simctl --set /pool/devices install UDID /tmp/App.app", { exitCode: 0 });
    expect(event?.action).toBe("install");
    expect(event?.device).toBe("UDID");
  });
});

describe("serve-sim --device-set", () => {
  const cli = join(import.meta.dir, "..", "index.ts");

  test("is documented in --help", () => {
    const result = spawnSync("bun", [cli, "--help"], { encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("--device-set <path>");
    expect(result.stdout).toContain(DEVICE_SET_ENV);
  });

  test("rejects a missing directory before starting anything", () => {
    const result = spawnSync("bun", [cli, "--device-set", MISSING_SET, "--list"], { encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("--device-set");
  });

  test("applies to subcommands too", () => {
    for (const args of [["--device-set", MISSING_SET, "event-log"], ["event-log", "--device-set", MISSING_SET]]) {
      const result = spawnSync("bun", [cli, ...args], { encoding: "utf8" });
      expect({ args, status: result.status }).toEqual({ args, status: 1 });
      expect(result.stderr).toContain("--device-set");
    }
  });

  test("rejects a missing SERVE_SIM_DEVICE_SET before starting anything", () => {
    const result = spawnSync("bun", [cli, "--list"], {
      encoding: "utf8",
      env: { ...process.env, [DEVICE_SET_ENV]: MISSING_SET },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(DEVICE_SET_ENV);
  });

  test("takes a valid --device-set over a missing SERVE_SIM_DEVICE_SET", () => {
    withSet((dir) => {
      // TMPDIR holds the state folder, so --list reads none of this Mac's previews.
      const result = spawnSync("bun", [cli, "--device-set", dir, "--list"], {
        encoding: "utf8",
        env: { ...process.env, TMPDIR: dir, [DEVICE_SET_ENV]: MISSING_SET },
      });
      expect(result.stderr).not.toContain(DEVICE_SET_ENV);
      expect(result.status).toBe(0);
    });
  });

  /** A scratch TMPDIR whose state folder holds one live preview of another set; `run` gets its path. */
  function withOtherSetPreview(run: (scratch: string) => void): void {
    withSet((scratch) => {
      const stateDir = join(scratch, "serve-sim");
      mkdirSync(stateDir);
      const other = join(scratch, "other-set");
      mkdirSync(other);
      writeFileSync(
        join(stateDir, "server-THEIRS.json"),
        JSON.stringify({
          pid: process.pid, port: 1, device: "THEIRS", deviceSet: other,
          url: "http://127.0.0.1:1", streamUrl: "", wsUrl: "ws://127.0.0.1:1/helper/THEIRS/ws",
        }),
      );
      run(scratch);
    });
  }

  test("a command that names a simulator finds only a preview of its own set", () => {
    // A UDID another set's preview recorded; -l must not report it as running here.
    const udid = "CCCCCCCC-0000-0000-0000-000000000003";
    withSet((scratch) => {
      mkdirSync(join(scratch, "serve-sim"));
      const other = join(scratch, "other-set");
      mkdirSync(other);
      writeFileSync(
        join(scratch, "serve-sim", `server-${udid}.json`),
        JSON.stringify({ pid: process.pid, port: 1, device: udid, deviceSet: other, url: "", streamUrl: "", wsUrl: "" }),
      );
      const list = (set: string) =>
        spawnSync("bun", [cli, "--device-set", set, "--list", udid], { encoding: "utf8", env: { ...process.env, TMPDIR: scratch } });
      expect(JSON.parse(list(scratch).stdout)).toEqual({ running: false, device: udid });
      expect(JSON.parse(list(other).stdout).running).toBe(true);
    });
  });

  test("camera refuses a UDID its device set does not list, before any helper", () => {
    const udid = "CCCCCCCC-0000-0000-0000-000000000003";
    withSet((scratch) => {
      // An xcrun whose set lists `listed`, and Xcode's default set nothing;
      // --file names no file, so a camera that gets past the check stops
      // before any helper.
      const camera = (listed: string[], device = udid) => {
        const bin = join(scratch, "bin");
        mkdirSync(bin, { recursive: true });
        const devices = { devices: { "com.apple.CoreSimulator.SimRuntime.iOS-27-0": listed.map((u) => ({ udid: u, name: "x", state: "Booted" })) } };
        writeFileSync(
          join(bin, "xcrun"),
          `#!/bin/sh\nif [ "$2" = "--set" ] && [ "$3" = "${scratch}" ]; then echo '${JSON.stringify(devices)}'; else echo '{"devices":{}}'; fi\n`,
        );
        chmodSync(join(bin, "xcrun"), 0o755);
        return spawnSync(
          "bun",
          [cli, "--device-set", scratch, "camera", "com.example.app", "-d", device, "--file", join(scratch, "missing.png")],
          { encoding: "utf8", env: { ...process.env, TMPDIR: scratch, PATH: `${bin}:${process.env.PATH}` } },
        );
      };
      const refused = camera([]);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain(`${udid} is not in the selected device set`);
      // simctl reads a UDID in any case.
      for (const listed of [camera([udid]), camera([udid], udid.toLowerCase())]) {
        expect(listed.status).toBe(1);
        expect(listed.stderr).not.toContain("is not in the selected device set");
        expect(listed.stderr).toMatch(/File not found:|Failed to obtain camera dylib/);
      }
    });
  });

  test("every camera subcommand refuses a UDID its device set does not list, before any helper", () => {
    const udid = "CCCCCCCC-0000-0000-0000-000000000004";
    withSet((scratch) => {
      // An xcrun whose set lists no simulator. The helper is keyed by UDID
      // alone, so a subcommand that skips the check would reach another
      // set's helper (or report it, for `status`).
      const bin = join(scratch, "bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "xcrun"), `#!/bin/sh\necho '${JSON.stringify({ devices: {} })}'\n`);
      chmodSync(join(bin, "xcrun"), 0o755);
      for (const subcommand of [["--stop-webcam"], ["switch", "placeholder"], ["mirror", "on"], ["status"]]) {
        const result = spawnSync("bun", [cli, "--device-set", scratch, "camera", ...subcommand, "-d", udid], {
          encoding: "utf8",
          env: { ...process.env, TMPDIR: scratch, PATH: `${bin}:${process.env.PATH}` },
        });
        expect({ subcommand, status: result.status }).toEqual({ subcommand, status: 1 });
        expect(result.stderr).toContain(`${udid} is not in the selected device set`);
      }
    });
  });

  test("drives only a preview of its own device set", () => {
    withOtherSetPreview((scratch) => {
      const result = spawnSync("bun", [cli, "--device-set", scratch, "tap", "0.5", "0.5"], {
        encoding: "utf8",
        env: { ...process.env, TMPDIR: scratch },
      });
      expect(result.stderr).toContain("No serve-sim server running");
      expect(result.status).toBe(1);
    });
  });

  test("a preview that names no simulator ignores another set's previews", () => {
    // The scratch set has no simulators, so the preview stops before booting anything.
    withOtherSetPreview((scratch) => {
      // A regression would start a preview server, so it must not hang the suite.
      const result = spawnSync("bun", [cli, "--device-set", scratch], {
        encoding: "utf8",
        env: { ...process.env, TMPDIR: scratch },
        timeout: 20_000,
      });
      expect(result.stderr).toContain("No device specified and no available iOS simulator found.");
      expect(result.status).toBe(1);
    });
  });
});
