import fs from "node:fs";
import path from "node:path";
import type { Sql } from "postgres";
import {
  ValidationError, createDocument, deleteDocument, getDocuments, hashValue, listDocuments, listLocaleRows,
  listPublishedVersions, normalizeValue,
} from "@mogging/core";
import type { Collection, Ctx, DocumentRecord, HeadPair } from "@mogging/core";
import { beginWriteRun, publishWithinRun, saveDraftWithinTx } from "@mogging/core/internal";
import type { Tx, WriteRun } from "@mogging/core/internal";
import type {
  CacheDetails, FileMessage, FileOutcome, ImportInput, ImportReport, SafetyStop, StarlightImportOptions,
} from "../import.js";
import { classifyEarlier, classifyHeads, classifyHeadsByDigest, missingLocalized } from "./classify.js";
import type { FileClass } from "./classify.js";
import { computeFile, loadFile } from "./loadFile.js";
import type { ComputedFile, LoadedFile } from "./loadFile.js";
import { cacheContext, readCache, writeCache } from "./parseCache.js";
import type { CacheEntry } from "./parseCache.js";
import { rebaseTree, rebaseValueAt } from "./rebase.js";
import type { StarlightLayout } from "./layout.js";
import { present } from "./present.js";
import { scanDocs } from "./scan.js";
import type { Scan, ScannedFile } from "./scan.js";
import type { RichTextRoot } from "../tree.js";
import { resolveConcurrency, runGroups } from "./concurrency.js";

type Rec = Record<string, unknown>;

/** The most documents one `listDocuments` page returns here (and so the most one `getDocuments` call reads). */
const PAGE = 200;

/** One scope (`shared` or the source locale) of a page, with the data the file says it must hold. */
type ScopePlan = {
  locale: string;
  data: Rec;
  /** What the apply phase does with this scope: nothing, publish the existing draft head, or save and publish. */
  act: "none" | "publish" | "save";
};

/** A readable source page: its canonical values and the document it matched (the locale pass reads these). */
type SourcePage = {
  file: ScannedFile;
  /** The front matter's `title` when it is a string. */
  title: string | null;
  /** The document whose published or draft slug is the file's slug, or `null` for a new page. */
  record: DocumentRecord | null;
  /** The shared values, `slug` included, canonical. */
  shared: Rec;
  /** The source-locale values, canonical. */
  localized: Rec;
  /** A new page the run does not create (a `draft: true` file, or held back by the safety stop). */
  skipped: boolean;
  /**
   * The loaded file when `shared` is its cached value and `localized` the stored one, because the page was decided
   * from the cache alone (the fast path of `planSource`); `null` when both come from the file's real bytes.
   */
  cached: LoadedFile | null;
};

/** A source page with something to write and what the run will do with each scope. */
type PagePlan = {
  file: ScannedFile;
  /** The document whose published or draft slug is the file's slug, or `null` for a new page. */
  record: DocumentRecord | null;
  scopes: ScopePlan[];
};

/** Everything phase 1 computed. Phase 2 (and a later locale pass) only reads it and fills `outcomes`. */
type Plan = {
  ctx: Ctx;
  options: StarlightImportOptions;
  col: Collection;
  scan: Scan;
  outcomes: Map<string, FileOutcome>;
  warnings: FileMessage[];
  errors: Map<string, string>;
  /** Every readable source page, written or not. */
  pages: SourcePage[];
  /** Pages with something to write (a new document, a save or a publish). */
  writes: PagePlan[];
  /** Documents the prune soft-deletes, in slug order. */
  prune: Array<{ id: string; slug: string }>;
  stop: SafetyStop | null;
  unsupported: string[];
  /** The live documents by published slug, then by draft slug (the locale pass finds a page's document here). */
  bySlug: Map<string, DocumentRecord>;
  /** The guard-once write run, created lazily by {@link writeRun} at the first write; `null` until then. */
  run: Promise<WriteRun> | null;
  /** The import cache of this run (spec 6.4 to 6.6); with `enabled: false` every other field stays empty. */
  cache: {
    enabled: boolean;
    /** `cacheVerify`: every hit is also checked against the pipeline's output. */
    verify: boolean;
    /** The entries read from the cache file, by project-relative path. */
    entries: Map<string, CacheEntry>;
    /** Every readable source file of this run, loaded through the cache, by project-relative path. */
    loaded: Map<string, LoadedFile>;
    /** The context digest of this run (`cacheContext`); `""` when the cache is off. */
    context: string;
    /** Why the cache file was not used (one line), or `null`. */
    readNote: string | null;
  };
};

/**
 * The write run of this import: runs the licence and actor guards on the first call and returns the same promise
 * afterwards, so one import makes at most one successful licence read. A `LicenceError` stays cached (the import
 * aborts on it); any other failure (a database error on the licence read, a NUL actor) is not cached, so the next
 * call runs the guards again. In the source phase a failed read costs the page being written (the next page
 * retries); in the locale phase the error is captured once and thrown to every file that writes in that run, so
 * it costs every changed locale file of the run. Never called for a dry run, an all-unchanged run
 * or a prune-only run, and never from inside a per-file loop's transaction.
 *
 * @param plan the plan whose context the guards read.
 * @returns the run handle (config and actor only).
 * @throws {LicenceError} when the evaluation has ended without a key.
 * @throws {ValidationError} for an actor containing U+0000.
 * @throws {Error} a database error from the licence read.
 */
function writeRun(plan: Plan): Promise<WriteRun> {
  plan.run ??= beginWriteRun(plan.ctx).catch((e: unknown) => {
    if (!isNamed(e, "LicenceError")) plan.run = null;
    throw e;
  });
  return plan.run;
}

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Name-based error test: a user config may load a second copy of core (AGENTS.md, CLI). */
const isNamed = (e: unknown, name: string): boolean => e instanceof Error && e.name === name;

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function isPlain(v: unknown): v is Rec {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);
}

/** The slug a snapshot holds, or `null`. */
function slugOf(s: { data: Rec } | null): string | null {
  return s !== null && typeof s.data["slug"] === "string" ? s.data["slug"] : null;
}

/** Whether a draft head can be published as it is (`DRAFT_AI` never can, spec 3). */
const publishable = (state: string): boolean => state === "DRAFT_HUMAN" || state === "APPROVED";

