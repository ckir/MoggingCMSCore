import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ValidationError, hashValue } from "@mogging/core";
import { computeFile, loadFile } from "../../src/starlight/loadFile.js";
import type { ComputedFile, LoadedFile } from "../../src/starlight/loadFile.js";
import type { CacheEntry, CachedFile } from "../../src/starlight/parseCache.js";
import { docs, layout } from "./fixtures.js";

type Rec = Record<string, unknown>;

// `canonical` never returns errors for a file that `markdownToTree` parsed (its ESM blocks re-parse), so the
// error branch is reached through a pass-through mock that can inject errors.
const flags = vi.hoisted(() => ({ canonicalErrors: null as string[] | null }));
vi.mock("../../src/starlight/importStarlight.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/starlight/importStarlight.js")>();
  return {
    ...actual,
    canonical: (...args: Parameters<typeof actual.canonical>) => {
      const r = actual.canonical(...args);
      return flags.canonicalErrors === null ? r : { ...r, errors: [...flags.canonicalErrors] };
    },
  };
});

// Pass-through counters for the cache-off mode's tests: the SHA-256 of the bytes and the canonical hash.
const work = vi.hoisted(() => ({ sha256: 0, hash: 0 }));
vi.mock("../../src/starlight/parseCache.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/starlight/parseCache.js")>();
  return { ...actual, sha256Of: (...args: Parameters<typeof actual.sha256Of>) => { work.sha256++; return actual.sha256Of(...args); } };
});
vi.mock("@mogging/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@mogging/core")>();
  return { ...actual, hashValue: (...args: Parameters<typeof actual.hashValue>) => { work.hash++; return actual.hashValue(...args); } };
});

const tmp: string[] = [];
afterEach(() => {
  flags.canonicalErrors = null;
  for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const D = "src/content/docs";

/** The eight `CachedFile` fields, in the type's order. */
const FIELDS = [
  "shared", "title", "draft", "warnings", "localizedHash", "compareHash", "dropNames", "unionPresent",
] as const;
type Field = (typeof FIELDS)[number];

/** The same small front matter every corpus page gets. */
const FRONT = "---\ntitle: Corpus page\ndescription: A page of the corpus\n---\n";

const corpusDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "corpus");
/** The 20 corpus doc pages (`NN-*.md`, `README.md` excluded) as source files: name -> text. */
const corpus: Array<[string, string]> = fs.readdirSync(corpusDir)
  .filter((n) => /^\d\d-.*\.md$/.test(n))
  .sort()
  .map((n) => [n, FRONT + fs.readFileSync(path.join(corpusDir, n), "utf8")]);

/** The `.mdx` source fixture: an import and a JSX tag. */
const MDX = [
  "---",
  "title: Components",
  "---",
  "import Card from \"../../../components/Card.astro\";",
  "",
  "<Card title=\"Hello\">inside</Card>",
  "",
  "Text after.",
  "",
].join("\n");

/** One file to load: its project-relative path, the path it is un-rebased to, its extension and its text. */
type Case = { name: string; path: string; to: string; ext: ".md" | ".mdx"; text: string };

const sourceCases: Case[] = [
  ...corpus.map(([n, text]): Case => ({ name: n, path: `${D}/${n}`, to: `${D}/${n}`, ext: ".md", text })),
  { name: "guide/comp.mdx", path: `${D}/guide/comp.mdx`, to: `${D}/guide/comp.mdx`, ext: ".mdx", text: MDX },
];

/** Writes `text` under a fresh temp project root at `rel`; returns the absolute path and the bytes. */
function onDisk(rel: string, text: string | Buffer): { abs: string; buf: Buffer } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mog-lf-"));
  tmp.push(root);
  const abs = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
  return { abs, buf: fs.readFileSync(abs) };
}

/** A `compute` that counts its calls and otherwise is `computeFile`. */
function counting(): { compute: typeof computeFile; calls: () => number } {
  let n = 0;
  return {
    compute: (...args: Parameters<typeof computeFile>) => { n++; return computeFile(...args); },
    calls: () => n,
  };
}

