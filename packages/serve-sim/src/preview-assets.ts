/**
 * Cacheable, compressed delivery for the preview page.
 *
 * The build inlines the whole client (≈330 KB JS, ≈70 KB CSS, a base64
 * favicon) into one HTML document that is served `no-store` because it also
 * carries the per-request `window.__SIM_PREVIEW__` config. Uncompressed, that
 * is ~490 KB on every load — painful over `--tunnel` and on mobile links.
 *
 * {@link splitPreviewHtml} moves the tagged inline blocks (`data-sim-asset`,
 * see build.ts) out into content-hashed files the browser caches as
 * immutable, leaving a small page shell. {@link sendStatic} serves bodies
 * brotli/gzip-compressed when the client accepts it, with an ETag so a
 * revalidation is a bodyless 304.
 */
import { createHash } from "crypto";
import type { IncomingMessage, ServerResponse } from "http";
import { brotliCompress, constants as zlibConstants, gzip } from "zlib";

export interface PreviewAsset {
  /** File name under the asset base, e.g. `client.3f2a91c0d4e5.js`. */
  name: string;
  contentType: string;
  body: Buffer;
  etag: string;
}

export interface PreviewPage {
  /** The page with tagged blocks replaced by references to {@link assets}. */
  shell: string;
  /** Keyed by {@link PreviewAsset.name}. */
  assets: Map<string, PreviewAsset>;
}

export type ContentEncoding = "br" | "gzip";

/** Below this, compression saves less than the header overhead. */
const MIN_COMPRESS_BYTES = 1024;

/** Immutable for a year; `private` keeps shared caches (CDN edges in front of a tunnel) from storing auth-gated bytes. */
export const IMMUTABLE_ASSET_CACHE_CONTROL = "private, max-age=31536000, immutable";

const MIME: Record<string, string> = {
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  ico: "image/x-icon",
};

function etagFor(body: Buffer): string {
  return `"${createHash("sha256").update(body).digest("base64url").slice(0, 22)}"`;
}

function makeAsset(stem: string, ext: string, body: Buffer): PreviewAsset {
  const hash = createHash("sha256").update(body).digest("hex").slice(0, 12);
  return { name: `${stem}.${hash}.${ext}`, contentType: MIME[ext] ?? "application/octet-stream", body, etag: etagFor(body) };
}

function splitName(name: string): { stem: string; ext: string } | null {
  const m = /^([a-z0-9-]+)\.([a-z0-9]+)$/i.exec(name);
  return m ? { stem: m[1]!, ext: m[2]!.toLowerCase() } : null;
}

const INLINE_SCRIPT_RE = /<script type="module" data-sim-asset="([^"]+)">([\s\S]*?)<\/script>/g;
const INLINE_STYLE_RE = /<style data-sim-asset="([^"]+)">([\s\S]*?)<\/style>/g;
const DATA_URI_LINK_RE = /<link ([^>]*?)data-sim-asset="([^"]+)" href="data:[^;,"]+;base64,([A-Za-z0-9+/=]+)">/g;

/**
 * Extract every `data-sim-asset` block from `html`. `assetBase` is the URL
 * prefix the assets are served under (ends with `/`). HTML without tagged
 * blocks comes back unchanged with no assets.
 */
export function splitPreviewHtml(html: string, assetBase: string): PreviewPage {
  const assets = new Map<string, PreviewAsset>();
  const add = (name: string, body: Buffer): PreviewAsset | null => {
    const parts = splitName(name);
    if (!parts) return null;
    const asset = makeAsset(parts.stem, parts.ext, body);
    assets.set(asset.name, asset);
    return asset;
  };
  // Replacement callbacks (not strings) so `$` in bundled code is literal.
  let shell = html.replace(INLINE_SCRIPT_RE, (whole, name: string, code: string) => {
    // The build escapes `</script>` as `<\/script>` for inlining; in a
    // standalone module `\/` is just `/` inside strings and regexes.
    const asset = add(name, Buffer.from(code, "utf8"));
    return asset ? `<script type="module" src="${assetBase}${asset.name}"></script>` : whole;
  });
  shell = shell.replace(INLINE_STYLE_RE, (whole, name: string, css: string) => {
    const asset = add(name, Buffer.from(css, "utf8"));
    return asset ? `<link rel="stylesheet" href="${assetBase}${asset.name}">` : whole;
  });
  shell = shell.replace(DATA_URI_LINK_RE, (whole, attrs: string, name: string, b64: string) => {
    const asset = add(name, Buffer.from(b64, "base64"));
    return asset ? `<link ${attrs}href="${assetBase}${asset.name}">` : whole;
  });
  return { shell, assets };
}

/**
 * The best encoding `accept-encoding` allows: brotli, then gzip, else none.
 * Honors `;q=0` refusals (including via `*`).
 */
export function negotiateEncoding(acceptEncoding: string | string[] | undefined): ContentEncoding | null {
  const header = Array.isArray(acceptEncoding) ? acceptEncoding.join(",") : acceptEncoding ?? "";
  const q = new Map<string, number>();
  for (const part of header.split(",")) {
    const [token, ...params] = part.trim().toLowerCase().split(";");
    if (!token) continue;
    const qParam = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    const value = qParam ? Number(qParam.slice(2)) : 1;
    q.set(token, Number.isFinite(value) ? value : 0);
  }
  const allowed = (enc: string) => (q.get(enc) ?? q.get("*") ?? 0) > 0;
  if (allowed("br")) return "br";
  if (allowed("gzip")) return "gzip";
  return null;
}

function compressNow(body: Buffer, encoding: ContentEncoding, quality: "max" | "fast"): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const done = (err: Error | null, out: Buffer) => (err ? reject(err) : resolve(out));
    if (encoding === "br") {
      brotliCompress(body, {
        params: {
          [zlibConstants.BROTLI_PARAM_QUALITY]: quality === "max" ? zlibConstants.BROTLI_MAX_QUALITY : 5,
          [zlibConstants.BROTLI_PARAM_SIZE_HINT]: body.length,
          [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
        },
      }, done);
    } else {
      gzip(body, { level: quality === "max" ? 9 : 6 }, done);
    }
  });
}