/**
 * Brings the values of a file to the stored canonical form: the body's image sources and ESM specifiers and the
 * layout's `fileRefs` are rebased from the file to `toPath` (`img.png` becomes `./img.png`; an English file is
 * rebased to itself, a locale file to its English page), then every value is normalized again (`normalizeValue` also
 * refuses a NUL).
 *
 * @returns the canonical shared and localized values and the rebasing errors (an `mdxjsEsm` block that did not parse).
 */
export function canonical(
  layout: StarlightLayout, col: Collection, filePath: string, shared: Rec, localized: Rec, toPath: string = filePath,
): { shared: Rec; localized: Rec; errors: string[] } {
  const errors: string[] = [];
  const bodyName = Object.entries(col.fields).find(([, f]) => f.body)?.[0];
  const fix = (scope: Rec, isLocalized: boolean): Rec => {
    const out: Rec = {};
    for (const [k, v] of Object.entries(scope)) {
      let value = v;
      if (k === bodyName && isPlain(value)) {
        const r = rebaseTree(value as unknown as RichTextRoot, filePath, toPath);
        errors.push(...r.errors);
        value = r.tree;
      }
      if (isLocalized) {
        for (const ref of layout.fileRefs) {
          const [head, ...leaf] = ref.split(".") as [string, ...string[]];
          if (head === k) value = rebaseValueAt(value, leaf, filePath, toPath);
        }
      }
      out[k] = normalizeValue(col.fields[k]!, value, k);
    }
    return out;
  };
  return { shared: fix(shared, false), localized: fix(localized, true), errors };
}

let emptyHashMemo: string | null = null;

/** `hashValue({})`: the hash of empty values, computed once. */
const emptyHash = (): string => (emptyHashMemo ??= hashValue({}));

/**
 * Decides what the apply phase does with one scope given its current heads.
 *
 * @param pair the scope's current heads (absent for a new document or a scope with no row).
 * @param data the scope's values; not read when `known` is given.
 * @param known the hash of the scope's values (a cached `localizedHash`), used instead of `data`: the values are
 * empty exactly when it equals `hashValue({})`.
 * @returns `"none"`, `"publish"` (the draft head equals the values and is publishable) or `"save"`.
 */
function decide(pair: HeadPair | undefined, data: Rec, known?: { hash: string }): ScopePlan["act"] {
  const published = pair?.published ?? null;
  const draft = pair?.draft ?? null;
  const empty = known === undefined ? Object.keys(data).length === 0 : known.hash === emptyHash();
  if (empty && published === null && draft === null) return "none";
  const hash = known === undefined ? hashValue(data) : known.hash;
  if (published !== null && hashValue(published.data) === hash) return "none";
  if (draft !== null && publishable(draft.state) && hashValue(draft.data) === hash) return "publish";
  return "save";
}

/**
 * Phase 1 for the source pages: scans the docs folder, reads every source file, reads the collection's documents a
 * page at a time, and computes every outcome, the safety stop and the prune list. Nothing is written.
 *
 * With `cache` on (spec 6.4, 6.5) each file is loaded through the import cache, and only one decision is taken from
 * cached values: an existing page whose two scopes come out `none` from the cached `shared` and `localizedHash` is
 * `unchanged`. Every other page (a new one first of all, before its `title` or `draft` is read) is rebuilt from its
 * bytes with `LoadedFile.real()` and decided again from the real values, so whatever is written comes from the file.
 * A rebuild failure is thrown from here, outside every per-file `try`, and stops the import.
 */