/** Loads `c` from disk: `entry` undefined is a miss. */
function load(
  c: Case,
  opts: { entry?: CacheEntry; verify?: boolean; cache?: boolean; compute?: typeof computeFile; disk?: { abs: string; buf: Buffer } } = {},
): LoadedFile {
  const disk = opts.disk ?? onDisk(c.path, c.text);
  return loadFile(
    {
      layout, col: docs, path: c.path, abs: disk.abs, to: c.to, ext: c.ext, buf: disk.buf, entry: opts.entry,
      verify: opts.verify ?? false, cache: opts.cache ?? true,
    },
    opts.compute === undefined ? undefined : { compute: opts.compute },
  );
}

/** The eight fields as the loaded file's accessors expose them. */
const summary = (l: LoadedFile): CachedFile => ({
  shared: l.shared, title: l.title, draft: l.draft, warnings: l.warnings, localizedHash: l.localizedHash,
  compareHash: l.compareHash, dropNames: l.dropNames, unionPresent: l.unionPresent,
});

/** An entry as it comes back from the cache file (JSON round trip). */
const viaJson = (e: CacheEntry): CacheEntry => JSON.parse(JSON.stringify(e)) as CacheEntry;

/** One altered copy of an entry's `file` per field. */
const tamper: Record<Field, (f: CachedFile) => CachedFile> = {
  shared: (f) => ({ ...f, shared: { ...f.shared, template: "forged" } }),
  title: (f) => ({ ...f, title: `${f.title ?? ""} forged` }),
  draft: (f) => ({ ...f, draft: !f.draft }),
  warnings: (f) => ({ ...f, warnings: [...f.warnings, "forged"] }),
  localizedHash: (f) => ({ ...f, localizedHash: hashValue({ forged: true }) }),
  compareHash: (f) => ({ ...f, compareHash: hashValue({ forged: true }) }),
  dropNames: (f) => ({ ...f, dropNames: [...f.dropNames, "forged"] }),
  unionPresent: (f) => ({ ...f, unionPresent: [...f.unionPresent, "forged"] }),
};

const mdxCase = sourceCases[sourceCases.length - 1]!;
const pageCase = sourceCases[0]!;

describe("loadFile: miss then hit, per corpus page and the .mdx fixture", () => {
  test("there are 20 corpus pages", () => {
    expect(corpus).toHaveLength(20);
  });

  test.each(sourceCases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const disk = onDisk(c.path, c.text);
    const miss = load(c, { disk });
    expect(miss.hit).toBe(false);
    expect(miss.rebuilt).toBe(false);
    expect(miss.healed).toBe(false);
    expect(summary(miss)).toEqual(miss.entry.file);

    const counter = counting();
    const hit = load(c, { disk, entry: viaJson(miss.entry), compute: counter.compute });
    expect(hit.hit).toBe(true);
    expect(summary(hit)).toEqual(summary(miss));
    void hit.shared;
    expect(counter.calls()).toBe(0);
    expect(hit.rebuilt).toBe(false);
    expect(hit.healed).toBe(false);

    const first = hit.localized;
    expect(counter.calls()).toBe(1);
    const second = hit.localized;
    expect(counter.calls()).toBe(1);
    expect(second).toBe(first);
    expect(hit.real().localized).toBe(first);
    expect(counter.calls()).toBe(1);
    expect(first).toEqual(miss.localized);
    expect(hit.rebuilt).toBe(true);
    expect(hit.healed).toBe(false);
    expect(summary(hit)).toEqual(summary(miss));
  });
});

