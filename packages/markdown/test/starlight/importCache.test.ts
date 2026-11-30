import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import type { Sql } from "postgres";
import { deleteDocument, getDocument, migrate, publish, saveDraft, unpublish } from "@mogging/core";
import type { Ctx } from "@mogging/core";
import { defineStarlightLayout } from "../../src/index.js";
import { importFolder } from "../../src/import.js";
import type { ImportReport, StarlightImportOptions } from "../../src/import.js";
import { withTestDb } from "../db.js";
import { config, ctxFor, layout, layoutInput, project } from "./fixtures.js";
import { dumpEndState, normalizeReport } from "./endState.js";
import type { EndState } from "./endState.js";

const D = "src/content/docs";
const CACHE = ".mogging/cache/import.json";
const GITIGNORE = ".mogging/cache/.gitignore";

/** A page file: title, optional extra front-matter lines (each ending in a newline), and a body. */
const page = (title: string, body: string, extra = ""): string => `---\ntitle: ${title}\n${extra}---\n${body}\n`;

/** The three English pages with German and Simplified Chinese files, as `endState.ts` builds them. */
function seed(root: string): void {
  for (const s of ["a", "b", "c"]) {
    put(root, `${s}.md`, page(s.toUpperCase(), `English ${s}`));
    put(root, `de/${s}.md`, page(`${s}-de`, `Deutsch ${s}`));
    put(root, `zh-cn/${s}.md`, page(`${s}-zh`, `Chinese ${s}`));
  }
}