async function planSource(ctx: Ctx, input: ImportInput & { starlight: StarlightImportOptions }): Promise<Plan> {
  const options = input.starlight;
  const { layout } = options;
  let st: fs.Stats | null = null;
  try { st = fs.statSync(input.dir); } catch { st = null; }
  if (st === null || !st.isDirectory()) throw new ValidationError(`import directory not found: ${input.dir}`);
  const col = ctx.config.collections.find((c) => c.name === layout.collection);
  if (col === undefined) throw new ValidationError(`Starlight layout: unknown collection "${layout.collection}"`);

  const sourceLocale = ctx.config.locales.source;
  const scan = scanDocs(input.dir, layout, ctx.config);
  const srcUnsupported = scan.unsupported.filter((u) => u.locale === sourceLocale);
  const srcLinks = scan.symlinks.filter((l) => l.locale === sourceLocale);
  if (scan.sources.length === 0) {
    throw new ValidationError(`no source file found under ${layout.docsDir} (a wrong directory or an empty checkout?)`);
  }

  // ---- The import cache: read once the directory, the collection and the source files are known ---------------
  const cache: Plan["cache"] = {
    enabled: options.cache === true, verify: options.cacheVerify === true,
    entries: new Map(), loaded: new Map(), context: "", readNote: null,
  };
  if (cache.enabled) {
    cache.context = cacheContext(layout, col, sourceLocale);
    const read = readCache(input.dir, cache.context);
    cache.entries = read.entries;
    cache.readNote = read.note;
  }

  const warnings: FileMessage[] = [...scan.warnings];
  const unsupported = scan.unsupported.map((u) => u.path).sort(byText);
  if (unsupported.length > 0) {
    warnings.push({
      file: layout.docsDir,
      message: `${unsupported.length} file(s) with a Starlight extension Mogging does not import (only .md and .mdx): ${unsupported.join(", ")}`,
    });
  }

  const outcomes = new Map<string, FileOutcome>();
  const errors = new Map<string, string>();
  const setOutcome = (file: string, outcome: FileOutcome["outcome"], docId: string | null, published = false): void => {
    outcomes.set(file, { file, docId, outcome, published });
  };

  // ---- Read the source files --------------------------------------------------------------------------------
  const sources = [...scan.sources].sort((a, b) => byText(a.path, b.path));
  // A readable file: with the cache off, its values computed now; with it on, the loaded file, whose fields are
  // accessors over its current entry (cached until `real()` rebuilds it). Never a copy of its localized values.
  const readable: Array<{ file: ScannedFile; values: ComputedFile | LoadedFile; loaded: LoadedFile | null }> = [];
  const unreadable: string[] = [];
  for (const f of sources) {
    if (f.error !== null) { errors.set(f.path, f.error); unreadable.push(f.path); continue; }
    try {
      const abs = path.join(input.dir, ...f.path.split("/"));
      if (cache.enabled) {
        const loaded = loadFile({
          layout, col, path: f.path, abs, to: f.path, ext: f.ext, buf: fs.readFileSync(abs),
          entry: cache.entries.get(f.path), verify: cache.verify, cache: true,
        });
        cache.loaded.set(f.path, loaded);
        readable.push({ file: f, values: loaded, loaded });
      } else {
        readable.push({ file: f, values: computeFile(layout, col, f.path, f.path, f.ext, fs.readFileSync(abs, "utf8")), loaded: null });
      }
    } catch (e) {
      errors.set(f.path, msg(e));
      unreadable.push(f.path);
    }
  }
  for (const l of srcLinks) unreadable.push(l.path);

  // ---- Read the collection's documents, a page at a time ------------------------------------------------------
  const records: DocumentRecord[] = [];
  for (let after: string | undefined;;) {
    const page = await listDocuments(ctx, { collection: col.name, limit: PAGE, after, includeDeleted: false });
    if (page.items.length > 0) {
      records.push(...(await getDocuments(ctx, { collection: col.name, docIds: page.items.map((i) => i.id) })));
    }
    if (page.next === null) break;
    after = page.next;
  }
  const live = records.filter((r) => r.deletedAt === null);
  type Doc = { rec: DocumentRecord; pub: string | null; draft: string | null };
  const docs: Doc[] = live.map((rec) => ({ rec, pub: slugOf(rec.shared.published), draft: slugOf(rec.shared.draft) }))
    .filter((d) => d.pub !== null || d.draft !== null);
  const byPub = new Map<string, Doc>();
  const byDraft = new Map<string, Doc>();
  for (const d of docs) {
    if (d.pub !== null && !byPub.has(d.pub)) byPub.set(d.pub, d);
    if (d.draft !== null && !byDraft.has(d.draft)) byDraft.set(d.draft, d);
  }

  // A file claims the document holding its slug as the published slug first, then (an interrupted rename) as the
  // draft slug; a document is claimed by one file only.
  const claimed = new Map<Doc, string>();
  const docOf = new Map<string, Doc>();
  for (const via of [byPub, byDraft]) {
    for (const f of sources) {
      if (f.slug === "" || docOf.has(f.path)) continue;
      const d = via.get(f.slug);
      if (d !== undefined && !claimed.has(d)) { claimed.set(d, f.path); docOf.set(f.path, d); }
    }
  }

  // ---- Gone and new ---------------------------------------------------------------------------------------------
  // A document is found when its published or draft slug has a source file in ANY state: read, errored, colliding,
  // another Starlight extension, a file link; or lies under a linked folder (never followed).
  const seen = new Set<string>();
  for (const f of sources) if (f.slug !== "") seen.add(f.slug);
  for (const u of srcUnsupported) seen.add(u.slug);
  for (const l of srcLinks) if (l.kind === "file") seen.add(l.slug);
  const folders = srcLinks.filter((l) => l.kind === "folder").map((l) => `${l.slug}/`);
  const found = (slug: string | null): boolean =>
    slug !== null && (seen.has(slug) || folders.some((p) => slug.startsWith(p)));
  const titleOf = (rec: DocumentRecord): string | null => {
    const t = rec.locales[sourceLocale]?.published?.data["title"];
    return typeof t === "string" ? t : null;
  };
  const gone = docs.filter((d) => !found(d.pub) && !found(d.draft))
    .map((d) => ({ doc: d, slug: (d.pub ?? d.draft)! }))
    .sort((a, b) => byText(a.slug, b.slug));
  const fresh = readable.filter((r) => !docOf.has(r.file.path));
  // A new page is decided from its real values: rebuilt before its `title` (the stop) or `draft` is read.
  for (const r of fresh) r.loaded?.real();
  const added = fresh.map((r) => ({ file: r.file.path, slug: r.file.slug, title: r.values.title }));

  // Prune never runs past a source entry it could not read (a new `draft: true` page is not one).
  if (options.prune === true && unreadable.length > 0) {
    throw new ValidationError(
      `prune refused: these source entries could not be read, so no document can be called gone: ${unreadable.sort(byText).join(", ")}`,
    );
  }

  let stop: SafetyStop | null = null;
  if (gone.length > 0 && added.length > 0 && options.acceptNewAndGone !== true) {
    stop = {
      gone: gone.map((g) => ({ slug: g.slug, title: titleOf(g.doc.rec) })),
      added,
      command: gone.length === 1 && added.length === 1 ? `mogging rename ${gone[0]!.slug} ${added[0]!.slug}` : null,
    };
  }
  const prune = options.prune === true && stop === null ? gone.map((g) => ({ id: g.doc.rec.id, slug: g.slug })) : [];

  // ---- Outcomes ---------------------------------------------------------------------------------------------------
  for (const f of sources) {
    if (errors.has(f.path)) setOutcome(f.path, "error", docOf.get(f.path)?.rec.id ?? null);
  }
  const writes: PagePlan[] = [];
  const pages: SourcePage[] = [];
  const slugField = col.fields["slug"]!;
  for (const r of readable) {
    const filePath = r.file.path;
    const doc = docOf.get(filePath) ?? null;
    const { values, loaded } = r;
    const slug = normalizeValue(slugField, r.file.slug, "slug");
    // `values.shared` is the current one: the cached values until a rebuild, the real ones after it.
    const sharedNow = (): Rec => ({ slug, ...values.shared });
    // The page record the locale pass reads; `localized` is a getter, so building it never reads the values.
    const page = (shared: Rec, localized: () => Rec, skipped: boolean, cached: LoadedFile | null = null): SourcePage => ({
      file: r.file, title: values.title, record: doc?.rec ?? null, shared, get localized() { return localized(); }, skipped, cached,
    });
    const skipped = doc === null && (values.draft || stop !== null);
    if (skipped) {
      pages.push(page(sharedNow(), () => values.localized, true));
      setOutcome(filePath, "skipped", null);
      continue;
    }
    const stored = (): Rec => doc?.rec.locales[sourceLocale]?.published?.data ?? {};
    let shared = sharedNow();
    // The one decision taken from cached values (spec 6.4): an existing page whose scopes are both `none`.
    if (loaded !== null && doc !== null && decide(doc.rec.shared, shared) === "none"
      && decide(doc.rec.locales[sourceLocale], {}, { hash: loaded.localizedHash }) === "none") {
      pages.push(page(shared, stored, false, loaded));
      setOutcome(filePath, "unchanged", doc.rec.id, false);
      continue;
    }
    // Anything else is decided from the file's real values: a hit is rebuilt from its bytes first.
    if (loaded !== null) {
      loaded.real();
      shared = sharedNow();
    }
    const localized = values.localized;
    const scopes: ScopePlan[] = [
      { locale: "shared", data: shared, act: decide(doc?.rec.shared, shared) },
      { locale: sourceLocale, data: localized, act: decide(doc?.rec.locales[sourceLocale], localized) },
    ];
    if (doc === null) {
      // A new document: saved and published, except a localized scope with nothing in it.
      const empty = loaded === null ? Object.keys(localized).length === 0 : loaded.localizedHash === emptyHash();
      for (const s of scopes) s.act = empty && s.locale !== "shared" ? "none" : "save";
    }
    const acts = scopes.some((s) => s.act !== "none");
    if (!acts) {
      pages.push(page(shared, loaded === null ? () => localized : stored, false));
      setOutcome(filePath, "unchanged", doc!.rec.id, false);
      continue;
    }
    pages.push(page(shared, () => localized, false));
    setOutcome(filePath, doc === null ? "created" : "updated", doc?.rec.id ?? null, true);
    writes.push({ file: r.file, record: doc?.rec ?? null, scopes });
  }
  // The split warnings, in file order: pushed after the decisions, so a rebuilt file reports its real ones. Nothing
  // else is pushed between the read and here, so the raw order is the one of a run without the cache.
  for (const r of readable) for (const w of r.values.warnings) warnings.push({ file: r.file.path, message: w });

  const bySlug = new Map<string, DocumentRecord>();
  for (const [slug, d] of byPub) bySlug.set(slug, d.rec);
  for (const [slug, d] of byDraft) if (!bySlug.has(slug)) bySlug.set(slug, d.rec);

  return { ctx, options, col, scan, outcomes, warnings, errors, pages, writes, prune, stop, unsupported, bySlug, run: null, cache };
}