describe("loadFile: hit and miss", () => {
  test("reading every cached field of a hit, and the hit itself, never calls compute", () => {
    const disk = onDisk(pageCase.path, pageCase.text);
    const entry = load(pageCase, { disk }).entry;
    const counter = counting();
    const hit = load(pageCase, { disk, entry, compute: counter.compute });
    expect(counter.calls()).toBe(0);
    for (let i = 0; i < 2; i++) {
      for (const f of FIELDS) void hit[f];
      void hit.hit; void hit.entry; void hit.rebuilt; void hit.healed;
    }
    expect(counter.calls()).toBe(0);
    expect(hit.entry).toBe(entry);
  });

  test("real() on a hit is memoized: one compute across two calls and the localized getter, the same object", () => {
    const disk = onDisk(pageCase.path, pageCase.text);
    const entry = load(pageCase, { disk }).entry;
    const counter = counting();
    const hit = load(pageCase, { disk, entry, compute: counter.compute });
    const a = hit.real();
    const b = hit.real();
    expect(b).toBe(a);
    expect(hit.localized).toBe(a.localized);
    expect(counter.calls()).toBe(1);
  });

  test("one changed byte is a miss", () => {
    const disk = onDisk(pageCase.path, pageCase.text);
    const entry = load(pageCase, { disk }).entry;
    const changed = Buffer.from(disk.buf);
    const i = changed.length - 2;
    changed[i] = changed[i] === 0x41 ? 0x42 : 0x41;
    const counter = counting();
    const l = loadFile(
      { layout, col: docs, path: pageCase.path, abs: disk.abs, to: pageCase.to, ext: pageCase.ext, buf: changed, entry, verify: false, cache: true },
      { compute: counter.compute },
    );
    expect(l.hit).toBe(false);
    expect(counter.calls()).toBe(1);
    expect(l.entry.sha256).not.toBe(entry.sha256);
  });

  test("a different `to` is a miss", () => {
    const disk = onDisk(pageCase.path, pageCase.text);
    const entry = load(pageCase, { disk }).entry;
    const counter = counting();
    const l = load({ ...pageCase, to: `${D}/elsewhere.md` }, { disk, entry, compute: counter.compute });
    expect(l.hit).toBe(false);
    expect(counter.calls()).toBe(1);
    expect(l.entry.to).toBe(`${D}/elsewhere.md`);
  });

  test("a different `ext` is a miss", () => {
    const disk = onDisk(mdxCase.path, mdxCase.text);
    const entry = load(mdxCase, { disk }).entry;
    const counter = counting();
    const l = load({ ...mdxCase, ext: ".md" }, { disk, entry, compute: counter.compute });
    expect(l.hit).toBe(false);
    expect(counter.calls()).toBe(1);
    expect(l.entry.ext).toBe(".md");
  });

  test("a miss computes once in total: the load, two real() calls and the localized getter", () => {
    const counter = counting();
    const miss = load(pageCase, { compute: counter.compute });
    expect(counter.calls()).toBe(1);
    const a = miss.real();
    const b = miss.real();
    expect(b).toBe(a);
    expect(miss.localized).toBe(a.localized);
    expect(counter.calls()).toBe(1);
    expect(miss.rebuilt).toBe(false);
    expect(miss.healed).toBe(false);
  });

  test("the miss's entry holds the computed values", () => {
    const disk = onDisk(pageCase.path, pageCase.text);
    const miss = load(pageCase, { disk });
    const real = computeFile(layout, docs, pageCase.path, pageCase.to, pageCase.ext, disk.buf.toString("utf8"));
    expect(miss.entry.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(miss.entry.to).toBe(pageCase.to);
    expect(miss.entry.ext).toBe(pageCase.ext);
    expect(miss.entry.file.shared).toEqual(real.shared);
    expect(miss.entry.file.localizedHash).toBe(hashValue(real.localized));
    expect(miss.localized).toEqual(real.localized);
  });

  test("mutating the shared values of a miss does not change its entry", () => {
    const miss = load(pageCase);
    const before = structuredClone(miss.entry.file.shared);
    miss.shared["template"] = "mutated";
    miss.real().shared["pagefind"] = false;
    expect(miss.entry.file.shared).toEqual(before);
    expect(miss.entry.file.shared).not.toHaveProperty("template");
  });

  test("mutating the shared values of a rebuilt hit does not change its new entry", () => {
    const disk = onDisk(pageCase.path, pageCase.text);
    const entry = load(pageCase, { disk }).entry;
    const hit = load(pageCase, { disk, entry: viaJson(entry) });
    hit.real().shared["template"] = "mutated";
    hit.shared["pagefind"] = false;
    expect(hit.entry.file.shared).toEqual(entry.file.shared);
  });
});

describe("loadFile: errors", () => {
  test("front matter with a `slug` key throws ValidationError and returns no entry", () => {
    const c: Case = { ...pageCase, text: "---\ntitle: T\nslug: custom\n---\nBody.\n" };
    let got: LoadedFile | undefined;
    expect(() => { got = load(c); }).toThrow(ValidationError);
    expect(() => load(c)).toThrow(/slug/);
    expect(got).toBeUndefined();
  });

  test("a body whose canonical returns errors throws the first error as a ValidationError", () => {
    flags.canonicalErrors = ["mdxjsEsm block does not parse: first", "second"];
    const disk = onDisk(mdxCase.path, mdxCase.text);
    let got: LoadedFile | undefined;
    expect(() => { got = load(mdxCase, { disk }); }).toThrow(ValidationError);
    expect(() => load(mdxCase, { disk })).toThrow("mdxjsEsm block does not parse: first");
    expect(got).toBeUndefined();
    expect(() => computeFile(layout, docs, mdxCase.path, mdxCase.to, mdxCase.ext, mdxCase.text))
      .toThrow("mdxjsEsm block does not parse: first");
  });

  test("real() on a hit whose file changed on disk after load throws, wrapped with the --no-cache remedy", () => {
    const disk = onDisk(pageCase.path, pageCase.text);
    const entry = load(pageCase, { disk }).entry;
    const counter = counting();
    const hit = load(pageCase, { disk, entry, compute: counter.compute });
    fs.writeFileSync(disk.abs, `${pageCase.text}\nChanged.\n`);
    const expected =
      `import cache rebuild failed for ${pageCase.path} (${pageCase.path} changed while it was being imported); re-run with --no-cache`;
    expect(() => hit.real()).toThrow(expected);
    expect(() => hit.localized).toThrow(expected);
    expect(counter.calls()).toBe(0);
    // A failed rebuild leaves the loaded file as it was.
    expect(hit.rebuilt).toBe(false);
    expect(hit.healed).toBe(false);
    expect(hit.entry).toBe(entry);
  });

  test("a compute failure inside real() is wrapped with the --no-cache remedy", () => {
    const disk = onDisk(pageCase.path, pageCase.text);
    const entry = load(pageCase, { disk }).entry;
    const hit = load(pageCase, { disk, entry, compute: () => { throw new ValidationError("boom"); } });
    expect(() => hit.real())
      .toThrow(`import cache rebuild failed for ${pageCase.path} (boom); re-run with --no-cache`);
    expect(hit.entry).toBe(entry);
  });

  test("a compute error on a miss propagates unwrapped", () => {
    expect(() => load(pageCase, { compute: () => { throw new ValidationError("parse failed"); } }))
      .toThrow(new ValidationError("parse failed"));
  });
});

describe("loadFile: healing", () => {
  test("real() on a hit with a forged shared replaces the entry with the real values; the passed-in entry is unchanged", () => {
    const disk = onDisk(pageCase.path, pageCase.text);
    const miss = load(pageCase, { disk });
    const forged: CacheEntry = viaJson(miss.entry);
    forged.file.shared = { template: "forged", pagefind: false };
    const snapshot = structuredClone(forged);
    const hit = load(pageCase, { disk, entry: forged });
    expect(hit.shared).toEqual({ template: "forged", pagefind: false });
    expect(hit.healed).toBe(false);
    hit.real();
    expect(hit.entry).not.toBe(forged);
    expect(hit.entry.file.shared).toEqual(miss.entry.file.shared);
    expect(hit.entry).toEqual(miss.entry);
    expect(hit.healed).toBe(true);
    expect(hit.rebuilt).toBe(true);
    expect(summary(hit)).toEqual(summary(miss));
    for (const f of FIELDS) expect(hit[f], f).toEqual(miss[f]);
    expect(forged).toEqual(snapshot);
  });

  test("after real() on a hit whose eight fields are all forged, none of the eight is stale", () => {
    const c = synthetic[0]!;
    const disk = onDisk(c.path, c.text);
    const miss = load(c, { disk });
    let file = viaJson(miss.entry).file;
    for (const f of FIELDS) file = tamper[f](file);
    const forged: CacheEntry = { ...viaJson(miss.entry), file };
    const snapshot = structuredClone(forged);
    const hit = load(c, { disk, entry: forged });
    for (const f of FIELDS) expect(hit[f], f).toEqual(file[f]);
    hit.real();
    for (const f of FIELDS) expect(hit[f], f).toEqual(miss[f]);
    expect(hit.entry.file).toEqual(miss.entry.file);
    expect(hit.healed).toBe(true);
    expect(forged).toEqual(snapshot);
  });

  test("healed is false for an untouched hit, before and after real(); rebuilt is true after real()", () => {
    const c = synthetic[0]!;
    const disk = onDisk(c.path, c.text);
    const entry = viaJson(load(c, { disk }).entry);
    const hit = load(c, { disk, entry });
    expect(hit.healed).toBe(false);
    expect(hit.rebuilt).toBe(false);
    hit.real();
    expect(hit.rebuilt).toBe(true);
    expect(hit.healed).toBe(false);
    expect(hit.entry).toEqual(entry);
  });
});

describe("loadFile: verify", () => {
  test("verify passes on an untouched entry, computes once and does not count as a rebuild", () => {
    const disk = onDisk(pageCase.path, pageCase.text);
    const entry = viaJson(load(pageCase, { disk }).entry);
    const counter = counting();
    const hit = load(pageCase, { disk, entry, verify: true, compute: counter.compute });
    expect(hit.hit).toBe(true);
    expect(counter.calls()).toBe(1);
    expect(hit.rebuilt).toBe(false);
    expect(hit.healed).toBe(false);
    expect(hit.entry).toBe(entry);
  });

  test("verify throws on an entry whose localizedHash was altered", () => {
    const disk = onDisk(pageCase.path, pageCase.text);
    const entry = viaJson(load(pageCase, { disk }).entry);
    entry.file.localizedHash = hashValue({ forged: true });
    expect(() => load(pageCase, { disk, entry, verify: true })).toThrow(pageCase.path);
    expect(() => load(pageCase, { disk, entry, verify: false })).not.toThrow();
  });

  test.each(FIELDS.map((f) => [f] as const))("verify detects a tampered %s and names it", (field) => {
    const c = synthetic[0]!;
    const disk = onDisk(c.path, c.text);
    const entry = viaJson(load(c, { disk }).entry);
    const tampered: CacheEntry = { ...entry, file: tamper[field](entry.file) };
    expect(hashValue(tampered.file)).not.toBe(hashValue(entry.file));
    expect(() => load(c, { disk, entry: tampered, verify: true }))
      .toThrow(`import cache verify failed for ${c.path}: the cached ${field} differs from the file`);
  });
});

// ---- The golden parse contract (spec 6.3) ----------------------------------------------------------------------

/** The first synthetic locale file: a `fileRefs` value, a relative body image, a passthrough key, `draft: true`, a
 * present `prev`, no `next`, and an unknown object subkey that `splitPage` prunes with a warning. */
const LOCALE_ONE = [
  "---",
  "title: Erste Seite",
  "description: Eine Seite",
  "draft: true",
  "hero:",
  "  title: Held",
  "  image:",
  "    alt: Ein Bild",
  "    file: ./hero.png",
  "sidebar:",
  "  badge:",
  "    text: Neu",
  "    colour: red",
  "prev: Zurück",
  "custom: kept",
  "---",
  "Text mit ![Bild](./img/pic.png).",
  "",
].join("\n");

/** The second synthetic locale file: `prev: {}` and a present `next`. */
const LOCALE_TWO = [
  "---",
  "title: Zweite Seite",
  "prev: {}",
  "next:",
  "  label: Weiter",
  "  link: /weiter/",
  "---",
  "Zweiter Text.",
  "",
].join("\n");

/** The synthetic locale `.mdx`: a relative ESM import and a JSX element. */
const LOCALE_MDX = [
  "---",
  "title: Dritte Seite",
  "---",
  "import Card from \"../../../components/Card.astro\";",
  "",
  "<Card title=\"Hallo\">innen</Card>",
  "",
].join("\n");

const synthetic: Case[] = [
  { name: "de/fixture-one.md", path: `${D}/de/fixture-one.md`, to: `${D}/fixture-one.md`, ext: ".md", text: LOCALE_ONE },
  { name: "de/fixture-two.md", path: `${D}/de/fixture-two.md`, to: `${D}/fixture-two.md`, ext: ".md", text: LOCALE_TWO },
  { name: "de/fixture-three.mdx", path: `${D}/de/fixture-three.mdx`, to: `${D}/fixture-three.mdx`, ext: ".mdx", text: LOCALE_MDX },
];

const goldenPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "golden", "parse-contract.json");

