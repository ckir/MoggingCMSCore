# Starlight import parse cache Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** an unchanged Starlight re-import skips reading, parsing and canonicalizing the files whose bytes did not change, with stored data, the report and the licence behaviour byte-identical.

**Architecture:** a per-file result cache (`.mogging/cache/import.json`, hashes and small metadata only) keyed by the file's raw bytes plus a context digest; the planner uses the cached hashes and builds a file's `localized` values lazily from its own bytes only where it needs content. The database is read and compared as today on every run.

**Tech Stack:** TypeScript (ESM, NodeNext), postgres.js, vitest, the existing `@mogging/markdown` Starlight modules.

**Spec:** `docs/superpowers/specs/2026-11-30-import-parse-cache-design.md` (read it first; section numbers below refer to it).

## Global Constraints

- Storage contracts are fixed: values normalize at write time, are hashed with `hashValue` (RFC 8785 + SHA-256, `packages/core/src/values/hash.ts:16`). No new hash of stored data. Migration `0001` is frozen; this plan adds no migration.
- Relative imports use the `.js` extension; type-only imports use `import type`; JSDoc on every exported function and type (AGENTS.md "Conventions").
- `packages/markdown/test/api.test.ts` pins the runtime export surface: do not add runtime exports to `packages/markdown/src/index.ts` (types are fine).
- Every database test needs `DATABASE_URL=postgres://mogging:mogging@127.0.0.1:54329/mogging_test` and the private Postgres running (`pg_ctl -D ~/.local/share/mogging-pg -o '-p 54329 -k /tmp -c listen_addresses=127.0.0.1' -l ~/.local/share/mogging-pg/log -w start`). Never insert `--` after `test`.
- Gates as the repo has them: `pnpm typecheck`, `pnpm test`, `pnpm check:publish`, `pnpm smoke:pack` (network). No linter exists.
- Timing is measured only by the controller at the top level, backgrounded, no other tool call while it runs, two runs, range quoted, background load stated as uncontrolled. An implementer subagent never reports a timing as a result: it reports `UNVERIFIED` plus the command.
- A cache hit must not change any SQL statement the import issues: the golden `golden/import-end-state.json`, `golden/statement-sequences.json` and `statementCounts.test.ts` stay unchanged and must pass with the cache on.

## Review Focus

