import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import type { Sql } from "postgres";
import { approve, deleteDocument, getDocument, migrate, publish, recordAiDraft, saveDraft, unpublish } from "@mogging/core";
import type { Ctx } from "@mogging/core";
import { defineStarlightLayout } from "../../src/index.js";
import { importFolder } from "../../src/import.js";
import type { ImportReport, StarlightImportOptions } from "../../src/import.js";
import { withTestDb } from "../db.js";
import { localizedDigest, sameLocalizedDigest } from "../../src/starlight/classify.js";
import { config, ctxFor, docs, layout, layoutInput, project } from "./fixtures.js";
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

type CacheDoc = { format: number; context: string; entries: Record<string, { ext?: string; file: Record<string, unknown> }> };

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

/** The project-relative paths of the seeded files (three pages, each with `de` and `zh-cn`), in the cache file's order. */
const ALL = ["a", "b", "c", "de/a", "de/b", "de/c", "zh-cn/a", "zh-cn/b", "zh-cn/c"].map((p) => `${D}/${p}.md`);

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
 * @param opts.verify the cache arm also passes `cacheVerify: true` (every hit is checked against the pipeline).
 * @returns the cache-on arm's recorded imports, for the test's own `details.cache` assertions.
 */
async function twin(script: (arm: Arm) => Promise<void>, opts: { verify?: boolean } = {}): Promise<Step[]> {
  const arms: Record<"off" | "on", Step[]> = { off: [], on: [] };
  const verify = opts.verify === true;
  for (const name of ["off", "on"] as const) {
    await withTestDb(async (sql) => {
      await migrate(sql);
      const ctx = ctxFor(sql);
      const root = project({});
      const cache = name === "on";
      const arm: Arm = {
        cache, sql, ctx, root,
        run: async (opts = {}, publish = false) => {
          const on = cache ? { cache: true, ...(verify ? { cacheVerify: true } : {}) } : {};
          const starlight: StarlightImportOptions = { layout, ...opts, ...on };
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

/**
 * Makes the database reject the insert of a row of `locale` whose `title` is "boom", with a message free of any random
 * id (so the two arms of a twin run report the same error text). A file with that title parses fine and fails only
 * inside the apply transaction: no value of a locale file fails apply-time validation by itself (the fallback chain
 * supplies a missing title and every other value is validated while the file is read).
 */
async function rejectBoom(sql: Sql, locale: string): Promise<void> {
  await sql.unsafe(`create function reject_boom() returns trigger language plpgsql as $$ begin raise exception 'boom: rejected by the test'; end $$`);
  await sql.unsafe(
    `create trigger reject_boom before insert on document_localized for each row ` +
      `when (new.locale = '${locale}' and new.data->>'title' = 'boom') execute function reject_boom()`,
  );
}

const BOOM = "---\ntitle: boom\n---\nA text\n";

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
        expect(Object.keys(readDoc(arm.root).entries).sort()).toEqual(ALL);
      }
      const before = arm.cache ? stamp(arm.root) : null;
      const second = await arm.run();
      expect(new Set(Object.values(outcomes(second)))).toEqual(new Set(["unchanged"]));
      if (before !== null) expect(stamp(arm.root), "the second run does not rewrite the cache").toEqual(before);
      put(arm.root, "b.md", page("B", "English b more"));
      const third = await arm.run();
      expect(Object.entries(outcomes(third)).filter(([, o]) => o === "updated").map(([f]) => f)).toEqual(["b.md"]);
    });
    expect(cacheOf(on[0]!)).toEqual({ enabled: true, hits: 0, misses: 9, rebuilt: 0, note: null });
    expect(cacheOf(on[1]!)).toEqual({ enabled: true, hits: 9, misses: 0, rebuilt: 0, note: null });
    expect(cacheOf(on[2]!)).toEqual({ enabled: true, hits: 8, misses: 1, rebuilt: 0, note: null });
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
    expect(cacheOf(on[1]!)).toEqual({ enabled: true, hits: 9, misses: 0, rebuilt: 1, note: null });
    expect(cacheOf(on[2]!)).toEqual({ enabled: true, hits: 9, misses: 0, rebuilt: 0, note: null });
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
    expect(cacheOf(on[0]!)).toEqual({ enabled: true, hits: 0, misses: 10, rebuilt: 0, note: null });
    expect(cacheOf(on[1]!)).toEqual({ enabled: true, hits: 10, misses: 0, rebuilt: 1, note: null });
    // A page with no document is rebuilt on every run; the entry is no longer forged, so nothing is rewritten.
    expect(cacheOf(on[2]!)).toEqual({ enabled: true, hits: 10, misses: 0, rebuilt: 1, note: null });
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
    expect(cacheOf(on[1]!)).toEqual({ enabled: true, hits: 10, misses: 0, rebuilt: 0, note: null });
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
    // The unpublished English page is rebuilt (1); its locale files still equal their published heads.
    expect(cacheOf(on[1]!)).toMatchObject({ hits: 9, misses: 0, rebuilt: 1, note: null });
    // The soft-deleted page is a new page (rebuilt), and so is the document of its two locale files (`record === null`).
    expect(cacheOf(on[2]!)).toMatchObject({ hits: 9, misses: 0, rebuilt: 3, note: null });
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
      enabled: true, hits: 0, misses: 9, rebuilt: 0,
      note: "import cache ignored: built by a different version, layout, collection or runtime",
    });
    expect(cacheOf(on[2]!)).toEqual({ enabled: true, hits: 9, misses: 0, rebuilt: 0, note: null });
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
      expect(cacheOf(on[1]!)).toEqual({ enabled: true, hits: 0, misses: 9, rebuilt: 0, note: "import cache ignored: not valid JSON" });
      expect(cacheOf(on[2]!)).toEqual({ enabled: true, hits: 9, misses: 0, rebuilt: 0, note: null });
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
    expect(cacheOf(on[0]!)).toEqual({ enabled: true, hits: 0, misses: 9, rebuilt: 0, note: null });
    expect(cacheOf(on[2]!)).toEqual({ enabled: true, hits: 8, misses: 1, rebuilt: 0, note: null });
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
        enabled: true, hits: 0, misses: 9, rebuilt: 0,
        note: `import cache ignored: ${refused}; import cache not written: ${refused}`,
      });
    }
  });

  // The symbolic link test above covers a write failure that follows a read note; this one has none: the first import
  // finds no cache file at all, and only the write fails (a read-only .mogging), so the note is the write note alone.
  test.skipIf(process.getuid?.() === 0)("a first import whose cache cannot be written succeeds with the write note alone", async () => {
    let locked: string | null = null;
    try {
      const on = await twin(async (arm) => {
        seed(arm.root);
        if (arm.cache) {
          locked = path.join(arm.root, ".mogging");
          fs.mkdirSync(locked);
          fs.chmodSync(locked, 0o555);
        }
        const first = await arm.run();
        expect(first.errors, "the import itself succeeds").toEqual([]);
        expect(first.files).toHaveLength(9);
        if (arm.cache) expect(fs.readdirSync(locked!), "nothing was written").toEqual([]);
      });
      const { note, ...rest } = cacheOf(on[0]!);
      expect(rest).toEqual({ enabled: true, hits: 0, misses: 9, rebuilt: 0 });
      expect(note).toEqual(expect.any(String));
      expect(note).toMatch(/^import cache not written: /);
      expect(note).not.toMatch(/ignored/);
      expect(note).not.toMatch(/[\r\n]/);
    } finally {
      if (locked !== null) fs.chmodSync(locked, 0o755);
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
    expect(cacheOf(on[0]!)).toEqual({ enabled: true, hits: 0, misses: 9, rebuilt: 0, note: null });
    expect(cacheOf(on[1]!)).toEqual({ enabled: true, hits: 9, misses: 0, rebuilt: 0, note: null });
  });

  test("a cached shared value holding 1e400 (Infinity) discards the cache with a note instead of aborting the import", async () => {
    const on = await twin(async (arm) => {
      seed(arm.root);
      await arm.run();
      if (arm.cache) {
        // Raw JSON text: JSON.stringify would turn Infinity into null, but the file holds the digits 1e400.
        const doc = readDoc(arm.root);
        doc.entries[`${D}/a.md`]!.file["shared"] = "@@INF@@";
        fs.writeFileSync(cacheFile(arm.root), JSON.stringify(doc).replace('"@@INF@@"', '{"extra":{"x":1e400}}'));
      }
      // Must not throw (it used to: hashValue rejects Infinity while the planner reads the entry).
      const r = await arm.run();
      expect(new Set(Object.values(outcomes(r)))).toEqual(new Set(["unchanged"]));
    });
    const note = cacheOf(on[1]!).note;
    expect(note).toEqual(expect.any(String));
    expect(note).toMatch(/^import cache ignored/);
    expect(note).not.toMatch(/\n/);
    expect(cacheOf(on[1]!)).toMatchObject({ enabled: true, hits: 0, misses: 9, rebuilt: 0 });
    // The discarded cache was rewritten whole, so the next run is warm and quiet.
    expect(cacheOf(on[0]!)).toEqual({ enabled: true, hits: 0, misses: 9, rebuilt: 0, note: null });
  });

  // Spec 6.6: "a file that errors counts in neither hits nor misses"; spec 6.7: "a file that errors (not cached, the same
  // error on every run)". These pages parse fine and fail only at apply time (the database rejects them, see `rejectBoom`).
  test("a page that errors at apply time is not cached and counts in neither hits nor misses", async () => {
    const on = await twin(async (arm) => {
      seed(arm.root);
      await rejectBoom(arm.sql, "en");
      put(arm.root, "bad.md", BOOM);
      const first = await arm.run({}, true);
      expect(outcomes(first)["bad.md"]).toBe("error");
      expect(first.errors.map((e) => e.file)).toEqual([`${D}/bad.md`]);
      expect(first.errors[0]!.message).toMatch(/boom: rejected by the test/);
      if (arm.cache) expect(Object.keys(readDoc(arm.root).entries)).toEqual(ALL);
      const before = arm.cache ? stamp(arm.root) : null;
      const second = await arm.run({}, true);
      expect(outcomes(second)["bad.md"]).toBe("error");
      expect(second.errors).toEqual(first.errors);
      if (before !== null) expect(stamp(arm.root), "nothing changed: not rewritten").toEqual(before);
    });
    expect(on.map(cacheOf)).toEqual([counts(0, 9, 0), counts(9, 0, 0)]);
  });

  test("a page with a body and no title (an error at apply time, publish) is not cached and counts in neither hits nor misses", async () => {
    // Not a twin run: the message names a document id that differs between two databases.
    await withTestDb(async (sql) => {
      await migrate(sql);
      const ctx = ctxFor(sql);
      const root = project({});
      seed(root);
      put(root, "bad.md", "---\ndescription: nothing to call it\n---\nA body without a title\n");
      const run = () => importFolder(ctx, { dir: root, publish: true, starlight: { layout, cache: true } });
      const first = await run();
      expect(outcomes(first)["bad.md"]).toBe("error");
      expect(first.errors[0]!.message).toMatch(/missing required field title/);
      expect(Object.keys(readDoc(root).entries)).toEqual(ALL);
      expect(cacheOf(first)).toEqual(counts(0, 9, 0));
      const before = stamp(root);
      const second = await run();
      expect(outcomes(second)["bad.md"]).toBe("error");
      expect(cacheOf(second)).toEqual(counts(9, 0, 0));
      expect(stamp(root), "nothing changed: not rewritten").toEqual(before);
    });
  });

  test("a cached page edited into a state that errors at apply time is dropped from the cache and from the counts", async () => {
    const on = await twin(async (arm) => {
      seed(arm.root);
      await arm.run({}, true);
      if (arm.cache) expect(Object.keys(readDoc(arm.root).entries)).toEqual(ALL);
      await rejectBoom(arm.sql, "en");
      put(arm.root, "b.md", BOOM);
      const second = await arm.run({}, true);
      expect(outcomes(second)["b.md"]).toBe("error");
      if (arm.cache) expect(Object.keys(readDoc(arm.root).entries)).toEqual(ALL.filter((p) => p !== `${D}/b.md`));
      const third = await arm.run({}, true);
      expect(outcomes(third)["b.md"]).toBe("error");
      expect(third.errors).toEqual(second.errors);
      // Repairing the file caches it again.
      put(arm.root, "b.md", page("B", "English b repaired"));
      const fourth = await arm.run({}, true);
      expect(outcomes(fourth)["b.md"]).toBe("updated");
      if (arm.cache) expect(Object.keys(readDoc(arm.root).entries)).toEqual(ALL);
    });
    expect(on.map(cacheOf)).toEqual([counts(0, 9, 0), counts(8, 0, 0), counts(8, 0, 0), counts(8, 1, 0)]);
  });

  test("a cached page that is rebuilt and then errors at apply time is a hit but is not counted as rebuilt", async () => {
    const on = await twin(async (arm) => {
      seed(arm.root);
      put(arm.root, "boom.md", BOOM);
      const first = await arm.run({}, true);
      expect(outcomes(first)["boom.md"]).toBe("created");
      // The file is unchanged (a cache hit), but its document is gone, so the page is rebuilt and created again, which fails.
      await deleteDocument(arm.ctx, { docId: (await docOf(arm.ctx, "boom")).id });
      await rejectBoom(arm.sql, "en");
      const second = await arm.run({}, true);
      expect(outcomes(second)["boom.md"]).toBe("error");
      expect(second.errors.map((e) => e.file)).toEqual([`${D}/boom.md`]);
    });
    expect(cacheOf(on[0]!)).toEqual(counts(0, 10, 0));
    // The errored page is dropped from every count: no hit, no miss and, being excluded as a whole, no rebuild.
    expect(cacheOf(on[1]!)).toEqual(counts(9, 0, 0));
  });

  const MDX_PAGE = (title: string, word: string): string =>
    `---\ntitle: ${title}\n---\nimport Card from "../../components/Card.astro";\n\n<Card title="Hello">${word}</Card>\n\nText after.\n`;

  test("an .mdx source page and an .mdx locale file equal cache off when cold, warm and edited, and are cached as .mdx", async () => {
    const on = await twin(async (arm) => {
      seed(arm.root);
      put(arm.root, "m.mdx", MDX_PAGE("M", "inside"));
      put(arm.root, "de/m.mdx", MDX_PAGE("M-de", "innen"));
      const first = await arm.run({}, true);
      expect(first.errors).toEqual([]);
      if (arm.cache) {
        const entries = readDoc(arm.root).entries;
        expect(entries[`${D}/m.mdx`]!.ext).toBe(".mdx");
        expect(entries[`${D}/de/m.mdx`]!.ext).toBe(".mdx");
        expect(entries[`${D}/a.md`]!.ext).toBe(".md");
      }
      const second = await arm.run({}, true);
      expect(second.errors).toEqual([]);
      put(arm.root, "m.mdx", MDX_PAGE("M", "changed"));
      const third = await arm.run({}, true);
      expect(third.errors).toEqual([]);
    });
    expect(on.map(cacheOf)).toEqual([counts(0, 11, 0), counts(11, 0, 0), counts(10, 1, 0)]);
  });

  // A locale file's front matter may carry keys its field does not declare: they are dropped with a warning (D5), and
  // the warning comes from the cached entry on a hit, so a warm run must repeat it, in the order of a run without the cache.
  const WARN_EXTRA = "sidebar:\n  badge:\n    text: Neu\n    colour: red\n";

  test("the split warnings of locale files are repeated, in raw order, on a warm run (hits) as on a cold one", async () => {
    const on = await twin(async (arm) => {
      seed(arm.root);
      put(arm.root, "de/a.md", page("a-de", "Deutsch a", WARN_EXTRA));
      put(arm.root, "zh-cn/c.md", page("c-zh", "Chinese c", WARN_EXTRA));
      put(arm.root, "de/orphan.md", page("orphan", "no english page"));
      const first = await arm.run({}, true);
      const second = await arm.run({}, true);
      expect(first.warnings.length, "the scenario must produce warnings").toBeGreaterThanOrEqual(3);
      expect(second.warnings).toEqual(first.warnings);
    });
    // The orphan file has no English page, so it is never loaded: the nine seeded files are the hits.
    expect(cacheOf(on[1]!)).toEqual(counts(9, 0, 0));
  });

  test("the split warnings of source pages are repeated on a warm run (hits) as on a cold one", async () => {
    const on = await twin(async (arm) => {
      seed(arm.root);
      put(arm.root, "w.md", page("W", "A source page", WARN_EXTRA));
      const first = await arm.run({}, true);
      const second = await arm.run({}, true);
      expect(first.warnings.map((w) => w.file)).toContain(`${D}/w.md`);
      expect(second.warnings).toEqual(first.warnings);
    });
    expect(cacheOf(on[1]!)).toMatchObject({ misses: 0, rebuilt: 0 });
  });

  test("prune on a warm cache equals cache off", async () => {
    const on = await twin(async (arm) => {
      seed(arm.root);
      await arm.run();
      fs.rmSync(path.join(arm.root, D, "c.md"));
      const r = await arm.run({ prune: true });
      expect(r.starlight!.pruned).toEqual(["c"]);
      // The set of paths shrank: the cache is rewritten with this run's files only. The locale files of the pruned
      // page are orphans (no live document) before they are read, so they are not loaded and have no entry.
      if (arm.cache) expect(Object.keys(readDoc(arm.root).entries)).toEqual(ALL.filter((p) => !p.endsWith("/c.md")));
    });
    expect(cacheOf(on[1]!)).toEqual({ enabled: true, hits: 6, misses: 0, rebuilt: 0, note: null });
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
    // d.md (a new page) is rebuilt; the locale files of `c` still find the live document `c` and equal its heads.
    expect(cacheOf(on[2]!)).toMatchObject({ hits: 9, misses: 0, rebuilt: 1 });
    expect(cacheOf(on[3]!)).toMatchObject({ hits: 9, misses: 0, rebuilt: 1 });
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
      expect(cacheOf(on[1]!)).toEqual({ enabled: true, hits: 9, misses: 0, rebuilt: 1, note: null });
      expect(cacheOf(on[2]!)).toEqual({ enabled: true, hits: 9, misses: 0, rebuilt: 0, note: null });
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
      expect(cacheOf(on[1]!)).toEqual({ enabled: true, hits: 9, misses: 0, rebuilt: 1, note: null });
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
        expect(cacheOf(on[1]!), field).toEqual({ enabled: true, hits: 9, misses: 0, rebuilt, note: null });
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
      expect(cacheOf(await run({ cacheVerify: true }))).toEqual({ enabled: true, hits: 9, misses: 0, rebuilt: 0, note: null });
      forge(root, "a.md", "localizedHash", FORGED["localizedHash"]);
      const r = await run({ cacheVerify: true });
      expect(r.files.find((f) => f.file === `${D}/a.md`)).toMatchObject({ outcome: "error" });
      expect(r.errors).toEqual([{
        file: `${D}/a.md`,
        message: `import cache verify failed for ${D}/a.md: the cached localizedHash differs from the file`,
      }]);
      // a.md errors (counted in neither); its locale files still find the live document `a` and hit.
      expect(cacheOf(r)).toEqual({ enabled: true, hits: 8, misses: 0, rebuilt: 0, note: null });
      // The file that errored has no entry: the cache is rewritten without it.
      expect(Object.keys(readDoc(root).entries)).toEqual(ALL.filter((p) => p !== `${D}/a.md`));
    });
  });

  test("a tampered locale entry with cacheVerify: true is an error outcome naming the locale file", async () => {
    await withTestDb(async (sql) => {
      await migrate(sql);
      const ctx = ctxFor(sql);
      const root = project({});
      seed(root);
      const run = (opts: Partial<StarlightImportOptions> = {}) =>
        importFolder(ctx, { dir: root, starlight: { layout, cache: true, ...opts } });
      await run();
      expect(cacheOf(await run({ cacheVerify: true }))).toEqual({ enabled: true, hits: 9, misses: 0, rebuilt: 0, note: null });
      forge(root, "de/a.md", "compareHash", FORGED["compareHash"]);
      const r = await run({ cacheVerify: true });
      expect(r.files.find((f) => f.file === `${D}/de/a.md`)).toMatchObject({ outcome: "error" });
      expect(r.errors).toEqual([{
        file: `${D}/de/a.md`,
        message: `import cache verify failed for ${D}/de/a.md: the cached compareHash differs from the file`,
      }]);
      // de/a.md errors (counted in neither); the other eight files hit.
      expect(cacheOf(r)).toEqual({ enabled: true, hits: 8, misses: 0, rebuilt: 0, note: null });
      expect(Object.keys(readDoc(root).entries)).toEqual(ALL.filter((p) => p !== `${D}/de/a.md`));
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
          // Every page is new (rebuilt), and so is every locale file's document (`record === null`): 3 + 6.
          expect(cacheOf(r), label).toEqual({ enabled: true, hits: 9, misses: 0, rebuilt: 9, note: null });
          // A healed entry is written back (a forged field), else the cache is not rewritten.
          expect(stamp(root).bytes, label).toBe(pristine);
          const before = stamp(root);
          const next = await importFolder(ctx, { dir: root, starlight: { layout, cache: true } });
          expect(cacheOf(next), label).toEqual({ enabled: true, hits: 9, misses: 0, rebuilt: 0, note: null });
          expect(stamp(root), label).toEqual(before);
        });
      }
    });
  });
});

