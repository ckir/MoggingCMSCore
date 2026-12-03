import { describe, expect, test } from "vitest";
import { markdownToTree } from "../../src/parse.js";
import {
  classifyEarlier, classifyHeads, classifyHeadsByDigest, localizedDigest, sameLocalized, sameLocalizedDigest,
} from "../../src/starlight/classify.js";
import type { FileClass } from "../../src/starlight/classify.js";
import { boolean, defineCollection, defineConfig, hashValue, json, object, richText, slug, text } from "@mogging/core";
import { defineStarlightLayout } from "../../src/index.js";
import { docs, layout } from "./fixtures.js";

type Rec = Record<string, unknown>;

/** The full three-step classification a caller runs for one file. */
function classify(file: Rec, published: Rec | null, draft: Rec | null, earlier: Rec[]): FileClass {
  return classifyHeads(layout, docs, file, { published, draft }) ?? classifyEarlier(layout, docs, file, earlier);
}

const v = (title: string, extra: Rec = {}): Rec => ({ title, ...extra });

describe("classification precedence", () => {
  test("equal to the published head is published", () => {
    expect(classify(v("A"), v("A"), v("B"), [v("C")])).toBe("published");
  });
  test("equal to the draft head is pending", () => {
    expect(classify(v("B"), v("A"), v("B"), [v("C")])).toBe("pending");
  });
  test("equal to an earlier version is behind", () => {
    expect(classify(v("C"), v("A"), v("B"), [v("D"), v("C")])).toBe("behind");
  });
  test("anything else is hand work, also with no heads and no history", () => {
    expect(classify(v("Z"), v("A"), v("B"), [v("C")])).toBe("hand work");
    expect(classify(v("Z"), null, null, [])).toBe("hand work");
  });
  test("a file equal to both the published head and the draft head is published (first match wins)", () => {
    expect(classify(v("A"), v("A"), v("A"), [])).toBe("published");
    expect(classifyHeads(layout, docs, v("A"), { published: v("A"), draft: v("A") })).toBe("published");
  });
  test("a file equal to both the draft head and an earlier version is pending", () => {
    expect(classify(v("B"), v("A"), v("B"), [v("B")])).toBe("pending");
    expect(classifyHeads(layout, docs, v("B"), { published: v("A"), draft: v("B") })).toBe("pending");
  });
  test("classifyHeads returns null for a divergent file", () => {
    expect(classifyHeads(layout, docs, v("Z"), { published: v("A"), draft: null })).toBeNull();
  });
});

describe("the suppressible union value (R9-1 / R10-1)", () => {
  const withPrev = v("A", { prev: { label: "Zurueck" } });

  test("a file without prev against a head with prev is published", () => {
    expect(classify(v("A"), withPrev, null, [])).toBe("published");
  });
  test("it is still published after English re-enables the link (the head is unchanged)", () => {
    expect(sameLocalized(layout, docs, v("A"), withPrev)).toBe(true);
    expect(classifyHeads(layout, docs, v("A"), { published: withPrev, draft: null })).toBe("published");
  });
  test("prev: {} in the file equals absent", () => {
    expect(classify(v("A", { prev: {} }), withPrev, null, [])).toBe("published");
    expect(sameLocalized(layout, docs, v("A", { prev: {} }), v("A"))).toBe(true);
  });
  test("a file whose prev differs from the head is hand work", () => {
    expect(classify(v("A", { prev: { label: "Anders" } }), withPrev, null, [])).toBe("hand work");
  });
  test("a file with prev against a head without it differs", () => {
    expect(sameLocalized(layout, docs, withPrev, v("A"))).toBe(false);
  });
  test("a different title is hand work even when prev is dropped", () => {
    expect(classify(v("B"), withPrev, null, [])).toBe("hand work");
  });
  test("the rule applies to earlier versions and the draft head too", () => {
    expect(classify(v("A"), v("Z"), withPrev, [])).toBe("pending");
    expect(classify(v("A"), v("Z"), v("Y"), [withPrev])).toBe("behind");
  });
  test("next is a union value as well, and a non-union object is compared", () => {
    expect(sameLocalized(layout, docs, v("A"), v("A", { next: { label: "Weiter" } }))).toBe(true);
    expect(sameLocalized(layout, docs, v("A"), v("A", { banner: { content: "x" } }))).toBe(false);
    expect(sameLocalized(layout, docs, v("A", { banner: {} }), v("A"))).toBe(false);
  });
});

