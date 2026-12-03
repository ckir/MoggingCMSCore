import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { describe, expect, test } from "vitest";
import { migrate } from "@mogging/core";
import type { CacheDetails } from "../../src/import.js";
import { withTestDb } from "../db.js";
import { ctxFor } from "./fixtures.js";
import { runScenario } from "./endState.js";

const D = "src/content/docs";
const goldenPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "golden", "import-end-state.json");

describe("the Starlight import end state", () => {
  test("three phases leave the stored end state of the golden", async () => {
    await withTestDb(async (sql) => {
      await migrate(sql);
      const actual = await runScenario(sql, ctxFor(sql));
      const [A, B, C] = actual;
      const outcome = (p: typeof A, rel: string) => p!.report.files.find((f) => f.file === `${D}/${rel}`)!;

      // A: three new pages; English and every complete translation published, c German incomplete and unpublished
      expect(A!.report.errors).toEqual([]);
      expect(A!.report.files.filter((f) => f.outcome === "created")).toHaveLength(3);
      for (const f of ["a.md", "b.md", "c.md", "de/a.md", "de/b.md", "zh-cn/a.md", "zh-cn/b.md", "zh-cn/c.md"]) {
        expect(outcome(A, f).published, f).toBe(true);
      }
      expect(outcome(A, "de/c.md").published).toBe(false);
      expect(A!.state.documents.map((d) => d.slug)).toEqual(["a", "b", "c"]);

      // B: a German edited, saved and not published
      expect(outcome(B, "de/a.md")).toMatchObject({ outcome: "updated", published: false });

      // C: b German saved and published; a German (pending draft from B) published
      expect(outcome(C, "de/b.md")).toMatchObject({ outcome: "updated", published: true });
      expect(outcome(C, "de/a.md")).toMatchObject({ outcome: "updated", published: true });

      if (process.env.UPDATE_GOLDEN === "1") {
        const generatedFromCommit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
        fs.mkdirSync(path.dirname(goldenPath), { recursive: true });
        fs.writeFileSync(goldenPath, JSON.stringify({ generatedFromCommit, phases: actual }, null, 2) + "\n");
        return;
      }
      const golden = JSON.parse(fs.readFileSync(goldenPath, "utf8")) as { generatedFromCommit: string; phases: unknown };
      expect(actual).toEqual(golden.phases);
    });
  });

  // The scenario re-imports one project root, so phases B and C run on the cache phase A wrote. Its 9 files (3 English
  // pages, each with de and zh-cn) all go through the cache. A misses all 9. B changes only de/a.md (the miss) and
  // rebuilds nothing: de/c.md is a pending DRAFT_HUMAN draft, but B does not publish. C changes only de/b.md (the miss)
  // and publishes, so the two pending DRAFT_HUMAN drafts are rebuilt before they are decided: de/a.md (B's draft,
  // published) and de/c.md (empty title, held back as incomplete). The English pages never change, but each locale
  // file that can be published reads its English page's real values (spec 6.8), so C also rebuilds the English pages
  // a, b and c (5 in all) and B, which publishes nothing, rebuilds none.
  for (const extra of [{ cache: true }, { cache: true, cacheVerify: true }]) {
    test(`with ${JSON.stringify(extra)} the three phases leave the same golden end state`, async () => {
      await withTestDb(async (sql) => {
        await migrate(sql);
        const seen: Array<[string, CacheDetails]> = [];
        const actual = await runScenario(sql, ctxFor(sql), extra, (name, r) => { seen.push([name, r.starlight!.cache]); });
        const golden = JSON.parse(fs.readFileSync(goldenPath, "utf8")) as { generatedFromCommit: string; phases: unknown };
        expect(actual).toEqual(golden.phases);
        expect(seen).toEqual(expectedCache(actual.map((p) => p.name)));
      });
    });
  }
});

/** The `details.cache` of each phase of the scenario with the cache on (see the comment above the cache arms). */
function expectedCache(names: string[]): Array<[string, CacheDetails]> {
  const [a, b, c] = names as [string, string, string];
  return [
    [a, { enabled: true, hits: 0, misses: 9, rebuilt: 0, note: null }],
    [b, { enabled: true, hits: 8, misses: 1, rebuilt: 0, note: null }],
    [c, { enabled: true, hits: 8, misses: 1, rebuilt: 5, note: null }],
  ];
}
