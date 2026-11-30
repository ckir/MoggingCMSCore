import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import postgres from "postgres";
import type { Sql } from "postgres";
import { defineConfig, migrate } from "@mogging/core";
import type { Ctx } from "@mogging/core";
import { importFolder } from "../../src/import.js";
import type { ImportInput } from "../../src/import.js";
import { defineStarlightLayout } from "../../src/index.js";
import { docs, layoutInput, writeTree } from "./fixtures.js";
import { editedFiles, realisticFiles } from "./realisticFixture.js";

// The realistic-size perf harness (spec section 8): 2,000 pages x 6 locales of real documentation through the
// Starlight import, one scenario per process because `process.resourceUsage().maxRSS` never decreases within one.
// A script, not a vitest file; the controller runs it at the top level on an idle machine, never a subagent:
//   DATABASE_URL=... pnpm --filter @mogging/cli exec tsx /abs/path/packages/markdown/test/starlight/perfRealistic.ts \
//     <seed|unchanged|changed|one|drop> [--dir <project dir>]
// `MOGGING_PERF_CACHE=1` turns `{ cache: true }` on. `seed` writes the tree to `--dir` (a fresh temp dir, printed, when
// omitted) and runs the first import; `unchanged` and `changed` need the same `--dir`; `drop` removes the schema and
// the seed's directory.

const PAGES = 2000;
const CONCURRENCY = 8;
const POOL = 8;
const DOCS_DIR = "src/content/docs";
const SCHEMA = "perf_real";
const SCHEMA_ONE = "perf_one";
/** Written into the seeded project root so `drop` only deletes a directory this script created. */
const MARKER = ".mogging-perf-real";
const SCENARIOS = ["seed", "unchanged", "changed", "one", "drop"] as const;
type Scenario = (typeof SCENARIOS)[number];

/** English source plus the five targets of `perf.test.ts`. */
const perfConfig = defineConfig({
  collections: [docs],
  locales: { source: "en", chains: { de: ["en"], "zh-CN": ["en"], es: ["en"], ja: ["en"], "pt-BR": ["en"] } },
});
const perfLayout = defineStarlightLayout({ ...layoutInput, otherLocaleDirs: [] }, perfConfig);

/** Source-only config for the 1-page project. */
const oneConfig = defineConfig({ collections: [docs], locales: { source: "en", chains: {} } });
const oneLayout = defineStarlightLayout({ ...layoutInput, otherLocaleDirs: [] }, oneConfig);

function usage(message: string): never {
  console.error(`${message}\nusage: perfRealistic.ts <${SCENARIOS.join("|")}> [--dir <project dir>]`);
  process.exit(2);
}

function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) usage("DATABASE_URL is not set (see docs/dev-setup.md)");
  return url;
}

/** Drops `schema` (when `recreate`, then creates it empty) on a one-connection admin client. */
async function resetSchema(schema: string, recreate: boolean): Promise<void> {
  const admin = postgres(databaseUrl(), { max: 1, onnotice: () => {} });
  try {
    await admin.unsafe(`drop schema if exists ${schema} cascade`);
    if (recreate) await admin.unsafe(`create schema ${schema}`);
  } finally {
    await admin.end();
  }
}

/** A pool of `POOL` connections pinned to `schema`, with a query counter hooked on the shared postgres.js options. */
function openPool(schema: string): { sql: Sql; queries(): number; reset(): void } {
  const sql = postgres(databaseUrl(), { max: POOL, connection: { search_path: schema }, onnotice: () => {} });
  let n = 0;
  sql.options.debug = () => { n++; };
  return { sql, queries: () => n, reset: () => { n = 0; } };
}

/** What `importFolder` reports about the cache once the feature exists (zeros before and when it is off). */
function cacheCounts(starlight: unknown): string {
  const c = (starlight as { cache?: { hits?: number; misses?: number; rebuilt?: number } } | undefined)?.cache;
  return `${c?.hits ?? 0}/${c?.misses ?? 0}/${c?.rebuilt ?? 0}`;
}

