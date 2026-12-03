import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { boolean, defineCollection, defineConfig, hashValue } from "@mogging/core";
import { defineStarlightLayout } from "../../src/index.js";
import * as frontMatter from "../../src/starlight/frontMatter.js";
import {
  CACHE_FORMAT, CACHE_PATH, MAX_CACHE_BYTES, behaviourFingerprint, behaviourProbe, cacheContext, readCache, sha256Of, writeCache,
} from "../../src/starlight/parseCache.js";
import type { CacheEntry } from "../../src/starlight/parseCache.js";
import { docs, layout, layoutInput } from "./fixtures.js";

const tmp: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of tmp.splice(0)) {
    try { fs.chmodSync(path.join(d, ".mogging"), 0o755); } catch { /* not there */ }
    fs.rmSync(d, { recursive: true, force: true });
  }
});

const root = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "mog-pc-"));
  tmp.push(d);
  return d;
};

const HEX = "a".repeat(64);
const HEX2 = "b".repeat(64);
const CTX = "c".repeat(64);
const abs = (r: string): string => path.join(r, ...CACHE_PATH.split("/"));

function entry(i: number, over: Partial<CacheEntry["file"]> = {}): CacheEntry {
  return {
    sha256: sha256Of(Buffer.from(`file ${i}`)),
    to: `src/content/docs/page-${i}.md`,
    ext: i % 2 === 0 ? ".md" : ".mdx",
    file: {
      shared: { template: "splash", extra: { nested: { list: [1, "two", { three: null }] } } },
      title: i % 3 === 0 ? null : `Title ${i}`,
      draft: i % 2 === 1,
      warnings: i === 1 ? ["a warning", "another"] : [],
      localizedHash: HEX, compareHash: HEX2,
      dropNames: ["next", "prev"],
      unionPresent: i === 2 ? ["prev"] : [],
      ...over,
    },
  };
}

function entries(n = 4): Map<string, CacheEntry> {
  const m = new Map<string, CacheEntry>();
  for (let i = 0; i < n; i++) m.set(`src/content/docs/page-${i}.md`, entry(i));
  return m;
}

/** A well-formed cache document as a plain object, one entry. */
function validDoc(): { format: number; context: string; entries: Record<string, unknown> } {
  return {
    format: 1, context: CTX,
    entries: {
      "src/content/docs/a.md": {
        sha256: HEX, to: "src/content/docs/a.md", ext: ".md",
        file: {
          shared: { template: "splash" }, title: "A", draft: false, warnings: [], localizedHash: HEX, compareHash: HEX2,
          dropNames: ["prev"], unionPresent: [],
        },
      },
    },
  };
}

function putRaw(r: string, text: string): void {
  fs.mkdirSync(path.dirname(abs(r)), { recursive: true });
  fs.writeFileSync(abs(r), text);
}

/** Replaces the `shared` value of the one valid entry by raw JSON text (so `__proto__` survives as a key). */
function withSharedText(sharedText: string): string {
  const d = validDoc();
  (d.entries["src/content/docs/a.md"] as { file: { shared: unknown } }).file.shared = "@@SHARED@@";
  return JSON.stringify(d).replace('"@@SHARED@@"', sharedText);
}

function expectDiscarded(r: string, text: string): void {
  putRaw(r, text);
  const got = readCache(r, CTX);
  expect(got.entries.size).toBe(0);
  expect(got.note).toEqual(expect.any(String));
  expect(got.note).not.toBe("");
  expect(got.note).not.toMatch(/\n/);
}

describe("constants", () => {
  test("the pinned values", () => {
    expect(CACHE_FORMAT).toBe(1);
    expect(CACHE_PATH).toBe(".mogging/cache/import.json");
    expect(MAX_CACHE_BYTES).toBe(64 * 1024 * 1024);
  });
});