function put(root: string, rel: string, text: string): void {
  const full = path.join(root, D, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
}

const cacheFile = (root: string): string => path.join(root, ...CACHE.split("/"));

/** The cache file's bytes, inode and nanosecond mtime: a rewrite with equal bytes still changes the inode (atomic rename). */
function stamp(root: string): { bytes: string; ino: bigint; mtimeNs: bigint } {
  const st = fs.statSync(cacheFile(root), { bigint: true });
  return { bytes: fs.readFileSync(cacheFile(root), "utf8"), ino: st.ino, mtimeNs: st.mtimeNs };
}

type CacheDoc = { format: number; context: string; entries: Record<string, { file: Record<string, unknown> }> };

const readDoc = (root: string): CacheDoc => JSON.parse(fs.readFileSync(cacheFile(root), "utf8")) as CacheDoc;

/** Rewrites one field of the cached `file` of `rel` (a docs-relative path); the result still passes validation. */
function forge(root: string, rel: string, field: string, value: unknown): void {
  const doc = readDoc(root);
  const entry = doc.entries[`${D}/${rel}`];
  if (entry === undefined) throw new Error(`no cache entry for ${rel}`);
  expect(entry.file[field], `the forged ${field} differs from the cached one`).not.toEqual(value);
  entry.file[field] = value;
  fs.writeFileSync(cacheFile(root), `${JSON.stringify(doc)}\n`);
}

/** A value of `field` that passes cache validation and differs from what any page of these tests computes. */
const FORGED: Record<string, unknown> = {
  shared: { sidebarOrder: 99 },
  title: "Forged",
  draft: true,
  warnings: ["forged warning"],
  localizedHash: "0".repeat(64),
  compareHash: "1".repeat(64),
  dropNames: ["forged"],
  unionPresent: ["prev"],
};

const OFF = { enabled: false, hits: 0, misses: 0, rebuilt: 0, note: null };

/** One import's raw report and the stored end state after it. */
type Step = { report: ImportReport; state: EndState };

/** One arm of a twin run: its own schema, project root and cache setting. */
type Arm = {
  cache: boolean;
  sql: Sql;
  ctx: Ctx;
  root: string;
  /** Imports the root with the arm's cache setting; records the report and the end state. */
  run(opts?: Partial<StarlightImportOptions>, publish?: boolean): Promise<ImportReport>;
};

/**
 * Runs `script` twice, once with the cache off and once with it on, each on its own fresh schema and project root,
 * then compares every recorded import: the normalized report (`cache` left out), the raw unsorted warnings and the
 * stored end state must be equal. The cache-off arm must report `OFF` and create no `.mogging` folder.
 *
 * @returns the cache-on arm's recorded imports, for the test's own `details.cache` assertions.
 */
async function twin(script: (arm: Arm) => Promise<void>): Promise<Step[]> {
  const arms: Record<"off" | "on", Step[]> = { off: [], on: [] };
  for (const name of ["off", "on"] as const) {
    await withTestDb(async (sql) => {
      await migrate(sql);
      const ctx = ctxFor(sql);
      const root = project({});
      const cache = name === "on";
      const arm: Arm = {
        cache, sql, ctx, root,
        run: async (opts = {}, publish = false) => {
          const starlight: StarlightImportOptions = { layout, ...opts, ...(cache ? { cache: true } : {}) };
          const report = await importFolder(ctx, { dir: root, publish, starlight });
          arms[name].push({ report, state: await dumpEndState(sql) });
          return report;
        },
      };
      await script(arm);
      if (!cache) {
        expect(fs.existsSync(path.join(root, ".mogging")), "cache off creates no .mogging folder").toBe(false);
        for (const s of arms.off) expect(s.report.starlight!.cache).toEqual(OFF);
      }
    });
  }
  expect(arms.on.length).toBe(arms.off.length);
  arms.on.forEach((on, i) => {
    const off = arms.off[i]!;
    expect(normalizeReport(on.report), `import ${i}: the normalized report`).toEqual(normalizeReport(off.report));
    expect(on.report.warnings, `import ${i}: the raw warnings`).toEqual(off.report.warnings);
    expect(on.state, `import ${i}: the end state`).toEqual(off.state);
  });
  return arms.on;
}

const cacheOf = (s: Step | ImportReport) => ("report" in s ? s.report : s).starlight!.cache;
const outcomes = (r: ImportReport): Record<string, string> =>
  Object.fromEntries(r.files.map((f) => [f.file.slice(D.length + 1), f.outcome]));
const docOf = async (ctx: Ctx, slug: string) => (await getDocument(ctx, { collection: "docs", slug }))!;

describe("the Starlight import cache (source pages)", () => {
  test("cache off creates no .mogging folder and reports the cache disabled", async () => {
    await twin(async (arm) => {
      seed(arm.root);
      await arm.run();
      await arm.run();
    });
  });

  test("first, second and one-edited runs: misses, hits, a cache that is not rewritten when nothing changed", async () => {
    const on = await twin(async (arm) => {
      seed(arm.root);
      await arm.run();
      if (arm.cache) {
        expect(fs.existsSync(cacheFile(arm.root))).toBe(true);
        expect(fs.readFileSync(path.join(arm.root, ...GITIGNORE.split("/")), "utf8")).toBe("*\n");
        expect(Object.keys(readDoc(arm.root).entries).sort()).toEqual([`${D}/a.md`, `${D}/b.md`, `${D}/c.md`]);
      }
      const before = arm.cache ? stamp(arm.root) : null;
      const second = await arm.run();
      expect(new Set(Object.values(outcomes(second)))).toEqual(new Set(["unchanged"]));
      if (before !== null) expect(stamp(arm.root), "the second run does not rewrite the cache").toEqual(before);
      put(arm.root, "b.md", page("B", "English b more"));
      const third = await arm.run();
      expect(Object.entries(outcomes(third)).filter(([, o]) => o === "updated").map(([f]) => f)).toEqual(["b.md"]);
    });
    expect(cacheOf(on[0]!)).toEqual({ enabled: true, hits: 0, misses: 3, rebuilt: 0, note: null });
    expect(cacheOf(on[1]!)).toEqual({ enabled: true, hits: 3, misses: 0, rebuilt: 0, note: null });
    expect(cacheOf(on[2]!)).toEqual({ enabled: true, hits: 2, misses: 1, rebuilt: 0, note: null });
  });

  test("a forged localizedHash on a page whose head changed underneath is healed: the real values are written", async () => {
    let pristine: string | null = null;
    const on = await twin(async (arm) => {
      seed(arm.root);
      await arm.run();
      // The stored English head of `a` is edited underneath, so the file's values must be written again.
      const a = await docOf(arm.ctx, "a");
      await saveDraft(arm.ctx, { docId: a.id, locale: "en", data: { title: "Edited" } });
      await publish(arm.ctx, { docId: a.id, locale: "en" });
      if (arm.cache) {
        pristine = stamp(arm.root).bytes;
        forge(arm.root, "a.md", "localizedHash", FORGED["localizedHash"]);
      }
      const r = await arm.run();
      expect(outcomes(r)["a.md"]).toBe("updated");
      expect((await docOf(arm.ctx, "a")).locales["en"]!.published!.data["title"]).toBe("A");
      if (arm.cache) expect(stamp(arm.root).bytes, "the healed entry is written back").toBe(pristine);
      const before = arm.cache ? stamp(arm.root) : null;
      await arm.run();
      if (before !== null) expect(stamp(arm.root)).toEqual(before);
    });
    expect(cacheOf(on[1]!)).toEqual({ enabled: true, hits: 3, misses: 0, rebuilt: 1, note: null });
    expect(cacheOf(on[2]!)).toEqual({ enabled: true, hits: 3, misses: 0, rebuilt: 0, note: null });
  });

  test("a forged draft: false on a new draft: true page does not create it (the new page is rebuilt first)", async () => {
    let pristine: string | null = null;
    const on = await twin(async (arm) => {
      seed(arm.root);
      put(arm.root, "n.md", page("N", "English n", "draft: true\n"));
      const first = await arm.run();
      expect(outcomes(first)["n.md"]).toBe("skipped");
      if (arm.cache) {
        pristine = stamp(arm.root).bytes;
        forge(arm.root, "n.md", "draft", false);
      }
      const r = await arm.run();
      expect(outcomes(r)["n.md"]).toBe("skipped");
      expect(await getDocument(arm.ctx, { collection: "docs", slug: "n" })).toBeNull();
      if (arm.cache) expect(stamp(arm.root).bytes, "the healed entry is written back").toBe(pristine);
      await arm.run();
    });
    expect(cacheOf(on[0]!)).toEqual({ enabled: true, hits: 0, misses: 4, rebuilt: 0, note: null });
    expect(cacheOf(on[1]!)).toEqual({ enabled: true, hits: 4, misses: 0, rebuilt: 1, note: null });
    // A page with no document is rebuilt on every run; the entry is no longer forged, so nothing is rewritten.
    expect(cacheOf(on[2]!)).toEqual({ enabled: true, hits: 4, misses: 0, rebuilt: 1, note: null });
  });

  test("an unchanged source page with empty source-locale values stays unchanged on a warm run", async () => {
    const on = await twin(async (arm) => {
      seed(arm.root);
      put(arm.root, "e.md", "---\ndraft: false\n---\n");
      const first = await arm.run();
      expect(first.errors).toEqual([]);
      expect(outcomes(first)["e.md"]).toBe("created");
      expect((await docOf(arm.ctx, "e")).locales["en"]).toBeUndefined();
      const second = await arm.run();
      expect(second.errors).toEqual([]);
      expect(outcomes(second)["e.md"]).toBe("unchanged");
    });
    expect(cacheOf(on[1]!)).toEqual({ enabled: true, hits: 4, misses: 0, rebuilt: 0, note: null });
  });

  test("a warm unpublish and a warm soft delete equal cache off", async () => {
    const on = await twin(async (arm) => {
      seed(arm.root);
      await arm.run();
      await unpublish(arm.ctx, { docId: (await docOf(arm.ctx, "a")).id, locale: "en" });
      await arm.run();
      await deleteDocument(arm.ctx, { docId: (await docOf(arm.ctx, "b")).id });
      await arm.run();
    });
    expect(cacheOf(on[1]!)).toMatchObject({ hits: 3, misses: 0, rebuilt: 1, note: null });
    expect(cacheOf(on[2]!)).toMatchObject({ hits: 3, misses: 0, rebuilt: 1, note: null });
  });

  test("a changed layout (one more entry) discards the cache", async () => {
    const wider = defineStarlightLayout({ ...layoutInput, fileRefs: [...(layoutInput.fileRefs ?? []), "hero.image.html"] }, config);
    const on = await twin(async (arm) => {
      seed(arm.root);
      await arm.run();
      await arm.run({ layout: wider });
      await arm.run({ layout: wider });
    });
    expect(cacheOf(on[1]!)).toEqual({
      enabled: true, hits: 0, misses: 3, rebuilt: 0,
      note: "import cache ignored: built by a different version, layout, collection or runtime",
    });
    expect(cacheOf(on[2]!)).toEqual({ enabled: true, hits: 3, misses: 0, rebuilt: 0, note: null });
  });

  for (const [name, text] of [["corrupt", "{not json"], ["0-byte", ""]] as const) {
    test(`a ${name} import.json is a cold run with a note, and is rewritten`, async () => {
      const on = await twin(async (arm) => {
        seed(arm.root);
        await arm.run();
        if (arm.cache) fs.writeFileSync(cacheFile(arm.root), text);
        await arm.run();
        await arm.run();
      });
      expect(cacheOf(on[1]!)).toEqual({ enabled: true, hits: 0, misses: 3, rebuilt: 0, note: "import cache ignored: not valid JSON" });
      expect(cacheOf(on[2]!)).toEqual({ enabled: true, hits: 3, misses: 0, rebuilt: 0, note: null });
    });
  }

  test("dryRun leaves a warm cache untouched and creates none on a cold one", async () => {
    const on = await twin(async (arm) => {
      seed(arm.root);
      await arm.run({ dryRun: true });
      if (arm.cache) expect(fs.existsSync(path.join(arm.root, ".mogging"))).toBe(false);
      await arm.run();
      put(arm.root, "b.md", page("B", "English b more"));
      const before = arm.cache ? stamp(arm.root) : null;
      await arm.run({ dryRun: true });
      if (before !== null) expect(stamp(arm.root)).toEqual(before);
    });
    expect(cacheOf(on[0]!)).toEqual({ enabled: true, hits: 0, misses: 3, rebuilt: 0, note: null });
    expect(cacheOf(on[2]!)).toEqual({ enabled: true, hits: 2, misses: 1, rebuilt: 0, note: null });
  });

  test("a symbolic link at .mogging/cache is refused with a note and nothing is written through it", async () => {
    const target = fs.mkdtempSync(path.join(os.tmpdir(), "mog-link-"));
    const on = await twin(async (arm) => {
      seed(arm.root);
      if (arm.cache) {
        fs.mkdirSync(path.join(arm.root, ".mogging"));
        fs.symlinkSync(target, path.join(arm.root, ".mogging", "cache"));
      }
      await arm.run();
      await arm.run();
    });
    expect(fs.readdirSync(target)).toEqual([]);
    const refused = "refusing to write through a symbolic link: .mogging/cache";
    for (const s of on) {
      expect(cacheOf(s)).toEqual({
        enabled: true, hits: 0, misses: 3, rebuilt: 0,
        note: `import cache ignored: ${refused}; import cache not written: ${refused}`,
      });
    }
  });

  test("a file with a front-matter error keeps its error, has no entry and counts in neither hits nor misses", async () => {
    const on = await twin(async (arm) => {
      seed(arm.root);
      put(arm.root, "bad.md", "---\ntitle: [\n---\n");
      const first = await arm.run();
      expect(outcomes(first)["bad.md"]).toBe("error");
      if (arm.cache) expect(Object.keys(readDoc(arm.root).entries)).not.toContain(`${D}/bad.md`);
      const before = arm.cache ? stamp(arm.root) : null;
      const second = await arm.run();
      expect(second.errors).toEqual(first.errors);
      if (before !== null) expect(stamp(arm.root)).toEqual(before);
    });
    expect(cacheOf(on[0]!)).toEqual({ enabled: true, hits: 0, misses: 3, rebuilt: 0, note: null });
    expect(cacheOf(on[1]!)).toEqual({ enabled: true, hits: 3, misses: 0, rebuilt: 0, note: null });
  });

  test("prune on a warm cache equals cache off", async () => {
    const on = await twin(async (arm) => {
      seed(arm.root);
      await arm.run();
      fs.rmSync(path.join(arm.root, D, "c.md"));
      const r = await arm.run({ prune: true });
      expect(r.starlight!.pruned).toEqual(["c"]);
      // The set of paths shrank: the cache is rewritten with this run's files only.
      if (arm.cache) expect(Object.keys(readDoc(arm.root).entries)).toEqual([`${D}/a.md`, `${D}/b.md`]);
    });
    expect(cacheOf(on[1]!)).toEqual({ enabled: true, hits: 2, misses: 0, rebuilt: 0, note: null });
  });

  test("a safety stop, then acceptNewAndGone, from a warm hit with a forged entry stores the cache-off data", async () => {
    const on = await twin(async (arm) => {
      seed(arm.root);
      await arm.run();
      fs.renameSync(path.join(arm.root, D, "c.md"), path.join(arm.root, D, "d.md"));
      const stopped = await arm.run();
      expect(stopped.starlight!.stop).toMatchObject({ command: "mogging rename c d", added: [{ slug: "d", title: "C" }] });
      // d.md now has an entry: forge what a new page's planning reads (its title in the stop, its shared values).
      if (arm.cache) {
        forge(arm.root, "d.md", "title", FORGED["title"]);
        forge(arm.root, "d.md", "shared", FORGED["shared"]);
      }
      const again = await arm.run();
      expect(again.starlight!.stop).toMatchObject({ added: [{ slug: "d", title: "C" }] });
      if (arm.cache) forge(arm.root, "d.md", "localizedHash", FORGED["localizedHash"]);
      const accepted = await arm.run({ acceptNewAndGone: true });
      expect(outcomes(accepted)["d.md"]).toBe("created");
    });
    expect(cacheOf(on[2]!)).toMatchObject({ hits: 3, misses: 0, rebuilt: 1 });
    expect(cacheOf(on[3]!)).toMatchObject({ hits: 3, misses: 0, rebuilt: 1 });
  });

  describe("forged entries with cacheVerify off", () => {
    test("(i) a forged localizedHash on an unchanged database: rebuilt, nothing written, the entry healed", async () => {
      let pristine: string | null = null;
      const on = await twin(async (arm) => {
        seed(arm.root);
        await arm.run();
        if (arm.cache) {
          pristine = stamp(arm.root).bytes;
          forge(arm.root, "a.md", "localizedHash", FORGED["localizedHash"]);
        }
        const r = await arm.run();
        expect(new Set(Object.values(outcomes(r)))).toEqual(new Set(["unchanged"]));
        if (arm.cache) expect(stamp(arm.root).bytes, "the healed entry is written back").toBe(pristine);
        const before = arm.cache ? stamp(arm.root) : null;
        await arm.run();
        if (before !== null) expect(stamp(arm.root), "the next run does not rewrite it").toEqual(before);
      });
      // Nothing was written: the end state after the forged run equals the one before it (twin compares cache off too).
      expect(on[1]!.state).toEqual(on[0]!.state);
      expect(cacheOf(on[1]!)).toEqual({ enabled: true, hits: 3, misses: 0, rebuilt: 1, note: null });
      expect(cacheOf(on[2]!)).toEqual({ enabled: true, hits: 3, misses: 0, rebuilt: 0, note: null });
    });

    test("(ii) a forged shared on a page whose shared head changed underneath: the write comes from the file", async () => {
      const on = await twin(async (arm) => {
        seed(arm.root);
        await arm.run();
        const a = await docOf(arm.ctx, "a");
        await saveDraft(arm.ctx, { docId: a.id, locale: "shared", data: { slug: "a", sidebarOrder: 5 } });
        await publish(arm.ctx, { docId: a.id, locale: "shared" });
        if (arm.cache) forge(arm.root, "a.md", "shared", FORGED["shared"]);
        const r = await arm.run();
        expect(outcomes(r)["a.md"]).toBe("updated");
        expect((await docOf(arm.ctx, "a")).shared.published!.data).toEqual({ slug: "a" });
      });
      expect(cacheOf(on[1]!)).toEqual({ enabled: true, hits: 3, misses: 0, rebuilt: 1, note: null });
    });

    // On an existing page the fast path reads only `shared` and `localizedHash`; a forged `title`, `draft` or locale
    // field is never read there, so it neither rebuilds nor heals (spec 6.8: an omission at most). A forged `warnings`
    // is left out: it would show in the report until a rebuild, which spec 6.8 accepts.
    for (const field of ["shared", "title", "draft", "compareHash", "dropNames", "unionPresent"]) {
      const what = field === "shared" ? "is rebuilt and heals" : "is not read on the fast path (no rebuild, no heal)";
      test(`(i) per field: a forged ${field} on an unchanged page ${what}`, async () => {
        const on = await twin(async (arm) => {
          seed(arm.root);
          await arm.run();
          const pristine = arm.cache ? stamp(arm.root).bytes : null;
          if (arm.cache) forge(arm.root, "a.md", field, FORGED[field]);
          const r = await arm.run();
          expect(new Set(Object.values(outcomes(r)))).toEqual(new Set(["unchanged"]));
          if (arm.cache && field === "shared") expect(stamp(arm.root).bytes, field).toBe(pristine);
          if (arm.cache && field !== "shared") expect(stamp(arm.root).bytes, field).not.toBe(pristine);
        });
        const rebuilt = field === "shared" ? 1 : 0;
        expect(cacheOf(on[1]!), field).toEqual({ enabled: true, hits: 3, misses: 0, rebuilt, note: null });
      });
    }
  });

  test("a tampered entry with cacheVerify: true is an error outcome naming the file", async () => {
    await withTestDb(async (sql) => {
      await migrate(sql);
      const ctx = ctxFor(sql);
      const root = project({});
      seed(root);
      const run = (opts: Partial<StarlightImportOptions> = {}) =>
        importFolder(ctx, { dir: root, starlight: { layout, cache: true, ...opts } });
      await run();
      expect(cacheOf(await run({ cacheVerify: true }))).toEqual({ enabled: true, hits: 3, misses: 0, rebuilt: 0, note: null });
      forge(root, "a.md", "localizedHash", FORGED["localizedHash"]);
      const r = await run({ cacheVerify: true });
      expect(r.files.find((f) => f.file === `${D}/a.md`)).toMatchObject({ outcome: "error" });
      expect(r.errors).toEqual([{
        file: `${D}/a.md`,
        message: `import cache verify failed for ${D}/a.md: the cached localizedHash differs from the file`,
      }]);
      expect(cacheOf(r)).toEqual({ enabled: true, hits: 2, misses: 0, rebuilt: 0, note: null });
      // The file that errored has no entry: the cache is rewritten without it.
      expect(Object.keys(readDoc(root).entries)).toEqual([`${D}/b.md`, `${D}/c.md`]);
    });
  });

  describe("a rebuild failure stops the import (spec 6.5)", () => {
    const BROKEN = "---\ntitle: [\n---\n";
    const rowCounts = async (sql: Sql): Promise<string> => {
      const [r] = await sql`select (select count(*)::int from documents) as d, (select count(*)::int from document_shared) as s,
        (select count(*)::int from document_localized) as l`;
      return `${r!["d"]}/${r!["s"]}/${r!["l"]}`;
    };
    /**
     * Writes `text` to the docs-relative `rel` and plants a cache entry valid for its bytes (`sha256`, `to`, `ext`)
     * whose cached values are those of `a.md` with `localizedHash` forged, so the planner must rebuild it.
     */
    function plant(root: string, rel: string, text: string): void {
      put(root, rel, text);
      const doc = readDoc(root);
      const a = doc.entries[`${D}/a.md`]!;
      const sha256 = createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
      doc.entries[`${D}/${rel}`] = {
        sha256, to: `${D}/${rel}`, ext: ".md", file: { ...a.file, localizedHash: FORGED["localizedHash"] },
      } as unknown as CacheDoc["entries"][string];
      fs.writeFileSync(cacheFile(root), `${JSON.stringify(doc)}\n`);
    }

    for (const [where, rel] of [["a new page (rebuilt before its title and draft are read)", "n.md"],
      ["an existing page whose cached values show a change", "a.md"]] as const) {
      test(where, async () => {
        await withTestDb(async (sql) => {
          await migrate(sql);
          const ctx = ctxFor(sql);
          const root = project({});
          seed(root);
          await importFolder(ctx, { dir: root, starlight: { layout, cache: true } });
          plant(root, rel, BROKEN);
          const before = stamp(root);
          const rows = await rowCounts(sql);
          const state = await dumpEndState(sql);
          // The broken file is a cache hit (its bytes match), so only the rebuild runs the pipeline and fails.
          const failed = await importFolder(ctx, { dir: root, starlight: { layout, cache: true } }).then(
            () => null, (e: unknown) => e,
          );
          expect(failed).toBeInstanceOf(Error);
          // The pipeline's own message (a YAML error) may span lines, so the frame is checked at both ends.
          const message = (failed as Error).message;
          expect(message.startsWith(`import cache rebuild failed for ${D}/${rel} (`), message).toBe(true);
          expect(message.endsWith("); re-run with --no-cache"), message).toBe(true);
          expect(await rowCounts(sql)).toBe(rows);
          expect(await dumpEndState(sql)).toEqual(state);
          expect(stamp(root), "the cache file is not written").toEqual(before);
          // Without the cache the same file is an ordinary per-file error.
          const off = await importFolder(ctx, { dir: root, starlight: { layout } });
          expect(off.files.find((f) => f.file === `${D}/${rel}`)).toMatchObject({ outcome: "error" });
        });
      });
    }
  });

  describe("a new document from a warm hit stores exactly the cache-off data", () => {
    /** The cache-off import of the seeded project into a fresh schema: the reference. */
    async function reference(): Promise<Step> {
      let out: Step | null = null;
      await withTestDb(async (sql) => {
        await migrate(sql);
        const root = project({});
        seed(root);
        const report = await importFolder(ctxFor(sql), { dir: root, starlight: { layout } });
        out = { report, state: await dumpEndState(sql) };
      });
      return out!;
    }

    test("a warm checkout imported into a fresh schema, with each cached field forged in turn", async () => {
      const ref = await reference();
      const root = project({});
      seed(root);
      // Warm the cache on a throwaway schema.
      await withTestDb(async (sql) => {
        await migrate(sql);
        await importFolder(ctxFor(sql), { dir: root, starlight: { layout, cache: true } });
      });
      const pristine = stamp(root).bytes;
      for (const field of [null, ...Object.keys(FORGED)]) {
        fs.writeFileSync(cacheFile(root), pristine);
        if (field !== null) forge(root, "a.md", field, FORGED[field]);
        await withTestDb(async (sql) => {
          await migrate(sql);
          const ctx = ctxFor(sql);
          const r = await importFolder(ctx, { dir: root, starlight: { layout, cache: true } });
          const label = field ?? "no forgery";
          expect(normalizeReport(r), label).toEqual(normalizeReport(ref.report));
          expect(r.warnings, label).toEqual(ref.report.warnings);
          expect(await dumpEndState(sql), label).toEqual(ref.state);
          expect(cacheOf(r), label).toEqual({ enabled: true, hits: 3, misses: 0, rebuilt: 3, note: null });
          // A healed entry is written back (a forged field), else the cache is not rewritten.
          expect(stamp(root).bytes, label).toBe(pristine);
          const before = stamp(root);
          const next = await importFolder(ctx, { dir: root, starlight: { layout, cache: true } });
          expect(cacheOf(next), label).toEqual({ enabled: true, hits: 3, misses: 0, rebuilt: 0, note: null });
          expect(stamp(root), label).toEqual(before);
        });
      }
    });
  });
});