/**
 * The cache's part of the report, after writing the cache file when this run must (spec 6.6). Called only when no
 * exception escaped the run. The file is never written on a dry run, nor when nothing changed: no miss, no healed
 * entry, the same set of paths as was read, and no read note (so an all-unchanged run on a read-only checkout stays
 * quiet). The entries written are the current entries of this run's readable files, sorted by path. A write failure
 * is a note joined to the read note with `"; "`, never an error.
 *
 * @param plan the plan, after the apply phases.
 * @param root the project root.
 * @param dryRun whether the run was a dry run.
 * @returns the counts and the note; all zero and `null` when the cache is off.
 */
function finishCache(plan: Plan, root: string, dryRun: boolean): CacheDetails {
  const c = plan.cache;
  if (!c.enabled) return { enabled: false, hits: 0, misses: 0, rebuilt: 0, note: null };
  // A file whose outcome is `error` (it parsed, then failed at apply time) is neither counted nor cached (spec 6.6, 6.7):
  // the same error is expected on every run. A `skipped` file is a valid entry, so it stays. `loaded` and `outcomes` share
  // the project-relative path of the file as key, for source files and locale files alike.
  const live = [...c.loaded].filter(([p]) => plan.outcomes.get(p)?.outcome !== "error");
  const files = live.map(([, l]) => l);
  const hits = files.filter((l) => l.hit).length;
  const misses = files.length - hits;
  const rebuilt = files.filter((l) => l.rebuilt).length;
  let note = c.readNote;
  if (!dryRun) {
    const samePaths = live.length === c.entries.size && live.every(([p]) => c.entries.has(p));
    if (misses > 0 || files.some((l) => l.healed) || !samePaths || c.readNote !== null) {
      const written = writeCache(root, c.context, new Map(live.map(([p, l]) => [p, l.entry] as const).sort((a, b) => byText(a[0], b[0]))));
      if (written !== null) note = note === null ? written : `${note}; ${written}`;
    }
  }
  return { enabled: true, hits, misses, rebuilt, note };
}

/**
 * Phase 2 for the source pages: one transaction per page (the document if new, the saves, then the publishes), then
 * the prune. A page that fails becomes an `error` outcome and the run goes on; a licence error aborts it.
 */
async function applySource(plan: Plan): Promise<void> {
  const { ctx, col } = plan;
  const inTx = <T>(fn: (tx: Tx, tctx: Ctx) => Promise<T>): Promise<T> =>
    ctx.sql.begin(async (tx) => fn(tx, { ...ctx, sql: tx as unknown as Sql })) as Promise<T>;

  for (const page of plan.writes) {
    try {
      // The guards run here, once per import, before the page's transaction opens (a refusal leaves no document row).
      const run = await writeRun(plan);
      const docId = await inTx(async (tx, tctx) => {
        const id = page.record?.id ?? (await createDocument(tctx, { collection: col.name })).id;
        let locked = false;
        for (const s of page.scopes) {
          if (s.act === "save") {
            await saveDraftWithinTx(tx, run, { docId: id, locale: s.locale, data: s.data }, col.name);
            locked = true;
          }
        }
        for (const s of page.scopes) {
          if (s.act !== "none") {
            await publishWithinRun(tx, run, { docId: id, locale: s.locale }, { collection: col.name, alreadyLocked: locked });
            locked = true;
          }
        }
        return id;
      });
      plan.outcomes.set(page.file.path, { file: page.file.path, docId, outcome: page.record === null ? "created" : "updated", published: true });
    } catch (e) {
      if (isNamed(e, "LicenceError")) throw e;
      plan.errors.set(page.file.path, msg(e));
      plan.outcomes.set(page.file.path, { file: page.file.path, docId: page.record?.id ?? null, outcome: "error", published: false });
    }
  }

  for (const doc of plan.prune) {
    try {
      await deleteDocument(ctx, { docId: doc.id });
    } catch (e) {
      // Already deleted by a concurrent prune: the goal is met.
      if (!isNamed(e, "NotFoundError")) throw e;
    }
  }
}

/** The most document ids one `listLocaleRows` or `listPublishedVersions` call takes. */
const CHUNK = 1000;

const FOLLOWS = "export will write the English value the next time it writes this file";

/** What the apply phase does with one locale file. */
type LocaleAct =
  | { kind: "none" }
  | { kind: "save"; untracked: boolean; publish: boolean }
  | { kind: "publish" };

/** A locale file with the document it belongs to and what the run does with it. */
type LocaleItem = {
  file: ScannedFile;
  /** The document, or `null` for a page this run creates (its id is read from the page's outcome at apply). */
  record: DocumentRecord | null;
  /** The source file of a page the run creates; `null` when `record` is set. */
  pageFile: string | null;
  data: Rec;
  act: LocaleAct;
};

