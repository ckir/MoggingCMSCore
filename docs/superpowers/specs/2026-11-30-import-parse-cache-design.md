# Starlight import parse cache: design

Status: direction approved by the owner on 2026-11-30 ("I approve" to the agreed first step; then "go straight to a
plan", which opted out of further questions). Calls the owner did not make are marked **my call**. Revision 2 folds the
agy panel round 1 (10 findings, all verified; the ledger is at the end).
Evidence: `.clavity/seams/unchanged-import-speed-first.md` and `-first-r2.md` (the agy consult), agy's analyses in
`.clavity/scratch/unchanged-import-speed/` and `.clavity/scratch/import-parse-cache-panel/notes.md` (git-ignored), and the
driver's measurements below.

## 1. Intent and why

The slow part of a Starlight re-import is parsing, not the database. Measured by the driver on `8bd6c3e`, plain node, no
database: `markdownToTree` over 12,000 documents cycled from `packages/markdown/test/corpus/*.md` (21 files, 5,497 bytes
average) takes 193 to 208 s (two rounds), against 3.7 to 4.6 s for the 64-byte stub files the perf harness uses. So the
earlier "about 10 s" for an unchanged re-import of 12,000 files was a stub figure; a real one is minutes. The owner's loop is
a person running `mogging import` on a local checkout after editing a few files
(`docs/superpowers/specs/2026-11-13-starlight-integration-design.md:26,74-76`; a CI bot is a v0.2 non-goal).

Goal: an import whose files are unchanged since the last run skips reading, parsing and canonicalizing them, with the
database compared as today on every run. The first import is not helped (the cache is a no-op on a cold run) and is slowed
by at most a few percent.

## 2. Goals, non-goals, anti-goals

Goals (the bars are measured by the controller, section 7)
- G1 an unchanged re-import of the realistic 2,000-page x 6-locale tree at least 10x faster than the Step 0 baseline;
- G2 a 1%-changed re-import at least 8x faster, and within 5 s of the unchanged one;
- G3 a first import at most 5% slower; a 1-page project at most 10 ms slower in a warm process and at most 100 ms slower as
  a cold CLI process (the behaviour fingerprint, 6.3, costs about 70 ms cold: measured by agy at 68 to 85 ms); peak RSS of a
  warm unchanged run at least 250 MB below the baseline's. The cold bound was later ACCEPTED as measured by the owner
  (2026-12-03, `TODO.md`: in-process +57 to +70 ms median, up to +110 to +150 ms in one earlier process measurement): it is
  a reported figure, not a gate, and the probe is kept;
- G4 the report, the stored data and the licence behaviour are byte-identical with the cache on, off, cold and warm.

Non-goals (tracked in `TODO.md`): worker threads for cold parsing; the same cache in `exportStarlight`; the generic
`importFolder`; a migration `0002` storing field hashes in the database; a cache shared between machines or committed;
CI use (v0.2).

Anti-goals (a failure even if the numbers are met): a file reported `unchanged` when it changed, or the reverse; a stale
entry that survives a change of layout, collection, parser or normalizer; a write through a symbolic link; a cache write on
a dry run or on a run that aborts; a read-only checkout that fails; a cache that makes a warm run re-parse (silently
defeating itself while reporting hits).

## 3. Constraints

- Storage contracts are fixed (AGENTS.md): values normalize at write time and are hashed as SHA-256 over RFC 8785 canonical
  JSON (`packages/core/src/values/hash.ts:16`). The cache stores hashes the existing code computes.
- Migration `0001` is frozen; this work adds no migration.
- `packages/markdown/test/api.test.ts` pins the runtime export surface; types may be added, runtime exports need a
  deliberate edit of that test.
- Every test needs `DATABASE_URL` and the private Postgres (`AGENTS.md`); perf scripts are run by the controller at the
  top level only.

## 4. What exists today (verified at `c916983`, main)

The per-file work is a pure function of the file's bytes plus context: `readStarlightFile(text)` (`frontMatter.ts:136`),
`splitPage(layout, col, file, mode)` (`frontMatter.ts:235`), `canonical(layout, col, filePath, shared, localized, toPath)`
(`importStarlight.ts:133`). It runs for every source file in `planSource` (`:211-230`) and every locale file in
`planLocales` (`:509-540`). Every place the planner reads a file's values, which the design must keep correct:

Source phase: `readable.push({ ..., localized })` (`:219-225`); `shared` built with the slug (`:313`); `pages.push({ shared,
localized })` (`:315`); the two scopes `{ data, act: decide(...) }` (`:318-319`); `decide` hashes and tests emptiness
(`:161-169`); the emptiness test (`:323`); the unchanged shortcut (`:325-326`); `writes.push` (`:328`); the write itself
reads `s.data` (`:356`).
Locale phase: the read (`:528-535`); `classifyHeads` (`:557`, `classify.ts:67-74`) and `classifyEarlier` (`:572`); the
follows-English report reads `shared` and, for union entries, `present(localized[value])` (`:441-471`); `draftOf` reads
`shared` (`:428-434`, `:595-596`); the union carry-over reads and mutates `localized` (`:613-620`); `missingFor` reads the
English page's and the file's `localized` (`:608-609`, `:633`); `items.push({ data: c.localized })` runs for every file,
not only writing ones (`:638`); the apply reads `item.data` only when `act.kind === "save"` (`:719-720`).

## 5. Approaches considered

- A. cache hashes and small metadata; build values lazily from the file's own bytes (this design). About 4 MB on disk.
- B. cache each file's full processed result: simpler planner, about 170 MB per project and both sides still re-hashed
  (about 6x). Rejected.
- C. worker threads: about 3x on cold work, nothing kept between runs, 0.6 to 1.3 s start-up on a small run. Deferred; it
  composes under the cache for misses.
Owner was offered A or B and went straight to a plan; A is my pick and agy's.

## 6. The design

### 6.1 Storage (my call)
`<project root>/.mogging/cache/import.json` with `<project root>/.mogging/cache/.gitignore` holding `*`, so the cache is
never committed and no user step is needed (`init` never edits `.gitignore`, `init.ts:18`). Under the existing `.mogging/`
folder (`manifest.ts:19`). Written with `writeFileAtomic` (`fsSafe.ts:76`), read through `assertNoSymlink`
(`fsSafe.ts:54`). `exportStarlight` sweeps only `*.<hex>.mogging-tmp` leftovers (`exportStarlight.ts:96-108`).

### 6.2 File format and validation
`{ "format": 1, "context": "<hex>", "entries": { "<project-relative path>": Entry } }`; `Entry = { sha256, to, ext, file }`;
`file: CachedFile = { shared, title, draft, warnings, localizedHash, compareHash, dropNames, unionPresent }`:
`shared` the canonical shared values; `title`, `draft` as `planSource` reads them from `english.data` (`:221-222`);
`warnings` the `splitPage` warnings in order; `localizedHash` = `hashValue(localized)` (the values are empty exactly when it
equals `hashValue({})`, which is how the emptiness tests at `:164`, `:323` and `:612` are answered without the values);
`compareHash` and `dropNames` from `localizedDigest` (`hashValue(prepared(col, localized, drop))` and the sorted `drop` set;
equal to `localizedHash`, so hashed once, when none of the names in `drop` is an own key of the file's localized values and no
top-level richText root has a mode other than `md`: the preset's `prev` and `next` union entries make `drop` non-empty for
almost every file, but dropping a key the file does not have changes nothing; a union value written as `{}` in front matter is
dropped by the splitter (`frontMatter.ts:273`) and never reaches the file's localized values, so the branch of `localizedDigest` that
sees such a key as an own key in `drop` is reachable only from hand-built records, which `classify.test.ts` still covers); `unionPresent` the union `value` names for which
`present(localized[n])`.
An entry is valid when its `sha256` equals the SHA-256 of the file's bytes read this run and its `to` and `ext` equal this
run's (`to` is the path the file is un-rebased to: its own for a source file, the English page's for a locale file).
`context` is a SHA-256 over `{ format, fingerprint, layout, collection, sourceLocale }` (6.3); a different context discards
the whole file.
Reading is defensive, because the file is untrusted input: the path must not be reached through a symbolic link, must be a
regular file (`fs.statSync(...).isFile()`, so a FIFO or a directory is a cold run, never a hang), and at most
`MAX_CACHE_BYTES` (64 MB, by `st.size`); the JSON must have `format: 1` and the right shape, and every entry field is
validated by type (`sha256`, `localizedHash`, `compareHash` 64 lowercase hex; `to` a non-empty string; `ext` `.md` or
`.mdx`; `title` string or null; `draft` boolean; `warnings`, `dropNames`, `unionPresent` arrays of strings; `shared` a plain object
with no `__proto__` key at any depth, arrays included, and no `slug` key). Every string in an entry (the path, `to`, `title`,
every element of `warnings`, `dropNames` and `unionPresent`, and every string and key inside `shared`) must be well-formed
UTF-16 (no lone surrogate), or the whole cache is discarded with a note.
Anything wrong discards the whole cache with a one-line note: a cold run, never an error. Writing checks the symlink and the
size (`Buffer.byteLength(json, "utf8")` against `MAX_CACHE_BYTES`, `JSON.stringify` inside a try) before it creates any
folder or file, and a refused write leaves nothing behind.