/** Runs one timed import and prints its `PERF real <label>` line. */
async function timedImport(
  label: string, pool: { sql: Sql; queries(): number; reset(): void }, config: Ctx["config"],
  layout: typeof perfLayout, dir: string,
): Promise<void> {
  const cache = process.env.MOGGING_PERF_CACHE === "1";
  const ctx: Ctx = { sql: pool.sql, config, actor: "perf" };
  // `cache` is spread in conditionally so the script type-checks before the option exists in `StarlightImportOptions`
  const input: ImportInput = { dir, starlight: { layout, concurrency: CONCURRENCY, ...(cache ? { cache: true } : {}) } };
  pool.reset();
  const t0 = performance.now();
  const r = await importFolder(ctx, input);
  const wall = performance.now() - t0;
  const maxRssMb = process.resourceUsage().maxRSS / 1024;
  console.log(
    `PERF real ${label}: wall ${(wall / 1000).toFixed(3)} s, queries ${pool.queries()}, maxRSS ${maxRssMb.toFixed(0)} MB, ` +
    `files ${r.files.length}, errors ${r.errors.length}, cache ${cacheCounts(r.starlight)}`,
  );
}

function argDir(args: string[]): string | undefined {
  const i = args.indexOf("--dir");
  if (i === -1) return undefined;
  const v = args[i + 1];
  if (!v || !path.isAbsolute(v)) usage("--dir needs an absolute path");
  return v;
}

/** The 12,000-file tree, rebuilt deterministically (so `changed` can derive its edits without reading the disk). */
function perfFiles(): Record<string, string> {
  return realisticFiles({ pages: PAGES, locales: perfLayout.localeDirs, docsDir: DOCS_DIR });
}

async function main(): Promise<void> {
  const [scenario, ...rest] = process.argv.slice(2);
  if (!SCENARIOS.includes(scenario as Scenario)) usage(`unknown scenario ${JSON.stringify(scenario)}`);
  const dirArg = argDir(rest);
  switch (scenario as Scenario) {
    case "seed": {
      const dir = writeTree(dirArg ?? fs.mkdtempSync(path.join(os.tmpdir(), "mog-perf-")), perfFiles());
      fs.writeFileSync(path.join(dir, MARKER), "created by perfRealistic.ts seed\n");
      console.log(`project dir: ${dir}`);
      await resetSchema(SCHEMA, true);
      const pool = openPool(SCHEMA);
      try {
        await migrate(pool.sql);
        await timedImport("seed", pool, perfConfig, perfLayout, dir);
      } finally {
        await pool.sql.end();
      }
      return;
    }
    case "unchanged":
    case "changed": {
      if (!dirArg) usage(`${scenario} needs the --dir of the seed run`);
      if (!fs.existsSync(path.join(dirArg, MARKER))) usage(`${dirArg} is not a seeded project dir (no ${MARKER})`);
      if (scenario === "changed") {
        const files = perfFiles();
        const paths = Object.keys(files).sort().filter((_, i) => i % 100 === 0);
        const edited = editedFiles(files, paths);
        writeTree(dirArg, Object.fromEntries(paths.map((p) => [p, edited[p]])));
      }
      const pool = openPool(SCHEMA);
      try {
        await timedImport(scenario as string, pool, perfConfig, perfLayout, dirArg);
      } finally {
        await pool.sql.end();
      }
      return;
    }
    case "one": {
      const dir = writeTree(null, realisticFiles({ pages: 1, locales: {}, docsDir: DOCS_DIR }));
      await resetSchema(SCHEMA_ONE, true);
      const pool = openPool(SCHEMA_ONE);
      try {
        await migrate(pool.sql);
        await timedImport("one cold", pool, oneConfig, oneLayout, dir);
        await timedImport("one warm", pool, oneConfig, oneLayout, dir);
      } finally {
        await pool.sql.end();
        await resetSchema(SCHEMA_ONE, false);
        fs.rmSync(dir, { recursive: true, force: true });
      }
      return;
    }
    case "drop": {
      await resetSchema(SCHEMA, false);
      await resetSchema(SCHEMA_ONE, false);
      if (dirArg) {
        if (fs.existsSync(path.join(dirArg, MARKER))) {
          fs.rmSync(dirArg, { recursive: true, force: true });
          console.log(`removed ${dirArg}`);
        } else {
          console.log(`kept ${dirArg}: no ${MARKER}, not a seeded project dir`);
        }
      }
      console.log(`dropped schemas ${SCHEMA} and ${SCHEMA_ONE}`);
      return;
    }
  }
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