/** Everything the locale pass computed. */
type LocalePlan = {
  items: LocaleItem[];
  /** Project-relative paths of the files that equal an earlier published version, sorted. */
  behind: string[];
};

/** Whether two values (either may be absent) are equal as canonical JSON. */
const sameValue = (a: unknown, b: unknown): boolean =>
  a === undefined || b === undefined ? a === b : hashValue({ v: a }) === hashValue({ v: b });

/**
 * The value of the front-matter key `draft` in a canonical shared record: the field a plain layout entry maps it to,
 * else the passthrough's `draft` key.
 *
 * @returns `true`/`false` when the record carries it as a boolean, otherwise `undefined`.
 */
function draftOf(layout: StarlightLayout, shared: Rec): boolean | undefined {
  const entry = layout.entries.find((e) => e.kind === "plain" && e.path.length === 1 && e.path[0] === "draft");
  const v = entry !== undefined && entry.kind === "plain"
    ? shared[entry.field]
    : isPlain(shared[layout.passthrough]) ? (shared[layout.passthrough] as Rec)["draft"] : undefined;
  return typeof v === "boolean" ? v : undefined;
}

/**
 * The follows-English report of one locale file (spec 5.9): every key whose value the file sets and English does
 * not set the same way, once per key, and every unmapped key only the file has. The draft key and the union toggles
 * are handled by their own rules. Each message starts with `<key>: `. It never reads the file's localized values, so
 * a cached file is reported without a rebuild (spec 6.4).
 *
 * @param layout the validated Starlight layout.
 * @param file the file's canonical shared values and the union `value` names it holds (`present`).
 * @param english the English page's canonical shared values.
 * @returns the messages, in layout order, then the passthrough keys in name order.
 */
function followsReport(
  layout: StarlightLayout, file: { shared: Rec; unionPresent: ReadonlySet<string> }, english: Rec,
): string[] {
  const out: string[] = [];
  for (const e of layout.entries) {
    const key = e.path.join(".");
    if (e.kind === "plain") {
      if (e.localized || key === "draft") continue;
      if (Object.hasOwn(file.shared, e.field) && !sameValue(file.shared[e.field], english[e.field])) out.push(`${key}: ${FOLLOWS}`);
    } else {
      // `true` means "use the generated link", the same as absent (spec 5.9): only `false` is a setting.
      const fileToggle = file.shared[e.toggle] === false ? false : undefined;
      const englishToggle = english[e.toggle] === false ? false : undefined;
      const fileHas = Object.hasOwn(file.shared, e.toggle) || file.unionPresent.has(e.value);
      if (fileHas && fileToggle !== englishToggle) out.push(`${key}: ${FOLLOWS}`);
    }
  }
  const own = file.shared[layout.passthrough];
  const theirs = english[layout.passthrough];
  if (isPlain(own)) {
    for (const k of Object.keys(own).sort(byText)) {
      if (k === "draft") continue;
      if (!isPlain(theirs) || !Object.hasOwn(theirs, k)) {
        out.push(`${k}: not mapped by the layout; export drops it when it rewrites this file`);
      } else if (!sameValue(own[k], theirs[k])) {
        out.push(`${k}: ${FOLLOWS}`);
      }
    }
  }
  return out;
}

/**
 * Phase 1 for the locale files (spec 5.3, 5.4, 5.9): finds each file's document, reads and canonicalizes it,
 * classifies it (against the heads of the plan's page reads, then, for the files that matched neither head and whose
 * locale has rows, against the earlier published versions in one batched read per locale), applies `--restore`, the
 * follows-English report and the locale-draft rule, and decides what the apply phase does. Nothing is written.
 *
 * Every file is loaded with `loadFile` (through the import cache when it is on, spec 6.4, 6.5), and its first
 * classification is taken from its digest. A file whose digest says `published`, or `pending` with no publish to do,
 * is decided without its values. Every other file (a page this run creates, a digest matching neither head, a
 * `pending` file the run would publish over a `DRAFT_HUMAN` draft) has its real values before any later decision: a
 * cache hit is rebuilt from its bytes with `LoadedFile.real()` in the classification loop and classified again from
 * them, while a miss's digest already comes from its real values and is not classified again; every read of its
 * localized values comes after that, so whatever is written comes from the file. A rebuild failure is thrown from
 * here, outside every per-file `try`, and stops the import. The split warnings are pushed after the classification,
 * in file order, so a rebuilt file reports its real ones. A file that can be PUBLISHED (a `hand work` file on day one
 * or with `publish`, a `pending` one the run would publish) also reads its English page through its real values: a
 * page the source pass decided from the cache alone is rebuilt first (spec 6.8), so a forged English entry cannot
 * change the publish decision.
 */