describe("writeCache and readCache", () => {
  test("a round trip returns equal entries and no note", () => {
    const r = root();
    const e = entries();
    expect(writeCache(r, CTX, e)).toBeNull();
    const got = readCache(r, CTX);
    expect(got.note).toBeNull();
    expect(got.entries).toEqual(e);
    expect([...got.entries.keys()]).toEqual([...e.keys()].sort());
  });

  test("a missing cache is a cold run without a note", () => {
    const got = readCache(root(), CTX);
    expect(got.entries.size).toBe(0);
    expect(got.note).toBeNull();
  });

  test("two writes of the same entries are byte-identical, whatever the insertion order", () => {
    const a = root();
    const b = root();
    const fwd = entries();
    const rev = new Map([...fwd].reverse());
    expect(writeCache(a, CTX, fwd)).toBeNull();
    expect(writeCache(b, CTX, rev)).toBeNull();
    expect(fs.readFileSync(abs(a))).toEqual(fs.readFileSync(abs(b)));
    expect(writeCache(a, CTX, fwd)).toBeNull();
    expect(fs.readFileSync(abs(a))).toEqual(fs.readFileSync(abs(b)));
  });

  test("writes .mogging/cache/.gitignore holding * and leaves an existing one alone", () => {
    const r = root();
    expect(writeCache(r, CTX, entries())).toBeNull();
    const ignore = path.join(r, ".mogging", "cache", ".gitignore");
    expect(fs.readFileSync(ignore, "utf8")).toBe("*\n");
    fs.writeFileSync(ignore, "custom\n");
    expect(writeCache(r, CTX, entries())).toBeNull();
    expect(fs.readFileSync(ignore, "utf8")).toBe("custom\n");
  });

  test("a different context returns an empty map and a note", () => {
    const r = root();
    writeCache(r, CTX, entries());
    const got = readCache(r, "d".repeat(64));
    expect(got.entries.size).toBe(0);
    expect(got.note).toEqual(expect.any(String));
  });

  test("a path named __proto__ survives a round trip as an own key", () => {
    const r = root();
    const e = new Map<string, CacheEntry>([["__proto__", entry(0)]]);
    expect(writeCache(r, CTX, e)).toBeNull();
    const got = readCache(r, CTX);
    expect(got.note).toBeNull();
    expect([...got.entries.keys()]).toEqual(["__proto__"]);
  });

  test("a leftover state is replaced whole (no temporary file stays)", () => {
    const r = root();
    writeCache(r, CTX, entries(2));
    writeCache(r, CTX, entries(3));
    expect(fs.readdirSync(path.dirname(abs(r))).sort()).toEqual([".gitignore", "import.json"]);
  });
});

