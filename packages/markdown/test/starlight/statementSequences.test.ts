import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { migrate } from "@mogging/core";
import type { CacheDetails, ImportReport, StarlightImportOptions } from "../../src/import.js";
import { withTestDb } from "../db.js";
import { capturingSql, ctxFor } from "./fixtures.js";
import { runScenario } from "./endState.js";
import { CLOCK_READ, ROW_LOCK, SLUG_LOCK, firstIndex, transactionsOf } from "./statementKinds.js";
import type { TxKind } from "./statementKinds.js";

const goldenPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "golden", "statement-sequences.json");

const KINDS: TxKind[] = [
  "source",
  "locale-dayone-save-publish",
  "locale-tracked-save-publish",
  "locale-dayone-save-only",
  "locale-tracked-save-only",
  "locale-publish-only",
];

/**
 * The statement SEQUENCE of each write transaction kind (spec "Oracles and checks"): the whitespace-normalized SQL
 * texts in order, `begin` and `commit` included, as one golden per kind. Parameters are not captured. Run
 * `UPDATE_GOLDEN=1` to regenerate after a deliberate change, then read the diff: the ordering `expect`s below are the
 * human-readable contract and must still hold.
 *
 * Every transaction of a kind in the scenario has the same sequence (the code has no data-dependent branch inside a
 * kind), so one sequence per kind is the golden and every other transaction of the kind is compared to it.
 */
describe("statement sequence per transaction kind", () => {
  it("pins the ordered statements of every write transaction of the scenario", async () => {
    await pinSequences({});
  });

  // With the cache on, the SQL the import issues is unchanged: the same golden. Phases B and C run on the cache phase A
  // wrote; all 9 files go through it. B and C each change one German file (a miss); C publishes, so it rebuilds the two
  // pending DRAFT_HUMAN drafts (de/a.md and de/c.md) before deciding them, and the three English pages that publishing
  // reads (see endState.test.ts).
  it("pins the same statements with the cache on, phases B and C on a warm cache", async () => {
    const seen: CacheDetails[] = [];
    await pinSequences({ cache: true }, (_name, r) => { seen.push(r.starlight!.cache); });
    expect(seen).toEqual([
      { enabled: true, hits: 0, misses: 9, rebuilt: 0, note: null },
      { enabled: true, hits: 8, misses: 1, rebuilt: 0, note: null },
      { enabled: true, hits: 8, misses: 1, rebuilt: 5, note: null },
    ]);
  });
});

/**
 * With the cache on, the SQL the import issues is unchanged: not only inside the write transactions (the golden above)
 * but over the whole log, reads outside a transaction included (the directory listing, the document and locale-row
 * reads, the licence read). `transactionsOf` drops everything outside `begin` .. `commit`, so a cache that paged
 * `listLocaleRows` differently or added a read would pass the tests above; this one compares every statement.
 *
 * Both arms run the same three-phase scenario on their own fresh schema, each phase's statements taken between two
 * reports. The cache-on arm's phase A is cold (it only writes the cache file, no SQL) and phases B and C are warm, so
 * the equality holds for the first import and for the warm ones alike.
 */
describe("the whole statement log with the cache on", () => {
  /** Whitespace-normalized statement texts of each phase of the scenario. */
  async function logsPerPhase(extra: Partial<StarlightImportOptions>): Promise<string[][]> {
    let phases: string[][] = [];
    await withTestDb(async (sql) => {
      await migrate(sql);
      const cap = await capturingSql(sql);
      try {
        cap.reset();
        const seen: string[][] = [];
        await runScenario(sql, ctxFor(cap.sql), extra, () => {
          seen.push(cap.statements().map((t) => t.replace(/\s+/g, " ").trim()));
          cap.reset();
        });
        phases = seen;
      } finally {
        await cap.sql.end();
      }
    });
    return phases;
  }

  it("is equal with the cache off and on, for the cold first import and the warm ones", async () => {
    const off = await logsPerPhase({});
    const on = await logsPerPhase({ cache: true });
    expect(off).toHaveLength(3);
    expect(on).toHaveLength(3);
    // The comparison is not vacuous: every phase issues reads outside any transaction, and writes inside one.
    for (const [i, log] of off.entries()) {
      expect(log.length, `phase ${i}: statements captured`).toBeGreaterThan(10);
      expect(log.some((t) => t.toLowerCase() === "begin"), `phase ${i}: a write transaction`).toBe(true);
      expect(log.some((t) => /^select .* from documents/i.test(t) && !/for update/i.test(t)), `phase ${i}: a read outside the writes`).toBe(true);
    }
    for (let i = 0; i < 3; i++) expect(on[i], `phase ${i}: the statements with the cache on equal those with it off`).toEqual(off[i]);
  });
});

/** Runs the scenario with `extra` on a capturing connection and checks its write transactions against the golden. */
async function pinSequences(
  extra: Partial<StarlightImportOptions>, onReport?: (name: string, r: ImportReport) => void,
): Promise<void> {
  await withTestDb(async (sql) => {
    await migrate(sql);
    const cap = await capturingSql(sql);
    try {
      await runScenario(sql, ctxFor(cap.sql), extra, onReport);
      const raw = cap.statements();
      const txs = transactionsOf(raw);

      // Every transaction of a kind has the same sequence as the first of its kind.
      const kinds: Partial<Record<TxKind, string[]>> = {};
      for (const t of txs) {
        const first = (kinds[t.kind] ??= t.statements);
        expect(t.statements, `${t.kind}: every transaction of the kind has one sequence`).toEqual(first);
      }
      expect(Object.keys(kinds).sort()).toEqual([...KINDS].sort());

      // The ordering contract, stated apart from the golden.
      for (const kind of KINDS) {
        const tx = kinds[kind]!;
        expect(tx[0], `${kind}: begin is first`).toBe("begin");
        expect(tx[tx.length - 1], `${kind}: commit is last`).toBe("commit");
        const lock = firstIndex(tx, ROW_LOCK);
        const clock = firstIndex(tx, CLOCK_READ);
        const slug = firstIndex(tx, SLUG_LOCK);
        expect(lock, `${kind}: the documents row lock is taken`).toBeGreaterThan(0);
        if (clock !== -1) expect(lock, `${kind}: the row lock comes before the clock read`).toBeLessThan(clock);
        if (slug !== -1) expect(lock, `${kind}: the row lock comes before the slug lock`).toBeLessThan(slug);
        expect(tx.some((x) => /savepoint/i.test(x)), `${kind}: no savepoint`).toBe(false);
        expect(tx.some((x) => /from migrations/i.test(x)), `${kind}: the licence read is outside the transaction`).toBe(false);
      }
      // Only a transaction that publishes reads the clock; one that only saves never does.
      for (const kind of ["locale-dayone-save-only", "locale-tracked-save-only"] as const) {
        expect(firstIndex(kinds[kind]!, CLOCK_READ), `${kind}: no clock read`).toBe(-1);
      }

      if (process.env.UPDATE_GOLDEN === "1" && extra.cache !== true) {
        const generatedFromCommit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
        fs.mkdirSync(path.dirname(goldenPath), { recursive: true });
        fs.writeFileSync(goldenPath, JSON.stringify({ generatedFromCommit, kinds }, null, 2) + "\n");
        return;
      }
      const golden = JSON.parse(fs.readFileSync(goldenPath, "utf8")) as { generatedFromCommit: string; kinds: unknown };
      expect(kinds).toEqual(golden.kinds);
    } finally {
      await cap.sql.end();
    }
  });
}
