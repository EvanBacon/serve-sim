import { describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  DARWIN_INTEGRATION_TEST_FILES,
  SIM_E2E_TEST_FILES,
  SIM_SHUTDOWN_E2E_TEST_FILE,
  bootstatusOutcome,
  describeSimulatorState,
  elapsedLine,
  isDarwinSkipPath,
  isDarwinTestFile,
  needsDarwinE2E,
} from "../ci-test-plan";

const REPO = join(import.meta.dir, "../../../..");

function workflow(name: string): string {
  return readFileSync(join(REPO, ".github/workflows", name), "utf-8");
}

function actionYml(): string {
  return readFileSync(join(REPO, ".github/actions/build-serve-sim-for-ci/action.yml"), "utf-8");
}

describe("Darwin vs unit test plan", () => {
  test("every listed Darwin file exists", () => {
    for (const file of [...SIM_E2E_TEST_FILES, ...DARWIN_INTEGRATION_TEST_FILES, SIM_SHUTDOWN_E2E_TEST_FILE]) {
      expect(existsSync(join(REPO, file))).toBe(true);
    }
  });

  test("listed files are classified as Darwin tests", () => {
    for (const file of SIM_E2E_TEST_FILES) expect(isDarwinTestFile(file)).toBe(true);
    expect(isDarwinTestFile(DARWIN_INTEGRATION_TEST_FILES[0]!)).toBe(true);
    expect(isDarwinTestFile(SIM_SHUTDOWN_E2E_TEST_FILE)).toBe(true);
    expect(isDarwinTestFile("packages/serve-sim/src/__tests__/ports.test.ts")).toBe(false);
  });

  test("client/docs/unit-only diffs skip Darwin e2e; native/sim paths do not", () => {
    expect(needsDarwinE2E(["packages/serve-sim/src/client/client.tsx"])).toBe(false);
    expect(needsDarwinE2E(["packages/serve-sim/src/__tests__/ports.test.ts"])).toBe(false);
    expect(needsDarwinE2E(["packages/serve-sim/src/__tests__/grid-panel.test.tsx"])).toBe(false);
    expect(needsDarwinE2E(["README.md", "packages/serve-sim/docs/scroll-injection-devicehub.md"])).toBe(false);
    expect(needsDarwinE2E(["packages/serve-sim/Sources/SimNative/HIDInjector.swift"])).toBe(true);
    expect(needsDarwinE2E(["packages/serve-sim/src/middleware.ts"])).toBe(true);
    expect(needsDarwinE2E(["packages/serve-sim/src/__tests__/idle-floor.test.ts"])).toBe(true);
    expect(needsDarwinE2E([
      "packages/serve-sim/src/client/client.tsx",
      "packages/serve-sim/src/native.ts",
    ])).toBe(true);
    expect(isDarwinSkipPath("packages/serve-sim/src/client/utils/hid.ts")).toBe(true);
  });
});