describe("readCache validation: the whole cache is discarded with a note", () => {
  test("format 2", () => {
    expectDiscarded(root(), JSON.stringify({ ...validDoc(), format: 2 }));
  });
  test("invalid JSON", () => {
    expectDiscarded(root(), "{ not json");
  });
  test("empty file", () => {
    expectDiscarded(root(), "");
  });
  test("JSON that is not an object", () => {
    expectDiscarded(root(), "[1,2]");
    expectDiscarded(root(), "null");
  });
  test("a missing entries", () => {
    expectDiscarded(root(), JSON.stringify({ format: 1, context: CTX }));
  });
  test("entries that is an array", () => {
    expectDiscarded(root(), JSON.stringify({ format: 1, context: CTX, entries: [] }));
  });
  test("a non-hex sha256", () => {
    const d = validDoc();
    (d.entries["src/content/docs/a.md"] as { sha256: string }).sha256 = "Z".repeat(64);
    expectDiscarded(root(), JSON.stringify(d));
  });
  test("an upper-case or short sha256, localizedHash or compareHash", () => {
    for (const key of ["sha256", "localizedHash", "compareHash"]) {
      for (const bad of ["A".repeat(64), "a".repeat(63), 5, null]) {
        const d = validDoc();
        const e = d.entries["src/content/docs/a.md"] as Record<string, unknown>;
        if (key === "sha256") e["sha256"] = bad; else (e["file"] as Record<string, unknown>)[key] = bad;
        expectDiscarded(root(), JSON.stringify(d));
      }
    }
  });
  test("dropNames as a string", () => {
    const d = validDoc();
    ((d.entries["src/content/docs/a.md"] as { file: Record<string, unknown> }).file)["dropNames"] = "prev";
    expectDiscarded(root(), JSON.stringify(d));
  });
  test("unionPresent null, warnings with a non-string", () => {
    for (const [k, v] of [["unionPresent", null], ["warnings", [1]], ["dropNames", [null]]] as const) {
      const d = validDoc();
      ((d.entries["src/content/docs/a.md"] as { file: Record<string, unknown> }).file)[k] = v;
      expectDiscarded(root(), JSON.stringify(d));
    }
  });
  test("shared as a string, an array or null", () => {
    for (const bad of ['"abc"', "[]", "null", "5"]) expectDiscarded(root(), withSharedText(bad));
  });
  test("shared holding a slug key", () => {
    expectDiscarded(root(), withSharedText('{"slug":"x"}'));
  });
  test("shared holding __proto__ at depth 2", () => {
    expectDiscarded(root(), withSharedText('{"a":{"b":{"__proto__":{"x":1}}}}'));
  });
  test("shared holding __proto__ at depth 1", () => {
    expectDiscarded(root(), withSharedText('{"__proto__":{"x":1}}'));
  });
  test("shared holding __proto__ inside an array element", () => {
    expectDiscarded(root(), withSharedText('{"a":[1,{"__proto__":{"x":1}}]}'));
    expectDiscarded(root(), withSharedText('{"a":[[{"__proto__":null}]]}'));
  });
  test("an entry whose path key is the empty string discards the whole file", () => {
    const r = root();
    const doc = validDoc();
    doc.entries[""] = doc.entries["src/content/docs/a.md"];
    expectDiscarded(r, JSON.stringify(doc));
    expect(readCache(r, CTX).note).toMatch(/empty path/);
  });

  test("shared holding a lone surrogate, as a value, a key, in an array or at depth", () => {
    for (const bad of ['"\\ud800"', '{"a":"x\\udc00y"}', '{"\\ud800":1}', '{"a":["ok","\\udbff"]}', '{"a":{"b":{"c":"\\ude00"}}}']) {
      expectDiscarded(root(), withSharedText(bad));
    }
    // a high surrogate followed by a letter, and a low surrogate before a high one, are lone too
    expectDiscarded(root(), withSharedText('{"a":"\\ud83dx"}'));
    expectDiscarded(root(), withSharedText('{"a":"\\ude00\\ud83d"}'));
  });
  test("shared holding a non-finite number (1e400 parses to Infinity), at any depth, discards the cache", () => {
    // JSON.parse yields Infinity for 1e400; hashValue would throw on it later and abort the whole import.
    expect(JSON.parse("1e400")).toBe(Infinity);
    for (const bad of ['{"extra":{"x":1e400}}', "[-1e400]", '{"top":1e400}', '{"a":[1,[2,{"b":[-1e400]}]]}', '{"a":[[[1e400]]]}']) {
      expectDiscarded(root(), withSharedText(bad));
    }
  });
  test("shared holding large but finite numbers is accepted", () => {
    const r = root();
    putRaw(r, withSharedText('{"a":1e300,"b":[-1e300,0,1.5]}'));
    const got = readCache(r, CTX);
    expect(got.note).toBeNull();
    expect(got.entries.size).toBe(1);
  });
  test("shared holding well-formed non-ASCII text is accepted", () => {
    const r = root();
    putRaw(r, withSharedText('{"a":"\\ud83d\\ude00","\\u00e9":"é","b":["日本語","😀"]}'));
    const got = readCache(r, CTX);
    expect(got.note).toBeNull();
    expect(got.entries.size).toBe(1);
    expect(got.entries.get("src/content/docs/a.md")?.file.shared).toEqual({ a: "😀", "é": "é", b: ["日本語", "😀"] });
  });
  test("a lone surrogate in the path, to, title, warnings, dropNames or unionPresent discards the cache", () => {
    const bad = "x\ud800y"; // JSON.stringify writes it as the escape "x\ud800y"
    const file = (d: ReturnType<typeof validDoc>): Record<string, unknown> =>
      (d.entries["src/content/docs/a.md"] as { file: Record<string, unknown> }).file;
    const cases: Array<[string, (d: ReturnType<typeof validDoc>) => void]> = [
      ["to", (d) => { (d.entries["src/content/docs/a.md"] as Record<string, unknown>)["to"] = bad; }],
      ["title", (d) => { file(d)["title"] = bad; }],
      ["warnings", (d) => { file(d)["warnings"] = ["ok", bad]; }],
      ["dropNames", (d) => { file(d)["dropNames"] = [bad]; }],
      ["unionPresent", (d) => { file(d)["unionPresent"] = [bad]; }],
      ["path", (d) => {
        d.entries[`src/content/docs/${bad}.md`] = d.entries["src/content/docs/a.md"]!;
        delete d.entries["src/content/docs/a.md"];
      }],
    ];
    for (const [name, mutate] of cases) {
      const d = validDoc();
      mutate(d);
      const text = JSON.stringify(d);
      expect(text, name).toContain("\\ud800");
      expectDiscarded(root(), text);
    }
  });
  test("well-formed non-ASCII in the path, to, title, warnings, dropNames and unionPresent is accepted", () => {
    const r = root();
    const d = validDoc();
    const e = d.entries["src/content/docs/a.md"] as { to: string; file: Record<string, unknown> };
    e.to = "src/content/docs/日本語-😀.md";
    e.file["title"] = "Café 😀";
    e.file["warnings"] = ["é 😀"];
    e.file["dropNames"] = ["日本語"];
    e.file["unionPresent"] = ["😀"];
    delete d.entries["src/content/docs/a.md"];
    d.entries["src/content/docs/é-😀.md"] = e;
    putRaw(r, JSON.stringify(d));
    const got = readCache(r, CTX);
    expect(got.note).toBeNull();
    const got1 = got.entries.get("src/content/docs/é-😀.md");
    expect(got1?.to).toBe("src/content/docs/日本語-😀.md");
    expect(got1?.file.title).toBe("Café 😀");
    expect(got1?.file.warnings).toEqual(["é 😀"]);
    expect(got1?.file.dropNames).toEqual(["日本語"]);
    expect(got1?.file.unionPresent).toEqual(["😀"]);
  });
  test("ext .txt, a missing ext, an empty to", () => {
    for (const [k, v] of [["ext", ".txt"], ["ext", undefined], ["to", ""], ["to", 3]] as const) {
      const d = validDoc();
      (d.entries["src/content/docs/a.md"] as Record<string, unknown>)[k] = v;
      expectDiscarded(root(), JSON.stringify(d));
    }
  });
  test("title of the wrong type and draft of the wrong type", () => {
    for (const [k, v] of [["title", 5], ["title", undefined], ["draft", "no"], ["draft", undefined]] as const) {
      const d = validDoc();
      ((d.entries["src/content/docs/a.md"] as { file: Record<string, unknown> }).file)[k] = v;
      expectDiscarded(root(), JSON.stringify(d));
    }
  });
  test("an entry that is not an object, a file that is not an object", () => {
    const d = validDoc();
    d.entries["src/content/docs/a.md"] = [];
    expectDiscarded(root(), JSON.stringify(d));
    const d2 = validDoc();
    (d2.entries["src/content/docs/a.md"] as Record<string, unknown>)["file"] = "x";
    expectDiscarded(root(), JSON.stringify(d2));
  });
  test("one bad entry among good ones discards all of them", () => {
    const r = root();
    writeCache(r, CTX, entries(3));
    const doc = JSON.parse(fs.readFileSync(abs(r), "utf8")) as { entries: Record<string, { ext: string }> };
    doc.entries["src/content/docs/page-1.md"]!.ext = ".txt";
    fs.writeFileSync(abs(r), JSON.stringify(doc));
    const got = readCache(r, CTX);
    expect(got.entries.size).toBe(0);
    expect(got.note).toEqual(expect.any(String));
  });
  test("the note stays on one line when a path holds a newline", () => {
    const d = validDoc();
    const e = d.entries["src/content/docs/a.md"] as Record<string, unknown>;
    delete d.entries["src/content/docs/a.md"];
    d.entries["evil\nline.md"] = { ...e, ext: ".txt" };
    expectDiscarded(root(), JSON.stringify(d));
  });
});