### 6.3 What invalidates it (my call)
The key is the raw bytes (never mtime), the path, `to`, `ext` and the `context`, which carries `CACHE_FORMAT` (a constant, bumped
by hand), a behaviour fingerprint, `hashValue(layout)` (frozen plain data), `hashValue(collection)` (plain data; `defineCollection`
returns an unfrozen object, but it holds no functions), the source locale, and `process.versions.icu` and
`process.versions.unicode` (NFC normalization follows the ICU tables, `frontMatter.ts:138`). The fingerprint is `hashValue` of
the pipeline's output over a fixed probe that exercises: a Markdown page with front matter including a YAML merge key and
nested keys, a GFM table, a task list, strikethrough, an autolink, a labelled and attributed directive, an image and a link;
an MDX page with an import, a JSX element and an expression; a cross-folder rebase (`path` different from `to`) with a
`fileRefs` value; a union entry (present, absent and `{}`, the last of which the splitter drops, 6.2); and `localizedDigest`. It uses a small built-in layout and
collection, never the user's.
The fingerprint cannot see a change in the pipeline's own code, so a committed golden parse-contract test pins the whole
`CachedFile` of the 20 corpus pages and of synthetic locale `.md` and `.mdx` files that cover `fileRefs`, cross-folder
rebasing, `draft`, union values, a D5 pruning warning and `rebaseEsm`; a change that alters them fails it with a message
telling the developer to bump `CACHE_FORMAT` and regenerate.

