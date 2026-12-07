import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "fs";
import { dirname, join, resolve } from "path";

// #256: `types` conditions must point at emitted .d.ts, never src .ts.
// Consumers typecheck .ts files under node_modules even with skipLibCheck, so
// stricter compiler options (erasableSyntaxOnly, ts-reset, no @types/debug)
// would report errors in serve-sim's own source.

const PKG_DIR = join(import.meta.dir, "../..");
const pkg = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf-8"));
const dtsConfig = JSON.parse(readFileSync(join(PKG_DIR, "tsconfig.dts.json"), "utf-8"));

const conditions = Object.entries(pkg.exports as Record<string, Record<string, string>>);
const typesTargets = conditions.map(([, c]) => c.types!).filter(Boolean);

function isPublished(file: string): boolean {
  return (pkg.files as string[]).some((pattern) => new Bun.Glob(pattern).match(file));
}

describe("published types", () => {
  test("every export lists `types` first, pointing at dist/types/*.d.ts", () => {
    for (const [subpath, c] of conditions) {
      expect({ subpath, first: Object.keys(c)[0] }).toEqual({ subpath, first: "types" });
      expect(c.types).toMatch(/^\.\/dist\/types\/.+\.d\.ts$/);
    }
  });

  test("every `types` target ships in the tarball", () => {
    expect(typesTargets.filter((t) => !isPublished(t.slice(2)))).toEqual([]);
  });

  test("tsconfig.dts.json emits every `types` target", () => {
    const sources = typesTargets.map((t) => t.replace(/^\.\/dist\/types\//, "src/").replace(/\.d\.ts$/, ".ts"));
    expect([...dtsConfig.files].sort()).toEqual(sources.sort());
  });
});

// CI builds dist before running this directory; locally, run
// `bun run build.ts` first or the suite skips.
const DTS_DIR = join(PKG_DIR, "dist/types");
const describeIfBuilt = existsSync(DTS_DIR) ? describe : describe.skip;

describeIfBuilt("emitted declarations", () => {
  test("`types` targets exist", () => {
    expect(typesTargets.filter((t) => !existsSync(join(PKG_DIR, t)))).toEqual([]);
  });

  // serve-sim is "type": "module": node16/nodenext consumers need explicit
  // extensions, or the types silently resolve to `any` under skipLibCheck.
  test("relative imports carry a .js extension that resolves to a .d.ts", () => {
    const bad: string[] = [];
    const files = readdirSync(DTS_DIR, { recursive: true, encoding: "utf-8" }).filter((f) => f.endsWith(".d.ts"));
    for (const file of files) {
      const path = join(DTS_DIR, file);
      for (const m of readFileSync(path, "utf-8").matchAll(/(?:from\s+|import\()["'](\.{1,2}\/[^"']+)["']/g)) {
        const spec = m[1]!;
        const ok = spec.endsWith(".js") && existsSync(resolve(dirname(path), spec.replace(/\.js$/, ".d.ts")));
        if (!ok) bad.push(`${file}: ${spec}`);
      }
    }
    expect(bad).toEqual([]);
  });
});