async function planLocales(
  plan: Plan, input: ImportInput & { starlight: StarlightImportOptions },
): Promise<LocalePlan> {
  const { ctx, col, scan, options } = plan;
  const { layout } = options;
  const sourceLocale = ctx.config.locales.source;
  const files = [...scan.locales].sort((a, b) => byText(a.path, b.path));
  const restore = new Set(options.restore ?? []);
  // A `--restore` path that names no scanned locale file (a typo, an absolute or `./` path, an English file) would
  // otherwise be ignored without a word: it is an error, listed under the path as given.
  const scannedPaths = new Set(files.map((f) => f.path));
  for (const p of [...restore].sort(byText)) {
    if (!scannedPaths.has(p)) plan.errors.set(p, "restore: no locale file at this path");
  }
  const pageBySlug = new Map<string, SourcePage>(plan.pages.map((p) => [p.file.slug, p]));
  // A page the source pass decided from the cache alone holds the cached `shared` and the stored `localized` values,
  // not the file's (spec 6.8). Every locale decision that can write reads the English page through `solid`, which
  // rebuilds such a page from its bytes (once; the entry is healed), so a forged English entry cannot change whether a
  // locale file is published. The page's own import is not redone: it stays an omission, as in spec 6.4.
  const solidPages = new Map<SourcePage, SourcePage>();
  const solid = (page: SourcePage | null): SourcePage | null => {
    if (page === null || page.cached === null) return page;
    let s = solidPages.get(page);
    if (s === undefined) {
      const real = page.cached.real();
      s = { ...page, shared: { slug: page.shared["slug"], ...real.shared }, localized: real.localized, cached: null };
      solidPages.set(page, s);
    }
    return s;
  };
  const sourcePathBySlug = new Map<string, string>(scan.sources.filter((s) => s.slug !== "").map((s) => [s.slug, s.path]));
  const sourceBase = layout.sourceDir === null ? layout.docsDir : `${layout.docsDir}/${layout.sourceDir}`;
  const pruned = new Set(plan.prune.map((p) => p.id));
  const setOutcome = (file: string, outcome: FileOutcome["outcome"], docId: string | null): void => {
    plan.outcomes.set(file, { file, docId, outcome, published: false });
  };

  type Cand = {
    file: ScannedFile;
    page: SourcePage | null;
    record: DocumentRecord | null;
    /** The file as loaded: its fields are the cached ones until `real()` rebuilds it, the real ones after. */
    loaded: LoadedFile;
    /** The canonical shared values: `loaded.shared` (cached on a hit that is not rebuilt). */
    readonly shared: Rec;
    /** The canonical localized values: `loaded.localized`, which rebuilds a hit, so read only after the decision. */
    readonly localized: Rec;
  };
  const cand = (file: ScannedFile, page: SourcePage | null, record: DocumentRecord | null, loaded: LoadedFile): Cand => ({
    file, page, record, loaded,
    get shared() { return loaded.shared; },
    get localized() { return loaded.localized; },
  });
  const cands: Cand[] = [];
  // The warnings of the read loop, in file order: a file's split warnings are taken from `loaded` once its decision
  // is taken (after the classification loop), so a rebuilt file reports its real ones.
  const early: Array<{ kind: "message"; message: FileMessage } | { kind: "split"; cand: Cand }> = [];
  for (const f of files) {
    if (f.error !== null) { plan.errors.set(f.path, f.error); setOutcome(f.path, "error", null); continue; }
    // (1) the document: a page of this run (new pages included), else a live document holding the slug.
    const page = pageBySlug.get(f.slug) ?? null;
    let record: DocumentRecord | null = null;
    let live = false;
    if (page !== null) {
      live = !page.skipped;
      record = page.record;
    } else {
      const found = plan.bySlug.get(f.slug);
      if (found !== undefined && !pruned.has(found.id)) { record = found; live = true; }
    }
    if (!live) {
      early.push({ kind: "message", message: { file: f.path, message: `no live document for the slug "${f.slug}"; the file is not imported` } });
      setOutcome(f.path, "skipped", null);
      continue;
    }
    // (2) read, split, un-rebase to the English page's place (a cache hit does none of it until it is rebuilt).
    try {
      const english = sourcePathBySlug.get(f.slug) ?? `${sourceBase}/${f.rel}`;
      const abs = path.join(input.dir, ...f.path.split("/"));
      const loaded = loadFile({
        layout, col, path: f.path, abs, to: english, ext: f.ext, buf: fs.readFileSync(abs),
        entry: plan.cache.enabled ? plan.cache.entries.get(f.path) : undefined, verify: plan.cache.verify,
        cache: plan.cache.enabled,
      });
      if (plan.cache.enabled) plan.cache.loaded.set(f.path, loaded);
      const c = cand(f, page, record, loaded);
      cands.push(c);
      early.push({ kind: "split", cand: c });
    } catch (e) {
      plan.errors.set(f.path, msg(e));
      setOutcome(f.path, "error", record?.id ?? null);
    }
  }

  // The (document, locale) pairs that have a row of any state: one call per chunk of documents.
  const ids = [...new Set(cands.flatMap((c) => (c.record === null ? [] : [c.record.id])))];
  const rows = new Set<string>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    for (const r of await listLocaleRows(ctx, { collection: col.name, docIds: ids.slice(i, i + CHUNK) })) {
      rows.add(`${r.docId}\0${r.locale}`);
    }
  }
  const hasRows = (c: Cand): boolean => c.record !== null && rows.has(`${c.record.id}\0${c.file.locale}`);

  // (3) classify against the heads; the earlier-version pass only for the files that matched neither head. The first
  // pass reads the file's digest. The cache may only decide "nothing to do" (spec 6.4): a file with no document yet,
  // one the digest matches to neither head, and a `pending` one this run would publish over a `DRAFT_HUMAN` draft are
  // rebuilt here, before any later decision reads them, and classified again from their real values.
  const classes = new Map<Cand, FileClass>();
  const needEarlier = new Map<string, Cand[]>();
  for (const c of cands) {
    const pair = c.record?.locales[c.file.locale];
    const heads = { published: pair?.published?.data ?? null, draft: pair?.draft?.data ?? null };
    // The digest is read through getters: `classifyHeadsByDigest` touches it only against a head, so a file with no
    // head (every locale file of a first import) is never hashed with the cache off.
    const digest = { get compareHash() { return c.loaded.compareHash; }, get dropNames() { return c.loaded.dropNames; } };
    let first = classifyHeadsByDigest(col, digest, heads);
    // `record === null` is implied by the digest rule (no heads, so the digest is `null`); it is kept as the spec states it.
    const needsContent = c.record === null || first === null
      || (first === "pending" && input.publish === true && pair?.draft?.state === "DRAFT_HUMAN");
    // Only a hit is rebuilt and classified again: a miss's digest already comes from its real values, and
    // `classifyHeads` is `classifyHeadsByDigest` over that same digest.
    if (needsContent && c.loaded.hit) {
      c.loaded.real();
      first = classifyHeads(layout, col, c.localized, heads);
    }
    if (first !== null) classes.set(c, first);
    else if (!hasRows(c)) classes.set(c, "hand work");
    else needEarlier.set(c.file.locale, [...(needEarlier.get(c.file.locale) ?? []), c]);
  }
  for (const [locale, group] of needEarlier) {
    const byDoc = new Map<string, Rec[]>();
    const docIds = [...new Set(group.map((c) => c.record!.id))];
    for (let i = 0; i < docIds.length; i += CHUNK) {
      for (const v of await listPublishedVersions(ctx, { collection: col.name, locale, docIds: docIds.slice(i, i + CHUNK) })) {
        byDoc.set(v.docId, [...(byDoc.get(v.docId) ?? []), v.data]);
      }
    }
    for (const c of group) classes.set(c, classifyEarlier(layout, col, c.localized, byDoc.get(c.record!.id) ?? []));
  }

  // The read loop's warnings, in file order, now that every rebuild is done. Nothing pushed a warning since the read
  // loop, so the raw order is the one of a run without the cache.
  for (const w of early) {
    if (w.kind === "split") for (const m of w.cand.loaded.warnings) plan.warnings.push({ file: w.cand.file.path, message: m });
    else plan.warnings.push(w.message);
  }

  const items: LocaleItem[] = [];
  const behind: string[] = [];
  const unionValues = layout.entries.flatMap((e) => (e.kind === "union" ? [e.value] : []));
  // A locale file can be PUBLISHED when it is `hand work` on day one or with `publish`, or `pending` with `publish` over a
  // `DRAFT_HUMAN` draft. Its decisions (the draft rule and the completeness check) read its English page, so that page
  // is rebuilt first, once, before any file reads it. A save that stays a draft never rebuilds the English page.
  const canPublish = (c: Cand): boolean => {
    const first = classes.get(c);
    const cls = restore.has(c.file.path) && first === "behind" ? "hand work" : first;
    return (cls === "hand work" && (!hasRows(c) || input.publish === true))
      || (cls === "pending" && input.publish === true && c.record?.locales[c.file.locale]?.draft?.state === "DRAFT_HUMAN");
  };
  for (const c of cands) if (canPublish(c)) solid(c.page);
  for (const c of cands) {
    const f = c.file;
    const pair = c.record?.locales[f.locale];
    const warn = (message: string): void => { plan.warnings.push({ file: f.path, message }); };
    let cls = classes.get(c)!;

    // (4) --restore.
    const restored = restore.has(f.path);
    if (restored && cls === "published") warn("already current: the file equals the published translation; nothing was restored");
    if (restored && cls === "behind") cls = "hand work";
    if (cls === "behind") behind.push(f.path);

    // The English page the decisions below read: the real one when any locale file of its page can be PUBLISHED (the
    // pre-pass above rebuilt it, so every sibling reads the same values whatever order the files are visited in), else
    // whatever the source pass has (cached values still serve the reports, spec 6.8).
    const page = c.page === null ? null : solidPages.get(c.page) ?? c.page;

    // (5) the follows-English report.
    const english = page?.shared ?? c.record?.shared.published?.data ?? {};
    for (const m of followsReport(layout, { shared: c.shared, unionPresent: new Set(c.loaded.unionPresent) }, english)) warn(m);

    // (6) the locale-draft rule.
    const fileDraft = draftOf(layout, c.shared);
    const englishDraft = draftOf(layout, english) === true;
    const localeDraft = fileDraft === true && !englishDraft;
    if (localeDraft && (cls === "hand work" || cls === "pending")) {
      warn("draft: the file says draft: true while the English page does not; its translation is kept as an unpublished draft and is not published while the flag stays");
    } else if (localeDraft && cls === "published") {
      warn(`draft: ${FOLLOWS}; a published translation is not withdrawn by this flag, run \`mogging unpublish --locale\` to withdraw it`);
    } else if (fileDraft !== undefined && fileDraft !== englishDraft) {
      warn(`draft: ${FOLLOWS}`);
    }

    // (7) and (8) what to write. A translation that lacks a field English has (spec 5.4's completeness rule, the one
    // export applies) is never published: a zero-byte file must not replace a good published translation.
    const missingFor = (cand: Cand): string[] =>
      missingLocalized(layout, col, page?.localized ?? cand.record?.locales[sourceLocale]?.published?.data ?? {}, cand.localized);
    let act: LocaleAct = { kind: "none" };
    const dayOne = !hasRows(c);
    if (cls === "hand work" && !(dayOne && Object.keys(c.localized).length === 0)) {
      for (const name of unionValues) {
        if (present(c.localized[name])) continue;
        // The newer head carries it: the draft head when it is a human or approved draft, else the published head.
        // A DRAFT_AI head is never a source (AI text must not reach a human draft without `approve`).
        const head = pair?.draft != null && pair.draft.state !== "DRAFT_AI" ? pair.draft : pair?.published;
        const kept = head?.data[name];
        if (present(kept)) c.localized[name] = kept;
      }
      const missing = missingFor(c);
      if (missing.length > 0) warn(`incomplete translation (missing ${missing.join(", ")}); saved as an unpublished draft`);
      const draft = pair?.draft ?? null;
      const published = pair?.published ?? null;
      if (draft !== null) {
        const lost = draft.state !== "DRAFT_HUMAN" || published === null || draft.version > published.version;
        if (lost) {
          warn(`replaced ${draft.state === "DRAFT_HUMAN" ? "unpublished" : "pending"} ${draft.state} draft v${draft.version} for ${f.locale}`);
        }
      }
      act = { kind: "save", untracked: dayOne, publish: !localeDraft && missing.length === 0 && (dayOne || input.publish === true) };
    } else if (cls === "pending" && input.publish === true && !localeDraft && pair?.draft?.state === "DRAFT_HUMAN") {
      const missing = missingFor(c);
      if (missing.length === 0) act = { kind: "publish" };
      else warn(`incomplete translation (missing ${missing.join(", ")}); the pending draft is not published`);
    }

    // `localized` is read only for a save (every save is a rebuilt or a missed file): the apply reads `data` only then.
    const data = act.kind === "save" ? c.localized : {};
    items.push({ file: f, record: c.record, pageFile: c.record === null ? c.page!.file.path : null, data, act });
    setOutcome(f.path, act.kind === "none" ? "unchanged" : "updated", c.record?.id ?? null);
    if (act.kind === "publish" || (act.kind === "save" && act.publish)) plan.outcomes.get(f.path)!.published = true;
  }
  return { items, behind: behind.sort(byText) };
}

