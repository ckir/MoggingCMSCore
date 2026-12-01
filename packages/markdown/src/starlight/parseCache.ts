import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { boolean, defineCollection, defineConfig, hashValue, json, object, richText, slug, text } from "@mogging/core";
import type { Collection } from "@mogging/core";
import { readStarlightFile, splitPage } from "./frontMatter.js";
import { assertNoSymlink, writeFileAtomic } from "./fsSafe.js";
import { localizedDigest } from "./classify.js";
import { canonical } from "./importStarlight.js";
import { defineStarlightLayout } from "./layout.js";
import type { StarlightLayout } from "./layout.js";

type Rec = Record<string, unknown>;

/** The cache file format; bump it by hand when the stored shape changes. It is part of the context digest. */
export const CACHE_FORMAT = 1;

/** The cache file, relative to the project root (spec 6.1); `.mogging/cache/.gitignore` beside it holds `*`. */
export const CACHE_PATH = ".mogging/cache/import.json";

/** The most bytes a cache file may hold, read or written (spec 6.2): 64 MB. */
export const MAX_CACHE_BYTES = 64 * 1024 * 1024;

/** The `.gitignore` written beside the cache file, so the cache is never committed. */
const GITIGNORE_PATH = ".mogging/cache/.gitignore";

/**
 * Everything the import computes from one file's bytes (spec 6.2): the canonical shared values, the front matter's
 * `title` and `draft` as `planSource` reads them, the `splitPage` warnings in order, the hash of the localized values
 * and the digest the locale comparison uses (`compareHash`, `dropNames`), and the union `value` names that hold something.
 */
export type CachedFile = {
  /** The canonical shared values (no `slug` key, no `__proto__` key at any depth). */
  shared: Rec;
  /** The front matter's `title` when it is a string, else `null`. */
  title: string | null;
  /** Whether the front matter says `draft: true`. */
  draft: boolean;
  /** The `splitPage` warnings, in order. */
  warnings: string[];
  /** `hashValue` of the canonical localized values (64 lowercase hex). */
  localizedHash: string;
  /** The locale comparison's hash of the localized values (64 lowercase hex). */
  compareHash: string;
  /** The sorted names the locale comparison ignores when the file lacks them. */
  dropNames: string[];
  /** The union `value` names whose localized value holds something. */
  unionPresent: string[];
};

/** One cached file: valid only while the file's bytes, `to` and `ext` equal the entry's (spec 6.2). */
export type CacheEntry = {
  /** SHA-256 hex of the file's bytes. */
  sha256: string;
  /** The project-relative path the file is un-rebased to: its own for a source file, the English page's for a locale file. */
  to: string;
  /** The file's extension, which fixes its Markdown mode. */
  ext: ".md" | ".mdx";
  /** What the pipeline computed from the file. */
  file: CachedFile;
};

/**
 * SHA-256 of raw bytes.
 *
 * @param buf the bytes (never a decoded string: a non-UTF-8 file must hash by its bytes).
 * @returns 64 lowercase hex characters.
 */