const FOLLOWS = "export will write the English value the next time it writes this file";
const warningsOf = (r: ImportReport, rel: string): string[] =>
  r.warnings.filter((w) => w.file === `${D}/${rel}`).map((w) => w.message);
const counts = (hits: number, misses: number, rebuilt: number) => ({ enabled: true, hits, misses, rebuilt, note: null });

/**
 * The locale files (spec 6.4): a locale file is decided from its cached digest only when that ends in "nothing to do"
 * (`published`, or `pending` with no publish to do); every other file is rebuilt from its bytes first. Every case runs
 * with the cache off and on (`twin` compares the normalized report, the raw warnings and the end state of every
 * import), and again with `cacheVerify: true` on the cache arm (h), except the cases that forge an entry.
 */
describe("the Starlight import cache (locale files)", () => {
  for (const verify of [false, true]) {
    const tag = verify ? " (cacheVerify)" : "";

    test(`(a) a locale head turned pending or approved in the database: rebuilt only where the decision needs content${tag}`, async () => {
      const on = await twin(async (arm) => {
        seed(arm.root);
        await arm.run();
        await arm.run();
        const { ctx } = arm;
        // de/a: a human draft equal to the file over a different published head (pending, DRAFT_HUMAN).
        const a = await docOf(ctx, "a");
        const pa = a.locales["de"]!.published!.data;
        await saveDraft(ctx, { docId: a.id, locale: "de", data: { ...pa, title: "Anders" } });
        await publish(ctx, { docId: a.id, locale: "de" });
        await saveDraft(ctx, { docId: a.id, locale: "de", data: pa });
        // de/b: an approved AI draft that differs from the file, whose published head still equals it (published).
        const b = await docOf(ctx, "b");
        const srcB = b.locales["en"]!.published!;
        await recordAiDraft(ctx, {
          docId: b.id, locale: "de", fields: { title: "KI" }, sourceVersion: srcB.version, sourceHashes: srcB.sourceHashes, provenance: [],
        });
        await approve(ctx, { docId: b.id, locale: "de" });
        // de/c: an approved AI draft equal to the file over a different published head (pending, APPROVED).
        const c = await docOf(ctx, "c");
        const pc = c.locales["de"]!.published!.data;
        await saveDraft(ctx, { docId: c.id, locale: "de", data: { ...pc, title: "Anders" } });
        await publish(ctx, { docId: c.id, locale: "de" });
        const srcC = c.locales["en"]!.published!;
        await recordAiDraft(ctx, {
          docId: c.id, locale: "de", fields: { title: pc["title"] }, sourceVersion: srcC.version, sourceHashes: srcC.sourceHashes, provenance: [],
        });
        await approve(ctx, { docId: c.id, locale: "de" });
        const quiet = await arm.run();
        expect(new Set(Object.values(outcomes(quiet)))).toEqual(new Set(["unchanged"]));
        const published = await arm.run({}, true);
        expect(Object.entries(outcomes(published)).filter(([, o]) => o !== "unchanged")).toEqual([["de/a.md", "updated"]]);
        expect((await docOf(ctx, "a")).locales["de"]!.published!.data).toEqual(pa);
        // de/c stays an unpublished APPROVED draft: only a DRAFT_HUMAN draft is published by the import.
        expect((await docOf(ctx, "c")).locales["de"]!.draft).toMatchObject({ state: "APPROVED" });
        await arm.run({}, true);
      }, { verify });
      expect(on.map(cacheOf)).toEqual([
        counts(0, 9, 0),
        counts(9, 0, 0),
        // without publish: de/a is pending with nothing to publish, de/b published, de/c pending (APPROVED)
        counts(9, 0, 0),
        // with publish: only de/a (pending, DRAFT_HUMAN, publish) needs its content, and so does its English page `a`
        // (the draft rule and the completeness check read it, spec 6.8): rebuilt, though unchanged
        counts(9, 0, 2),
        // de/a is published now; de/c is pending APPROVED, which the import never publishes
        counts(9, 0, 0),
      ]);
    });

    test(`(b) editing only de/a.md: one miss, that file updated, the others hit and none is rebuilt${tag}`, async () => {
      const on = await twin(async (arm) => {
        seed(arm.root);
        await arm.run();
        put(arm.root, "de/a.md", page("a-de-2", "Deutsch a zwei"));
        const r = await arm.run();
        expect(Object.entries(outcomes(r)).filter(([, o]) => o !== "unchanged")).toEqual([["de/a.md", "updated"]]);
        expect((await docOf(arm.ctx, "a")).locales["de"]!.draft).toMatchObject({ state: "DRAFT_HUMAN", data: { title: "a-de-2" } });
      }, { verify });
      expect(on.map(cacheOf)).toEqual([counts(0, 9, 0), counts(8, 1, 0)]);
    });

    test(`(c) editing only a.md so followed values change: the locale files still hit and report like cache off${tag}`, async () => {
      const on = await twin(async (arm) => {
        seed(arm.root);
        put(arm.root, "a.md", page("A", "English a", "prev: Back\nsidebar:\n  order: 2\n"));
        put(arm.root, "de/a.md", page("a-de", "Deutsch a", "prev: Zurück\nsidebar:\n  order: 2\n"));
        put(arm.root, "zh-cn/a.md", page("a-zh", "Chinese a", "sidebar:\n  order: 2\n"));
        const first = await arm.run();
        expect(warningsOf(first, "de/a.md")).toEqual([]);
        // English turns its prev link off and moves the page: both locale files now differ from what English says.
        put(arm.root, "a.md", page("A", "English a", "prev: false\nsidebar:\n  order: 3\n"));
        const r = await arm.run();
        expect(Object.entries(outcomes(r)).filter(([, o]) => o !== "unchanged")).toEqual([["a.md", "updated"]]);
        // de/a is a hit: its union value (prev) is read from the entry's unionPresent.
        // The layout's entries are sorted by path, so prev is reported first.
        expect(warningsOf(r, "de/a.md")).toEqual([`prev: ${FOLLOWS}`, `sidebar.order: ${FOLLOWS}`]);
        expect(warningsOf(r, "zh-cn/a.md")).toEqual([`sidebar.order: ${FOLLOWS}`]);
      }, { verify });
      expect(on.map(cacheOf)).toEqual([counts(0, 9, 0), counts(8, 1, 0)]);
    });

    test(`(d) a union value present, absent and {} classifies as cache off does, from the digest${tag}`, async () => {
      const on = await twin(async (arm) => {
        seed(arm.root);
        for (const s of ["a", "b", "c"]) put(arm.root, `${s}.md`, page(s.toUpperCase(), `English ${s}`, "prev: false\n"));
        put(arm.root, "de/a.md", page("a-de", "Deutsch a", "prev: Zurück\n"));
        put(arm.root, "de/c.md", page("c-de", "Deutsch c", "prev: {}\n"));
        await arm.run();
        // The published heads of de/b (prev absent in the file) and de/c (prev {} in the file) get a prev label: the
        // comparison ignores a union value the file lacks or holds as {}, so both files still equal their heads.
        for (const [slug, label] of [["b", "Y"], ["c", "X"]] as const) {
          const d = await docOf(arm.ctx, slug);
          await saveDraft(arm.ctx, { docId: d.id, locale: "de", data: { ...d.locales["de"]!.published!.data, prev: { label } } });
          await publish(arm.ctx, { docId: d.id, locale: "de" });
        }
        const r = await arm.run();
        expect(new Set(Object.values(outcomes(r)))).toEqual(new Set(["unchanged"]));
        expect(warningsOf(r, "de/a.md")).toEqual([`prev: ${FOLLOWS}`]);
        expect(warningsOf(r, "de/b.md")).toEqual([]);
        expect(warningsOf(r, "de/c.md")).toEqual([]);
      }, { verify });
      expect(on.map(cacheOf)).toEqual([counts(0, 9, 0), counts(9, 0, 0)]);
    });

    test(`(f) restore of a warm behind file and of a warm published file${tag}`, async () => {
      const on = await twin(async (arm) => {
        seed(arm.root);
        const original = page("a-de", "Deutsch a");
        await arm.run();
        put(arm.root, "de/a.md", page("a-de-2", "Deutsch a zwei"));
        await arm.run();
        await arm.run({}, true);
        // The old file comes back: it equals an earlier published version (behind), first as a miss, then as a hit.
        put(arm.root, "de/a.md", original);
        expect((await arm.run()).starlight!.behind).toEqual([`${D}/de/a.md`]);
        expect((await arm.run()).starlight!.behind).toEqual([`${D}/de/a.md`]);
        const restored = await arm.run({ restore: [`${D}/de/a.md`] });
        expect(outcomes(restored)["de/a.md"]).toBe("updated");
        expect((await docOf(arm.ctx, "a")).locales["de"]!.draft).toMatchObject({ state: "DRAFT_HUMAN", data: { title: "a-de" } });
        const current = await arm.run({ restore: [`${D}/de/b.md`] });
        expect(outcomes(current)["de/b.md"]).toBe("unchanged");
        expect(warningsOf(current, "de/b.md")).toEqual(["already current: the file equals the published translation; nothing was restored"]);
      }, { verify });
      expect(on.map(cacheOf)).toEqual([
        counts(0, 9, 0),
        counts(8, 1, 0),
        // de/a is pending (DRAFT_HUMAN) and the run publishes: rebuilt, with its English page
        counts(9, 0, 2),
        counts(8, 1, 0),
        // behind: the digest matches neither head, so the earlier-version pass needs its content
        counts(9, 0, 1),
        // restore of the behind file: the same rebuild, then saved as a human draft
        counts(9, 0, 1),
        // restore of a published file: nothing to do; de/a is pending with no publish
        counts(9, 0, 0),
      ]);
    });

    test(`(g) a warm unchanged run rebuilds none of the 9 files, with and without publish${tag}`, async () => {
      const on = await twin(async (arm) => {
        seed(arm.root);
        await arm.run();
        for (const publishFlag of [false, true]) {
          const r = await arm.run({}, publishFlag);
          expect(new Set(Object.values(outcomes(r)))).toEqual(new Set(["unchanged"]));
        }
      }, { verify });
      expect(on.map(cacheOf)).toEqual([counts(0, 9, 0), counts(9, 0, 0), counts(9, 0, 0)]);
    });
  }

  // (e) Hand work on a hit: de/a was saved as a pending draft, then the stored draft is replaced underneath, so the
  // unchanged file equals no head and no published version. It is rebuilt and saved from its real values, with the
  // union carry-over taking `prev` from the newer human draft. Each cached field is forged in turn: the result is the
  // cache-off one, and the healed entry is written back (the cache file's bytes are the ones before the forgery). The
  // case without a forgery also runs with `cacheVerify: true` (h); a forged entry is a verify error by design.
  const variants: Array<[string | null, boolean]> = [[null, false], [null, true], ...Object.keys(FORGED).map((f): [string, boolean] => [f, false])];
  for (const [field, verify] of variants) {
    const label = field === null ? (verify ? " (cacheVerify)" : "") : `, with a forged ${field}`;
    test(`(e) a hit that must write stores the cache-off data${label}`, async () => {
      const on = await twin(async (arm) => {
        seed(arm.root);
        // English turns prev off: a planner that read a forged (or stale) unionPresent after the rebuild would report
        // `prev` for de/a, which holds no prev.
        put(arm.root, "a.md", page("A", "English a", "prev: false\n"));
        await arm.run();
        put(arm.root, "de/a.md", page("a-de-2", "Deutsch a zwei"));
        await arm.run();
        const a = await docOf(arm.ctx, "a");
        const f = a.locales["de"]!.draft!.data;
        await saveDraft(arm.ctx, { docId: a.id, locale: "de", data: { ...f, title: "Anders", prev: { label: "Y" } } });
        const pristine = arm.cache ? stamp(arm.root).bytes : null;
        if (arm.cache && field !== null) forge(arm.root, "de/a.md", field, FORGED[field]);
        const before = arm.cache ? stamp(arm.root) : null;
        const r = await arm.run();
        expect(outcomes(r)["de/a.md"]).toBe("updated");
        expect(warningsOf(r, "de/a.md")).toEqual(["replaced unpublished DRAFT_HUMAN draft v3 for de"]);
        const saved = (await docOf(arm.ctx, "a")).locales["de"]!.draft!;
        expect(saved.state).toBe("DRAFT_HUMAN");
        expect(saved.data).toEqual({ ...f, prev: { label: "Y" } });
        if (arm.cache && field !== null) expect(stamp(arm.root).bytes, "the healed entry is written back").toBe(pristine);
        if (arm.cache && field === null) expect(stamp(arm.root), "nothing healed: not rewritten").toEqual(before);
        await arm.run();
      }, { verify });
      expect(on.map(cacheOf)).toEqual([counts(0, 9, 0), counts(8, 1, 0), counts(9, 0, 1), counts(9, 0, 0)]);
    });
  }

  test("(e2) a forged compareHash on a pending file with publish does not publish the stale draft", async () => {
    let pristine: string | null = null;
    const on = await twin(async (arm) => {
      seed(arm.root);
      await arm.run();
      put(arm.root, "de/a.md", page("a-de-2", "Deutsch a zwei"));
      await arm.run();
      const a = await docOf(arm.ctx, "a");
      const f = a.locales["de"]!.draft!.data;
      await saveDraft(arm.ctx, { docId: a.id, locale: "de", data: { ...f, title: "Veraltet" } });
      if (arm.cache) {
        pristine = stamp(arm.root).bytes;
        // The entry now says the file equals the stored (stale) draft: the digest classifies it `pending`.
        const stale = (await docOf(arm.ctx, "a")).locales["de"]!.draft!.data;
        const dropNames = readDoc(arm.root).entries[`${D}/de/a.md`]!.file["dropNames"] as string[];
        const compareHash = localizedDigest(layout, docs, stale).compareHash;
        expect(sameLocalizedDigest(docs, { compareHash, dropNames }, stale), "the forged digest matches the stale draft").toBe(true);
        forge(arm.root, "de/a.md", "compareHash", compareHash);
      }
      const r = await arm.run({}, true);
      expect(outcomes(r)["de/a.md"]).toBe("updated");
      const de = (await docOf(arm.ctx, "a")).locales["de"]!;
      expect(de.published!.data).toEqual(f);
      expect(de.draft).toBeNull();
      if (arm.cache) expect(stamp(arm.root).bytes, "the healed entry is written back").toBe(pristine);
    });
    expect(on.map(cacheOf)).toEqual([counts(0, 9, 0), counts(8, 1, 0), counts(9, 0, 2)]);
  });
});