### 6.4 Correctness rule: the cache only ever decides "nothing to do" (my call, from panel F2, F3 and round 2)
The database is read and compared as today on every run. Only these two situations are decided from cached values, and each
can only end in "nothing to do":
- source: the page's document exists (`doc !== null`) and both scopes come out `none` from the cached `shared` and
  `localizedHash`;
- locale: the file's document exists and the digest classifies it `published`, or `pending` when it will not be published
  (not `input.publish === true` with a `DRAFT_HUMAN` draft), so its act is `none`.
In `planLocales` the rebuild decision is taken in the classification loop (`:555-563`), before the follows-English report, the
locale-draft rule and every later read: a candidate is rebuilt when its record is `null`, when the digest classification is
`null`, or when the digest says `pending` and `input.publish === true` and `pair.draft.state === "DRAFT_HUMAN"`; after a rebuild
the object-based `classifyHeads` is run on the real values (and the batched `classifyEarlier` pass, `:564-573`, takes its
files from the same real classification). A forged `compareHash` can therefore never publish a draft that differs from the file.
Every other file is rebuilt BEFORE any decision that could write or that reads content: `LoadedFile.real()` re-reads the file,
verifies its SHA-256 against the entry's (a mismatch means it changed during the run: an error naming the file), recomputes
everything with the pipeline, and the planner takes every later decision from the real values with the object-based functions
(`decide` without `known`, `classifyHeads`, `classifyEarlier`, `draftOf`, `missingLocalized`). That covers: a new page
(`doc === null`: its cached `draft` and `title` decide whether it is created or skipped, `:284` and `:314`); a source page
with any act other than `none`; a locale file the digest does not classify `published`/`pending` (hand work, behind); a
`pending` file with `publish` and a `DRAFT_HUMAN` draft (the locale-draft rule reads `shared.draft` before it publishes,
`:595` before `:632`); and the union carry-over. After a rebuild the planner repeats the "nothing to do" test with the real
values (a rebuilt page whose real acts are all `none` is `unchanged`, `:325-326`) and creates the `SourcePage` record only then
(`:315`). Data written to Postgres, `shared` and `localized` alike, therefore always comes from the file's real bytes.
When `real()` shows a hit's cached values were wrong, the entry is replaced and the cache file is rewritten (it heals).

