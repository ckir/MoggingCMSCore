import fs from "node:fs";
import { ValidationError, hashValue } from "@mogging/core";
import type { Collection } from "@mogging/core";
import { localizedDigest } from "./classify.js";
import type { LocalizedDigest } from "./classify.js";
import { readStarlightFile, splitPage } from "./frontMatter.js";
import { canonical } from "./importStarlight.js";
import type { StarlightLayout } from "./layout.js";
import { sha256Of } from "./parseCache.js";
import type { CacheEntry, CachedFile } from "./parseCache.js";
import { present } from "./present.js";

type Rec = Record<string, unknown>;

/** What the import pipeline computes from one Starlight file's text (spec 4). */
export type ComputedFile = {
  /** The canonical shared values (no `slug` key; the planner adds it). */
  shared: Rec;
  /** The canonical localized values. */
  localized: Rec;
  /** The front matter's `title` when it is a string, else `null`. */
  title: string | null;
  /** Whether the front matter says `draft: true`. */
  draft: boolean;
  /** The `splitPage` warnings, in order. */
  warnings: string[];
};

/**
 * Runs the per-file import pipeline exactly as the Starlight import does: `readStarlightFile`, then `splitPage` in the
 * mode of `ext`, then `canonical` from `path` to `to`.
 *
 * @param layout the validated Starlight layout.
 * @param col the layout's collection.
 * @param path the file's project-relative POSIX path.
 * @param to the project-relative path the file is un-rebased to: its own for a source file, the English page's for a
 * locale file.
 * @param ext the file's extension, which fixes its Markdown mode.
 * @param text the file's text, decoded as UTF-8.
 * @returns the canonical shared and localized values, the front matter's `title` and `draft`, and the split warnings.
 * @throws {ValidationError} what `readStarlightFile`, `splitPage` or `canonical`'s normalization throws, and the
 * first of `canonical`'s rebasing errors when it returns any.
 */
export function computeFile(
  layout: StarlightLayout, col: Collection, path: string, to: string, ext: ".md" | ".mdx", text: string,
): ComputedFile {
  const file = readStarlightFile(text);
  const split = splitPage(layout, col, file, ext === ".mdx" ? "mdx" : "md");
  const canon = canonical(layout, col, path, split.shared, split.localized, to);
  if (canon.errors.length > 0) throw new ValidationError(canon.errors[0]!);
  return {
    shared: canon.shared,
    localized: canon.localized,
    title: typeof file.data["title"] === "string" ? file.data["title"] : null,
    draft: file.data["draft"] === true,
    warnings: split.warnings,
  };
}

/**
 * One file as the import planner sees it (spec 6.5). The eight `CachedFile` fields are accessors over the CURRENT
 * entry's `file`: the cached values on a hit until `real()` has run, the real values after it and on a miss, so none
 * goes stale after a rebuild. Reading them never runs the pipeline; only `real()` and `localized` do.
 */
export type LoadedFile = Readonly<CachedFile> & {
  /** Whether the entry passed in was valid for the file's bytes, `to` and `ext`. */
  readonly hit: boolean;
  /** The current entry: the one passed in on a hit until `real()` replaces it, the computed one on a miss; throws with `cache: false`. */
  readonly entry: CacheEntry;
  /** Whether `real()` has rebuilt a hit (a `verify` comparison does not count). */
  readonly rebuilt: boolean;
  /** Whether the entry `real()` rebuilt differs, by `hashValue` of its `file`, from the entry that was passed in. */
  readonly healed: boolean;
  /**
   * The pipeline's real values, memoized: on a hit, re-reads the file, checks its SHA-256 against the entry's, runs the
   * pipeline and replaces the entry; on a miss, the values computed at load.
   *
   * @returns the computed values (the same object on every call).
   * @throws {Error} on a hit, `import cache rebuild failed for <path> (<message>); re-run with --no-cache` when the
   * file changed on disk since it was loaded or the pipeline fails; the loaded file is then left as it was.
   */
  real(): ComputedFile;
  /** The canonical localized values: `real().localized` (so it rebuilds a hit). */
  readonly localized: Rec;
};