describe("CI workflow factory invariants", () => {
  test("Ubuntu unit job has no --max-concurrency=1", () => {
    const unit = workflow("serve-sim-unit.yml");
    expect(unit).toMatch(/runs-on:\s*ubuntu-latest/);
    expect(unit).toMatch(/bun test packages\/serve-sim\/src\/__tests__\//);
    expect(unit).not.toMatch(/max-concurrency=1/);
    expect(unit).toContain(".bun-version");
    expect(unit).toMatch(/contents:\s*read/);
    expect(unit).toMatch(/persist-credentials:\s*false/);
  });

  test("macOS e2e uses the per-file runner, not a serial full-tree bun test", () => {
    const sim = workflow("sim-test.yml");
    expect(sim).toMatch(/runs-on:\s*macos-26/);
    expect(sim).toContain("scripts/run-sim-e2e.ts");
    expect(sim).not.toMatch(/bun test --max-concurrency=1 packages\/serve-sim\/src\/__tests__\//);
    const runner = readFileSync(join(REPO, "packages/serve-sim/scripts/run-sim-e2e.ts"), "utf-8");
    expect(runner).toContain("--max-concurrency=1");
    expect(runner).toContain("DARWIN_INTEGRATION_TEST_FILES");
    expect(runner).toMatch(/bootstatus[\s\S]*status !== 0/);
    expect(runner).toContain("Simulator reboot failed; not retrying");
  });

  test("a failed reboot logs per-step durations and the simulator's real state", () => {
    // bootstatus timed out on CI (status null) but not locally; the log must
    // say how long each step took and what simctl list reported at the time.
    const runner = readFileSync(join(REPO, "packages/serve-sim/scripts/run-sim-e2e.ts"), "utf-8");
    const reboot = runner.slice(runner.indexOf("function rebootSimulator"), runner.indexOf("for (const file of"));
    for (const step of ["shutdown", "boot", "bootstatus"]) {
      expect(reboot).toContain(`timed("${step}"`);
    }
    expect(reboot).toMatch(/bootstatus[\s\S]*signal[\s\S]*simulatorState\(listDevices\(\)\)/);
    expect(runner).toMatch(/function simulatorState[\s\S]*describeSimulatorState\(/);
  });

  test("describeSimulatorState reports the device's state, availability and runtime", () => {
    const list = JSON.stringify({
      devices: {
        "com.apple.CoreSimulator.SimRuntime.iOS-27-2": [
          { name: "Other", udid: "OTHER", state: "Shutdown", isAvailable: true },
          { name: "iPhone 17 Pro", udid: "UDID-1", state: "Booted", isAvailable: true },
        ],
      },
    });
    expect(describeSimulatorState(list, "UDID-1")).toBe(
      "UDID-1 state=Booted isAvailable=true runtime=com.apple.CoreSimulator.SimRuntime.iOS-27-2",
    );
    expect(describeSimulatorState(list, "MISSING")).toBe("MISSING not listed by simctl");
    expect(describeSimulatorState("not json", "UDID-1")).toMatch(/^UDID-1 state unknown \(unparseable simctl list output/);
    expect(describeSimulatorState("null", "UDID-1")).toMatch(/^UDID-1 state unknown/);
    expect(describeSimulatorState('{"devices":{"r":"x","s":[null]}}', "UDID-1")).toBe("UDID-1 not listed by simctl");
  });

  test("bootstatus failing on a Booted device falls back to a bounded readiness probe", () => {
    // CI: bootstatus hung until SIGTERM while simctl list said Booted.
    const runner = readFileSync(join(REPO, "packages/serve-sim/scripts/run-sim-e2e.ts"), "utf-8");
    const reboot = runner.slice(runner.indexOf("function rebootSimulator"), runner.indexOf("for (const file of"));
    expect(reboot).toMatch(/bootstatusOutcome\(bootstatus\.status, listJson, udid\) !== "probe"/);
    // CI: after the SIGTERM the one `simctl list` failed too, so the probe never ran.
    expect(reboot).toMatch(/const listJson = listDevicesRetrying\(\)[\s\S]*bootstatusOutcome\(bootstatus\.status, listJson, udid\)/);
    expect(runner).toMatch(/function listDevicesRetrying\([^)]*\)[^{]*\{[\s\S]*for \([\s\S]*listDevices\([^)]*\)[\s\S]*attempt >= attempts/);
    expect(reboot).toContain("probeReady()");
    expect(reboot).toContain("overriding bootstatus");
    expect(runner).toMatch(/function probeReady[\s\S]*"spawn", udid[\s\S]*timeout: Math\.min\(10_000, Math\.max\(1_000, deadline - Date\.now\(\)\)\)/);
    expect(runner).toMatch(/function probeReady\(\)[^{]*\{\s*const deadline = Date\.now\(\) \+ 30_000/);
  });

  test("bootstatusOutcome probes only when simctl list reports the device Booted", () => {
    const list = (state: string) =>
      JSON.stringify({ devices: { "com.apple.CoreSimulator.SimRuntime.iOS-26-4": [{ udid: "U", state, isAvailable: true }] } });
    expect(bootstatusOutcome(0, undefined, "U")).toBe("ready");
    expect(bootstatusOutcome(0, list("Shutdown"), "U")).toBe("ready");
    // Killed by the timeout (status null) or a non-zero exit, device Booted.
    expect(bootstatusOutcome(null, list("Booted"), "U")).toBe("probe");
    expect(bootstatusOutcome(1, list("Booted"), "U")).toBe("probe");
    expect(bootstatusOutcome(null, list("Booting"), "U")).toBe("fail");
    expect(bootstatusOutcome(null, list("Shutdown"), "U")).toBe("fail");
    expect(bootstatusOutcome(null, list("Booted"), "OTHER")).toBe("fail");
    expect(bootstatusOutcome(null, undefined, "U")).toBe("fail");
    expect(bootstatusOutcome(null, "not json", "U")).toBe("fail");
  });

  test("elapsedLine reports a file's time and the runner's total against the job budget", () => {
    // CI: a camera retry plus the shutdown e2e ran the job into its 25-minute
    // timeout with no running total in the log.
    expect(elapsedLine("a.test.ts attempt 1", 75_400, 312_000, 25 * 60_000)).toBe(
      "::notice title=sim e2e timing::a.test.ts attempt 1 took 75.4s; runner total 5m12s of the 25m job budget (21%)",
    );
    expect(elapsedLine("b.test.ts retry", 1_000, 24 * 60_000, 25 * 60_000)).toBe(
      "::warning title=sim e2e timing::b.test.ts retry took 1.0s; runner total 24m00s of the 25m job budget (96%)",
    );
  });

  test("the runner logs elapsed time for every e2e attempt", () => {
    const runner = readFileSync(join(REPO, "packages/serve-sim/scripts/run-sim-e2e.ts"), "utf-8");
    const run = runner.slice(runner.indexOf("function runBunTest"), runner.indexOf("function alreadyBooted"));
    expect(run).toContain("elapsedLine(");
    expect(runner).toMatch(/JOB_BUDGET_MS = 25 \* 60_000/);
    expect(workflow("sim-test.yml")).toMatch(/timeout-minutes: 25\b/);
  });

  test("the shutdown e2e runs last, opted in on the CI-owned simulator", () => {
    // It shuts down and reboots its simulator, so nothing may run after it, and
    // without SERVE_SIM_E2E_SHUTDOWN_UDID it would only ever skip.
    expect(SIM_E2E_TEST_FILES as readonly string[]).not.toContain(SIM_SHUTDOWN_E2E_TEST_FILE);
    const runner = readFileSync(join(REPO, "packages/serve-sim/scripts/run-sim-e2e.ts"), "utf-8");
    const optIn = runner.indexOf("SERVE_SIM_E2E_SHUTDOWN_UDID: udid");
    expect(optIn).toBeGreaterThan(runner.indexOf("for (const file of SIM_E2E_TEST_FILES)"));
    expect(optIn).toBeGreaterThan(runner.indexOf("for (const file of DARWIN_INTEGRATION_TEST_FILES)"));
    expect(runner.indexOf("SIM_SHUTDOWN_E2E_TEST_FILE", optIn - 400)).toBeGreaterThan(-1);
    // The workflow shuts that simulator down afterwards regardless.
    const sim = workflow("sim-test.yml");
    expect(sim).toMatch(/if: always\(\) && steps\.ci-build\.outputs\.udid != ''\s*\n\s*run: xcrun simctl shutdown "\$\{\{ steps\.ci-build\.outputs\.udid \}\}"/);
  });

  test("sim-test.yml path filters include every Darwin test file and exclude client-only", () => {
    const sim = workflow("sim-test.yml");
    for (const file of [...SIM_E2E_TEST_FILES, ...DARWIN_INTEGRATION_TEST_FILES, SIM_SHUTDOWN_E2E_TEST_FILE]) {
      expect(sim).toContain(file);
    }
    expect(sim).toContain("packages/serve-sim/src/*.ts");
    expect(sim).toContain("packages/serve-sim/Sources/**");
    expect(sim).toContain(".bun-version");
    expect(sim).toMatch(/contents:\s*read/);
    expect(sim).toMatch(/persist-credentials:\s*false/);
    expect(sim).not.toMatch(/packages\/serve-sim\/src\/client\/\*\*/);
  });

  test("CI test builds are arm64; npm publish stays universal", () => {
    const action = actionYml();
    expect(action).toMatch(/default:\s*arm64/);
    expect(action).toContain("SERVE_SIM_ARCH");
    expect(action).not.toContain("actions/cache");

    const sim = workflow("sim-test.yml");
    expect(sim).toMatch(/arch:\s*arm64/);
    const simDarwin = sim.split("serve-sim Darwin tests")[1] ?? "";
    expect(simDarwin).toMatch(/SERVE_SIM_ARCH:\s*arm64/);

    for (const name of ["publish.yml", "publish-stable.yml"] as const) {
      const yml = workflow(name);
      expect(yml).toContain("build-serve-sim-for-ci");
      expect(yml).toMatch(/arch:\s*arm64/);
      const darwinStep = (yml.split("serve-sim Darwin tests")[1] ?? "").split("Build and publish")[0] ?? "";
      expect(darwinStep).toMatch(/SERVE_SIM_ARCH:\s*arm64/);
      const publishStep = yml.split("Build and publish")[1] ?? "";
      expect(publishStep).toMatch(/bun run build/);
      expect(publishStep).not.toMatch(/SERVE_SIM_ARCH:\s*arm64/);
    }
  });

  test("simulator boot overlaps the native build", () => {
    const action = actionYml();
    const startIdx = action.indexOf("- name: Start iOS simulator boot");
    const buildIdx = action.indexOf("- name: Build serve-sim");
    const waitIdx = action.indexOf("- name: Wait for iOS simulator");
    expect(startIdx).toBeGreaterThanOrEqual(0);
    expect(buildIdx).toBeGreaterThan(startIdx);
    expect(waitIdx).toBeGreaterThan(buildIdx);
  });

  test("boot-ios-simulator.sh resolves a matching UDID, not the first globally booted device", () => {
    const boot = readFileSync(join(REPO, ".github/scripts/boot-ios-simulator.sh"), "utf-8");
    expect(boot).toContain("d.name !== name");
    expect(boot).toContain('simctl boot "$CANDIDATE"');
    expect(boot).not.toMatch(/for \(const d of devs\) \{ console\.log\(d\.udid\); process\.exit\(0\); \}/);

    const dir = mkdtempSync(join(tmpdir(), "serve-sim-devices-"));
    const jsonPath = join(dir, "devices.json");
    writeFileSync(jsonPath, JSON.stringify({
      devices: {
        "com.apple.CoreSimulator.SimRuntime.iOS-18-4": [
          { name: "iPhone 15", udid: "UDID-15", state: "Shutdown", isAvailable: true },
          { name: "iPhone 16 Pro", udid: "UDID-16-PRO", state: "Shutdown", isAvailable: true },
        ],
        "com.apple.CoreSimulator.SimRuntime.watchOS-11-4": [
          { name: "Apple Watch", udid: "UDID-WATCH-BOOTED", state: "Booted", isAvailable: true },
        ],
      },
    }));
    const resolved = execFileSync("bash", [
      join(REPO, ".github/scripts/boot-ios-simulator.sh"),
      "--resolve-udid",
      "iPhone 16 Pro",
    ], {
      encoding: "utf-8",
      env: {
        ...process.env,
        SERVE_SIM_DEVICES_JSON: jsonPath,
        SERVE_SIM_BOOT_DIR: dir,
      },
    }).trim();
    expect(resolved).toBe("UDID-16-PRO");
    rmSync(dir, { recursive: true, force: true });
  });

  test("wait-ios-simulator.sh succeeds on a done marker and fails on failed/timeout", () => {
    const wait = join(REPO, ".github/scripts/wait-ios-simulator.sh");
    const dir = mkdtempSync(join(tmpdir(), "serve-sim-boot-"));
    writeFileSync(join(dir, "udid"), "TEST-UDID\n");
    writeFileSync(join(dir, "done"), "");
    const ok = execFileSync("bash", [wait], {
      encoding: "utf-8",
      env: { ...process.env, SERVE_SIM_BOOT_DIR: dir },
    });
    expect(ok).toContain("TEST-UDID");

    rmSync(join(dir, "done"));
    writeFileSync(join(dir, "failed"), "");
    writeFileSync(join(dir, "log"), "boom\n");
    expect(() =>
      execFileSync("bash", [wait], {
        env: { ...process.env, SERVE_SIM_BOOT_DIR: dir },
      }),
    ).toThrow();

    rmSync(join(dir, "failed"));
    try {
      execFileSync("bash", [wait], {
        encoding: "utf-8",
        env: {
          ...process.env,
          SERVE_SIM_BOOT_DIR: dir,
          SERVE_SIM_BOOT_TIMEOUT_SEC: "0",
        },
      });
      throw new Error("expected wait-ios-simulator.sh to time out");
    } catch (error) {
      const err = error as { message?: string; stderr?: string };
      expect(`${err.stderr ?? ""}\n${err.message ?? ""}`).toMatch(/Timed out/);
    }
  });

  test("every file under src/__tests__ is either a Darwin e2e/integration test or a unit test", () => {
    const dir = join(REPO, "packages/serve-sim/src/__tests__");
    const files = readdirSync(dir).filter((f) => f.endsWith(".ts") || f.endsWith(".tsx"));
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      const rel = `packages/serve-sim/src/__tests__/${file}`;
      if (file.includes(".e2e.") || file.endsWith("-sim.test.ts") || file.includes(".integration.")) {
        expect(isDarwinTestFile(rel)).toBe(true);
      }
    }
    // Named e2e/sim/integration files must not be forgotten if someone adds one.
    for (const file of files) {
      if (/\.e2e\.test\.tsx?$/.test(file) || /-sim\.test\.tsx?$/.test(file) || /\.integration\.test\.tsx?$/.test(file)) {
        expect(isDarwinTestFile(`packages/serve-sim/src/__tests__/${file}`)).toBe(true);
      }
    }
  });
});