The inputs and conditions the spec implies that no single task's happy path exercises, most likely first; each has its test in the named task.
1. The database changed underneath a warm cache (an `approve`, `unpublish`, soft delete, or a hand edit saved as a draft): the report and end state equal a cache-off run (Task 5, Task 6).
2. A locale file edited while English is not, and English edited while the locale file is not (the locale file's `to`/follows report changes): only the changed file misses, the follows-English report is identical (Task 6).
3. The layout or the collection changes between runs (a new union entry, a renamed field): the whole cache is discarded, results identical to cache off (Task 2, Task 5).
4. The cache file is corrupt, truncated, from another format, a symbolic link, or in a read-only folder: a cold run with a note, never an error, never a write through a link (Task 2, Task 5).
5. A file that errors (bad front matter) is never cached and keeps erroring with the same message on the next warm run (Task 4, Task 5).
6. `--dry-run` never creates or changes the cache file (Task 5).

---

### Task 1: The realistic perf fixture and arm (Step 0)

**Files:**
- Create: `packages/markdown/test/starlight/realisticFixture.ts`, `packages/markdown/test/starlight/realisticFixture.test.ts`
- Modify: `packages/markdown/test/starlight/perf.test.ts` (add one gated arm after the existing two; keep them unchanged)

**Interfaces:**
- Produces: `realisticFiles(opts: { pages: number; locales: Record<string, string>; docsDir: string }): Record<string, string>`: for each page index `i` and each of the 20 corpus pages `test/corpus/NN-*.md` (cycled, `README.md` excluded) a file `${docsDir}/p${i}.md` and `${docsDir}/${folder}/p${i}.md` per locale folder, each with front matter `title` and `description` unique to the file and a first line `# Page ${i} (${locale})` before the corpus body, so every file's bytes are distinct. `editedFiles(files: Record<string,string>, paths: string[]): Record<string,string>`: the same map with `\n\nEdited.\n` appended to each listed path.
- Consumes: `perfLayout`, `perfConfig` and the `D` constant already in `perf.test.ts` (read it first).

- [ ] **Step 1: Write the failing tests** in `realisticFixture.test.ts` (not gated, 3 pages): `realisticFiles` returns `pages * (1 + locales)` files; every value is distinct; every value starts with `---\ntitle:`; no key or value is derived from `README.md` (assert its distinctive first heading is absent); the average size of 6 pages is above 4,000 bytes; `editedFiles` changes exactly the listed paths and each by the appended text.
- [ ] **Step 2: Run** `pnpm --filter @mogging/markdown test realisticFixture` and see it fail (module not found).
- [ ] **Step 3: Implement `realisticFixture.ts`** to the interface above (read the corpus with `fs.readFileSync` relative to `import.meta.dirname`).
- [ ] **Step 4: Run it and see it pass.**
- [ ] **Step 5: Add the gated arm** `perf: realistic 2000 pages x 6 locales` in `perf.test.ts`, skipped unless `MOGGING_PERF`, on `withPooledTestDb(8, ...)`: it writes the tree once, then runs and logs one line each, `PERF real <label>: wall <s> s, queries <n>, maxRSS <MB> MB, <files> files, <errors> errors`: `first import` (concurrency 8), `unchanged` (two runs), `1% changed` (120 paths via `editedFiles`, picked every 100th file by sorted path, written to disk first), `1 file` (one path). It asserts zero errors, the outcome counts (`unchanged` for the untouched files, `updated` for the edited), and uses `process.resourceUsage().maxRSS` (kilobytes). Count queries with `sql.options.debug` as the existing concurrent arm does. The arm takes an `extra: Partial<StarlightImportOptions>` constant at the top (`{}` now; Task 9 switches it to `{ cache: true }` through an env var `MOGGING_PERF_CACHE`).
- [ ] **Step 6: `pnpm typecheck`, the non-gated test passes, commit** `test(markdown): add the realistic-size perf fixture and arm`.

### Task 2: The cache file module

**Files:**
- Create: `packages/markdown/src/starlight/parseCache.ts`, `packages/markdown/test/starlight/parseCache.test.ts`

**Interfaces:**
- Produces (all exported with JSDoc): `CACHE_FORMAT = 1`; `CACHE_PATH = ".mogging/cache/import.json"`; `type CachedFile = { shared: Rec; title: string | null; draft: boolean; warnings: string[]; localizedHash: string; localizedKeys: number; compareHash: string; dropNames: string[]; unionPresent: string[] }`; `type CacheEntry = { sha256: string; to: string; ext: ".md" | ".mdx"; file: CachedFile }`; `behaviourFingerprint(): string` (memoized per process); `cacheContext(layout: StarlightLayout, col: Collection, sourceLocale: string): string` (spec 6.3, including `process.versions.icu` and `process.versions.unicode`); `MAX_CACHE_BYTES = 64 * 1024 * 1024`; `readCache(root: string, context: string): { entries: Map<string, CacheEntry>; note: string | null }`; `writeCache(root: string, context: string, entries: Map<string, CacheEntry>): string | null` (returns a note on failure, never throws); `sha256Of(buf: Buffer): string`.
- Consumes: `assertNoSymlink`, `writeFileAtomic` (`fsSafe.ts:54,76`), `hashValue`, `readStarlightFile`, `splitPage`, `canonical` (to build the fingerprint probe), `markdownToTree`.
- File shape: spec 6.2. `writeCache` also writes `.mogging/cache/.gitignore` containing `*\n` (through `writeFileAtomic`, only when absent). Entries serialize in sorted path order so the file is deterministic.

- [ ] **Step 1: Write the failing tests** (`parseCache.test.ts`, filesystem only, temporary directories, no database): a round trip returns equal entries; the written file is byte-identical when written twice from the same entries; `.mogging/cache/.gitignore` exists with `*`; a different `context` returns an empty map and a note naming the discard; `format: 2`, invalid JSON, a missing `entries`, and an entry with a non-hex `sha256` each return an empty map and a one-line note; a symbolic link at `.mogging/cache` (and at `import.json`) makes `readCache` return empty with a note and `writeCache` return a note and write nothing outside the root (check the link target is untouched); a read-only `.mogging` makes `writeCache` return a note and not throw (skip this test when running as root: `process.getuid?.() === 0`); a cache file larger than `MAX_CACHE_BYTES` (create a sparse file with `fs.truncateSync`) is not read (empty map and a note), and `writeCache` of entries that would exceed it (inject a smaller limit through an optional last parameter `maxBytes = MAX_CACHE_BYTES`) writes nothing and returns a note; `cacheContext` differs when `process.versions.icu` differs (stub it with `Object.defineProperty` and restore); `cacheContext` differs when the layout differs (add one entry via `defineStarlightLayout`), when the collection differs, and when the source locale differs, and is equal for an equal layout built twice; `behaviourFingerprint()` is a 64-char hex string and equal on two calls.
- [ ] **Step 2: Run, see them fail** (`pnpm --filter @mogging/markdown test parseCache`).
- [ ] **Step 3: Implement `parseCache.ts`.** The fingerprint is `hashValue` over the pipeline output of a fixed constant: a Markdown page (front matter with `title` and a nested key, a GFM table, a task list, a block directive, an image, a link, inline code) and an MDX page (an import line, a JSX element, an expression), each through `readStarlightFile`, `splitPage` and `canonical` with a small built-in layout and collection defined inside the module. It must not read the user's layout.
- [ ] **Step 4: Run, see them pass; `pnpm typecheck`; commit** `feat(markdown): add the Starlight import cache file module`.

### Task 3: One implementation of the locale comparison, with a digest form

**Files:**
- Modify: `packages/markdown/src/starlight/classify.ts` (`sameLocalized` at `:48`, `classifyHeads` at `:67`)
- Test: `packages/markdown/test/starlight/classify.test.ts` (exists: read it; add to it)

**Interfaces:**
- Produces: `type LocalizedDigest = { compareHash: string; dropNames: string[] }`; `localizedDigest(layout, col, file: Rec): LocalizedDigest` (computes `drop` as `sameLocalized` does today, and `hashValue(prepared(col, file, drop))`); `sameLocalizedDigest(col, digest: LocalizedDigest, version: Rec): boolean` (hashes `prepared(col, version, new Set(digest.dropNames))` and compares); `classifyHeadsByDigest(col, digest, heads): "published" | "pending" | null`. `sameLocalized` and `classifyHeads` keep their signatures and are re-expressed through these, so there is one rule.

- [ ] **Step 1: Write the failing tests** in `classify.test.ts`: for a table of file/version pairs (equal; differ by one field; a union value absent on the file and present on the version; a union value `{}` on the file; a richText root with `mode: "mdx"` on one side and `md` on the other; both empty) `sameLocalizedDigest(col, localizedDigest(layout, col, file), version)` equals `sameLocalized(layout, col, file, version)`; `classifyHeadsByDigest` equals `classifyHeads` for published-match, draft-match, neither and both-null heads; `localizedDigest(...).dropNames` is sorted and contains exactly the union values the file lacks.
- [ ] **Step 2: Run, see them fail. Step 3: Implement. Step 4: Run all `classify` tests and the existing `importLocale` tests; they pass unchanged. Step 5: commit** `refactor(markdown): express the locale comparison through a digest`.

### Task 4: `loadFile`, the memoizing file loader

**Files:**
- Create: `packages/markdown/src/starlight/loadFile.ts`, `packages/markdown/test/starlight/loadFile.test.ts`, `packages/markdown/test/starlight/golden/parse-contract.json`
- Modify: `packages/markdown/src/starlight/importStarlight.ts` only to `export` `canonical` already exported at `:133` (no change needed) and to move nothing else.

**Interfaces:**
- Produces: `type LoadedFile = CachedFile & { readonly localized: Rec; readonly hit: boolean }` (`localized` is a lazy memoized getter); `loadFile(args: { layout: StarlightLayout; col: Collection; path: string; to: string; ext: ".md" | ".mdx"; buf: Buffer; entry: CacheEntry | undefined; verify: boolean }, deps?: { compute: typeof computeFile }): { loaded: LoadedFile; entry: CacheEntry }`; `computeFile(layout, col, path, to, ext, text): { shared: Rec; localized: Rec; title: string | null; draft: boolean; warnings: string[] }` which is exactly `readStarlightFile` -> `splitPage` -> `canonical` as `importStarlight.ts:214-224` and `:530-534` do today, throwing `ValidationError` for `canon.errors.length > 0` with `canon.errors[0]`.
- Behaviour: a hit is `entry !== undefined && entry.sha256 === sha256Of(buf) && entry.to === to && entry.ext === ext`; a hit builds `LoadedFile` from `entry.file` without calling `compute` and retains `buf.toString("utf8")`; its `localized` getter calls `compute` once on first access and memoizes. A miss calls `compute`, builds the `CachedFile` with `localizedHash = hashValue(localized)`, `localizedKeys`, `localizedDigest` (Task 3), `unionPresent` (the layout's union `value` names `n` where `present(localized[n])`, the same predicate `importStarlight.ts:416` uses; move `present` into a shared module if needed) and stores `structuredClone(shared)` in the entry so later mutation of the plan's `shared` cannot reach the cache. With `verify` a hit also calls `compute` and throws an `Error` naming `path` and the first field that differs. If the lazy `localized` getter's `compute` throws, the error is rethrown with `path` in its message (spec 6.5). Errors from `compute` propagate and no entry is returned.

- [ ] **Step 1: Write the failing tests** (`loadFile.test.ts`, no database): over each of the 20 corpus pages (give each the same small front matter) and one `.mdx` fixture with an import and a JSX tag: a miss then a hit with the entry from the miss returns equal derived fields (`shared`, `title`, `draft`, `warnings`, `localizedHash`, `localizedKeys`, `compareHash`, `dropNames`, `unionPresent`), and the hit's lazy `localized` deep-equals the miss's; the hit does not call `compute` until `localized` is read (inject a counting `compute`), and calls it exactly once across two reads, returning the same object; a changed `buf` (one byte), a different `to`, or a different `ext` is a miss; front matter with a `slug` key throws `ValidationError` and returns no entry; a body that makes `canonical` return errors throws; `verify: true` throws on an entry whose `localizedHash` was altered and passes on an untouched one; mutating the returned `shared` after a miss does not change the entry.
- [ ] **Step 1b: Write the mutant checks as a procedure** (not a test file): after the implementation passes, temporarily break each derived field in `loadFile`'s summary one at a time (`dropNames` always `[]`, `unionPresent` always `[]`, `localizedKeys` always `1`, `compareHash` of an empty record, `localizedHash` of an empty record) and confirm a test of Task 4 or of Task 6 goes red for each; restore with `git checkout --`. Record the result in the ledger.
- [ ] **Step 2: Write the golden contract test** in the same file: for the 20 corpus pages through `loadFile` as source files with a fixed layout, the map `path -> { localizedHash, compareHash }` equals `golden/parse-contract.json`; the failure message must say: "the pipeline output changed: bump CACHE_FORMAT in parseCache.ts, then regenerate with `UPDATE_GOLDEN=1`". With `UPDATE_GOLDEN=1` the test rewrites the file. Generate it once from the code as it stands.
- [ ] **Step 3: Run, see them fail. Step 4: Implement. Step 5: Run, pass; `pnpm typecheck`; commit** `feat(markdown): add the memoizing Starlight file loader`.

### Task 5: Options, report details, the source phase and cache writing

**Files:**
- Modify: `packages/markdown/src/import.ts` (`StarlightImportOptions` at `:20-41`, `StarlightImportDetails` at `:72-84`), `packages/markdown/src/starlight/importStarlight.ts` (`Plan` at `:61`, `decide` at `:161`, `planSource` at `:175-336`, `importStarlight` at `:756`), `packages/markdown/src/index.ts` (export the new details type only)
- Test: `packages/markdown/test/starlight/importCache.test.ts` (new), `packages/markdown/test/starlight/endState.test.ts` (add the cache arms)

**Interfaces:**
- Produces: `StarlightImportOptions.cache?: boolean` and `cacheVerify?: boolean` (JSDoc: default false; the cache lives at `.mogging/cache/import.json` under `input.dir`; a hit never changes a result; spec 6.6); `type CacheDetails = { enabled: boolean; hits: number; misses: number; note: string | null }` and `StarlightImportDetails.cache: CacheDetails` (always present, like `concurrency`); `Plan.cache: { enabled: boolean; verify: boolean; entries: Map<string, CacheEntry>; next: Map<string, CacheEntry>; hits: number; misses: number; note: string | null; context: string }`.
- Behaviour: `importStarlight` with `cache === true` computes `cacheContext(layout, col, ctx.config.locales.source)`, calls `readCache(input.dir, context)` once before `planSource`, and after `planLocales` returns writes `plan.cache.next` with `writeCache` unless `dryRun === true`, putting a write failure into `note`. `planSource` replaces `fs.readFileSync(..., "utf8")` + `readStarlightFile` + `splitPage` + `canonical` (`:214-224`) by `fs.readFileSync(path)` (a Buffer) + `loadFile` (`entry` from `plan.cache.entries.get(f.path)`, `to` = `f.path`), records the returned entry in `next`, counts `hit`/miss, and uses `loaded.title`, `loaded.draft`, `loaded.warnings`, `loaded.shared`; `decide(pair, data)` (`:161`) becomes `decide(pair, data, known?: { hash: string; keys: number })`: when `known` is given it replaces `hashValue(data)` and `Object.keys(data).length` inside the function and `data` is not read, so the source-locale scope passes `{ hash: loaded.localizedHash, keys: loaded.localizedKeys }` while the `shared` scope passes none and hashes `shared` (it contains the slug) as today; the emptiness test at `:323` uses `loaded.localizedKeys`; `SourcePage.localized` becomes `loaded.localized` read lazily (store the `LoadedFile` on the page and expose `localized` through it) so `:324`-style reads and the locale pass's `cand.page?.localized` still work. A file that errors keeps today's `errors`/`unreadable` handling and adds no entry. With `cache` false nothing is read or written and `details.cache` is `{ enabled: false, hits: 0, misses: 0, note: null }`.

- [ ] **Step 1: Write the failing tests** (`importCache.test.ts`, database, `withTestDb`, `importFolder` with a small project from the existing fixtures: 3 pages, English plus `de` and `zh-cn`): cache off creates no `.mogging` folder; cache on, first run: `details.cache` is `{ enabled: true, hits: 0, misses: 9 }`, the file `.mogging/cache/import.json` and `.mogging/cache/.gitignore` exist; second run: all 9 hits, outcomes all `unchanged`; editing one English page (appending a word) gives 1 miss on the next run and only that page `updated`; a changed layout (rebuild the layout with one more entry) discards the cache (0 hits, a note); a corrupt `import.json` gives a cold run, a note, and the report equal to cache off; `dryRun: true` creates and changes no cache file (compare bytes before and after on a warm cache); a symbolic link at `.mogging/cache` is refused with a note and nothing is written through it; a front-matter error file keeps the same `errors` entry on the second run and has no cache entry; `cacheVerify: true` passes on the warm run. For every case above the report with the cache on equals the cache-off report except `details.cache` (compare through `normalizeReport` with the `cache` field removed) and `dumpEndState(sql)` is equal.
- [ ] **Step 2: Add the scenario arms.** Read `endState.test.ts` (one test, "three phases leave the stored end state of the golden") and `statementSequences.test.ts` (one test) first, then add a sibling test to each that runs the same scenario with `{ cache: true }` and compares to the same golden file unchanged, plus one with `{ cache: true, cacheVerify: true }` in `endState.test.ts`. The scenario's three phases re-import one project root, so phases B and C run on a warm cache.
- [ ] **Step 3: Run, see them fail. Step 4: Implement. Step 5: Find every existing test that compares `report.starlight` or `details` as a whole (`grep -rn "starlight)\.to\|starlight\.to\|toEqual({ dryRun" packages/*/test`) and the CLI `--json` expectations, and update them for the new always-present `cache` field (the golden `normalizeReport` in `endState.ts` removes it). Step 6: Run the new tests, the whole `starlight` test folder, the CLI tests and `pnpm typecheck`; all pass. Step 7: commit** `feat(markdown): cache the Starlight source-file results`.

### Task 6: The locale phase

**Files:**
- Modify: `packages/markdown/src/starlight/importStarlight.ts` (`followsReport` at `:441`, `planLocales` at `:479-643`)
- Test: `packages/markdown/test/starlight/importCache.test.ts` (extend)

**Interfaces:**
- Produces: `followsReport(layout, file: { shared: Rec; unionPresent: ReadonlySet<string> }, english: Rec)` (the only use of `file.localized` at `:454` becomes `file.unionPresent.has(e.value)`); `Cand` carries `loaded: LoadedFile` and exposes `shared` and `localized` through it.
- Behaviour: `planLocales` reads each locale file as a Buffer and calls `loadFile` with `to = english` (`:529`) and `entry` from `plan.cache.entries`; `classifyHeadsByDigest` replaces `classifyHeads` (`:557`) using `{ compareHash, dropNames }` from the loaded file; `classifyEarlier` (`:572`) keeps using `loaded.localized` (it runs only for files that matched neither head); `Object.keys(c.localized).length === 0` at `:612` becomes `loaded.localizedKeys === 0`; `missingFor`, the union carry-over (`:613-620`) and `items.push({ data: ... })` (`:638`) read `loaded.localized`; `draftOf(layout, c.shared)` reads `loaded.shared`. Warnings from `split.warnings` come from `loaded.warnings` in the same order. Every other behaviour of the function is unchanged.

- [ ] **Step 1: Write the failing tests** (extend `importCache.test.ts`): the Review Focus cases 1 and 2 on a project with one English page and two locales: (a) warm cache, then `approve` or unpublish a locale head directly in the database (use the same core calls the existing `importLocale.test.ts` uses to make a pending draft) and import again: report and end state equal a cache-off import of the same state; (b) edit only `de/a.md`: one miss (that file) and its outcome `updated`, the other files hit; (c) edit only `a.md` so the English `shared` value a locale file follows changes: the locale files still hit and the follows-English warnings equal a cache-off run's, same order; (d) a locale file with a union value (use a fixture layout with a union entry) present, absent and `{}` classifies as cache-off does; (e) a locale hit that must write (hand work) writes the same data as a cache-off run (compare `dumpEndState`); (f) `cacheVerify: true` passes on all of the above.
- [ ] **Step 1b: Hit-count guard and mutants.** Every parity test in this task and Task 5 also asserts the expected `details.cache.hits` (so a cache that never hits cannot pass as parity), and the procedure of Task 4 Step 1b is repeated for the consumers: with `followsReport` reading an always-empty `unionPresent`, with `classifyHeadsByDigest` given an empty `dropNames`, and with `localizedKeys` forced to `0`, a test of this task goes red each time.
- [ ] **Step 2: Run, see them fail. Step 3: Implement. Step 4: Run `pnpm --filter @mogging/markdown test starlight` and `pnpm typecheck`; all pass, including `importLocale`, `importLicence`, `importConcurrent`, `statementCounts`, `statementSequences`. Step 5: commit** `feat(markdown): cache the Starlight locale-file results`.

### Task 7: The CLI

**Files:**
- Modify: `packages/cli/src/commands/import.ts` (`USAGE` at `:12`, `STARLIGHT_FLAGS` at `:16`, `given` at `:31`, `starlightLines` at `:79`, `options` at `:117`, `checkLoaded` at `:127`, `run` at `:148`)
- Test: `packages/cli/test/importStarlight.test.ts` (exists: read it, add to it)

**Interfaces:**
- Behaviour: a boolean option `no-cache`; `STARLIGHT_FLAGS` gains `"no-cache"` so a generic project gets the existing usage error `import: --no-cache needs a Starlight project (...)`; the Starlight call passes `cache: env.flags["no-cache"] !== true`; `starlightLines` prints `cache: <hits> of <hits+misses> files reused` right after the `concurrency` line only when `details.cache.enabled && details.cache.hits > 0`, and `cache: <note>` when `note` is not null; the usage string lists `[--no-cache]`.

- [ ] **Step 1: Write the failing tests:** `--no-cache` on a generic project exits 2 with the message above; on a Starlight project a first run prints no cache line, a second run prints `cache: N of N files reused`, a run with `--no-cache` prints none and leaves the file untouched (compare bytes); `--json` output carries `data.starlight.cache`.
- [ ] **Step 2: Run, fail. Step 3: Implement. Step 4: `pnpm --filter @mogging/cli test import`, `pnpm typecheck`. Step 5: commit** `feat(cli): import uses the parse cache, --no-cache turns it off`.

### Task 8: Documentation and tracked debt

**Files:**
- Modify: `AGENTS.md` (one sentence in the engine-model notes: the import cache is a pure function of a file's bytes plus context, checked against the database every run, and `CACHE_FORMAT` must be bumped when the golden parse-contract test fails), `packages/cli/README.md` (the usage line at `:39` and the `import` row at `:84`: the flag and what the cache is), `packages/starlight/README.md` (where it describes `mogging import`: one paragraph on the cache and `--no-cache`; read the file first to find the place), and the JSDoc of `StarlightImportOptions.cache`/`cacheVerify` (done in Task 5, it is the SDK documentation: `docs/API_INTEGRATION.md` does not describe the Starlight options today), `TODO.md`.

- [ ] **Step 1: Make each edit; read the neighbouring text first so the wording matches.** TODO.md gets: workers for cold parsing (agy's measured 3x at 4 workers, plateau on this 8-vCPU VM), the same cache in `exportStarlight`, a migration `0002` with stored field hashes if the database-side floor dominates after Task 9, the safe cuts agy named (`rebaseTree` `structuredClone`, the double `nfcDeep`), `.mdx` realistic pages measurement. Mark the earlier "profile the unchanged-import path" entry done with a pointer to this plan.
- [ ] **Step 2: `pnpm typecheck`; commit** `docs: document the Starlight import parse cache`.

### Task 9: Measure (controller only)

**Files:** none (results go to `.clavity/scratch/` and the ledger).

- [ ] **Step 1: Baseline, before Task 5 lands** (check out the commit of Task 1 in a clean tree): kill stale vitest/tsx processes, run `MOGGING_PERF=1 pnpm --filter @mogging/markdown test perf --reporter=verbose` backgrounded for the realistic arm only, twice, no tool call until it finishes; record the PERF lines.
- [ ] **Step 2: After Task 7:** the same arm with `MOGGING_PERF_CACHE=1` (cold first import, warm unchanged twice, 1% changed, 1 file), twice; record; compute the ratios against the baseline; compare with the spec's section 7 bars. State the background load as uncontrolled and quote the range.
- [ ] **Step 3: If a bar is missed,** write down which and why (the database-side floor, the first-import overhead) and bring it to the owner; do not tune past the spec without asking.

### Task 10: Whole-branch verification

- [ ] `pnpm typecheck`, `pnpm test`, `pnpm check:publish`, `pnpm smoke:pack` (network) pass; then the agy capstone (clavity:agy-capstone) and, after GREEN, the agy test audit (clavity:agy-test-audit), each recorded in its ledger under `docs/`. The owner publishes by hand.