describe("symbolic links, special files and sizes", () => {
  test("a link at .mogging/cache: read is cold with a note, write is refused and the target untouched", () => {
    const r = root();
    const outside = root();
    fs.writeFileSync(path.join(outside, "import.json"), JSON.stringify(validDoc()));
    fs.mkdirSync(path.join(r, ".mogging"));
    fs.symlinkSync(outside, path.join(r, ".mogging", "cache"));
    const before = fs.readdirSync(outside).sort();
    const bytes = fs.readFileSync(path.join(outside, "import.json"));

    const got = readCache(r, CTX);
    expect(got.entries.size).toBe(0);
    expect(got.note).toEqual(expect.any(String));
    expect(writeCache(r, CTX, entries())).toEqual(expect.any(String));
    expect(fs.readdirSync(outside).sort()).toEqual(before);
    expect(fs.readFileSync(path.join(outside, "import.json"))).toEqual(bytes);
  });

  test("a link at import.json: read is cold with a note, write is refused and the target untouched", () => {
    const r = root();
    const outside = root();
    const target = path.join(outside, "elsewhere.json");
    fs.writeFileSync(target, JSON.stringify(validDoc()));
    fs.mkdirSync(path.dirname(abs(r)), { recursive: true });
    fs.symlinkSync(target, abs(r));

    const got = readCache(r, CTX);
    expect(got.entries.size).toBe(0);
    expect(got.note).toEqual(expect.any(String));
    expect(writeCache(r, CTX, entries())).toEqual(expect.any(String));
    expect(fs.readFileSync(target, "utf8")).toBe(JSON.stringify(validDoc()));
    expect(fs.readdirSync(outside)).toEqual(["elsewhere.json"]);
    expect(fs.lstatSync(abs(r)).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(r, ".mogging", "cache", ".gitignore"))).toBe(false);
  });

  test("a link at .mogging/cache/.gitignore refuses the write and nothing is written", () => {
    const r = root();
    const outside = root();
    const target = path.join(outside, "ignore");
    fs.writeFileSync(target, "keep\n");
    fs.mkdirSync(path.dirname(abs(r)), { recursive: true });
    fs.symlinkSync(target, path.join(path.dirname(abs(r)), ".gitignore"));
    expect(writeCache(r, CTX, entries())).toEqual(expect.any(String));
    expect(fs.readFileSync(target, "utf8")).toBe("keep\n");
    expect(fs.existsSync(abs(r))).toBe(false);
  });

  test("a directory at import.json is a cold run with a note", () => {
    const r = root();
    fs.mkdirSync(abs(r), { recursive: true });
    const got = readCache(r, CTX);
    expect(got.entries.size).toBe(0);
    expect(got.note).toContain("is not a regular file");
  });

  const hasMkfifo = ((): boolean => {
    try { execFileSync("mkfifo", ["--help"], { stdio: "ignore" }); return true; } catch { return false; }
  })();
  test.skipIf(!hasMkfifo)("a FIFO at import.json is a cold run with a note and does not hang", () => {
    const r = root();
    fs.mkdirSync(path.dirname(abs(r)), { recursive: true });
    execFileSync("mkfifo", [abs(r)]);
    const got = readCache(r, CTX);
    expect(got.entries.size).toBe(0);
    expect(got.note).toEqual(expect.any(String));
  }, 5_000);

  test.skipIf(process.getuid?.() === 0)("a read-only .mogging makes writeCache return a note, never throw", () => {
    const r = root();
    fs.mkdirSync(path.join(r, ".mogging"));
    fs.chmodSync(path.join(r, ".mogging"), 0o555);
    let note: string | null = null;
    expect(() => { note = writeCache(r, CTX, entries()); }).not.toThrow();
    expect(note).toEqual(expect.any(String));
    expect(note).not.toMatch(/\n/);
    expect(fs.readdirSync(path.join(r, ".mogging"))).toEqual([]);
  });

  test("a cache file over MAX_CACHE_BYTES is not read", () => {
    const r = root();
    fs.mkdirSync(path.dirname(abs(r)), { recursive: true });
    fs.writeFileSync(abs(r), "");
    fs.truncateSync(abs(r), MAX_CACHE_BYTES + 1);
    const reads = vi.spyOn(fs, "readFileSync");
    const got = readCache(r, CTX);
    expect(got.entries.size).toBe(0);
    expect(got.note).toEqual(expect.any(String));
    expect(reads.mock.calls.filter((c) => String(c[0]) === abs(r))).toEqual([]);
  });

  test("a file of exactly MAX_CACHE_BYTES is read (and fails to parse)", () => {
    const r = root();
    fs.mkdirSync(path.dirname(abs(r)), { recursive: true });
    fs.writeFileSync(abs(r), "");
    fs.truncateSync(abs(r), MAX_CACHE_BYTES);
    const reads = vi.spyOn(fs, "readFileSync");
    const got = readCache(r, CTX);
    expect(got.entries.size).toBe(0);
    expect(got.note).toEqual(expect.any(String));
    expect(reads.mock.calls.filter((c) => String(c[0]) === abs(r)).length).toBe(1);
  });

  test("entries over a small maxBytes (multi-byte text) return a note and leave no .mogging/cache behind", () => {
    const probe = root();
    const big = new Map([["src/content/docs/a.md", entry(0, { shared: { t: "é".repeat(200) } })]]);
    expect(writeCache(probe, CTX, big)).toBeNull();
    const bytes = fs.statSync(abs(probe)).size;
    const chars = fs.readFileSync(abs(probe), "utf8").length;
    expect(chars).toBeLessThan(bytes);

    const r = root();
    const note = writeCache(r, CTX, big, chars);
    expect(note).toEqual(expect.any(String));
    expect(note).not.toMatch(/\n/);
    expect(fs.existsSync(path.join(r, ".mogging", "cache"))).toBe(false);
    expect(fs.existsSync(path.join(r, ".mogging"))).toBe(false);

    // The limit is inclusive: exactly `bytes` is accepted.
    expect(writeCache(r, CTX, big, bytes)).toBeNull();
    expect(readCache(r, CTX).entries).toEqual(big);
  });

  test("a value JSON cannot encode is a note, not a throw, and leaves nothing behind", () => {
    const r = root();
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    const bad = new Map([["src/content/docs/a.md", entry(0, { shared: cyclic })]]);
    let note: string | null = null;
    expect(() => { note = writeCache(r, CTX, bad); }).not.toThrow();
    expect(note).toEqual(expect.any(String));
    expect(fs.existsSync(path.join(r, ".mogging"))).toBe(false);
    const big = new Map([["src/content/docs/a.md", entry(0, { shared: { n: 10n as unknown as number } })]]);
    expect(writeCache(r, CTX, big)).toEqual(expect.any(String));
    expect(fs.existsSync(path.join(r, ".mogging"))).toBe(false);
  });
});