### 6.5 Lazy values
`loadFile` returns a `LoadedFile`: the eight cached fields as accessors over the entry's CURRENT `file` (cached on a fast-path
hit; after `real()` or on a miss, the real values, so `draft`, `title`, `unionPresent`, `warnings` and `shared` never go stale
after a rebuild; reading them never parses), `hit`, `entry`, `rebuilt` (set once `real()` has rebuilt a hit), `healed`
(read-only: true when the rebuilt `file` differs from the entry that was passed in, compared by `hashValue`; the entry passed in
is never mutated), `real()`, memoized, and the accessor `localized`, which calls `real()` for a hit and is the computed value for a miss. Nothing is retained from the bytes
of a hit (measured by agy: keeping 12,000 decoded strings costs about 234 MB, because 8 of the 20 corpus pages hold code
points above U+00FF; the file is re-read on demand instead). A page that is `unchanged` exposes the stored published head's source-locale values as its `SourcePage.localized` (equal
to the file's by the hash test; `doc.rec.locales[sourceLocale]?.published?.data ?? {}`, because a page whose source-locale
values are empty has no such row and is still `unchanged`, `:164`), so `missingFor` (`:608-609`) on a locale file never rebuilds an unchanged English page. The
planner must not read `localized` on the fast path:
the source scopes hold `loaded` and its `localizedHash`, the source page record exposes `localized` through
a getter, `LocaleItem.data` is `act.kind === "save" ? <values> : {}` (it is only read for `save`), and `readable` carries
`loaded`, never a copy of `localized`. A `real()` failure is rethrown as `import cache rebuild failed for <path> (<message>);
re-run with --no-cache` and stops the import loudly; it is raised from the planner (outside every per-file `try`), never from
inside `applySource` or `applyLocales`, whose `catch` blocks would turn it into a per-file `error` outcome. Errors from
`readStarlightFile`, `splitPage` or `canonical` on a miss are raised as today and are never cached.

### 6.6 Options, report and surfaces
- SDK: `StarlightImportOptions.cache?: boolean` (default `false`, so existing callers and tests are unchanged) and
  `cacheVerify?: boolean` (default `false`; on a hit it also runs the pipeline and compares every field, a difference is a
  file error naming the file; for tests and diagnostics). The location is fixed under `input.dir`.
- Report: `StarlightImportDetails.cache` is always present: `{ enabled, hits, misses, rebuilt, note }`. `hits` and `misses` count
  loaded files (source files and the locale files whose page has a live document; a file that errors counts in neither); `rebuilt` counts hits whose `real()` ran (0 on a warm unchanged run, which is also the guard against a cache that silently
  re-parses; `cacheVerify`'s own comparison is not counted); `note` is `null` or one line (a discarded
  cache, a refused link, a read-only folder), the read note and a write note joined with `"; "`. It is not in `warnings`, so
  the raw warnings order stays pinned (`importConcurrent.test.ts`).
