import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { brotliDecompressSync, gunzipSync } from "zlib";
import {
  IMMUTABLE_ASSET_CACHE_CONTROL,
  negotiateEncoding,
  sendStatic,
  splitPreviewHtml,
  type PreviewPage,
} from "../preview-assets";

const JS = `const a = "<\\/script>"; console.log(a, "$&", "$1"); ${"x".repeat(4000)}`;
const CSS = `.a{color:red}${".b{margin:0}".repeat(400)}`;
const ICO = Buffer.from([0, 0, 1, 0, 1, 0, 16, 16]);

// Shape of the page build.ts emits.
const HTML = `<!doctype html>
<html><head>
<script>/* theme boot */</script>
<link rel="icon" type="image/x-icon" data-sim-asset="favicon.ico" href="data:image/x-icon;base64,${ICO.toString("base64")}">
<style>*{box-sizing:border-box}</style>
<style data-sim-asset="styles.css">${CSS}</style>
</head><body>
<div id="root"></div>
<!--__SIM_PREVIEW_CONFIG__-->
<script type="module" data-sim-asset="client.js">${JS}</script>
</body></html>`;

describe("splitPreviewHtml", () => {
  const page = splitPreviewHtml(HTML, "/.sim/assets/");
  const byExt = (ext: string) => [...page.assets.values()].find((a) => a.name.endsWith(`.${ext}`))!;

  test("moves tagged blocks into content-hashed assets", () => {
    expect(page.assets.size).toBe(3);
    expect(byExt("js").name).toMatch(/^client\.[0-9a-f]{12}\.js$/);
    expect(byExt("js").body.toString()).toBe(JS);
    expect(byExt("js").contentType).toBe("text/javascript; charset=utf-8");
    expect(byExt("css").body.toString()).toBe(CSS);
    expect(byExt("ico").body.equals(ICO)).toBe(true);
    expect(byExt("ico").contentType).toBe("image/x-icon");
  });

  test("leaves a small shell referencing the assets, keeping the config slot and untagged inline blocks", () => {
    expect(page.shell).toContain(`<script type="module" src="/.sim/assets/${byExt("js").name}"></script>`);
    expect(page.shell).toContain(`<link rel="stylesheet" href="/.sim/assets/${byExt("css").name}">`);
    expect(page.shell).toContain(`<link rel="icon" type="image/x-icon" href="/.sim/assets/${byExt("ico").name}">`);
    expect(page.shell).toContain("<!--__SIM_PREVIEW_CONFIG__-->");
    expect(page.shell).toContain("<script>/* theme boot */</script>");
    expect(page.shell).toContain("<style>*{box-sizing:border-box}</style>");
    expect(page.shell).not.toContain("data:image");
    expect(page.shell.length).toBeLessThan(800);
  });

  test("names change with content and are stable otherwise", () => {
    expect(splitPreviewHtml(HTML, "/assets/").assets.has(byExt("js").name)).toBe(true);
    const changed = splitPreviewHtml(HTML.replace(JS, `${JS};1`), "/assets/");
    expect(changed.assets.has(byExt("js").name)).toBe(false);
  });

  test("untagged HTML passes through unchanged", () => {
    const plain = "<!doctype html><html><head><!--__SIM_PREVIEW_CONFIG__--></head></html>";
    expect(splitPreviewHtml(plain, "/assets/")).toEqual({ shell: plain, assets: new Map() });
  });
});

describe("negotiateEncoding", () => {
  test("prefers brotli, then gzip", () => {
    expect(negotiateEncoding("gzip, deflate, br, zstd")).toBe("br");
    expect(negotiateEncoding("gzip, deflate")).toBe("gzip");
    expect(negotiateEncoding(["gzip", "br"])).toBe("br");
  });
  test("honors q=0 and wildcards", () => {
    expect(negotiateEncoding("br;q=0, gzip")).toBe("gzip");
    expect(negotiateEncoding("*")).toBe("br");
    expect(negotiateEncoding("*;q=0, gzip;q=0.5")).toBe("gzip");
    expect(negotiateEncoding("identity")).toBeNull();
    expect(negotiateEncoding(undefined)).toBeNull();
    expect(negotiateEncoding("")).toBeNull();
  });
});