/** The real rebuild rules of the locale phase (spec 6.4), each pinned by a case that fails without it. */
describe("the Starlight import cache (locale files): the rebuild rules", () => {
  test("a forged compareHash on a warm pending file (no publish) is rebuilt, classified again and writes nothing", async () => {
    let pristine: string | null = null;
    const on = await twin(async (arm) => {
      seed(arm.root);
      await arm.run();
      put(arm.root, "de/a.md", page("a-de-2", "Deutsch a zwei"));
      await arm.run();
      await arm.run();
      if (arm.cache) {
        pristine = stamp(arm.root).bytes;
        // The digest now matches no head; the real file still equals the pending draft.
        forge(arm.root, "de/a.md", "compareHash", FORGED["compareHash"]);
      }
      const before = await dumpEndState(arm.sql);
      const r = await arm.run();
      expect(outcomes(r)["de/a.md"]).toBe("unchanged");
      expect(warningsOf(r, "de/a.md")).toEqual([]);
      expect(await dumpEndState(arm.sql), "nothing is written").toEqual(before);
      if (arm.cache) expect(stamp(arm.root).bytes, "the healed entry is written back").toBe(pristine);
    });
    expect(on.map(cacheOf)).toEqual([counts(0, 9, 0), counts(8, 1, 0), counts(9, 0, 0), counts(9, 0, 1)]);
  });

  test("a forged compareHash on a warm published file is rebuilt, classified again and is not reported behind", async () => {
    let pristine: string | null = null;
    const on = await twin(async (arm) => {
      seed(arm.root);
      await arm.run();
      if (arm.cache) {
        pristine = stamp(arm.root).bytes;
        forge(arm.root, "de/b.md", "compareHash", FORGED["compareHash"]);
      }
      const before = await dumpEndState(arm.sql);
      const r = await arm.run();
      expect(new Set(Object.values(outcomes(r)))).toEqual(new Set(["unchanged"]));
      expect(r.starlight!.behind).toEqual([]);
      expect(await dumpEndState(arm.sql), "nothing is written").toEqual(before);
      if (arm.cache) expect(stamp(arm.root).bytes, "the healed entry is written back").toBe(pristine);
    });
    expect(on.map(cacheOf)).toEqual([counts(0, 9, 0), counts(9, 0, 1)]);
  });

  test("a forged shared (draft: false) on a pending draft: true file with publish does not publish it", async () => {
    let pristine: string | null = null;
    const on = await twin(async (arm) => {
      seed(arm.root);
      put(arm.root, "de/a.md", page("a-de", "Deutsch a", "draft: true\n"));
      // Day one: the file says draft: true while English does not, so it is saved and not published (a pending
      // DRAFT_HUMAN draft).
      await arm.run();
      if (arm.cache) {
        pristine = stamp(arm.root).bytes;
        forge(arm.root, "de/a.md", "shared", { draft: false });
      }
      const r = await arm.run({}, true);
      expect(outcomes(r)["de/a.md"]).toBe("unchanged");
      expect(r.files.find((x) => x.file === `${D}/de/a.md`)!.published).toBe(false);
      expect(warningsOf(r, "de/a.md")).toEqual([
        "draft: the file says draft: true while the English page does not; its translation is kept as an unpublished draft and is not published while the flag stays",
      ]);
      const de = (await docOf(arm.ctx, "a")).locales["de"]!;
      expect(de.published).toBeNull();
      expect(de.draft).toMatchObject({ state: "DRAFT_HUMAN" });
      if (arm.cache) expect(stamp(arm.root).bytes, "the healed entry is written back").toBe(pristine);
    });
    // The second run publishes the pending de/a: the file and its English page are rebuilt.
    expect(on.map(cacheOf)).toEqual([counts(0, 9, 0), counts(9, 0, 2)]);
  });

  test("a locale file that errors at apply time is not cached and counts in neither hits nor misses", async () => {
    const on = await twin(async (arm) => {
      seed(arm.root);
      await rejectBoom(arm.sql, "de");
      put(arm.root, "de/b.md", BOOM);
      const first = await arm.run({}, true);
      expect(outcomes(first)["de/b.md"]).toBe("error");
      expect(first.errors.map((e) => e.file)).toEqual([`${D}/de/b.md`]);
      expect(first.errors[0]!.message).toMatch(/boom: rejected by the test/);
      if (arm.cache) expect(Object.keys(readDoc(arm.root).entries)).toEqual(ALL.filter((p) => p !== `${D}/de/b.md`));
      const before = arm.cache ? stamp(arm.root) : null;
      const second = await arm.run({}, true);
      expect(outcomes(second)["de/b.md"]).toBe("error");
      expect(second.errors).toEqual(first.errors);
      if (before !== null) expect(stamp(arm.root), "nothing changed: not rewritten").toEqual(before);
    });
    // The second run publishes de/b (a hand-work file), so its English page `b` is rebuilt; the erroring file is not counted.
    expect(on.map(cacheOf)).toEqual([counts(0, 8, 0), counts(8, 0, 1)]);
  });

  test("a cached locale file edited into a state that errors at apply time is dropped from the cache and from the counts", async () => {
    const on = await twin(async (arm) => {
      seed(arm.root);
      await arm.run({}, true);
      if (arm.cache) expect(Object.keys(readDoc(arm.root).entries)).toEqual(ALL);
      await rejectBoom(arm.sql, "de");
      put(arm.root, "de/b.md", BOOM);
      const second = await arm.run({}, true);
      expect(outcomes(second)["de/b.md"]).toBe("error");
      if (arm.cache) expect(Object.keys(readDoc(arm.root).entries)).toEqual(ALL.filter((p) => p !== `${D}/de/b.md`));
    });
    // The edited de/b is a hand-work file the run publishes: its English page `b` is rebuilt; the erroring file is not counted.
    expect(on.map(cacheOf)).toEqual([counts(0, 9, 0), counts(8, 0, 1)]);
  });

  test("a locale file with a front-matter error keeps its error, has no entry and counts in neither hits nor misses", async () => {
    const on = await twin(async (arm) => {
      seed(arm.root);
      // de/b.md finds the live document `b`, so it is read (an orphan would be skipped before the read).
      put(arm.root, "de/b.md", "---\ntitle: [\n---\n");
      const first = await arm.run();
      expect(outcomes(first)["de/b.md"]).toBe("error");
      if (arm.cache) expect(Object.keys(readDoc(arm.root).entries)).toEqual(ALL.filter((p) => p !== `${D}/de/b.md`));
      const before = arm.cache ? stamp(arm.root) : null;
      const second = await arm.run();
      expect(second.errors).toEqual(first.errors);
      expect(outcomes(second)["de/b.md"]).toBe("error");
      if (before !== null) expect(stamp(arm.root), "nothing changed: not rewritten").toEqual(before);
    });
    expect(on.map(cacheOf)).toEqual([counts(0, 8, 0), counts(8, 0, 0)]);
  });

  describe("a locale-file rebuild failure stops the import (spec 6.5)", () => {
    const BROKEN = "---\ntitle: [\n---\n";
    const rowCounts = async (sql: Sql): Promise<string> => {
      const [r] = await sql`select (select count(*)::int from documents) as d, (select count(*)::int from document_shared) as s,
        (select count(*)::int from document_localized) as l`;
      return `${r!["d"]}/${r!["s"]}/${r!["l"]}`;
    };
    /**
     * Writes the broken `text` to the docs-relative locale file `rel` and plants an entry valid for its bytes (`sha256`,
     * `to` the English page `to`, `ext`) whose values are de/a.md's with a forged `compareHash` that matches no head,
     * so the planner must rebuild it.
     */
    function plant(root: string, rel: string, to: string, text: string): void {
      put(root, rel, text);
      const doc = readDoc(root);
      const de = doc.entries[`${D}/de/a.md`]!;
      const sha256 = createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
      doc.entries[`${D}/${rel}`] = {
        sha256, to: `${D}/${to}`, ext: ".md", file: { ...de.file, compareHash: FORGED["compareHash"] },
      } as unknown as CacheDoc["entries"][string];
      fs.writeFileSync(cacheFile(root), `${JSON.stringify(doc)}\n`);
    }

    for (const [where, rel, to, extra] of [
      ["an existing document whose digest matches no head", "de/a.md", "a.md", null],
      ["a page this run creates (no document record)", "de/n.md", "n.md", "n.md"],
    ] as const) {
      test(where, async () => {
        await withTestDb(async (sql) => {
          await migrate(sql);
          const ctx = ctxFor(sql);
          const root = project({});
          seed(root);
          await importFolder(ctx, { dir: root, starlight: { layout, cache: true } });
          if (extra !== null) put(root, extra, page("N", "English n"));
          plant(root, rel, to, BROKEN);
          const before = stamp(root);
          const rows = await rowCounts(sql);
          const state = await dumpEndState(sql);
          const failed = await importFolder(ctx, { dir: root, starlight: { layout, cache: true } }).then(
            () => null, (e: unknown) => e,
          );
          expect(failed).toBeInstanceOf(Error);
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
});

/**
 * The English page's cached state must not steer a locale file's publish decision (spec 6.8, hardened). A forged
 * entry for an English page can still make that page look unchanged (the omission is accepted), but every locale
 * decision that can write reads the page's real values, so the decision is the cache-off one. Each scenario edits an
 * English page, then plants an entry valid for the new bytes whose values are the page's OLD ones (equal to the
 * database), which sends the page down the cached fast path.
 */
describe("the Starlight import cache: a forged English entry does not steer a locale publish decision", () => {
  /** What the locale file of page `a` ended up as. */
  type Seen = { published: boolean; draft: boolean; outcome: string; warnings: string[] };

  /** Writes `text` as English `a.md` and plants an entry for its bytes holding the values the cache has for `a.md` now. */
  function plantEnglish(root: string, text: string): void {
    const doc = readDoc(root);
    const entry = doc.entries[`${D}/a.md`]!;
    put(root, "a.md", text);
    (entry as unknown as { sha256: string }).sha256 = createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
    fs.writeFileSync(cacheFile(root), `${JSON.stringify(doc)}\n`);
  }

  /**
   * The forged English entry really took the cached fast path (a.md is `unchanged` although its bytes changed: a
   * test whose forgery missed would pass with nothing to prove), and exactly `rebuilt` files were rebuilt: the locale
   * file that is decided from its content, when it is a hit, and the English page `a` that the publish decision reads.
   */
  function expectForged(report: ImportReport, rebuilt: number): void {
    expect(outcomes(report)["a.md"], "the forged English entry was taken as a hit").toBe("unchanged");
    expect(cacheOf(report).rebuilt, "the English page was rebuilt for the decision").toBe(rebuilt);
  }

  /**
   * Runs `prep`, then the final import (with `publish`) with `finalEnglish` as English `a.md` (planted as a forged entry
   * on the cache arm), and reports what the `locale` file (in folder `dir`) of page `a` ended up as.
   */
  async function scenario(
    cache: boolean, prep: (run: (publish: boolean) => Promise<ImportReport>, root: string) => Promise<void>, finalEnglish: string,
    locale = "de", dir = "de", publish = true, restore: string[] = [],
  ): Promise<{ seen: Seen; end: EndState; report: ImportReport; root: string; next: () => Promise<EndState> }> {
    let out: Awaited<ReturnType<typeof scenario>> | null = null;
    await withTestDb(async (sql) => {
      await migrate(sql);
      const ctx = ctxFor(sql);
      const root = project({});
      const run = (publish: boolean, restoring: string[] = []): Promise<ImportReport> =>
        importFolder(ctx, { dir: root, publish, starlight: { layout, ...(restoring.length > 0 ? { restore: restoring } : {}), ...(cache ? { cache: true } : {}) } });
      seed(root);
      await prep(run, root);
      if (cache) plantEnglish(root, finalEnglish);
      else put(root, "a.md", finalEnglish);
      const report = await run(publish, restore);
      const de = (await docOf(ctx, "a")).locales[locale]!;
      const seen: Seen = {
        published: de.published !== null && de.draft === null, draft: de.draft !== null,
        outcome: outcomes(report)[`${dir}/a.md`]!, warnings: warningsOf(report, `${dir}/a.md`),
      };
      const end = await dumpEndState(sql);
      // One more run: a healed entry lets the English edit through, so the two arms converge.
      out = { seen, end, report, root, next: async () => { await run(true); return dumpEndState(sql); } };
      (out as { later?: EndState }).later = await out.next();
    });
    return out!;
  }

  test("a forged draft: false on an English page that really says draft: true does not keep a locale draft unpublished", async () => {
    const prep = async (run: (p: boolean) => Promise<ImportReport>, root: string): Promise<void> => {
      await run(true);
      // English says draft: false, so an edited locale file saying draft: true is kept as an unpublished draft.
      put(root, "de/a.md", page("a-de-2", "Deutsch a", "draft: true\n"));
      await run(true);
    };
    const edited = page("A", "English a", "draft: true\n");
    const off = await scenario(false, prep, edited);
    const on = await scenario(true, prep, edited);
    // English now says draft: true as well, so the locale flag no longer holds the translation back: it is published.
    expect(off.seen).toMatchObject({ published: true, draft: false });
    expect(on.seen).toEqual(off.seen);
    expectForged(on.report, 2);
    expect((on as unknown as { later: EndState }).later, "the healed entry lets the English edit through").toEqual(
      (off as unknown as { later: EndState }).later,
    );
  });

  test("a forged draft: true on an English page that really says draft: false does not publish a locale draft", async () => {
    const prep = async (run: (p: boolean) => Promise<ImportReport>, root: string): Promise<void> => {
      await run(true);
      put(root, "a.md", page("A", "English a", "draft: true\n"));
      await run(true);
      // English says draft: true in the database, and the locale file is saved (not published) as a human draft.
      put(root, "de/a.md", page("a-de-2", "Deutsch a", "draft: true\n"));
      await run(false);
    };
    const edited = page("A", "English a");
    const off = await scenario(false, prep, edited);
    const on = await scenario(true, prep, edited);
    // English really says draft: false again, so the locale file's draft: true holds the translation back.
    expect(off.seen).toMatchObject({ published: false, draft: true });
    expect(on.seen).toEqual(off.seen);
    expectForged(on.report, 2);
    expect((on as unknown as { later: EndState }).later, "the healed entry lets the English edit through").toEqual(
      (off as unknown as { later: EndState }).later,
    );
  });

  test("a forged English entry without the body the page really has does not publish an incomplete translation", async () => {
    const prep = async (run: (p: boolean) => Promise<ImportReport>, root: string): Promise<void> => {
      // English `a` has no body and neither has the German file, so it is complete.
      put(root, "a.md", page("A", ""));
      await run(true);
      put(root, "de/a.md", page("a-de-2", ""));
    };
    // English `a` really gets a body, which the edited German file lacks: the translation is incomplete.
    const edited = page("A", "English a");
    const off = await scenario(false, prep, edited);
    const on = await scenario(true, prep, edited);
    expect(off.seen).toMatchObject({ published: false, draft: true });
    expect(off.seen.warnings.join("\n")).toMatch(/incomplete translation \(missing body\)/);
    expect(on.seen).toEqual(off.seen);
    expectForged(on.report, 1);
    expect((on as unknown as { later: EndState }).later, "the healed entry lets the English edit through").toEqual(
      (off as unknown as { later: EndState }).later,
    );
  });

  test("a forged English entry does not keep a day-one locale file unpublished, with or without publish", async () => {
    const prep = async (run: (p: boolean) => Promise<ImportReport>, root: string): Promise<void> => {
      // The Chinese file of `a` is new in the final run: it has no rows, so it is saved untracked and published on day one.
      fs.rmSync(path.join(root, D, "zh-cn", "a.md"));
      await run(true);
      put(root, "zh-cn/a.md", page("a-zh", "Chinese a", "draft: true\n"));
    };
    const edited = page("A", "English a", "draft: true\n");
    const off = await scenario(false, prep, edited, "zh-CN", "zh-cn", false);
    const on = await scenario(true, prep, edited, "zh-CN", "zh-cn", false);
    // English says draft: true as well, so the file's flag holds nothing back: it is published although the run does not publish.
    expect(off.seen).toMatchObject({ published: true, draft: false });
    expect(on.seen).toEqual(off.seen);
    expectForged(on.report, 1);
  });

  // A locale file that cannot publish never rebuilds the English page itself, but when a sibling of the same page does
  // (and heals the entry), it reads the page the sibling rebuilt: its follows-English and locale-draft warnings are the
  // cache-off ones whatever order the two files are visited in.
  for (const [label, pend, other] of [
    ["after", { locale: "de", dir: "de" }, { dir: "zh-cn", title: "a-zh" }],
    ["before", { locale: "zh-CN", dir: "zh-cn" }, { dir: "de", title: "a-de" }],
  ] as const) {
    test(`a sibling that cannot publish reads the English page the publishing sibling rebuilt (visited ${label} it)`, async () => {
      const prep = async (run: (p: boolean) => Promise<ImportReport>, root: string): Promise<void> => {
        await run(true);
        // `pend` is saved as a human draft (not published); `other` is a published translation whose file says draft: true.
        put(root, `${pend.dir}/a.md`, page("a-pending", "Pending a"));
        await run(false);
        put(root, `${other.dir}/a.md`, page(other.title, `${other.dir === "de" ? "Deutsch" : "Chinese"} a`, "draft: true\n"));
      };
      // English really says draft: true, so the sibling's flag follows English and there is nothing to warn about.
      const edited = page("A", "English a", "draft: true\n");
      const off = await scenario(false, prep, edited, pend.locale, pend.dir);
      const on = await scenario(true, prep, edited, pend.locale, pend.dir);
      expect(off.seen).toMatchObject({ published: true, draft: false });
      expect(warningsOf(off.report, `${other.dir}/a.md`), "no draft warning with the cache off").toEqual([]);
      expectForged(on.report, 2);
      expect(on.seen).toEqual(off.seen);
      expect(warningsOf(on.report, `${other.dir}/a.md`)).toEqual(warningsOf(off.report, `${other.dir}/a.md`));
    });
  }

  test("a forged English entry does not keep a restored behind file unpublished", async () => {
    const prep = async (run: (p: boolean) => Promise<ImportReport>, root: string): Promise<void> => {
      await run(true);
      put(root, "de/a.md", page("a-de-2", "Deutsch a"));
      await run(true);
      // The old export of the German file (with a draft flag) is behind the newer published translation.
      put(root, "de/a.md", page("a-de", "Deutsch a", "draft: true\n"));
    };
    const edited = page("A", "English a", "draft: true\n");
    const restore = [`${D}/de/a.md`];
    const off = await scenario(false, prep, edited, "de", "de", true, restore);
    const on = await scenario(true, prep, edited, "de", "de", true, restore);
    // English really says draft: true, so the restored file's flag holds nothing back: it is published again.
    expect(off.seen).toMatchObject({ published: true, draft: false, outcome: "updated" });
    expect(on.seen).toEqual(off.seen);
    // The German file's bytes changed since the last run, so it is a miss (its digest comes from its real values): only the
    // English page counts as rebuilt.
    expectForged(on.report, 1);
  });
});