// Immutable assets compress once per process (max quality, off the event
// loop); keyed by content-hashed name so every middleware instance shares it.
const compressedAssets = new Map<string, Promise<Buffer>>();

function compressedAsset(asset: PreviewAsset, encoding: ContentEncoding): Promise<Buffer> {
  const key = `${asset.name}:${encoding}`;
  let pending = compressedAssets.get(key);
  if (!pending) {
    pending = compressNow(asset.body, encoding, "max");
    // Don't cache a failure; the next request retries (and falls back to identity).
    pending.catch(() => compressedAssets.delete(key));
    compressedAssets.set(key, pending);
  }
  return pending;
}

/** Start compressing text assets in the background so the first page load doesn't wait for brotli. */
export function warmPreviewAssets(page: PreviewPage): void {
  for (const asset of page.assets.values()) {
    if (!isCompressible(asset.contentType) || asset.body.length < MIN_COMPRESS_BYTES) continue;
    for (const encoding of ["br", "gzip"] as const) compressedAsset(asset, encoding).catch(() => {});
  }
}

function isCompressible(contentType: string): boolean {
  return /^(text\/|application\/(json|javascript))/i.test(contentType);
}

function etagMatches(ifNoneMatch: string | string[] | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const header = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(",") : ifNoneMatch;
  return header.split(",").some((tag) => {
    const t = tag.trim().replace(/^W\//, "");
    return t === "*" || t === etag;
  });
}

type StaticBody = {
  body: Buffer;
  contentType: string;
  cacheControl: string;
  /** Set for immutable assets: cached max-quality compression + 304 revalidation. */
  asset?: PreviewAsset;
  headers?: Record<string, string>;
};

/**
 * Write `body` with content negotiation. Immutable assets reuse their cached
 * max-quality compression and answer `If-None-Match` with 304; other bodies
 * (the per-request page shell) compress per response at a fast level.
 */
export async function sendStatic(
  req: Pick<IncomingMessage, "headers" | "method">,
  res: ServerResponse,
  opts: StaticBody,
): Promise<void> {
  const headers: Record<string, string> = {
    "Content-Type": opts.contentType,
    "Cache-Control": opts.cacheControl,
    ...opts.headers,
  };
  if (opts.asset) {
    headers.ETag = opts.asset.etag;
    if (etagMatches(req.headers["if-none-match"], opts.asset.etag)) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
  }
  let payload = opts.body;
  if (isCompressible(opts.contentType) && opts.body.length >= MIN_COMPRESS_BYTES) {
    headers.Vary = "Accept-Encoding";
    const encoding = negotiateEncoding(req.headers["accept-encoding"]);
    if (encoding) {
      try {
        payload = opts.asset
          ? await compressedAsset(opts.asset, encoding)
          : await compressNow(opts.body, encoding, "fast");
        headers["Content-Encoding"] = encoding;
      } catch {
        payload = opts.body;
      }
    }
  }
  if (res.writableEnded || res.destroyed) return;
  headers["Content-Length"] = String(payload.length);
  res.writeHead(200, headers);
  res.end((req.method ?? "GET").toUpperCase() === "HEAD" ? undefined : payload);
}