describe("cacheContext", () => {
  const base = (): string => cacheContext(layout, docs, "en");

  test("is 64 hex and equal for an equal layout built twice", () => {
    expect(base()).toMatch(/^[0-9a-f]{64}$/);
    const again = defineStarlightLayout(layoutInput, defineConfig({
      collections: [docs], locales: { source: "en", chains: { de: ["en"], "zh-CN": ["en"] } },
    }));
    expect(cacheContext(again, docs, "en")).toBe(base());
  });

  test("is the hash of exactly the format, the behaviour fingerprint, the layout, the collection, the source locale and the ICU and Unicode versions", () => {
    // Pins every key name and each contribution: dropping or blanking any of them (the fingerprint, the format, ...)
    // changes the digest, while nothing else in this suite would notice, since the fingerprint is constant per process.
    const expected = hashValue({
      format: CACHE_FORMAT,
      fingerprint: behaviourFingerprint(),
      layout,
      collection: docs,
      sourceLocale: "en",
      icu: process.versions.icu ?? null,
      unicode: process.versions.unicode ?? null,
    });
    expect(base()).toBe(expected);
    expect(behaviourFingerprint()).toMatch(/^[0-9a-f]{64}$/);
  });

  test("the behaviour fingerprint is exactly the hash of the built-in probe", () => {
    // Without this, a constant fingerprint would leave every other test green: the probe would feed nothing.
    expect(behaviourFingerprint()).toBe(hashValue(behaviourProbe()));
  });

  test("differs for a layout with one more entry", () => {
    const docs2 = defineCollection("docs", { ...docs.fields, flag: boolean() });
    const cfg2 = defineConfig({ collections: [docs2], locales: { source: "en", chains: { de: ["en"] } } });
    const layout2 = defineStarlightLayout(layoutInput, cfg2);
    expect(layout2.entries.length).toBe(layout.entries.length + 1);
    expect(cacheContext(layout2, docs, "en")).not.toBe(base());
  });

  test("differs for a different collection", () => {
    const docs2 = defineCollection("docs", { ...docs.fields, flag: boolean() });
    expect(cacheContext(layout, docs2, "en")).not.toBe(base());
  });

  test("differs for a different source locale", () => {
    expect(cacheContext(layout, docs, "de")).not.toBe(base());
  });

  test("differs for a stubbed process.versions.icu and for a stubbed unicode, and is restored", () => {
    const before = base();
    for (const key of ["icu", "unicode"] as const) {
      const desc = Object.getOwnPropertyDescriptor(process.versions, key);
      try {
        Object.defineProperty(process.versions, key, { value: "0.0-test", configurable: true, enumerable: true });
        expect(base()).not.toBe(before);
      } finally {
        if (desc !== undefined) Object.defineProperty(process.versions, key, desc);
      }
    }
    expect(base()).toBe(before);
  });

  test("a missing process.versions.icu does not throw", () => {
    const desc = Object.getOwnPropertyDescriptor(process.versions, "icu");
    try {
      Object.defineProperty(process.versions, "icu", { value: undefined, configurable: true, enumerable: true });
      expect(base()).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      if (desc !== undefined) Object.defineProperty(process.versions, "icu", desc);
    }
  });
});

