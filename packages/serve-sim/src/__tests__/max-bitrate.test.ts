import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { join } from "path";
import {
  MAX_BITRATE_ENV,
  TUNNEL_DEFAULT_MAX_BITRATE_MBPS,
  applyMaxBitrateOption,
  maxBitrateFromEnv,
  parseMaxBitrateMbps,
  resolveMaxBitrate,
} from "../max-bitrate";

// `--max-bitrate <Mbps>` / SERVE_SIM_MAX_BITRATE cap the resolution-scaled
// H.264 bitrate. The CLI hands the value to the in-process capture (and to a
// --detach child) through the environment; the native encoder gets bits/s.

describe("parseMaxBitrateMbps", () => {
  test("accepts integer and fractional Mbps", () => {
    expect(parseMaxBitrateMbps("8")).toBe(8);
    expect(parseMaxBitrateMbps(" 2.5 ")).toBe(2.5);
  });

  test("rejects non-positive, non-numeric, and absurd values", () => {
    for (const bad of ["", "0", "-4", "abc", "8mbps", "NaN", "Infinity", "1001"]) {
      expect(() => parseMaxBitrateMbps(bad)).toThrow();
    }
  });
});

describe("maxBitrateFromEnv", () => {
  test("is undefined when unset so the default bitrate is unchanged", () => {
    expect(maxBitrateFromEnv({})).toBeUndefined();
    expect(maxBitrateFromEnv({ [MAX_BITRATE_ENV]: "" })).toBeUndefined();
  });

  test("converts Mbps to bits per second", () => {
    expect(maxBitrateFromEnv({ [MAX_BITRATE_ENV]: "8" })).toBe(8_000_000);
    expect(maxBitrateFromEnv({ [MAX_BITRATE_ENV]: "2.5" })).toBe(2_500_000);
  });

  test("ignores an invalid value with a warning instead of failing capture", () => {
    const warnings: string[] = [];
    expect(maxBitrateFromEnv({ [MAX_BITRATE_ENV]: "fast" }, (m) => warnings.push(m))).toBeUndefined();
    expect(warnings.join("\n")).toContain(MAX_BITRATE_ENV);
  });
});

describe("applyMaxBitrateOption", () => {
  test("the CLI flag overrides the environment", () => {
    const env: NodeJS.ProcessEnv = { [MAX_BITRATE_ENV]: "20" };
    applyMaxBitrateOption(4, env);
    expect(maxBitrateFromEnv(env)).toBe(4_000_000);
  });

  test("leaves the environment alone when the flag is absent", () => {
    const env: NodeJS.ProcessEnv = { [MAX_BITRATE_ENV]: "20" };
    applyMaxBitrateOption(undefined, env);
    expect(env[MAX_BITRATE_ENV]).toBe("20");
  });
});

describe("resolveMaxBitrate", () => {
  test("an explicit --max-bitrate wins over env and the tunnel default", () => {
    expect(resolveMaxBitrate({ flagMbps: 12, tunnel: true, env: { [MAX_BITRATE_ENV]: "3" } })).toEqual({ mbps: 12, source: "flag" });
  });

  test("SERVE_SIM_MAX_BITRATE counts as explicit and beats the tunnel default", () => {
    expect(resolveMaxBitrate({ flagMbps: undefined, tunnel: true, env: { [MAX_BITRATE_ENV]: "20" } })).toEqual({ mbps: 20, source: "env" });
  });

  test("--tunnel / --public-origin cap at 5 Mbps when nothing is set", () => {
    expect(TUNNEL_DEFAULT_MAX_BITRATE_MBPS).toBe(5);
    expect(resolveMaxBitrate({ flagMbps: undefined, tunnel: true, env: {} })).toEqual({ mbps: 5, source: "tunnel" });
  });

  test("an invalid env value doesn't disable the tunnel default, and is warned about", () => {
    const warnings: string[] = [];
    const result = resolveMaxBitrate({
      flagMbps: undefined,
      tunnel: true,
      env: { [MAX_BITRATE_ENV]: "fast" },
      warn: (message) => warnings.push(message),
    });
    expect(result).toEqual({ mbps: 5, source: "tunnel" });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toStartWith(`[serve-sim] Ignoring ${MAX_BITRATE_ENV}: Invalid max bitrate 'fast'`);
  });

  test("without a tunnel an invalid env value is left for the capture to warn about", () => {
    const warnings: string[] = [];
    const result = resolveMaxBitrate({
      flagMbps: undefined,
      tunnel: false,
      env: { [MAX_BITRATE_ENV]: "fast" },
      warn: (message) => warnings.push(message),
    });
    expect(result).toEqual({ mbps: undefined, source: "none" });
    expect(warnings).toEqual([]);
  });

  test("an explicit --max-bitrate skips env validation warnings", () => {
    const warnings: string[] = [];
    resolveMaxBitrate({ flagMbps: 8, tunnel: true, env: { [MAX_BITRATE_ENV]: "fast" }, warn: (m) => warnings.push(m) });
    expect(warnings).toEqual([]);
  });

  test("stays uncapped without a tunnel or an explicit cap", () => {
    expect(resolveMaxBitrate({ flagMbps: undefined, tunnel: false, env: {} })).toEqual({ mbps: undefined, source: "none" });
  });
});

describe("serve-sim --max-bitrate", () => {
  const cli = join(import.meta.dir, "..", "index.ts");

  test("is documented in --help", () => {
    const result = spawnSync("bun", [cli, "--help"], { encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("--max-bitrate <Mbps>");
    expect(result.stdout).toContain(MAX_BITRATE_ENV);
  });

  test("rejects an invalid value before starting anything", () => {
    const result = spawnSync("bun", [cli, "--max-bitrate", "zero", "--list"], { encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("--max-bitrate");
  });
});
