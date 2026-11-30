# Starlight import parse cache: design

Status: approved in direction by the owner on 2026-11-30 ("I approve" to the agreed first step; then "go straight to a
plan", which opted out of further questions). The calls below that the owner did not make are marked **my call**.
Evidence: `.clavity/seams/unchanged-import-speed-first.md` and `-first-r2.md` (the agy consult), agy's analysis in
`.clavity/scratch/unchanged-import-speed/notes.md` and `notes-r2.md` (git-ignored), and the driver's measurements below.

## 1. Intent and why

The slow part of a Starlight re-import is parsing, not the database. Measured by the driver on `8bd6c3e`, plain node,
no database: `markdownToTree` over 12,000 documents cycled from `packages/markdown/test/corpus/*.md` (21 files, 5,497
bytes average) takes 193 to 208 s (two rounds), against 3.7 to 4.6 s for the 64-byte stub files the perf harness uses.
So the earlier "about 10 s" for an unchanged re-import of 12,000 files was a stub figure, and a real re-import is minutes.
The owner's loop is a person running `mogging import` on a local checkout after editing a few files
(`docs/superpowers/specs/2026-11-13-starlight-integration-design.md:26,74-76`; a CI bot is a v0.2 non-goal).

Goal: an import whose files are unchanged since the last run skips reading, parsing and canonicalizing them, with the
database checked as it is today on every run. The first import is not helped (the cache is a no-op on a cold run) and is
not made slower by more than a few percent.

## 2. Goals, non-goals, anti-goals

Goals
- G1 an unchanged re-import of the realistic 2,000-page x 6-locale tree at least 10x faster than the Step 0 baseline;
- G2 a 1%-changed re-import at least 8x faster, and within 5 s of the unchanged one;
- G3 a first import at most 5% slower, a 1-file run at most 10 ms slower, peak RSS on a warm unchanged run at least
  250 MB lower than the baseline;
- G4 the report, the stored data and the licence behaviour are byte-identical with the cache on, off, cold and warm.

Non-goals (tracked in `TODO.md`): worker threads for cold parsing; the same cache in `exportStarlight`; the generic
`importFolder` (not Starlight); a migration `0002` that stores field hashes in the database; a cache shared between
machines or committed to git; CI use (v0.2).

Anti-goals (a failure even if the numbers are met): a file reported `unchanged` when it changed, or the reverse; a stale
cache entry that survives a change of layout, collection, parser or normalizer; a write through a symbolic link; a cache
write on a dry run; a cache that makes a read-only checkout fail; a second source of truth for what is stored.

## 3. Constraints

- Storage contracts are fixed (AGENTS.md): values normalize at write time and are hashed as SHA-256 over RFC 8785
  canonical JSON (`packages/core/src/values/hash.ts:16`). The cache stores hashes the existing code computes, it never
  invents a new hash of stored data.
- Migration `0001` is frozen; this work adds no migration.
- `packages/markdown/test/api.test.ts` pins the runtime export surface; adding types is allowed, adding runtime exports
  needs a deliberate edit of that test.
- Test and tooling facts: every test needs `DATABASE_URL` (the private Postgres on port 54329 must be running, see
  `AGENTS.md`); the perf arms are gated by `MOGGING_PERF` and are measured by the controller at the top level only.

## 4. What exists today (verified at `3d063ce`/`c916983`, main)

The per-file work is a pure function of the file's bytes plus context: `readStarlightFile(text)`
(`frontMatter.ts:136`), `splitPage(layout, col, file, mode)` (`frontMatter.ts:235`), then
`canonical(layout, col, filePath, shared, localized, toPath)` (`importStarlight.ts:133`). It runs for every source file
in `planSource` (`importStarlight.ts:211-230`) and every locale file in `planLocales` (`:509-540`). The planner then:
- hashes the file side and the stored side per scope in `decide` (`:161-169`);
- compares locale files with `classifyHeads`/`sameLocalized` (`classify.ts:48-74`), which hashes
  `prepared(col, rec, drop)` on both sides, `drop` being the layout's union values the file lacks;
- reads `localized` of the file for `followsReport` (union presence only, `:454`), `missingFor` (hand-work and
  pending-publish branches only, `:608-636`) and for the write (`items.push({ data: c.localized })`, `:638`), and mutates
  it for the union carry-over (`:619`);
- reads `shared` of the file for `followsReport` and `draftOf` (`:428-434`).
Everything the planner needs from `localized` on an unchanged file is therefore a hash, a count of keys, and which union
values are present. The cache stores exactly those; `localized` itself is rebuilt on demand from the file's own bytes.

## 5. Approaches considered

- A. cache hashes and small metadata, build `localized` lazily from the bytes already read (this design): about 4 MB on
  disk, the fastest, parity by construction because any read of `localized` other than the hash rebuilds it.
- B. cache each file's full processed result: simpler planner, about 170 MB per project and both sides still re-hashed
  (about 6x). Rejected: disk and still slow.
- C. worker threads: about 3x on cold work, none of it kept between runs, 0.6 to 1.3 s of start-up on a 1-file run,
  resource limits on small hosts. Deferred (`TODO.md`), composes under the cache for misses.
Owner was offered A or B and chose to go straight to a plan; A is my pick and agy's.

## 6. The design

### 6.1 Storage (my call)
`<project root>/.mogging/cache/import.json`, with `<project root>/.mogging/cache/.gitignore` holding `*` so the cache is
never committed and no user step is needed (`init` never edits `.gitignore`, `init.ts:18`). It sits under the existing
`.mogging/` folder (`manifest.ts:19`). It is written with `writeFileAtomic` (`fsSafe.ts:76`: symlink-refusing, fsync,
rename) and read through `assertNoSymlink` (`fsSafe.ts:54`). `exportStarlight` sweeps only `*.<hex>.mogging-tmp`
leftovers (`exportStarlight.ts:96-108`) and never removes it.

### 6.2 File format
`{ "format": 1, "context": "<hex>", "entries": { "<project-relative path>": Entry } }` where `Entry` is
`{ sha256, to, ext, file: CachedFile }` and
`CachedFile = { shared, title, draft, warnings, localizedHash, localizedKeys, compareHash, dropNames, unionPresent }`:
- `shared`: the canonical shared values (small; the body is localized in the preset collection, see 6.7 for when it is not);
- `title`, `draft`: what `planSource` reads from `english.data` (`importStarlight.ts:221-222`);
- `warnings`: the `splitPage` warnings in order;
- `localizedHash`: `hashValue(canonical localized)`, used by `decide` for the source locale;
- `localizedKeys`: `Object.keys(localized).length`, used by the emptiness checks (`:164`, `:323`, `:612`);
- `compareHash`, `dropNames`: `hashValue(prepared(col, localized, drop))` and the `drop` set, used by `sameLocalized`;
- `unionPresent`: the union `value` names for which `present(localized[name])` holds, used by `followsReport`.
An entry is valid when its `sha256` equals the SHA-256 of the file's bytes read this run, and its `to` and `ext` equal this
run's (`to` is the path the file is un-rebased to: its own path for a source file, the English page's path for a locale
file; `ext` selects `md` or `mdx` mode). `context` is a SHA-256 over `{ format, fingerprint, layout, collection,
sourceLocale }` (see 6.3); a different `context` discards the whole file as a cold run. A file with `format` other than 1,
unparseable JSON, a wrong shape, larger than `MAX_CACHE_BYTES` (64 MB, checked with `fs.statSync` before reading), or
reached through a symbolic link is a cold run with a one-line note, never an error. A cache that would serialize to more
than `MAX_CACHE_BYTES` is not written (a note).