export function sha256Of(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

// ---- The behaviour fingerprint (spec 6.3) ----------------------------------------------------------------------

/** The small built-in collection the probe runs through; it is never the user's. */
function probeCollection(): Collection {
  return defineCollection("probe", {
    slug: slug(),
    title: text({ localized: true, required: true }),
    description: text({ localized: true }),
    draft: boolean(),
    prevToggle: boolean(),
    prev: object({ label: text(), link: text({ translate: false }) }, { localized: true }),
    nextToggle: boolean(),
    next: object({ label: text(), link: text({ translate: false }) }, { localized: true }),
    upToggle: boolean(),
    up: object({ label: text(), link: text({ translate: false }) }, { localized: true }),
    hero: object({
      title: text(),
      image: object({ alt: text(), file: text({ translate: false }) }),
    }, { localized: true }),
    extra: json(),
    body: richText({ localized: true, body: true }),
  });
}

/**
 * The probe's layout: a `fileRefs` entry (`hero.image.file`) and three union entries (`prev`, `next`, `up`), so one page
 * can hold several union cases at once.
 */
function probeLayout(col: Collection): StarlightLayout {
  const config = defineConfig({ collections: [col], locales: { source: "en", chains: { de: ["en"] } } });
  return defineStarlightLayout({
    collection: "probe", passthrough: "extra",
    paths: [
      { path: "prev", union: { toggle: "prevToggle", value: "prev", stringAs: "label" } },
      { path: "next", union: { toggle: "nextToggle", value: "next", stringAs: "label" } },
      { path: "up", union: { toggle: "upToggle", value: "up", stringAs: "label" } },
    ],
    fileRefs: ["hero.image.file"],
  }, config);
}

/** Front matter shared by the probe pages: NFC input, a YAML anchor and merge key, nested keys, a `fileRefs` value. */
const PROBE_FRONT = [
  "---",
  "title: Probe Café é",
  "description: A \"quoted\" probe",
  "draft: true",
  "base: &base",
  "  alpha: 1",
  "  nested:",
  "    key: value",
  "    list: [1, two, {three: 3}]",
  "merged:",
  "  <<: *base",
  "  beta: 2",
  "hero:",
  "  title: Hero",
  "  image:",
  "    alt: An image",
  "    file: ./hero.png",
  "sidebar:",
  "  order: 3",
].join("\n");

/** The Markdown probe body: a table, a task list, strikethrough, an autolink, a labelled and attributed directive, an image, a link. */
const PROBE_MD_BODY = [
  "# Heading with `code`",
  "",
  "Text with ~~strikethrough~~, **bold**, <https://example.com/auto> and [a link](./other.md#frag).",
  "",
  "![An alt](./img/pic.png \"A title\")",
  "",
  "| Left | Right |",
  "| :--- | ---: |",
  "| a | b |",
  "",
  "- [x] done",
  "- [ ] open",
  "",
  ":::note[Label with **bold**]{#anchor .cls key=value}",
  "Directive body.",
  ":::",
  "",
  "```ts",
  "const x = 1;",
  "```",
  "",
].join("\n");

/** The MDX probe body: an import, a JSX element, an expression. */
const PROBE_MDX_BODY = [
  "import Card from \"./Card.astro\";",
  "",
  "<Card title=\"Hello\">inside</Card>",
  "",
  "Result: {1 + 1}",
  "",
].join("\n");

/**
 * The union cases, one per union entry and page: the Markdown page holds `prev` as a string, `next` as a mapping and
 * `up` as `{}` (which the splitter drops); the MDX page holds `prev` and `next` as booleans (the toggle) and leaves `up`
 * absent.
 */
const PROBE_MD_UNIONS = ["prev: Back", "next:\n  label: Next\n  link: /next/", "up: {}"].join("\n");
const PROBE_MDX_UNIONS = ["prev: true", "next: false"].join("\n");

/** One probe run: what `readStarlightFile`, `splitPage`, `canonical` and `localizedDigest` produce, or the error text they raise. */
function probeRun(
  layout: StarlightLayout, col: Collection, source: string, mode: "md" | "mdx", filePath: string, toPath: string,
): unknown {
  try {
    const file = readStarlightFile(source);
    const split = splitPage(layout, col, file, mode);
    const canon = canonical(layout, col, filePath, split.shared, split.localized, toPath);
    const localizedHash = hashValue(canon.localized);
    const digest = localizedDigest(layout, col, canon.localized, localizedHash);
    return {
      shared: canon.shared, localized: canon.localized, errors: canon.errors, warnings: split.warnings,
      title: typeof file.data["title"] === "string" ? file.data["title"] : null,
      draft: file.data["draft"] === true,
      localizedHash, compareHash: digest.compareHash, dropNames: digest.dropNames,
      emptyHash: hashValue({}),
    };
  } catch (e) {
    return { error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) };
  }
}

let fingerprint: string | null = null;

/**
 * The outputs of the real import pipeline over the fixed probe (spec 6.3), the value `behaviourFingerprint` hashes.
 * Exported for the tests of the fingerprint only; it is not part of the package's public surface.
 *
 * @returns one entry per probe run: the pipeline's output (including `compareHash` and `dropNames`) or its error text.
 * @throws {ValidationError} only if the built-in probe layout or collection stops validating (a programming error).
 */