- Order: with `cache` on, the cache is read inside `planSource` after the directory, the collection and the source files are
  validated (`importStarlight.ts:178-190`); it is written after `applyLocales`, never on a dry run and never when the import
  aborts (a `LicenceError`), and not at all when nothing changed (`misses === 0`, no entry healed, the same set of paths, no note), so an
  all-unchanged run on a read-only checkout stays quiet. A write failure is a note, not an error. Two imports at once leave one
  whole file (atomic rename).
- CLI: on by default for a Starlight project, `--no-cache` turns it off (my call: the database check makes it safe, and a
  default-off cache would not serve the daily loop); on a generic project `--no-cache` is the usual Starlight-only usage error
  (`STARLIGHT_FLAGS`, `commands/import.ts:16`). It prints `cache: <hits> of <hits+misses> files reused` after the
  `concurrency` line when `enabled && hits > 0`, and `cache: <note>` as the LAST line, after the per-file outcomes next to the
  warnings and errors, so a degraded cache is not scrolled away on a large site.

### 6.7 Edge cases covered
Non-UTF-8 bytes (the SHA is over the Buffer); `.mdx` (mode through `ext`); one file; a file that errors (not cached, the same
error on every run); a renamed English page (`to` changes, so its locale files miss); `--restore` and `--prune` (they read
the same loaded data, rebuilt where they need content); a symlinked `.mogging/cache` (refused, cold run); a read-only checkout;
a corrupt, oversized, FIFO or hostile cache file; an expired licence (a read-only warm run never touches the guard: the cache
changes no write; a run that must write aborts before the cache is written); a forged entry (6.8).

### 6.8 Trust model (my call; the controller's ruling at the final review)
The cache is trusted like the project's own files: it sits in the project root (under `.mogging/cache`, which holds its own
`.gitignore`, so it is local and never committed), it is not shared, and a person who can plant a cache file can already
change the files. An UNFORGED entry is a pure function of the file's bytes plus the context (6.3), so nothing below is
reachable without a deliberate edit of the cache file.

What a deliberately forged entry can and cannot do:
- It cannot make the importer WRITE content that is not in the file's real bytes: every stored value comes from the
  pipeline run over the real bytes (6.4); a hit is rebuilt (`real()`) before any write that needs content, and a forged
  field is replaced by the real one.
- It can make a file look unchanged, so that the file's change is skipped in this run (6.4: an omission, never a value in the
  database).
- A locale file's publish decision reads the English page (the draft rule reads its `shared`, the completeness check its
  localized values). A page the source pass decided from the cache alone holds the CACHED `shared` and the STORED
  localized values, so a forged English entry could change whether a locale file was published (verified at the final
  review; hardened afterwards). Now every locale decision that can PUBLISH (a `hand work` file on day one or with
  `publish`, a `pending` file with `publish` over a `DRAFT_HUMAN` draft) reads the English page through its real values:
  `planLocales` rebuilds the page with `real()` first (once per page; a forged entry is healed and rewritten), so the
  decision is the cache-off one. A save that stays a draft never needs the page and does not rebuild it. The English page's
  OWN import is not redone, so the omission above remains and has no time limit of its own: a forged English entry keeps the
  page's edit out of the database until something rebuilds the page (a locale file of that page that can publish, which also
  heals the entry), its bytes change, or the cache is deleted or bypassed with `--no-cache` (measured: three runs on a page
  with no locale file stayed `unchanged` while a cache-off run updates it at once).
- A malformed entry (a wrong type, a `slug` or `__proto__` key in `shared`, or a string with a lone UTF-16 surrogate in
  `shared`) discards the whole cache with a one-line note (6.2).

Until a rebuild, the informational parts of the report that come from an entry (a file's split warnings, the follows-English
and locale-draft warnings of a file that is not published) can be wrong in the same way. An English page that a publishing
locale file rebuilt in this run is read by every locale file of that page, whatever order they are visited in, so its
siblings' warnings about the English page are the cache-off ones too (the rebuilds happen before any file reads the page; what a sibling's own forged entry says is still covered by the sentence above); `cacheVerify` and `--no-cache` give the real ones. A safety stop's
titles are not among them: a new page is rebuilt before its title is read. `--no-cache` bypasses the cache, and deleting
`.mogging/cache` is always safe.