describe("the parse contract", () => {
  test("the cached file of every corpus page and synthetic fixture equals the golden", () => {
    const actual: Record<string, CachedFile> = {};
    for (const c of [...corpus.map(([n, text]): Case => ({ name: n, path: `${D}/${n}`, to: `${D}/${n}`, ext: ".md", text })), ...synthetic]) {
      const l = load(c);
      expect(summary(l), c.name).toEqual(l.entry.file);
      actual[c.name] = l.entry.file;
    }
    expect(Object.keys(actual)).toHaveLength(23);
    if (process.env.UPDATE_GOLDEN === "1") {
      fs.mkdirSync(path.dirname(goldenPath), { recursive: true });
      fs.writeFileSync(goldenPath, JSON.stringify({ files: actual }, null, 2) + "\n");
      return;
    }
    const golden = JSON.parse(fs.readFileSync(goldenPath, "utf8")) as { files: Record<string, CachedFile> };
    expect(actual, "the pipeline output changed: bump CACHE_FORMAT in parseCache.ts, then regenerate with UPDATE_GOLDEN=1")
      .toEqual(golden.files);
  });

  test("the synthetic fixtures exercise what they claim", () => {
    const [one, two, three] = synthetic.map((c) => load(c));
    expect(one!.draft).toBe(true);
    expect(one!.warnings.some((w) => w.includes("colour"))).toBe(true);
    expect(one!.unionPresent).toContain("prev");
    expect(one!.unionPresent).not.toContain("next");
    expect(one!.dropNames).toContain("next");
    expect(one!.shared).toHaveProperty("extra");
    expect(two!.unionPresent).toContain("next");
    expect(two!.dropNames).toContain("prev");
    expect(three!.title).toBe("Dritte Seite");
    const rec = one!.localized as Rec;
    expect(JSON.stringify(rec)).toContain("./de/hero.png");
    expect(JSON.stringify(rec)).toContain("./de/img/pic.png");
  });
});