export function behaviourProbe(): unknown[] {
  const col = probeCollection();
  const layout = probeLayout(col);
  // Both pages are cross-folder (`path` is a locale file, `to` its English page), so each run rebases a body
  // reference, an MDX import specifier (`rebaseEsm`, MDX only) and the `fileRefs` value; a same-folder run takes the
  // same code with a null move. The body is parsed once per run, inside `splitPage` (a direct `markdownToTree` call
  // would repeat it).
  const md = `${PROBE_FRONT}\n${PROBE_MD_UNIONS}\n---\n${PROBE_MD_BODY}`;
  const mdx = `${PROBE_FRONT}\n${PROBE_MDX_UNIONS}\n---\n${PROBE_MDX_BODY}`;
  return [
    probeRun(layout, col, md, "md", "src/content/docs/de/guide/page.md", "src/content/docs/guide/page.md"),
    probeRun(layout, col, mdx, "mdx", "src/content/docs/de/guide/page.mdx", "src/content/docs/guide/page.mdx"),
  ];
}

/**
 * The behaviour fingerprint (spec 6.3): `hashValue` of the real import pipeline's output (`readStarlightFile`,
 * `splitPage` (which parses the body with `markdownToTree`), `canonical`, `localizedDigest`) over a fixed probe through a small built-in layout and
 * collection, never the user's. The probe covers a Markdown page with front matter (a YAML anchor and merge key, nested
 * keys, a `fileRefs` value), a GFM table, a task list, strikethrough, an autolink, a labelled and attributed directive,
 * an image and a link; an MDX page with an import, a JSX element and an expression; a cross-folder rebase (`filePath`
 * different from `toPath`) with a `fileRefs` value; and a union entry present, absent and `{}`. Each run's
 * `compareHash` and `dropNames` come from `localizedDigest`. A change in what the pipeline produces for any of them
 * changes the fingerprint and so discards every cache. It cannot see a change in the pipeline's own code that leaves
 * these outputs alone.
 *
 * @returns 64 lowercase hex characters; computed once per process.
 * @throws {ValidationError} only if the built-in probe layout or collection stops validating (a programming error).
 */
export function behaviourFingerprint(): string {
  if (fingerprint !== null) return fingerprint;
  fingerprint = hashValue(behaviourProbe());
  return fingerprint;
}

/**
 * The context digest of a cache file (spec 6.2, 6.3): SHA-256 over the format, the behaviour fingerprint, the layout,
 * the collection, the source locale and the ICU and Unicode versions (NFC normalization follows the ICU tables). A
 * cache written under a different context is discarded whole.
 *
 * @param layout the validated Starlight layout (frozen plain data).
 * @param col the layout's collection (plain data).
 * @param sourceLocale the config's source locale.
 * @returns 64 lowercase hex characters.
 * @throws {ValidationError} when the layout or collection holds a value `hashValue` cannot canonicalize, or the
 * built-in probe stops validating.
 */
export function cacheContext(layout: StarlightLayout, col: Collection, sourceLocale: string): string {
  return hashValue({
    format: CACHE_FORMAT,
    fingerprint: behaviourFingerprint(),
    layout,
    collection: col,
    sourceLocale,
    icu: process.versions.icu ?? null,
    unicode: process.versions.unicode ?? null,
  });
}

// ---- Reading ---------------------------------------------------------------------------------------------------

const HEX64 = /^[0-9a-f]{64}$/;

/** A reason the cache file is unusable; its message becomes the one-line note. */
class Invalid extends Error {}

/** Collapses a message to one line, so a hostile path or an error text cannot spread a note over several lines. */
const oneLine = (s: string): string => s.replace(/\s*[\r\n]+\s*/g, " ").trim();

/** Quotes an untrusted path for a note, shortened. */
const shown = (s: string): string => {
  const q = JSON.stringify(s);
  return q.length > 120 ? `${q.slice(0, 117)}...` : q;
};

const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

/** `String.prototype.isWellFormed` (Node >= 22; the compile target's library predates it): no lone UTF-16 surrogate. */
const wellFormed = (s: string): boolean => (s as string & { isWellFormed(): boolean }).isWellFormed();

/** An array of well-formed strings: a lone surrogate would make `hashValue` throw later. */
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string" && wellFormed(s));

/**
 * What is wrong with a cached `shared` value, or `null`: an own `__proto__` key at any depth (arrays included), a
 * string (a value or a key) with a lone UTF-16 surrogate, which `JSON.parse` yields from an escape such as `"\ud800"`, or
 * a non-finite number, which `JSON.parse` yields from `1e400`; `hashValue` rejects both later. An explicit stack, so
 * depth cannot overflow.
 */