/** A locale item that will write, with the document it writes to (resolved) and what it does. */
type WorkItem = { item: LocaleItem; docId: string; act: Exclude<LocaleAct, { kind: "none" }> };

/**
 * Phase 2 for the locale files: one transaction per file (the save, then the publish), after the source pages are
 * written, so a new page's document exists. A sequential pre-pass walks the items in plan order, resolves each
 * file's document (a page this run created is read from its outcome), reports and skips a file whose English page
 * was not imported, and keeps the files that write. The write run is then created once, and only when some file
 * writes. A `LicenceError` from creating it propagates and nothing is written for the locale files. Any other guard
 * failure (a database error on the licence read, a NUL actor) is held and thrown inside each writing file's own try,
 * so each such file becomes an `error` outcome and the import still returns its report. The writing files are then
 * grouped by document (first-appearance order) and written by up to `effective` workers: the files of one document
 * run in order on one worker, different documents may interleave, and every worker has settled before this returns.
 * A file whose write fails becomes an `error` outcome and the run goes on. The report's order never depends on
 * timing: the pre-pass fixes the warnings and the outcome entries, and the workers only update existing entries and
 * the errors map.
 *
 * @param plan the plan, with the outcomes the source pass filled.
 * @param lp the locale plan.
 * @param effective the number of concurrent workers, from `resolveConcurrency`.
 * @throws {LicenceError} when the evaluation has ended without a key.
 */
