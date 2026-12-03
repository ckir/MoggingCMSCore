import { expect, test } from "vitest";
import { editedFiles, realisticFiles } from "./realisticFixture.js";

const D = "src/content/docs";
const locales = { de: "de", "zh-CN": "zh-cn" };

test("realisticFiles returns pages x (1 + locales) files", () => {
  const files = realisticFiles({ pages: 3, locales, docsDir: D });
  expect(Object.keys(files)).toHaveLength(3 * (1 + 2));
  expect(Object.keys(files).sort()).toEqual([
    `${D}/de/p0.md`, `${D}/de/p1.md`, `${D}/de/p2.md`, `${D}/p0.md`, `${D}/p1.md`, `${D}/p2.md`,
    `${D}/zh-cn/p0.md`, `${D}/zh-cn/p1.md`, `${D}/zh-cn/p2.md`,
  ]);
});

test("every file has distinct bytes and starts with front matter holding a unique title", () => {
  const files = realisticFiles({ pages: 3, locales, docsDir: D });
  const values = Object.values(files);
  expect(new Set(values).size).toBe(values.length);
  for (const v of values) expect(v.startsWith("---\ntitle:")).toBe(true);
  const titles = values.map((v) => /^---\ntitle: (.*)\n/.exec(v)![1]);
  expect(new Set(titles).size).toBe(titles.length);
  const descriptions = values.map((v) => /\ndescription: (.*)\n/.exec(v)![1]);
  expect(new Set(descriptions).size).toBe(descriptions.length);
});

test("the first body line is the unique heading, before the corpus body", () => {
  const files = realisticFiles({ pages: 2, locales, docsDir: D });
  expect(files[`${D}/p1.md`]).toMatch(/^---\ntitle: .*\ndescription: .*\n---\n# Page 1 \(en\)\n/);
  expect(files[`${D}/de/p1.md`]).toMatch(/\n---\n# Page 1 \(de\)\n/);
  expect(files[`${D}/zh-cn/p0.md`]).toMatch(/\n---\n# Page 0 \(zh-CN\)\n/);
});

test("the corpus README is not used", () => {
  const files = realisticFiles({ pages: 25, locales: {}, docsDir: D });
  for (const v of Object.values(files)) expect(v).not.toContain("Corpus provenance");
});

test("the corpus pages are cycled and the files are realistic in size", () => {
  const files = realisticFiles({ pages: 6, locales, docsDir: D });
  const values = Object.values(files);
  const average = values.reduce((n, v) => n + Buffer.byteLength(v, "utf8"), 0) / values.length;
  expect(average).toBeGreaterThan(4000);
  // 21 pages: page 20 cycles back to the first corpus page, so its body equals page 0's after the unique head
  const cycled = realisticFiles({ pages: 21, locales: {}, docsDir: D });
  const body = (s: string): string => s.slice(s.indexOf("\n---\n# Page ") + 5).replace(/^# Page \d+ \(en\)\n/, "");
  expect(body(cycled[`${D}/p20.md`])).toBe(body(cycled[`${D}/p0.md`]));
  expect(body(cycled[`${D}/p1.md`])).not.toBe(body(cycled[`${D}/p0.md`]));
});

test("editedFiles changes exactly the listed paths, each by the appended text", () => {
  const files = realisticFiles({ pages: 3, locales, docsDir: D });
  const paths = [`${D}/p1.md`, `${D}/de/p2.md`];
  const edited = editedFiles(files, paths);
  expect(Object.keys(edited).sort()).toEqual(Object.keys(files).sort());
  for (const [p, v] of Object.entries(edited)) {
    expect(v).toBe(paths.includes(p) ? `${files[p]}\n\nEdited.\n` : files[p]);
  }
  expect(files[`${D}/p1.md`].endsWith("Edited.\n")).toBe(false);
});
