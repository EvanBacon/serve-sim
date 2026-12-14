import type { IncomingMessage } from "http";
import { Readable } from "stream";

export type BodyLimit = { max: number; size: (chunk: Buffer) => number };

/**
 * POST bodies the routes cap. `/reload` only carries `{ bundleId }` and
 * counts raw bytes, so multibyte UTF-8 can't slip past; exec's cap is a
 * belt-and-braces guard so a runaway POST can't OOM the dev server, counted
 * in characters. Other routes read the whole body.
 */
const EXEC_BODY_LIMIT: BodyLimit = { max: 4 * 1024 * 1024, size: (chunk) => chunk.toString().length };
const BODY_LIMITS: Readonly<Record<string, BodyLimit>> = {
  "/reload": { max: 4 * 1024, size: (chunk) => chunk.length },
  "/exec": EXEC_BODY_LIMIT,
  "/exec/": EXEC_BODY_LIMIT,
};

/** A POST body: over its route's cap (no longer read), or read and parsed once. */
export type RequestBody =
  | { kind: "too-large" }
  | { kind: "read"; text: string; json: { ok: true; value: unknown } | { ok: false; error: unknown } };

/**
 * One request to a path simMiddleware owns, parsed once before any route
 * runs: its URL, the simulators the URL names, and its body.
 */
export interface RequestContext {
  method: string;
  rawUrl: string;
  /** The path without its query, as the routes match it. */
  url: string;
  /** `?…`, or "" when there is none. */
  search: string;
  /** The path with dot segments and `//host` collapsed. */
  pathname: string;
  /** `?device=`. */
  requestedDevice: string | null;
  /** `?device=`, else the simulator the middleware is pinned to. */
  selectedDevice: string | null;
  /** A helper route and the path it forwards to. */
  helper: { device: string | null; upstreamPath: string } | null;
  /** The simulator a helper route acts on: its own, else the selected one. */
  helperDevice: string | null;
  /** DevTools routes, which reach every simulator. */
  devtools: boolean;
  /**
   * The body, read on the first call within `limit`, else its route's cap.
   * Later calls get that same read.
   */
  body(limit?: BodyLimit): Promise<RequestBody>;
  /**
   * The request for a route that reads the body stream itself: `req` until
   * `body()` has read it (a restricted scope's check does), then `req` with
   * that body replayed, so the route does not wait on a drained stream.
   */
  stream(): IncomingMessage;
}

/**
 * An upgrade's body is the WebSocket stream, never read here. null for a URL
 * the helper routes cannot parse: new URL() rejects `//[`, and
 * decodeURIComponent() a helper path's bad escape such as `%E0`.
 */
export function requestContext(
  req: IncomingMessage,
  mount: { base: string; device: string | undefined },
  kind: "http" | "upgrade",
): RequestContext | null {
  const rawUrl = req.url ?? "";
  const qIndex = rawUrl.indexOf("?");
  const url = qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex);
  const pathname = requestPathname(rawUrl);
  const requestedDevice = queryDevice(rawUrl);
  const selectedDevice = requestedDevice ?? mount.device ?? null;
  let helper: RequestContext["helper"];
  try {
    helper = helperProxyTarget(rawUrl, helperProxyPrefix(mount.base));
  } catch {
    return null;
  }
  let body: Promise<RequestBody> | null = null;
  let read: RequestBody | null = null;
  return {
    method: (req.method ?? "GET").toUpperCase(),
    rawUrl,
    url,
    search: qIndex === -1 ? "" : rawUrl.slice(qIndex),
    pathname,
    requestedDevice,
    selectedDevice,
    helper,
    helperDevice: helper ? helper.device ?? selectedDevice : null,
    devtools: pathname.startsWith(`${mount.base}/devtools`),
    body: (limit) => (body ??= (kind === "upgrade"
      ? Promise.resolve(parsedBody(""))
      : readBody(req, limit ?? BODY_LIMITS[url.slice(mount.base.length)])
    ).then((result) => (read = result))),
    stream: () => (read?.kind === "read" ? replayed(req, read.text) : req),
  };
}