describe("behaviourFingerprint", () => {
  test("is 64 hex chars and equal on two calls", () => {
    const a = behaviourFingerprint();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(behaviourFingerprint()).toBe(a);
  });
  test("the probe output carries the locale comparison's digest (compareHash, dropNames)", () => {
    const [md, mdx] = runsOf();
    for (const r of [md, mdx]) {
      expect(r["compareHash"]).toMatch(/^[0-9a-f]{64}$/);
      expect(Array.isArray(r["dropNames"])).toBe(true);
    }
    // `prev` and `next` hold something on the Markdown page, so only `up` (`{}`, dropped) is ignored there; the MDX page
    // holds toggles only, so all three values are ignored.
    expect(md["dropNames"]).toEqual(["up"]);
    expect(mdx["dropNames"]).toEqual(["next", "prev", "up"]);
  });
});

type Node = Record<string, unknown>;

/** Every node of a rich-text tree (depth first), however deep it nests. */
function walk(n: unknown, out: Node[] = []): Node[] {
  if (Array.isArray(n)) for (const c of n) walk(c, out);
  else if (typeof n === "object" && n !== null) {
    out.push(n as Node);
    for (const c of Object.values(n)) walk(c, out);
  }
  return out;
}

/** The probe's two runs, the Markdown page first and the MDX page second. */
function runsOf(): Array<Record<string, unknown>> {
  const runs = behaviourProbe() as Array<Record<string, unknown>>;
  expect(runs.length).toBe(2);
  for (const r of runs) expect(r["error"]).toBeUndefined();
  return runs;
}