/** The `CachedFile` fields in the type's order (the order `verify` reports the first difference in). */
const FIELDS: readonly (keyof CachedFile)[] = [
  "shared", "title", "draft", "warnings", "localizedHash", "compareHash", "dropNames", "unionPresent",
];

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The cached summary of computed values; it shares no mutable object with them. */
function buildFile(layout: StarlightLayout, col: Collection, c: ComputedFile): CachedFile {
  const localizedHash = hashValue(c.localized);
  const digest = localizedDigest(layout, col, c.localized, localizedHash);
  const unionPresent: string[] = [];
  for (const e of layout.entries) if (e.kind === "union" && present(c.localized[e.value])) unionPresent.push(e.value);
  return {
    shared: structuredClone(c.shared),
    title: c.title,
    draft: c.draft,
    warnings: [...c.warnings],
    localizedHash,
    compareHash: digest.compareHash,
    dropNames: digest.dropNames,
    unionPresent,
  };
}

/** The loaded-file object over the state its callbacks expose. */
function loaded(
  hit: boolean, entry: () => CacheEntry, computed: () => ComputedFile | null, real: () => ComputedFile,
  rebuilt: () => boolean, healed: () => boolean,
): LoadedFile {
  return {
    get shared() { return computed()?.shared ?? entry().file.shared; },
    get title() { return entry().file.title; },
    get draft() { return entry().file.draft; },
    get warnings() { return computed()?.warnings ?? entry().file.warnings; },
    get localizedHash() { return entry().file.localizedHash; },
    get compareHash() { return entry().file.compareHash; },
    get dropNames() { return entry().file.dropNames; },
    get unionPresent() { return entry().file.unionPresent; },
    get hit() { return hit; },
    get entry() { return entry(); },
    get rebuilt() { return rebuilt(); },
    get healed() { return healed(); },
    real,
    get localized() { return real().localized; },
  };
}

/**
 * A hit. It is built from the entry alone and never receives the file's bytes, so none of them is retained; `real()`
 * re-reads the file from `abs`.
 */
function loadedHit(
  layout: StarlightLayout, col: Collection, path: string, abs: string, passed: CacheEntry, compute: typeof computeFile,
): LoadedFile {
  let entry = passed;
  let computed: ComputedFile | null = null;
  let healed = false;
  const real = (): ComputedFile => {
    if (computed !== null) return computed;
    let c: ComputedFile;
    let next: CacheEntry;
    let differs: boolean;
    try {
      const bytes = fs.readFileSync(abs);
      if (sha256Of(bytes) !== passed.sha256) throw new Error(`${path} changed while it was being imported`);
      c = compute(layout, col, path, passed.to, passed.ext, bytes.toString("utf8"));
      next = { sha256: passed.sha256, to: passed.to, ext: passed.ext, file: buildFile(layout, col, c) };
      differs = hashValue(next.file) !== hashValue(passed.file);
    } catch (e) {
      throw new Error(`import cache rebuild failed for ${path} (${msg(e)}); re-run with --no-cache`, { cause: e });
    }
    entry = next;
    healed = differs;
    computed = c;
    return c;
  };
  return loaded(true, () => entry, () => computed, real, () => computed !== null, () => healed);
}

/**
 * The cache-off form of a loaded file: the pipeline's values, as the import computed them before the cache existed.
 * Nothing is hashed with SHA-256, cloned or summarized, and nothing is hashed eagerly: `unionPresent` is a loop over
 * the layout's union entries; `compareHash` and `dropNames` come from one `localizedDigest` call made on the first
 * read of either (memoized), and `localizedHash` is computed on its first read (no import code reads it with the
 * cache off), both from the localized values as they are then. A locale file whose pair has no head is never
 * compared, so its digest is never computed. `entry` throws (there is no entry to persist).
 */