const BODY_EVENTS = new Set<string | symbol>(["data", "end", "readable"]);
const LISTENER_METHODS = new Set<string | symbol>(["on", "once", "off", "addListener", "removeListener", "prependListener"]);

/**
 * `req` with its already-read body readable again: the body's events and
 * stream methods come from the replay, every other event (`aborted`,
 * `close`) and field (headers, url, socket) from `req`.
 */
function replayed(req: IncomingMessage, text: string): IncomingMessage {
  const replay = Readable.from(text ? [Buffer.from(text, "utf8")] : []);
  const proxy: IncomingMessage = new Proxy(replay, {
    get: (target, property) => {
      if (LISTENER_METHODS.has(property)) {
        return (event: string | symbol, listener: (...args: unknown[]) => void) => {
          const emitter = BODY_EVENTS.has(event) ? target : req;
          (emitter[property as "on"] as (e: string | symbol, l: (...args: unknown[]) => void) => unknown).call(emitter, event, listener);
          return proxy;
        };
      }
      return property in target ? Reflect.get(target, property) : Reflect.get(req, property);
    },
  }) as unknown as IncomingMessage;
  return proxy;
}

/** The parsed JSON body; throws its parse error, or for a body over the cap. */
export function jsonValue(body: RequestBody): unknown {
  if (body.kind === "too-large") throw new Error("Body too large");
  if (!body.json.ok) throw body.json.error;
  return body.json.value;
}

/** Read the body; past `limit`, resolve at once and drop the rest. */
function readBody(req: IncomingMessage, limit: BodyLimit | undefined): Promise<RequestBody> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk: Buffer | string) => {
      if (tooLarge) return;
      const data = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += limit?.size(data) ?? 0;
      if (limit && size > limit.max) {
        tooLarge = true;
        chunks.length = 0;
        resolve({ kind: "too-large" });
        return;
      }
      chunks.push(data);
    });
    req.on("end", () => {
      if (!tooLarge) resolve(parsedBody(Buffer.concat(chunks).toString("utf8")));
    });
  });
}

function parsedBody(text: string): RequestBody {
  try {
    return { kind: "read", text, json: { ok: true, value: JSON.parse(text) } };
  } catch (error) {
    return { kind: "read", text, json: { ok: false, error } };
  }
}

function queryDevice(rawUrl: string): string | null {
  const qIndex = rawUrl.indexOf("?");
  if (qIndex === -1) return null;
  return new URLSearchParams(rawUrl.slice(qIndex + 1)).get("device");
}

function helperProxyPrefix(base: string): string {
  return `${base === "/" ? "" : base}/helper`;
}

/** Pathname the routers already match on (dot-segments / `//host` collapsed). */
export function requestPathname(rawUrl: string): string {
  try {
    return new URL(rawUrl || "/", "http://serve-sim.local").pathname;
  } catch {
    const q = rawUrl.indexOf("?");
    return q === -1 ? rawUrl || "/" : rawUrl.slice(0, q) || "/";
  }
}

function helperProxyTarget(rawUrl: string, prefix: string): { device: string | null; upstreamPath: string } | null {
  const parsed = new URL(rawUrl, "http://serve-sim.local");
  if (parsed.pathname !== prefix && !parsed.pathname.startsWith(`${prefix}/`)) {
    return null;
  }
  const rawSuffix = parsed.pathname.slice(prefix.length);
  const segments = rawSuffix.replace(/^\/+/, "").split("/").filter(Boolean);
  const directHelperEndpoints = new Set([
    "ax",
    "buffer",
    "config",
    "foreground",
    "health",
    "recording",
    "stream.avcc",
    "stream.mjpeg",
    "stream.3d.mjpeg",
    "ws",
  ]);
  let device = parsed.searchParams.get("device");
  let upstreamSegments = segments;
  if (segments[0] && !directHelperEndpoints.has(segments[0])) {
    device = decodeURIComponent(segments[0]);
    upstreamSegments = segments.slice(1);
  }
  const suffix = upstreamSegments.length > 0 ? `/${upstreamSegments.join("/")}` : "/";
  parsed.searchParams.delete("device");
  return { device, upstreamPath: `${suffix}${parsed.search}` };
}