function sharedProblem(v: unknown): string | null {
  const stack: unknown[] = [v];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (typeof cur === "string") {
      if (!wellFormed(cur)) return "a string with a lone surrogate";
    } else if (typeof cur === "number") {
      if (!Number.isFinite(cur)) return "a non-finite number";
    } else if (Array.isArray(cur)) {
      for (const x of cur) stack.push(x);
    } else if (typeof cur === "object" && cur !== null) {
      for (const k of Object.keys(cur)) {
        if (k === "__proto__") return "a __proto__ key";
        if (!wellFormed(k)) return "a key with a lone surrogate";
        stack.push((cur as Rec)[k]);
      }
    }
  }
  return null;
}

/** Validates one entry by type (spec 6.2) and returns a clean copy that holds only the known fields. */
function validEntry(key: string, raw: unknown): CacheEntry {
  const where = `entry ${shown(key)}`;
  if (key === "") throw new Invalid(`${where}: empty path`);
  if (!wellFormed(key)) throw new Invalid(`${where}: path with a lone surrogate`);
  if (!isRec(raw)) throw new Invalid(`${where}: not an object`);
  if (typeof raw["sha256"] !== "string" || !HEX64.test(raw["sha256"])) throw new Invalid(`${where}: bad sha256`);
  if (typeof raw["to"] !== "string" || raw["to"] === "") throw new Invalid(`${where}: bad to`);
  if (!wellFormed(raw["to"])) throw new Invalid(`${where}: to with a lone surrogate`);
  const ext = raw["ext"];
  if (ext !== ".md" && ext !== ".mdx") throw new Invalid(`${where}: bad ext`);
  const f = raw["file"];
  if (!isRec(f)) throw new Invalid(`${where}: file is not an object`);
  const shared = f["shared"];
  if (!isRec(shared)) throw new Invalid(`${where}: shared is not an object`);
  if (Object.hasOwn(shared, "slug")) throw new Invalid(`${where}: shared holds a slug key`);
  const problem = sharedProblem(shared);
  if (problem !== null) throw new Invalid(`${where}: shared holds ${problem}`);
  const title = f["title"];
  if (title !== null && typeof title !== "string") throw new Invalid(`${where}: bad title`);
  if (typeof title === "string" && !wellFormed(title)) throw new Invalid(`${where}: title with a lone surrogate`);
  if (typeof f["draft"] !== "boolean") throw new Invalid(`${where}: bad draft`);
  if (!isStrings(f["warnings"])) throw new Invalid(`${where}: bad warnings`);
  if (typeof f["localizedHash"] !== "string" || !HEX64.test(f["localizedHash"])) throw new Invalid(`${where}: bad localizedHash`);
  if (typeof f["compareHash"] !== "string" || !HEX64.test(f["compareHash"])) throw new Invalid(`${where}: bad compareHash`);
  if (!isStrings(f["dropNames"])) throw new Invalid(`${where}: bad dropNames`);
  if (!isStrings(f["unionPresent"])) throw new Invalid(`${where}: bad unionPresent`);
  return {
    sha256: raw["sha256"], to: raw["to"], ext,
    file: {
      shared, title, draft: f["draft"], warnings: f["warnings"], localizedHash: f["localizedHash"],
      compareHash: f["compareHash"], dropNames: f["dropNames"], unionPresent: f["unionPresent"],
    },
  };
}

/** Parses and validates the text of a cache file; throws `Invalid` for anything wrong. */
function parseCacheText(text: string, context: string): Map<string, CacheEntry> {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new Invalid("not valid JSON");
  }
  if (!isRec(doc)) throw new Invalid("not a JSON object");
  if (doc["format"] !== CACHE_FORMAT) throw new Invalid("unsupported format");
  if (typeof doc["context"] !== "string") throw new Invalid("no context");
  if (doc["context"] !== context) throw new Invalid("built by a different version, layout, collection or runtime");
  const raw = doc["entries"];
  if (!isRec(raw)) throw new Invalid("no entries");
  const out = new Map<string, CacheEntry>();
  for (const key of Object.keys(raw)) out.set(key, validEntry(key, raw[key]));
  return out;
}