### 6.3 What invalidates it (my call)
The key is the file's raw bytes (never mtime), the path, `to`, `ext`, and the `context`. `context` carries:
- `CACHE_FORMAT` (a constant, bumped by hand);
- a behaviour fingerprint: `hashValue` of the pipeline's output over a fixed probe (a Markdown body with GFM, a directive,
  an image and a link; an MDX body; a front-matter block), so a dependency upgrade that changes the tree, the YAML
  reading, `normalizeValue` or `hashValue` changes the context without a version bump;
- `hashValue(layout)` and `hashValue(collection)` (both are frozen plain data) and the source locale;
- `process.versions.icu` and `process.versions.unicode`, because `String.prototype.normalize` (NFC, `frontMatter.ts:138`) follows the ICU Unicode tables and a probe cannot cover every code point.
The fingerprint cannot see a change in the pipeline's own code (`splitPage`, `canonical`, `rebase`), so a committed golden
parse-contract test (`packages/markdown/test/starlight/golden/parse-contract.json`) holds the loaded values of the
corpus; a change that alters them fails it with a message telling the developer to bump `CACHE_FORMAT` and regenerate.

### 6.4 Correctness rule
The database is read and compared exactly as today on every run: `decide` and `classifyHeads` still hash the stored side
and compare it with the file side. The cache only supplies the file side's hash without parsing. A cached value can be
wrong only if the pure function's inputs are not all in the key; 6.3 lists the inputs, and `cacheVerify` (6.6) proves it:
on every hit it also runs the full pipeline and compares every field, and a difference is a file error naming the file.

