#!/usr/bin/env bun
/**
 * Unified serve-sim build.
 *
 * Produces, all minified and with no runtime deps on workspace packages:
 *   dist/serve-sim.js      Tiny ESM bin (node target) referenced by package.json#bin;
 *                          dispatches to the control process or loads:
 *   dist/serve-sim-cli.js  The full CLI bundle (node target)
 *   dist/serve-sim         Compiled single-file executable (bun --compile)
 *   dist/middleware.js    Public subpath export "serve-sim/middleware" (ESM)
 *   dist/middleware.cjs   Thin CJS wrapper for the same
 *
 * The bin and middleware bundles target `node` so users without `bun` on
 * their PATH can still run `npx serve-sim` / mount the Connect middleware.
 * Runtime server and timing behavior is implemented with Node stdlib APIs.
 *
 * The preview HTML (bundled client.tsx + Preact, base64
 * encoded) is injected into every artifact that could need to serve the UI
 * via the __PREVIEW_HTML_B64__ build-time define.
 */
import { dirname, resolve } from "path";
import { existsSync, mkdirSync, readdirSync, writeFileSync, rmSync, readFileSync } from "fs";
import { spawnSync } from "child_process";
import tailwindPlugin from "bun-plugin-tailwind";
import { parseServeSimArch } from "./src/serve-sim-arch";
import { VIEWPORT_META } from "./src/client/utils/browser-gesture-guard";
import { themeBootScript } from "./src/client/utils/theme";

const root = import.meta.dir;
const distDir = resolve(root, "dist");
const nativeArch = parseServeSimArch(process.env.SERVE_SIM_ARCH);
rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });
console.log(`native arch       ${nativeArch}`);

function kb(n: number): string {
  return `${(n / 1024).toFixed(1)} KB`;
}

// ─── 1. Bundle the browser client (React aliased to Preact) ───────────────

const preactPlugin = {
  name: "preact-alias",
  setup(build: any) {
    const preactCompat = resolve(root, "node_modules/preact/compat/dist/compat.module.js");
    const preactCompatClient = resolve(root, "node_modules/preact/compat/client.mjs");
    const preactJsxRuntime = resolve(root, "node_modules/preact/jsx-runtime/dist/jsxRuntime.module.js");
    build.onResolve({ filter: /^react-dom\/client$/ }, () => ({ path: preactCompatClient }));
    build.onResolve({ filter: /^react(-dom)?$/ }, () => ({ path: preactCompat }));
    build.onResolve({ filter: /^react\/jsx(-dev)?-runtime$/ }, () => ({ path: preactJsxRuntime }));
  },
};

async function buildTailwindCss(): Promise<string> {
  const result = await Bun.build({
    entrypoints: [resolve(root, "src/client/global.css")],
    minify: true,
    plugins: [tailwindPlugin],
  });
  if (!result.success) {
    console.error("Tailwind build failed:");
    for (const log of result.logs) console.error(log);
    process.exit(1);
  }
  const css = await result.outputs[0]!.text();
  console.log(`tailwind css      ${kb(css.length)}`);
  return css;
}

async function bundleBrowserClient(entry: string): Promise<string> {
  const result = await Bun.build({
    entrypoints: [resolve(root, entry)],
    minify: true,
    target: "browser",
    format: "esm",
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [preactPlugin],
  });
  if (!result.success) {
    console.error(`Build failed for ${entry}:`);
    for (const log of result.logs) console.error(log);
    process.exit(1);
  }
  return (await result.outputs[0]!.text()).replace(/<\/script>/gi, "<\\/script>");
}

const tailwindCss = await buildTailwindCss();
const clientJs = await bundleBrowserClient("src/client/client.tsx");
console.log(`client bundle     ${kb(clientJs.length)}`);

// ─── 2. Inline client into preview HTML, base64-encode for the define ────
// Blocks tagged `data-sim-asset` are split back out at runtime into
// content-hashed, cacheable, compressed files (src/preview-assets.ts).

// Committed ICO copy of Simulator.app's AppIcon, inlined as a data URI so the
// preview tab shows the same icon as the native app.
const faviconBytes = readFileSync(resolve(root, "src/client/simulator-icon.ico"));
const faviconTag = `<link rel="icon" type="image/x-icon" data-sim-asset="favicon.ico" href="data:image/x-icon;base64,${faviconBytes.toString("base64")}">`;
console.log(`favicon           ${kb(faviconBytes.length)}`);

const html = `<!doctype html>
<html><head>
<meta charset="utf-8">
<meta name="viewport" content="${VIEWPORT_META}">
<script>${themeBootScript()}</script>
<title>Simulator Preview</title>
${faviconTag}
<style>*,*::before,*::after{box-sizing:border-box}html,body{margin:0;height:100%;overflow:hidden}</style>
<style data-sim-asset="styles.css">${tailwindCss}</style>
</head><body>
<div id="root"></div>
<!--__SIM_PREVIEW_CONFIG__-->
<script type="module" data-sim-asset="client.js">${clientJs}</script>
</body></html>`;

