import fs from "node:fs";
import path from "node:path";

/** The doc pages of `test/corpus` (`NN-*.md`, in name order); `README.md` holds the corpus provenance and is excluded. */
function corpusPages(): string[] {
  const dir = path.join(import.meta.dirname, "..", "corpus");
  return fs.readdirSync(dir)
    .filter((n) => /^\d\d-.*\.md$/.test(n))
    .sort()
    .map((n) => fs.readFileSync(path.join(dir, n), "utf8"));
}

/**
 * Builds a realistic-size Starlight docs tree: for each page index `i`, one file per locale made from the corpus page
 * `i % 20`, so file sizes are those of real documentation (about 5.5 KB on average) rather than stubs.
 *
 * Every file has its own front matter (`title` and `description` naming the page and the locale) and the first body
 * line `# Page ${i} (${locale})` before the corpus body, so no two files share bytes. The source file of page `i` is
 * `${docsDir}/p${i}.md` (labelled with the locale `en`); each entry of `locales` adds `${docsDir}/${folder}/p${i}.md`.
 *
 * @param opts.pages - How many pages to generate.
 * @param opts.locales - Target locale -> its folder name under `docsDir` (empty for a source-only tree).
 * @param opts.docsDir - The docs folder, POSIX and relative to the project root, e.g. `src/content/docs`.
 * @returns POSIX relative path -> file content.
 */
export function realisticFiles(opts: { pages: number; locales: Record<string, string>; docsDir: string }): Record<string, string> {
  const corpus = corpusPages();
  const files: Record<string, string> = {};
  const file = (rel: string, i: number, locale: string): void => {
    files[rel] =
      `---\ntitle: Page ${i} (${locale})\ndescription: About page ${i} in ${locale}\n---\n# Page ${i} (${locale})\n\n${corpus[i % corpus.length]}`;
  };
  for (let i = 0; i < opts.pages; i++) {
    file(`${opts.docsDir}/p${i}.md`, i, "en");
    for (const [locale, folder] of Object.entries(opts.locales)) file(`${opts.docsDir}/${folder}/p${i}.md`, i, locale);
  }
  return files;
}

/**
 * The same map with `\n\nEdited.\n` appended to each listed path (a copy; `files` is not changed).
 *
 * @param files - POSIX relative path -> content, as `realisticFiles` returns.
 * @param paths - The paths to edit; each must be a key of `files`.
 * @returns A new map equal to `files` except at `paths`.
 * @throws {Error} when a listed path is not a key of `files`.
 */
export function editedFiles(files: Record<string, string>, paths: string[]): Record<string, string> {
  const out = { ...files };
  for (const p of paths) {
    if (!(p in out)) throw new Error(`editedFiles: no such file ${p}`);
    out[p] += "\n\nEdited.\n";
  }
  return out;
}