## 7. Success measures (controller, top level, idle, two runs each, range quoted, background load stated uncontrolled)
Each scenario runs in its own process, because `process.resourceUsage().maxRSS` never decreases within one. Against the
Step 0 baseline on the same machine in the same session: unchanged re-import (warm) at least 10x; 1%-changed (120 files) at
least 8x and within 5 s of the unchanged; first import at most +5%; a 1-page project at most +10 ms warm-process and +100 ms
cold CLI; peak RSS (warm unchanged, own process) at least 250 MB below the baseline's. If the database-side floor (reading and
hashing the stored heads, about 10 s of hashing plus the read, agy's estimate) makes 10x unreachable, the plan stops at the
measurement and the owner decides.

## 8. Step 0: the realistic perf harness
A script (not a vitest arm) `packages/markdown/test/starlight/perfRealistic.ts`, run with `tsx` by the controller, builds 2,000
pages x 6 locales from the 20 doc pages of `test/corpus` (not `README.md`), each file with its own front matter (`title`,
`description`) and a unique first heading so every file is distinct, on a persistent schema through a pool of 8 with `concurrency: 8` in every scenario, and times one scenario per
process: `seed` (first import, concurrency 8), `unchanged`, `changed` (120 files get one appended line), and `one` (a separate
1-page project on its own schema, dropped and recreated each time, one line for the cold import and one for the warm). Each prints
wall time, query count and `maxRSS`.

## 9. Left to the builder
Names of private helpers; the exact probe text (it must cover 6.3); how `loadFile` splits between a pure function and the cache
wrapper; the wording of notes and the CLI line.

## 10. Panel ledger (agy rounds 1 and 2, all verified before folding) and self-audit
Round 3 (4 findings, a fold audit of round 2): the rebuild for `pending` with `publish` must happen in the classification loop, not before the draft rule (6.4); the loaded fields are accessors over the current entry and `healed` is defined (6.5); `runScenario` keeps its return and takes an optional `onReport` (plan Task 5); `SourcePage.localized` tolerates an absent row (6.5).
Round 2 (7 findings, a fold audit): `shared` was a getter over `real()` (F1, the cache would have rebuilt every file) -> 6.5;
the preset's `prev`/`next` keep `drop` non-empty so the one-hash shortcut never applied (F2) -> 6.2; the fast path was too
wide for new pages, `pending` with `publish`, and a rebuild that finds nothing to do (F3) -> 6.4; a healed entry was never
written (F4) -> 6.6; `missingFor` rebuilt an unchanged English page (F5) -> 6.5; test-gate holes (F6) and unexecutable steps (F7)
-> the plan. `localizedKeys` was dropped from the format (emptiness is `localizedHash === hashValue({})`).
Round 1:
F1 eager reads at `:224,:315,:319,:638` -> 6.4, 6.5, plan Tasks 5 and 6; F2 `shared` written from the cache -> 6.4, 6.8, 6.2
validation; F3 test gates -> `rebuilt` counter, raw warnings order, `statementCounts`/licence/verify/restore/prune/accept arms
(plan Tasks 5 and 6), per-process RSS (8); F4 golden coverage -> 6.3; F5 retained text, double hashing, rewrites -> 6.2, 6.5, 6.6;
F6 fingerprint cost and coverage -> G3, 6.3, 7; F7 read/write ordering, note merge -> 6.6; F8 citations, byte units,
errored-file counting -> 6.2, 6.6, this section; F9 unexecutable steps -> 8 and the plan; F10 note at the bottom, error
message -> 6.5, 6.6. Requirements to sections: G1 to G3 -> 7; G4 -> 6.4 and the parity tests; storage 6.1, 6.2; invalidation
6.3; surfaces 6.6; lazy values 6.5. Open, with where each resolves: the real size of the database-side floor (Task 9
measurement, decides whether 10x is reachable); the speed-up on `.mdx` pages (deferred to `TODO.md`); the cold fingerprint cost
(Task 9 measures it; if above 100 ms the probe is reduced).