function loadedOff(layout: StarlightLayout, col: Collection, path: string, c: ComputedFile): LoadedFile {
  const unionPresent: string[] = [];
  for (const e of layout.entries) if (e.kind === "union" && present(c.localized[e.value])) unionPresent.push(e.value);
  let localizedHash: string | null = null;
  let digest: LocalizedDigest | null = null;
  const digestOf = (): LocalizedDigest => (digest ??= localizedDigest(layout, col, c.localized));
  return {
    get shared() { return c.shared; },
    get title() { return c.title; },
    get draft() { return c.draft; },
    get warnings() { return c.warnings; },
    get localizedHash() { return (localizedHash ??= hashValue(c.localized)); },
    get compareHash() { return digestOf().compareHash; },
    get dropNames() { return digestOf().dropNames; },
    get unionPresent() { return unionPresent; },
    get hit() { return false; },
    get entry(): CacheEntry { throw new Error(`loadFile: ${path} was loaded with the cache off and has no cache entry`); },
    get rebuilt() { return false; },
    get healed() { return false; },
    real: () => c,
    get localized() { return c.localized; },
  };
}

/**
 * Loads one Starlight file through the import cache (spec 6.2, 6.5). The entry is a hit when its `sha256` equals the
 * SHA-256 of `buf` and its `to` and `ext` equal these; a hit is built from the entry without running the pipeline and
 * keeps nothing of `buf`. A miss runs the pipeline once and builds a new entry from the result. With `verify`, a hit
 * also runs the pipeline at once and compares every cached field.
 *
 * With `cache: false` (the caller's cache-off mode) the file is never looked up or summarized: the pipeline runs once,
 * `entry` and `verify` are ignored, no SHA-256 is computed and nothing is cloned; the loaded file is a miss whose
 * `entry` throws (see `loadedOff`), with the same field values a cache-on miss has.
 *
 * @param args.layout the validated Starlight layout.
 * @param args.col the layout's collection.
 * @param args.path the file's project-relative POSIX path (named in errors).
 * @param args.abs the file's absolute path, which `real()` re-reads on a hit.
 * @param args.to the project-relative path the file is un-rebased to: its own for a source file, the English page's
 * for a locale file.
 * @param args.ext the file's extension.
 * @param args.buf the file's bytes, read this run.
 * @param args.entry the cached entry for `path`, if any; it is never mutated.
 * @param args.verify whether a hit is checked against the pipeline's output at once.
 * @param args.cache `false` for the cache-off mode: no lookup, no SHA-256, no summary, no entry.
 * @param deps.compute the pipeline (tests inject a counting one); `computeFile` by default.
 * @returns the loaded file.
 * @throws {ValidationError} on a miss (or a hit with `verify`), what `computeFile` throws; no entry is returned.
 * @throws {Error} with `verify`, `import cache verify failed for <path>: the cached <field> differs from the file`,
 * naming the first field (in `CachedFile` order) whose value differs.
 */
export function loadFile(
  args: {
    layout: StarlightLayout; col: Collection; path: string; abs: string; to: string; ext: ".md" | ".mdx"; buf: Buffer;
    entry: CacheEntry | undefined; verify: boolean; cache: boolean;
  },
  deps: { compute: typeof computeFile } = { compute: computeFile },
): LoadedFile {
  const { layout, col, path, to, ext, entry } = args;
  const compute = deps.compute;
  if (!args.cache) return loadedOff(layout, col, path, compute(layout, col, path, to, ext, args.buf.toString("utf8")));
  const sha256 = sha256Of(args.buf);
  if (entry !== undefined && entry.sha256 === sha256 && entry.to === to && entry.ext === ext) {
    if (args.verify) {
      const file = buildFile(layout, col, compute(layout, col, path, to, ext, args.buf.toString("utf8")));
      for (const f of FIELDS) {
        if (hashValue({ v: file[f] }) !== hashValue({ v: entry.file[f] })) {
          throw new Error(`import cache verify failed for ${path}: the cached ${f} differs from the file`);
        }
      }
    }
    return loadedHit(layout, col, path, args.abs, entry, compute);
  }
  const c = compute(layout, col, path, to, ext, args.buf.toString("utf8"));
  const own: CacheEntry = { sha256, to, ext, file: buildFile(layout, col, c) };
  return loaded(false, () => own, () => c, () => c, () => false, () => false);
}