describe("the richText root mode follows the file extension", () => {
  test("the same body stored as an md tree and read from an .mdx file is published", () => {
    const stored = { ...v("A"), body: markdownToTree("Hello **world**\n", { mode: "md" }) };
    const fromMdx = { ...v("A"), body: markdownToTree("Hello **world**\n", { mode: "mdx" }) };
    expect((fromMdx.body as { mode: string }).mode).toBe("mdx");
    expect(classify(fromMdx, stored, null, [])).toBe("published");
  });
  test("a different body is still different", () => {
    const stored = { ...v("A"), body: markdownToTree("Hello\n", { mode: "md" }) };
    const other = { ...v("A"), body: markdownToTree("Bye\n", { mode: "mdx" }) };
    expect(classify(other, stored, null, [])).toBe("hand work");
  });
  test("nulls and strings in a richText field do not throw", () => {
    expect(sameLocalized(layout, docs, v("A", { body: null }), v("A", { body: null }))).toBe(true);
    expect(sameLocalized(layout, docs, v("A", { body: "x" }), v("A", { body: "y" }))).toBe(false);
  });
  test("a json field holding a root-shaped object keeps its mode: only richText fields are reset", () => {
    const root = (mode: string) => ({ type: "root", version: 1, mode, children: [] });
    expect(sameLocalized(layout, docs, v("A", { extra: root("mdx") }), v("A", { extra: root("md") }))).toBe(false);
    expect(sameLocalized(layout, docs, v("A", { extra: root("md") }), v("A", { extra: root("md") }))).toBe(true);
  });
});

describe("purity", () => {
  test("neither record is mutated", () => {
    const body = markdownToTree("Hi\n", { mode: "mdx" });
    const file = { ...v("A", { prev: {} }), body };
    const version = { ...v("A", { prev: { label: "L" } }), body: markdownToTree("Hi\n", { mode: "md" }) };
    const before = JSON.stringify([file, version]);
    sameLocalized(layout, docs, file, version);
    expect(JSON.stringify([file, version])).toBe(before);
    expect(body.mode).toBe("mdx");
  });
  test("key order never matters (canonical hash)", () => {
    expect(sameLocalized(layout, docs, { title: "A", description: "d" }, { description: "d", title: "A" })).toBe(true);
  });
});

describe("the layout and the collection drive the rule, not the fixture's names", () => {
  const other = defineCollection("pages", {
    slug: slug(),
    title: text({ localized: true, required: true }),
    backToggle: boolean(),
    back: object({ label: text(), link: text({ translate: false }) }, { localized: true }),
    prev: object({ label: text() }, { localized: true }),
    summary: richText({ localized: true }),
    content: richText({ localized: true, body: true }),
    extra: json(),
  });
  const cfg = defineConfig({ collections: [other], locales: { source: "en", chains: { de: ["en"] } } });
  const lay = defineStarlightLayout({
    collection: "pages", passthrough: "extra",
    paths: [{ path: "back", union: { toggle: "backToggle", value: "back", stringAs: "label" } }],
  }, cfg);
  const tree = (mode: "md" | "mdx") => markdownToTree("Hi\n", { mode });

  test("a union value with another name is ignored when the file lacks it or holds {}", () => {
    expect(sameLocalized(lay, other, v("A"), v("A", { back: { label: "L" } }))).toBe(true);
    expect(sameLocalized(lay, other, v("A", { back: {} }), v("A", { back: { label: "L" } }))).toBe(true);
    expect(sameLocalized(lay, other, v("A", { back: { label: "X" } }), v("A", { back: { label: "L" } }))).toBe(false);
  });
  test("prev is an ordinary field in this layout: a file lacking it is different", () => {
    expect(sameLocalized(lay, other, v("A"), v("A", { prev: { label: "L" } }))).toBe(false);
    expect(sameLocalized(lay, other, v("A", { prev: {} }), v("A", { prev: { label: "L" } }))).toBe(false);
  });
  test("every richText field is reset to md, whatever its name (body and a second field)", () => {
    expect(sameLocalized(lay, other, v("A", { content: tree("mdx") }), v("A", { content: tree("md") }))).toBe(true);
    expect(sameLocalized(lay, other, v("A", { summary: tree("mdx") }), v("A", { summary: tree("md") }))).toBe(true);
    expect(sameLocalized(lay, other, v("A", { summary: tree("mdx") }), v("A", { summary: markdownToTree("Bye\n") }))).toBe(false);
  });
  test("a field named body that is not richText here is not reset", () => {
    const root = (mode: string) => ({ type: "root", version: 1, mode, children: [] });
    expect(sameLocalized(lay, other, v("A", { body: root("mdx") }), v("A", { body: root("md") }))).toBe(false);
  });
});