/**
 * Reads the cache file under `root`, defensively: the file is untrusted input. The path must not be reached through a
 * symbolic link, must be a regular file (a FIFO or a directory is a cold run, never a hang), and at most
 * `MAX_CACHE_BYTES` by `st.size`; the JSON must carry `format: 1`, this `context`, and entries whose every field has
 * the right type (spec 6.2). Anything wrong discards the whole cache.
 *
 * @param root absolute project root.
 * @param context the context digest of this run (`cacheContext`).
 * @returns the validated entries by project-relative path, and a one-line note when a cache existed but was discarded
 * (`null` when there is none or it was read). It never throws.
 */
export function readCache(root: string, context: string): { entries: Map<string, CacheEntry>; note: string | null } {
  const none = (note: string | null): { entries: Map<string, CacheEntry>; note: string | null } =>
    ({ entries: new Map(), note });
  const file = path.join(root, ...CACHE_PATH.split("/"));
  try {
    assertNoSymlink(root, CACHE_PATH);
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return none(null);
      throw e;
    }
    if (!st.isFile()) return none(`import cache ignored: ${CACHE_PATH} is not a regular file`);
    if (st.size > MAX_CACHE_BYTES) {
      return none(`import cache ignored: ${CACHE_PATH} is larger than ${MAX_CACHE_BYTES} bytes`);
    }
    const buf = fs.readFileSync(file);
    if (buf.length > MAX_CACHE_BYTES) return none(`import cache ignored: ${CACHE_PATH} is larger than ${MAX_CACHE_BYTES} bytes`);
    return { entries: parseCacheText(buf.toString("utf8"), context), note: null };
  } catch (e) {
    return none(`import cache ignored: ${oneLine(e instanceof Error ? e.message : String(e))}`);
  }
}

// ---- Writing ---------------------------------------------------------------------------------------------------

/** Compares by UTF-16 code units, so the order never depends on the locale. */
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Writes the cache file under `root` (spec 6.2): entries in sorted path order with fixed field order, so equal
 * entries give identical bytes. The symbolic-link check and the size check (`Buffer.byteLength(json, "utf8")` against
 * `maxBytes`, with `JSON.stringify` inside a try) come before any folder or file is created, so a refused write leaves
 * nothing behind. `.mogging/cache/.gitignore` (`*`) is written first, only when absent; the cache file is written
 * through `writeFileAtomic`.
 *
 * @param root absolute project root.
 * @param context the context digest of this run (`cacheContext`).
 * @param entries the entries by project-relative path.
 * @param maxBytes the most bytes the file may hold.
 * @returns `null` on success, otherwise a one-line note. It never throws.
 */
export function writeCache(
  root: string, context: string, entries: Map<string, CacheEntry>, maxBytes: number = MAX_CACHE_BYTES,
): string | null {
  try {
    assertNoSymlink(root, CACHE_PATH);
    assertNoSymlink(root, GITIGNORE_PATH);
    const sorted = [...entries.keys()].sort(byText).map((k): [string, CacheEntry] => {
      const e = entries.get(k)!;
      const f = e.file;
      return [k, {
        sha256: e.sha256, to: e.to, ext: e.ext,
        file: {
          shared: f.shared, title: f.title, draft: f.draft, warnings: f.warnings, localizedHash: f.localizedHash,
          compareHash: f.compareHash, dropNames: f.dropNames, unionPresent: f.unionPresent,
        },
      }];
    });
    // `Object.fromEntries` defines own properties, so a path named `__proto__` stays a key and never sets a prototype.
    const json = `${JSON.stringify({ format: CACHE_FORMAT, context, entries: Object.fromEntries(sorted) })}\n`;
    const size = Buffer.byteLength(json, "utf8");
    if (size > maxBytes) return `import cache not written: ${size} bytes is more than the limit of ${maxBytes}`;
    if (!fs.existsSync(path.join(root, ...GITIGNORE_PATH.split("/")))) writeFileAtomic(root, GITIGNORE_PATH, "*\n");
    writeFileAtomic(root, CACHE_PATH, json);
    return null;
  } catch (e) {
    return `import cache not written: ${oneLine(e instanceof Error ? e.message : String(e))}`;
  }
}
