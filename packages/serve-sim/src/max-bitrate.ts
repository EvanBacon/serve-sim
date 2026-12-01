/**
 * Optional cap on the H.264 preview bitrate. The native encoder scales its
 * average bitrate with the screen's pixel rate (6–30 Mbps); this clamps that
 * for slow links or shared hosts. Unset keeps the default behavior.
 */
export const MAX_BITRATE_ENV = "SERVE_SIM_MAX_BITRATE";

const MAX_MBPS = 1000;

/** Parse a positive Mbps value (fractions allowed). Throws on anything else. */
export function parseMaxBitrateMbps(value: string): number {
  const trimmed = value.trim();
  const mbps = /^\d+(\.\d+)?$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!Number.isFinite(mbps) || mbps <= 0 || mbps > MAX_MBPS) {
    throw new Error(`Invalid max bitrate '${value}': expected Mbps between 0 and ${MAX_MBPS} (e.g. 8 or 2.5).`);
  }
  return mbps;
}

/** The cap in bits/s from SERVE_SIM_MAX_BITRATE, or undefined when unset/invalid. */
export function maxBitrateFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = console.warn,
): number | undefined {
  const raw = env[MAX_BITRATE_ENV];
  if (raw === undefined || raw.trim() === "") return undefined;
  try {
    return Math.round(parseMaxBitrateMbps(raw) * 1_000_000);
  } catch (error) {
    warn(`[serve-sim] Ignoring ${MAX_BITRATE_ENV}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

/**
 * Hand `--max-bitrate` to the in-process capture (and to a --detach child,
 * which inherits the environment) the same way the auth token travels.
 */
export function applyMaxBitrateOption(mbps: number | undefined, env: NodeJS.ProcessEnv = process.env): void {
  if (mbps !== undefined) env[MAX_BITRATE_ENV] = String(mbps);
}

/** Cap `--tunnel` / `--public-origin` apply when no cap was set explicitly. */
export const TUNNEL_DEFAULT_MAX_BITRATE_MBPS = 5;

/**
 * Pick the cap for this run: `--max-bitrate`, then a valid SERVE_SIM_MAX_BITRATE,
 * then the tunnel default. `source` says which one won ("none" = uncapped).
 * An invalid env value is warned about here only when the tunnel default replaces
 * it; otherwise it stays in the env and the capture warns when it reads it.
 */
export function resolveMaxBitrate(opts: {
  flagMbps: number | undefined;
  tunnel: boolean;
  env?: NodeJS.ProcessEnv;
  warn?: (message: string) => void;
}): { mbps: number | undefined; source: "flag" | "env" | "tunnel" | "none" } {
  if (opts.flagMbps !== undefined) return { mbps: opts.flagMbps, source: "flag" };
  let invalid: string | undefined;
  const fromEnv = maxBitrateFromEnv(opts.env ?? process.env, (message) => {
    invalid = message;
  });
  if (fromEnv !== undefined) return { mbps: fromEnv / 1_000_000, source: "env" };
  if (opts.tunnel && invalid !== undefined) (opts.warn ?? console.warn)(invalid);
  // Through a Cloudflare tunnel frames queue downstream (cloudflared / edge), so server
  // backpressure never sees a slow viewer: uncapped 17 Mbps on an 8 Mbps link hit ~28 s
  // frame age in 60 s; a 4 Mbps cap stayed ~56 ms. Normal UI (~0.3 Mbps) is unaffected.
  if (opts.tunnel) return { mbps: TUNNEL_DEFAULT_MAX_BITRATE_MBPS, source: "tunnel" };
  return { mbps: undefined, source: "none" };
}