const htmlB64 = Buffer.from(html).toString("base64");
console.log(`preview html      ${kb(html.length)}  (base64 ${kb(htmlB64.length)})`);

const pkgVersion = JSON.parse(
  readFileSync(resolve(root, "package.json"), "utf-8"),
).version as string;

const PREVIEW_DEFINE = {
  __PREVIEW_HTML_B64__: JSON.stringify(htmlB64),
  __SERVE_SIM_VERSION__: JSON.stringify(pkgVersion),
};

// ─── 3. Middleware ESM (serve-sim/middleware) ─────────────────────────────

// `ws` stays external in the node-target bundles: under Node it resolves to
// the installed package (a real dependency), and under Bun the module
// specifier is substituted with Bun's native implementation — inlining the
// Node implementation would break WebSocket upgrades on Bun.
const mwResult = await Bun.build({
  entrypoints: [resolve(root, "src/middleware.ts")],
  target: "node",
  format: "esm",
  minify: true,
  outdir: distDir,
  external: ["fs", "path", "os", "child_process", "url", "net", "tls", "crypto", "stream", "events", "http", "https", "zlib", "buffer", "module", "ws"],
  define: PREVIEW_DEFINE,
  sourcemap: "linked",
});
if (!mwResult.success) {
  console.error("Middleware build failed:");
  for (const log of mwResult.logs) console.error(log);
  process.exit(1);
}
const mwSize = (await mwResult.outputs[0]!.text()).length;
console.log(`dist/middleware.js ${kb(mwSize)}`);

writeFileSync(
  resolve(distDir, "middleware.cjs"),
  `"use strict";\nmodule.exports = require("./middleware.js");\n`,
);
console.log("dist/middleware.cjs (wrapper)");

// ─── 3b. Declarations for the public subpath exports ─────────────────────
// package.json "types" must point at .d.ts, not src .ts: consumers typecheck
// .ts under node_modules even with skipLibCheck, so their stricter compiler
// options would surface errors in serve-sim's own source (#256).