describe("the digest form of the comparison", () => {
  const withPrev = v("A", { prev: { label: "Zurueck" } });
  const mdTree = markdownToTree("Hi\n", { mode: "md" });
  const mdxTree = markdownToTree("Hi\n", { mode: "mdx" });
  const bare = { type: "root", version: 1, children: [] as unknown[] };
  const loose = (mode: string) => ({ type: "paragraph", mode, children: [] as unknown[] });
  // Every expected value is worked out by hand from the rule of spec 5.4, not derived from the code under test.
  const pairs: Array<[string, Rec, Rec, boolean]> = [
    ["equal", v("A"), v("A"), true],
    ["one field differs", v("A"), v("B"), false],
    ["a union value absent on the file and present on the version", v("A"), withPrev, true],
    ["a union value present on the file and absent on the version", withPrev, v("A"), false],
    ["a union value {} on the file", v("A", { prev: {} }), withPrev, true],
    ["a union value that differs", v("A", { prev: { label: "Anders" } }), withPrev, false],
    ["a richText root mdx on the file, md on the version", v("A", { body: mdxTree }), v("A", { body: mdTree }), true],
    ["a richText root md on the file, mdx on the version", v("A", { body: mdTree }), v("A", { body: mdxTree }), true],
    ["a richText root with no mode on the file, md on the version", v("A", { body: bare }), v("A", { body: { ...bare, mode: "md" } }), true],
    ["a richText root md on the file, no mode on the version", v("A", { body: { ...bare, mode: "md" } }), v("A", { body: bare }), true],
    ["a richText root with no mode on both sides", v("A", { body: bare }), v("A", { body: bare }), true],
    ["a richText value that is not a root keeps its mode (differs)", v("A", { body: loose("mdx") }), v("A", { body: loose("md") }), false],
    ["a richText value that is not a root keeps its mode (equal)", v("A", { body: loose("mdx") }), v("A", { body: loose("mdx") }), true],
    ["both empty", {}, {}, true],
  ];

  test.each(pairs)("sameLocalizedDigest gives the hand-worked answer, and sameLocalized agrees: %s", (_name, file, version, expected) => {
    const digest = localizedDigest(layout, docs, file);
    expect(sameLocalizedDigest(docs, digest, version)).toBe(expected);
    expect(sameLocalized(layout, docs, file, version)).toBe(expected);
  });

  test("the table covers both outcomes", () => {
    expect(new Set(pairs.map((p) => p[3]))).toEqual(new Set([true, false]));
  });

  test("classifyHeadsByDigest gives the hand-worked label, and classifyHeads agrees", () => {
    const cases: Array<[string, Rec, { published: Rec | null; draft: Rec | null }, "published" | "pending" | null]> = [
      ["published matches", v("A"), { published: v("A"), draft: v("B") }, "published"],
      ["draft matches", v("B"), { published: v("A"), draft: v("B") }, "pending"],
      ["neither matches", v("Z"), { published: v("A"), draft: v("B") }, null],
      ["both null", v("A"), { published: null, draft: null }, null],
      ["both match: published wins", v("A"), { published: v("A"), draft: v("A") }, "published"],
      ["published null, draft matches", v("A"), { published: null, draft: v("A") }, "pending"],
      ["published matches through a dropped union value", v("A"), { published: withPrev, draft: null }, "published"],
    ];
    for (const [name, file, heads, expected] of cases) {
      expect(classifyHeadsByDigest(docs, localizedDigest(layout, docs, file), heads), name).toBe(expected);
      expect(classifyHeads(layout, docs, file, heads), name).toBe(expected);
    }
  });

  test("dropNames is sorted and holds exactly the union values the file lacks", () => {
    const both = localizedDigest(layout, docs, v("A"));
    expect(both.dropNames).toEqual(["next", "prev"]);
    expect(both.dropNames).toEqual([...both.dropNames].sort());
    expect(localizedDigest(layout, docs, v("A", { prev: { label: "L" } })).dropNames).toEqual(["next"]);
    expect(localizedDigest(layout, docs, v("A", { next: { label: "L" }, prev: { label: "L" } })).dropNames).toEqual([]);
    expect(localizedDigest(layout, docs, v("A", { prev: {}, next: null })).dropNames).toEqual(["next", "prev"]);
    expect(localizedDigest(layout, docs, v("A", { prev: undefined })).dropNames).toContain("prev");
  });

  test("a drop set none of whose names is an own key of the file, with every root md, hashes the file itself", () => {
    const file = v("A", { body: mdTree });
    const d = localizedDigest(layout, docs, file);
    expect(d.dropNames).toEqual(["next", "prev"]);
    expect(d.compareHash).toBe(hashValue(file));
  });

  test("a drop name that is an own key forces the second hash", () => {
    const file = v("A", { prev: {} });
    const d = localizedDigest(layout, docs, file);
    expect(d.dropNames).toEqual(["next", "prev"]);
    expect(d.compareHash).toBe(hashValue(v("A")));
    expect(d.compareHash).not.toBe(hashValue(file));
  });

  test("a richText root that is not md forces the second hash, whatever the drop set", () => {
    const file = v("A", { next: { label: "N" }, prev: { label: "P" }, body: mdxTree });
    const d = localizedDigest(layout, docs, file);
    expect(d.dropNames).toEqual([]);
    expect(d.compareHash).not.toBe(hashValue(file));
    expect(d.compareHash).toBe(hashValue({ ...file, body: { ...mdxTree, mode: "md" } }));
  });

  test("a richText root with no mode forces the second hash, which adds md", () => {
    const bare = { type: "root", version: 1, children: [] as unknown[] };
    const d = localizedDigest(layout, docs, v("A", { body: bare }));
    expect(d.compareHash).toBe(hashValue(v("A", { body: { ...bare, mode: "md" } })));
    expect(d.compareHash).not.toBe(hashValue(v("A", { body: bare })));
    const fake = "f".repeat(64);
    expect(localizedDigest(layout, docs, v("A", { body: bare }), fake).compareHash).not.toBe(fake);
  });

  test("a richText value that is not a root is left alone and takes the fast path", () => {
    const file = v("A", { body: { type: "paragraph", mode: "mdx", children: [] } });
    expect(localizedDigest(layout, docs, file).compareHash).toBe(hashValue(file));
  });

  test("a knownHash is returned as given on the fast path, so no second hash is computed", () => {
    const fake = "f".repeat(64);
    expect(localizedDigest(layout, docs, v("A"), fake).compareHash).toBe(fake);
    expect(localizedDigest(layout, docs, v("A", { body: mdTree }), fake).compareHash).toBe(fake);
  });

  test("a knownHash is ignored when the file needs preparing", () => {
    const fake = "f".repeat(64);
    expect(localizedDigest(layout, docs, v("A", { prev: {} }), fake).compareHash).toBe(hashValue(v("A")));
    expect(localizedDigest(layout, docs, v("A", { body: mdxTree }), fake).compareHash)
      .toBe(hashValue(v("A", { body: { ...mdxTree, mode: "md" } })));
  });

  test("a digest read from a stored entry compares like a fresh one", () => {
    const fresh = localizedDigest(layout, docs, v("A"));
    const stored: { compareHash: string; dropNames: string[] } = JSON.parse(JSON.stringify(fresh));
    expect(sameLocalizedDigest(docs, stored, withPrev)).toBe(true);
    expect(sameLocalizedDigest(docs, stored, v("B"))).toBe(false);
  });

  test("localizedDigest does not mutate the file", () => {
    const file = { ...v("A", { prev: {} }), body: mdxTree };
    const before = JSON.stringify(file);
    localizedDigest(layout, docs, file);
    expect(JSON.stringify(file)).toBe(before);
  });
});