describe("sendStatic", () => {
  let server: Server;
  let origin: string;
  let page: PreviewPage;
  const shellBody = Buffer.from(`<!doctype html>${"<p>hi</p>".repeat(300)}`);

  beforeAll(async () => {
    page = splitPreviewHtml(HTML, "/assets/");
    server = createServer((req, res) => {
      if (req.url === "/") {
        void sendStatic(req, res, { body: shellBody, contentType: "text/html; charset=utf-8", cacheControl: "no-store" });
        return;
      }
      const asset = page.assets.get(req.url!.slice("/assets/".length));
      if (!asset) { res.writeHead(404).end(); return; }
      void sendStatic(req, res, { body: asset.body, contentType: asset.contentType, cacheControl: IMMUTABLE_ASSET_CACHE_CONTROL, asset });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));

  // Raw fetch via node:http so the body is not transparently decompressed.
  async function get(path: string, headers: Record<string, string> = {}, method = "GET") {
    const { request } = await import("http");
    return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
      const req = request(`${origin}${path}`, { headers, method }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on("error", reject);
      req.end();
    });
  }
  const jsPath = () => `/assets/${[...page.assets.keys()].find((n) => n.endsWith(".js"))}`;

  test("serves immutable assets brotli-compressed with an ETag", async () => {
    const res = await get(jsPath(), { "accept-encoding": "gzip, br" });
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("br");
    expect(res.headers["cache-control"]).toBe(IMMUTABLE_ASSET_CACHE_CONTROL);
    expect(res.headers.vary).toBe("Accept-Encoding");
    expect(res.headers.etag).toMatch(/^".+"$/);
    expect(Number(res.headers["content-length"])).toBe(res.body.length);
    expect(res.body.length).toBeLessThan(JS.length / 4);
    expect(brotliDecompressSync(res.body).toString()).toBe(JS);
  });

  test("falls back to gzip, then identity", async () => {
    const gz = await get(jsPath(), { "accept-encoding": "gzip" });
    expect(gz.headers["content-encoding"]).toBe("gzip");
    expect(gunzipSync(gz.body).toString()).toBe(JS);
    const plain = await get(jsPath());
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(plain.body.toString()).toBe(JS);
  });

  test("answers a matching If-None-Match with a bodyless 304", async () => {
    const first = await get(jsPath(), { "accept-encoding": "br" });
    const etag = String(first.headers.etag);
    const res = await get(jsPath(), { "accept-encoding": "br", "if-none-match": `W/"nope", ${etag}` });
    expect(res.status).toBe(304);
    expect(res.body.length).toBe(0);
    expect(res.headers.etag).toBe(etag);
  });

  test("does not compress binary assets", async () => {
    const ico = [...page.assets.keys()].find((n) => n.endsWith(".ico"))!;
    const res = await get(`/assets/${ico}`, { "accept-encoding": "br" });
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.body.equals(ICO)).toBe(true);
  });

  test("compresses per-request bodies (the page shell) without caching headers", async () => {
    const res = await get("/", { "accept-encoding": "br" });
    expect(res.headers["content-encoding"]).toBe("br");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers.etag).toBeUndefined();
    expect(brotliDecompressSync(res.body).equals(shellBody)).toBe(true);
  });

  test("HEAD sends headers only", async () => {
    const res = await get(jsPath(), { "accept-encoding": "br" }, "HEAD");
    expect(res.status).toBe(200);
    expect(res.body.length).toBe(0);
    expect(Number(res.headers["content-length"])).toBeGreaterThan(0);
  });
});
