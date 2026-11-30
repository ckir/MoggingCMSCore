import fs from "node:fs";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import { migrate } from "@mogging/core";
import { importFolder } from "../../src/import.js";
import type { ImportReport } from "../../src/import.js";
import { withTestDb } from "../db.js";
import { ctxFor, layout, project } from "./fixtures.js";

// The planner must use the loader's cache-off mode when the cache is off: no SHA-256 of any file's bytes. The mock
// is a pass-through that counts the `sha256Of` calls made by the importers of `parseCache.js` (the loader's), and is
// confined to this file so that the other import tests run on the real module.
const work = vi.hoisted(() => ({ sha256: 0 }));
vi.mock("../../src/starlight/parseCache.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/starlight/parseCache.js")>();
  return { ...actual, sha256Of: (...args: Parameters<typeof actual.sha256Of>) => { work.sha256++; return actual.sha256Of(...args); } };
});

const D = "src/content/docs";

/** The three English pages with German and Simplified Chinese files: nine files. */
function seed(root: string): void {
  for (const s of ["a", "b", "c"]) {
    for (const [dir, text] of [["", `English ${s}`], ["de/", `Deutsch ${s}`], ["zh-cn/", `Chinese ${s}`]] as const) {
      const full = path.join(root, D, `${dir}${s}.md`);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, `---\ntitle: ${s.toUpperCase()}\n---\n${text}\n`);
    }
  }
}

/** One full import of a fresh nine-file project on a fresh schema; returns the report and the SHA-256 calls it made. */
async function runOnce(cache: boolean | undefined): Promise<{ report: ImportReport; sha256: number }> {
  let out: { report: ImportReport; sha256: number } | null = null;
  await withTestDb(async (sql) => {
    await migrate(sql);
    const root = project({});
    seed(root);
    work.sha256 = 0;
    const report = await importFolder(ctxFor(sql), { dir: root, starlight: cache === undefined ? { layout } : { layout, cache } });
    out = { report, sha256: work.sha256 };
  });
  return out!;
}

describe("the Starlight import with the cache off uses the cache-off mode", () => {
  test("a full import with `cache` unset performs no SHA-256 call and reports the off record", async () => {
    const { report, sha256 } = await runOnce(undefined);
    expect(report.files).toHaveLength(9);
    expect(report.files.every((f) => f.outcome !== "error")).toBe(true);
    expect(sha256).toBe(0);
    expect(report.starlight!.cache).toEqual({ enabled: false, hits: 0, misses: 0, rebuilt: 0, note: null });
  });

  test("the same import with `cache: true` hashes the bytes of every file", async () => {
    const { report, sha256 } = await runOnce(true);
    expect(report.files).toHaveLength(9);
    expect(sha256).toBeGreaterThan(0);
    expect(report.starlight!.cache).toEqual({ enabled: true, hits: 0, misses: 9, rebuilt: 0, note: null });
  });
});