const dtsDir = resolve(distDir, "types");
const tsc = spawnSync(
  process.execPath,
  [require.resolve("typescript/bin/tsc"), "-p", resolve(root, "tsconfig.dts.json")],
  { stdio: "inherit", cwd: root },
);
if (tsc.status !== 0) {
  console.error("Declaration build failed.");
  process.exit(tsc.status ?? 1);
}
// tsc keeps the source's extensionless relative specifiers. serve-sim is
// "type": "module", so node16/nodenext consumers can't resolve those and the
// types silently degrade to `any`; add the explicit .js extension.
for (const file of readdirSync(dtsDir, { recursive: true, encoding: "utf-8" })) {
  if (!file.endsWith(".d.ts")) continue;
  const path = resolve(dtsDir, file);
  const fixed = readFileSync(path, "utf-8").replace(
    /((?:from\s+|import\()["'])(\.{1,2}\/[^"']+?)(["'])/g,
    (match, head: string, spec: string, tail: string) => {
      if (spec.endsWith(".js")) return match;
      const base = resolve(dirname(path), spec);
      if (existsSync(`${base}.d.ts`)) return `${head}${spec}.js${tail}`;
      if (existsSync(resolve(base, "index.d.ts"))) return `${head}${spec}/index.js${tail}`;
      console.error(`Unresolved import ${spec} in dist/types/${file}`);
      process.exit(1);
    },
  );
  writeFileSync(path, fixed);
}
console.log("dist/types/*.d.ts  (middleware + state declarations)");

// ─── 4. Bin JS bundles ───────────────────────────────────────────────────
// dist/serve-sim-cli.js is the whole CLI. dist/serve-sim.js is the bin: only
// node builtins, so a short command handed to the persistent control process
// skips compiling the ~1 MB CLI bundle (see src/bin.ts).

const NODE_EXTERNALS = ["fs", "path", "os", "child_process", "url", "net", "tls", "crypto", "stream", "events", "http", "https", "zlib", "buffer", "module", "ws"];

const cliJsResult = await Bun.build({
  entrypoints: [resolve(root, "src/index.ts")],
  target: "node",
  format: "esm",
  minify: true,
  outdir: distDir,
  naming: "serve-sim-cli.js",
  external: NODE_EXTERNALS,
  define: PREVIEW_DEFINE,
  sourcemap: "linked",
});
if (!cliJsResult.success) {
  console.error("CLI JS build failed:");
  for (const log of cliJsResult.logs) console.error(log);
  process.exit(1);
}
console.log(`dist/serve-sim-cli.js ${kb((await cliJsResult.outputs[0]!.text()).length)}`);

const binJsResult = await Bun.build({
  entrypoints: [resolve(root, "src/bin.ts")],
  target: "node",
  format: "esm",
  minify: true,
  outdir: distDir,
  naming: "serve-sim.js",
  external: NODE_EXTERNALS,
});
if (!binJsResult.success) {
  console.error("Bin JS build failed:");
  for (const log of binJsResult.logs) console.error(log);
  process.exit(1);
}
const binJs = await binJsResult.outputs[0]!.text();
if (/\bws\b["']|from"ws"|commander/.test(binJs)) {
  console.error("dist/serve-sim.js must only import node builtins");
  process.exit(1);
}
console.log(`dist/serve-sim.js   ${kb(binJs.length)}`);

// ─── 5. Compiled single-file executable ──────────────────────────────────
// Bun.build doesn't expose --compile yet, so shell out. The define arg carries
// the base64 HTML (~100 KB) which is well under the macOS ARG_MAX.

const compile = spawnSync(
  "bun",
  [
    "build",
    "--compile",
    "--minify",
    resolve(root, "src/index.ts"),
    "--outfile", resolve(distDir, "serve-sim"),
    "--define", `__PREVIEW_HTML_B64__=${JSON.stringify(htmlB64)}`,
    "--define", `__SERVE_SIM_VERSION__=${JSON.stringify(pkgVersion)}`,
    // `ws` must stay a runtime-resolved specifier so Bun substitutes its
    // native implementation — bundling the Node implementation breaks
    // upgrades (raw handshake writes never flush under Bun's node:http).
    "--external", "ws",
  ],
  { stdio: "inherit" },
);
if (compile.status !== 0) process.exit(compile.status ?? 1);
console.log("dist/serve-sim      (compiled binary)");

// ─── 6. SimCameraInjector dylib + SimCameraHelper host CLI ───────────────
// Both ship in dist/simcam/ so they tarball alongside the JS bin. The CLI's
// `camera` verb resolves them via locateCameraDylib / locateCameraHelper.

const camBuild = spawnSync(
  "bash",
  [
    resolve(root, "Sources/SimCameraInjector/build.sh"),
    resolve(distDir, "simcam"),
  ],
  { stdio: "inherit" },
);
if (camBuild.status !== 0) {
  console.error("SimCameraInjector dylib build failed.");
  process.exit(camBuild.status ?? 1);
}
console.log("dist/simcam/libSimCameraInjector.dylib");

const helperBuild = spawnSync(
  "bash",
  [
    resolve(root, "Sources/SimCameraHelper/build.sh"),
    resolve(distDir, "simcam"),
  ],
  { stdio: "inherit" },
);
if (helperBuild.status !== 0) {
  console.error("SimCameraHelper build failed.");
  process.exit(helperBuild.status ?? 1);
}
console.log("dist/simcam/serve-sim-camera-helper");

// ─── 7. sim-ax-settings in-sim CLI (simulator-wide UI settings) ──────────

const axSettingsBuild = spawnSync(
  "bash",
  [
    resolve(root, "Sources/SimAXSettings/build.sh"),
    resolve(distDir, "simax"),
  ],
  { stdio: "inherit" },
);
if (axSettingsBuild.status !== 0) {
  console.error("SimAXSettings build failed.");
  process.exit(axSettingsBuild.status ?? 1);
}
console.log("dist/simax/serve-sim-ax-settings");

// ─── 8. serve-sim-native.node — in-process N-API addon ───────────────────
// Replaces the spawned serve-sim-bin helper. Architecture follows SERVE_SIM_ARCH
// (default universal). Loaded by path from the node bundle and compiled binary.

const nativeBuild = spawnSync(
  "bash",
  [
    resolve(root, "Sources/SimNative/build.sh"),
    resolve(distDir, "native"),
  ],
  { stdio: "inherit" },
);
if (nativeBuild.status !== 0) {
  console.error("SimNative addon build failed.");
  process.exit(nativeBuild.status ?? 1);
}
console.log("dist/native/serve-sim-native.node");



// Guest HID service for iPhone Duo hinge and hardware keys.
const duoBuild = spawnSync("bash", [resolve(root, "Sources/SimDuoHID/build.sh"), resolve(distDir, "simduo")], { stdio: "inherit" });
if (duoBuild.status !== 0) process.exit(duoBuild.status ?? 1);
const duoRenderBuild = spawnSync("bash", [resolve(root, "Sources/SimDuoRenderer/build.sh"), resolve(distDir, "simduo")], { stdio: "inherit" });
if (duoRenderBuild.status !== 0) process.exit(duoRenderBuild.status ?? 1);
console.log("Done.");