const bodyNodes = (run: Record<string, unknown>): Node[] => walk((run["localized"] as Record<string, unknown>)["body"]);

describe("the probe still exercises every item of spec 6.3", () => {
  test("a Markdown page and an MDX page, both through the real pipeline", () => {
    const [md, mdx] = runsOf();
    expect((((md!["localized"] as Node)["body"]) as Node)["mode"]).toBe("md");
    expect((((mdx!["localized"] as Node)["body"]) as Node)["mode"]).toBe("mdx");
  });

  test("front matter: a YAML merge key and nested keys", () => {
    const [md] = runsOf();
    const extra = (md!["shared"] as Node)["extra"] as Node;
    const nested = { key: "value", list: [1, "two", { three: 3 }] };
    expect(extra["base"]).toEqual({ alpha: 1, nested });
    expect(extra["merged"]).toEqual({ alpha: 1, nested, beta: 2 });
    expect(extra["sidebar"]).toEqual({ order: 3 });
  });

  test("Markdown body: table, task list, strikethrough, autolink, labelled and attributed directive, image, link", () => {
    const [md] = runsOf();
    const nodes = bodyNodes(md!);
    expect(nodes.some((n) => n["type"] === "table" && (n["align"] as unknown[]).length === 2)).toBe(true);
    const checked = nodes.filter((n) => n["type"] === "listItem").map((n) => n["checked"]);
    expect(checked).toContain(true);
    expect(checked).toContain(false);
    expect(nodes.some((n) => n["type"] === "text" && (n["marks"] as string[]).includes("delete"))).toBe(true);
    const links = nodes.filter((n) => n["type"] === "link");
    const auto = links.find((n) => n["url"] === "https://example.com/auto");
    expect(((auto?.["children"] as Node[] | undefined) ?? []).map((c) => c["value"])).toEqual(["https://example.com/auto"]);
    expect(links.some((n) => n["url"] === "./other.md#frag")).toBe(true);
    const dir = nodes.find((n) => n["type"] === "container");
    expect(dir?.["name"]).toBe("note");
    expect(dir?.["attributes"]).toEqual({ id: "anchor", class: "cls", key: "value" });
    expect(dir?.["label"]).not.toBeNull();
    expect(nodes.some((n) => n["type"] === "image")).toBe(true);
  });

  test("MDX body: an import, a JSX element, an expression", () => {
    const [, mdx] = runsOf();
    const nodes = bodyNodes(mdx!);
    expect(nodes.some((n) => n["node"] === "mdxjsEsm" && String(n["source"]).startsWith("import "))).toBe(true);
    expect(nodes.some((n) => n["node"] === "mdxJsxTextElement" || n["node"] === "mdxJsxFlowElement")).toBe(true);
    expect(nodes.some((n) => n["node"] === "mdxTextExpression" || n["node"] === "mdxFlowExpression")).toBe(true);
  });

  test("a cross-folder rebase: the image, the MDX import specifier and the fileRefs value all move", () => {
    const [md, mdx] = runsOf();
    const image = bodyNodes(md!).find((n) => n["type"] === "image");
    expect(image?.["url"]).toBe("../de/guide/img/pic.png");
    const esm = bodyNodes(mdx!).find((n) => n["node"] === "mdxjsEsm");
    expect(esm?.["source"]).toBe('import Card from "../de/guide/Card.astro";');
    for (const r of [md!, mdx!]) {
      const hero = (r["localized"] as Node)["hero"] as { image: { file: string } };
      expect(hero.image.file).toBe("../de/guide/hero.png");
    }
  });

  test("a union entry: a string, a mapping, `{}`, a boolean toggle and an absent entry", () => {
    const seen: Array<Record<string, unknown>> = [];
    const real = frontMatter.splitPage;
    vi.spyOn(frontMatter, "splitPage").mockImplementation((layout, col, file, mode) => {
      seen.push(file.data as Record<string, unknown>);
      return real(layout, col, file, mode);
    });
    const [md, mdx] = runsOf();
    // The pipeline inputs (what the probe feeds `splitPage`): the `{}` is not observable in the output, because the
    // splitter drops it, so it is checked here.
    expect(seen.length).toBe(2);
    expect(seen[0]!["prev"]).toBe("Back");
    expect(seen[0]!["next"]).toEqual({ label: "Next", link: "/next/" });
    expect(seen[0]!["up"]).toEqual({});
    expect(seen[1]!["prev"]).toBe(true);
    expect(seen[1]!["next"]).toBe(false);
    expect(Object.hasOwn(seen[1]!, "up")).toBe(false);
    // The pipeline outputs.
    const mdLocal = md!["localized"] as Node;
    expect(mdLocal["prev"]).toEqual({ label: "Back" });
    expect(mdLocal["next"]).toEqual({ label: "Next", link: "/next/" });
    expect(Object.hasOwn(mdLocal, "up")).toBe(false);
    const mdxShared = mdx!["shared"] as Node;
    expect(mdxShared["prevToggle"]).toBe(true);
    expect(mdxShared["nextToggle"]).toBe(false);
    for (const k of ["prev", "next", "up"]) expect(Object.hasOwn(mdx!["localized"] as Node, k)).toBe(false);
  });
});

describe("sha256Of", () => {
  test("hashes the bytes, not a decoded string", () => {
    expect(sha256Of(Buffer.from("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Of(Buffer.from([0xff, 0xfe]))).not.toBe(sha256Of(Buffer.from([0xfd, 0xfd])));
  });
});