/** Type check: `computeFile` returns exactly the five pinned fields. */
const _shape = (c: ComputedFile): Record<"shared" | "localized" | "title" | "draft" | "warnings", unknown> => c;
void _shape;

describe("loadFile: the cache-off mode (cache: false)", () => {
  /** A locale file with a present union value (`prev`) and `next: {}` (which the pipeline leaves out of the values). */
  const localeCase: Case = {
    name: "de/x.md", path: `${D}/de/x.md`, to: `${D}/x.md`, ext: ".md",
    text: "---\ntitle: Hallo\nprev: Zurück\nnext: {}\n---\nText\n",
  };
  const offCases = [pageCase, mdxCase, localeCase];

  /** The canonical hashes `computeFile` itself makes for `c` (the baseline every load pays). */
  function computeHashes(c: Case): number {
    const before = work.hash;
    computeFile(layout, docs, c.path, c.to, c.ext, c.text);
    return work.hash - before;
  }

  test.each(offCases.map((c) => [c.name, c] as const))("%s: the same field values as a cache-on miss, one compute, no entry", (_n, c) => {
    const disk = onDisk(c.path, c.text);
    const counter = counting();
    const off = load(c, { disk, cache: false, compute: counter.compute });
    const on = load(c, { disk });
    expect(on.hit).toBe(false);
    expect(summary(off)).toEqual(on.entry.file);
    expect(off.hit).toBe(false);
    expect(off.rebuilt).toBe(false);
    expect(off.healed).toBe(false);
    expect(counter.calls()).toBe(1);
    const real = off.real();
    expect(off.real()).toBe(real);
    expect(off.localized).toBe(real.localized);
    expect(off.shared).toBe(real.shared);
    expect(counter.calls()).toBe(1);
    expect(() => off.entry).toThrow(`loadFile: ${c.path} was loaded with the cache off and has no cache entry`);
  });

  test("a valid entry passed with cache: false is ignored: the pipeline runs once and the file is not a hit", () => {
    const disk = onDisk(pageCase.path, pageCase.text);
    const entry = load(pageCase, { disk }).entry;
    const counter = counting();
    const off = load(pageCase, { disk, entry, cache: false, verify: true, compute: counter.compute });
    expect(off.hit).toBe(false);
    expect(counter.calls()).toBe(1);
  });

  test.each(offCases.map((c) => [c.name, c] as const))("%s: no SHA-256, no clone, no hash at load, and one canonical hash on the first read of the digest", (_n, c) => {
    const disk = onDisk(c.path, c.text);
    const base = computeHashes(c);
    const clone = vi.spyOn(globalThis, "structuredClone");
    try {
      // The pipeline clones values of its own (normalization); the summary's clone of `shared` comes on top.
      computeFile(layout, docs, c.path, c.to, c.ext, c.text);
      const pipelineClones = clone.mock.calls.length;
      clone.mockClear();
      work.sha256 = 0;
      const h0 = work.hash;
      const off = load(c, { disk, cache: false });
      expect(work.sha256, "no SHA-256 with the cache off").toBe(0);
      expect(clone.mock.calls.length, "no clone beyond the pipeline's own with the cache off").toBe(pipelineClones);
      expect(work.hash - h0, "the pipeline's own hashes and nothing else: the digest is lazy").toBe(base);
      // The plain fields hash nothing.
      void off.shared; void off.title; void off.draft; void off.warnings; void off.unionPresent;
      void off.hit; void off.rebuilt; void off.healed; void off.real(); void off.localized;
      expect(work.hash - h0, "reading the plain fields hashes nothing").toBe(base);
      // The digest's one hash comes on the first read of `compareHash` or `dropNames`, and is memoized across both.
      const first = off.compareHash;
      expect(work.hash - h0, "the first read of compareHash is the digest's own hashing").toBe(base + 1);
      expect(off.compareHash).toBe(first);
      void off.dropNames;
      expect(work.hash - h0, "the digest is memoized across two reads and across dropNames").toBe(base + 1);
      // localizedHash is computed on its first read only, once.
      const h1 = work.hash;
      expect(off.localizedHash).toBe(hashValue(off.localized));
      const h2 = work.hash;
      expect(h2 - h1).toBe(2); // the accessor's hash and the expectation's own
      void off.localizedHash;
      expect(work.hash).toBe(h2);

      // The cache-on miss of the same file does the work the cache-off mode skips.
      const h3 = work.hash;
      clone.mockClear();
      load(c, { disk });
      expect(work.sha256, "a cache-on miss hashes the bytes once").toBe(1);
      expect(clone.mock.calls.length, "a cache-on miss also clones its shared values once").toBe(pipelineClones + 1);
      // `localizedHash`, plus the prepared copy's hash when the comparison changes the values: here only the `.mdx`
      // page (a non-md richText root); the locale file's `next: {}` is not in its values, so nothing is dropped.
      const prepared = c.ext === ".mdx" ? 1 : 0;
      expect(work.hash - h3).toBe(base + 1 + prepared);
    } finally {
      clone.mockRestore();
    }
  });
});