### 6.5 Lazy `localized` (the core change)
`loadFile` returns a `LoadedFile` with the cached fields plus `localized`, a getter. On a miss `localized` is the computed
object. On a hit it parses the retained text on first access, memoized, so the mutation at `:619` and the read at `:638`
see one object, exactly as today. Hits retain each file's text until the plan is done (about 66 MB for 12,000 files). The
planner changes from "compute from `localized`" to "use the cached hash and read `localized` only where it needs content":
`decide` takes the precomputed hash, `classifyHeads` gets a hash variant, `followsReport` reads `unionPresent`, and
`missingFor`, the union carry-over and the write read `localized` (so a hit that must write still produces its data).
Errors (`ValidationError` from `readStarlightFile`, `splitPage`, or `canonical`) are never cached and are raised as today. The
lazy rebuild runs the same deterministic function on the same bytes and context that succeeded when the entry was made, so it
cannot throw unless the pipeline changed without `CACHE_FORMAT` being bumped; if it does, the error is rethrown with the
file's path in its message and the import stops loudly (the remedy is `--no-cache`, and the golden parse-contract test is the
guard). It is not turned into a per-file `error` outcome, because it would then look like a bad file.

### 6.6 Options and surfaces
- SDK: `StarlightImportOptions.cache?: boolean` (default `false`, so existing callers and tests behave as today) and
  `cacheVerify?: boolean` (default `false`; tests and diagnostics). The cache location is fixed under `input.dir`.
- CLI: on by default for a Starlight project, `--no-cache` turns it off (my call: the database check makes it safe, and a
  default-off cache would not serve the daily loop). `--no-cache` on a generic project is a usage error like the other
  Starlight-only flags (`STARLIGHT_FLAGS`, `commands/import.ts:16`).
- Report: `StarlightImportDetails.cache` is always present: `{ enabled, hits, misses, note }` (`note` is `null` or one line:
  a discarded cache, a refused symbolic link, a read-only folder). The CLI prints `cache: <hits> of <n> files reused` only
  when `enabled` and `hits > 0`, and the note when there is one. It is not in `warnings`, so the raw `report.warnings`
  order stays pinned (`importConcurrent.test.ts`).
- Writes: after `planLocales` returns, unless `dryRun`, the cache file is rewritten with this run's entries only (a file
  deleted from the project drops out); a failure to write is a note, never an error. Nothing is written when `enabled` is
  false. Two imports at once leave one whole file (atomic rename; last writer wins).

### 6.7 Edge cases covered
A file changed during the run (the bytes read are the bytes hashed and the bytes retained: one `readFileSync`, one
Buffer); non-UTF-8 bytes (the SHA is over the Buffer, the text decode is as today); `.mdx` (mode in the key through
`ext`); an entry whose `shared` is large or whose body is not localized (stored as is; no special case); a project with
one file; a file that errors (not cached); a renamed English page (`to` changes for its locale files, so they miss); a
restored or pruned run (`--restore` and prune read the same loaded data); a symlinked `.mogging/cache` (refused, cold run);
a read-only checkout (write fails, noted); a corrupt cache (cold, noted); an expired licence (no cache read touches the
guard, `writeRun` is unchanged).

### 6.8 Trust model (my call)
The cache is trusted like the project's own files: it sits in the project root, is not shared, and a person who can plant
a cache file can already change the files themselves. A forged or stale entry can only make a file look `unchanged` or
cause a write; data that is written always comes from the file's real bytes (the lazy rebuild), never from the cache.
`--no-cache` bypasses it, and deleting `.mogging/cache` is always safe.

## 7. Success measures (measured by the controller, top level, idle, two runs each, range quoted)
On the realistic perf arm (section 8) against the Step 0 baseline taken on the same machine in the same session:
unchanged re-import (warm cache) at least 10x; 1%-changed (120 files) at least 8x; first import at most +5%; 1-file run at
most +10 ms; peak RSS (warm unchanged) at least 250 MB lower. If the database-side floor (reading and hashing the stored
heads) makes the 10x bar unreachable, the plan stops at the Step 0 measurement and the owner decides.

## 8. Step 0: the realistic perf arm
A second gated arm in `packages/markdown/test/starlight/perf.test.ts` builds 2,000 pages x 6 locales from the 20 doc pages
of `test/corpus` (not `README.md`), each file given its own front matter (`title`, `description`) and a unique first
heading so every file is distinct, then times: first import (concurrency 8), unchanged re-import, a 1%-changed re-import
(120 files get one appended line), a 1-file re-import; it prints wall time, query count and peak RSS per run. Its first
use is the baseline, before any cache code exists.

## 9. Left to the builder
Names of private helpers; the exact probe text of the fingerprint (it must cover the constructs listed in 6.3); how
`loadFile` is split between a pure function and the cache wrapper; the wording of the CLI line and of the notes.

## 10. Self-audit of this document
Requirements to sections: G1 to G3 -> 7; G4 -> 6.4 and the parity tests of the plan; storage -> 6.1, 6.2; invalidation
-> 6.3; surfaces -> 6.6; the lazy planner -> 6.5; edge cases -> 6.7; the baseline -> 8. Open, with where each resolves:
the real size of the database-side floor (Step 0 measurement, decides whether 10x is reachable); whether `.mdx` pages
change the speed-up (plan task for an `.mdx` fixture); the CLI wording (plan task 6).