async function applyLocales(plan: Plan, lp: LocalePlan, effective: number): Promise<void> {
  const { ctx } = plan;
  const inTx = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
    ctx.sql.begin(async (tx) => fn(tx)) as Promise<T>;

  const work: WorkItem[] = [];
  for (const item of lp.items) {
    const path_ = item.file.path;
    let docId = item.record?.id ?? null;
    if (docId === null) {
      const source = plan.outcomes.get(item.pageFile!);
      docId = source !== undefined && source.outcome !== "error" ? source.docId : null;
      if (docId === null) {
        plan.warnings.push({ file: path_, message: "its English page was not imported; the file is not imported" });
        plan.outcomes.set(path_, { file: path_, docId: null, outcome: "skipped", published: false });
        continue;
      }
      plan.outcomes.get(path_)!.docId = docId;
    }
    if (item.act.kind === "none") continue;
    work.push({ item, docId, act: item.act });
  }

  // The run is created once, before any file is written, and only when some file will write: an all-unchanged run
  // never reads the licence, and a refusal aborts the import here, before any locale file is written.
  let run: WriteRun | null = null;
  let runError: unknown = null;
  if (work.length > 0) {
    try {
      run = await writeRun(plan);
    } catch (e) {
      if (isNamed(e, "LicenceError")) throw e;
      runError = e;
    }
  }

  const groups = new Map<string, WorkItem[]>();
  for (const w of work) {
    const group = groups.get(w.docId);
    if (group === undefined) groups.set(w.docId, [w]);
    else group.push(w);
  }

  // Never rejects: a failure is recorded as the file's `error` outcome. Each call holds one connection (one
  // transaction), so `effective` workers never wait on one another for a connection.
  const writeOne = async ({ item, docId, act }: WorkItem): Promise<void> => {
    const path_ = item.file.path;
    const locale = item.file.locale;
    try {
      if (runError !== null) throw runError;
      await inTx(async (tx) => {
        const collection = plan.col.name;
        if (act.kind === "save") {
          await saveDraftWithinTx(tx, run!, { docId, locale, data: item.data, ...(act.untracked ? { untracked: true } : {}) }, collection);
          if (act.publish) await publishWithinRun(tx, run!, { docId, locale }, { collection, alreadyLocked: true });
        } else {
          await publishWithinRun(tx, run!, { docId, locale }, { collection, alreadyLocked: false });
        }
      });
    } catch (e) {
      plan.errors.set(path_, msg(e));
      plan.outcomes.set(path_, { file: path_, docId, outcome: "error", published: false });
    }
  };
  await runGroups([...groups.values()], effective, writeOne);
}

/**
 * The Starlight mode of `importFolder` (spec 5.3 to 5.6): the source (English) pages first, then the locale files.
 * It is plan-then-apply: the
 * plan reads the files and the collection's documents (a page of documents at a time, never per file) and computes
 * every outcome; the apply writes one transaction per page, then prunes. English is always published. A `dryRun`
 * returns the plan's report and writes nothing. The locale files follow in a second plan-then-apply pass: day-one
 * translations are saved untracked and published, later files are classified (`published`, `pending` and `behind`
 * write nothing, `hand work` is saved as a human draft), and the follows-English report and the locale-draft rule
 * run on every file. With `starlight.cache` the source and locale files are loaded through the import cache (spec 6.4
 * to 6.6), which can only decide that a file has nothing to do (stored data always comes from the file's real bytes, but a
 * deliberately forged entry can still make a file look unchanged, but a locale file that can be published reads its
 * English page's real values, so a forged English entry cannot change that, spec 6.8); the cache file is written after
 * the locale pass, never on a dry run or when an exception escapes, and only when something in it changed.
 *
 * @param ctx engine context; the licence-guarded writes check the licence and the actor.
 * @param input `dir` is the project root; `starlight` carries the layout and the flags.
 * @returns the per-file outcomes, warnings and errors, and the Starlight details (stop, pruned, unsupported, cache).
 * @throws {ValidationError} when the directory is missing, the run found no source file at all, `prune` is set
 * while a source entry could not be read, or `starlight.concurrency` is not an integer of at least 1 (checked first,
 * before any statement).
 * @throws {LicenceError} when the evaluation has ended without a key (the run aborts at the first write, before any
 * transaction opens).
 * @throws {Error} with the cache on, `import cache rebuild failed for <path> (<message>); re-run with --no-cache` when
 * a cached file that must be rebuilt changed on disk during the run or its pipeline failed (nothing is written).
 * @throws {Error} a database error in the planning reads, or in the prune. A guard failure other than a
 * `LicenceError` (a database error on the licence read, an actor containing U+0000) does not escape: it costs the
 * files it hits, which come back as `error` outcomes.
 */
export async function importStarlight(
  ctx: Ctx, input: ImportInput & { starlight: StarlightImportOptions },
): Promise<ImportReport> {
  const concurrency = resolveConcurrency(ctx.sql, input.starlight.concurrency);
  const plan = await planSource(ctx, input);
  const locales = await planLocales(plan, input);
  const dryRun = input.starlight.dryRun === true;
  if (!dryRun) {
    await applySource(plan);
    await applyLocales(plan, locales, concurrency.effective);
  }
  const cache = finishCache(plan, input.dir, dryRun);
  const files = [...plan.outcomes.values()].sort((a, b) => byText(a.file, b.file));
  const errors: FileMessage[] = [...plan.errors].map(([file, message]) => ({ file, message })).sort((a, b) => byText(a.file, b.file));
  return {
    files,
    warnings: plan.warnings,
    errors,
    starlight: {
      dryRun,
      stop: plan.stop,
      pruned: plan.prune.map((p) => p.slug),
      behind: locales.behind,
      unsupported: plan.unsupported,
      concurrency,
      cache,
    },
  };
}
