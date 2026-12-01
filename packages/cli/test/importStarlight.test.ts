import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { getDocument, migrate, publish, saveDraft } from "@mogging/core";
import type { Sql } from "postgres";
import { run } from "../src/run.js";
import { withTestDb } from "./db.js";
import { connectionOver, testDeps } from "./fixtures.js";
import { ASTRO_ROOT_DE_ZH, page, starlightConfig, starlightDeps, starlightProject } from "./starlightFixtures.js";

/** A per-test schema with the migrations applied. */
const withDb = (fn: (sql: Sql) => Promise<void>) =>
  withTestDb(async (sql) => {
    await migrate(sql);
    await fn(sql);
  });

const D = "src/content/docs";
const ctxOf = (sql: Sql) => ({ sql, config: starlightConfig, actor: "test" });

/** Runs the CLI over a Starlight project and returns the exit code and both streams. */
async function go(sql: Sql, root: string, args: string[], cwd: string = root) {
  const t = starlightDeps(sql, root, { cwd });
  const code = await run(args, t);
  return { code, out: t.stdout(), err: t.stderr() };
}

/** `getDocument` also returns a soft-deleted document (with `deletedAt` set); `null` means it never existed. */
async function state(sql: Sql, slug: string): Promise<"live" | "deleted" | "absent"> {
  const doc = await getDocument(ctxOf(sql), { collection: "docs", slug });
  if (doc === null) return "absent";
  return doc.deletedAt === null ? "live" : "deleted";
}

const write = (root: string, rel: string, text: string): void => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};

const lines = (out: string): string[] => out.split("\n").filter((l) => l !== "");

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("mogging import in a Starlight project", () => {
  test("a plain import imports the docs folder and publishes English", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({
        [`${D}/a.md`]: page("Intro"),
        [`${D}/de/a.md`]: page("Einleitung"),
        "astro.config.mjs": ASTRO_ROOT_DE_ZH,
      });
      const r = await go(sql, root, ["import"]);
      expect(r.code).toBe(0);
      expect(lines(r.out)).toContain(`created ${D}/a.md`);
      // the brief says `created` for the locale file too; the SDK reports a locale file as `updated` (importStarlight.ts, planLocales)
      expect(lines(r.out)).toContain(`updated ${D}/de/a.md`);
      expect(lines(r.out).filter((l) => l.startsWith("warning:"))).toEqual([]);
      const doc = (await getDocument(ctxOf(sql), { collection: "docs", slug: "a" }))!;
      expect(doc.locales["en"]?.published).not.toBeNull();
      expect(doc.locales["de"]?.published).not.toBeNull();
    });
  });

  test("a directory argument in a Starlight project is exit 2", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/a.md`]: page("Intro") });
      const r = await go(sql, root, ["import", D]);
      expect(r.code).toBe(2);
      expect(r.err).toContain("imports from its docs folder");
      expect(r.err).toContain(`(${D})`);
    });
  });

  test("Starlight flags in a generic project are exit 2 naming the export", async () => {
    await withDb(async (sql) => {
      const dir = mkdtempSync(join(tmpdir(), "mogging-cli-generic-"));
      dirs.push(dir);
      for (const args of [
        ["import", dir, "--prune"],
        ["import", dir, "--dry-run"],
        ["import", dir, "--accept-new-and-gone"],
        ["import", dir, "--restore", "x"],
      ]) {
        const t = testDeps(sql);
        expect(await run(args, t)).toBe(2);
        expect(t.stderr()).toContain("needs a Starlight project");
        expect(t.stderr()).toContain(`--${args[2]!.replace(/^--/, "")}`);
      }
      const none = testDeps(sql);
      expect(await run(["import"], none)).toBe(2);
      expect(none.stderr()).toContain("import: missing argument");
    });
  });

  test("a plain --prune deletes a gone page", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/a.md`]: page("A"), [`${D}/b.md`]: page("B") });
      expect((await go(sql, root, ["import"])).code).toBe(0);
      rmSync(join(root, D, "b.md"));
      const r = await go(sql, root, ["import", "--prune"]);
      expect(r.code).toBe(0);
      expect(lines(r.out)).toContain("pruned b");
      expect(await state(sql, "b")).toBe("deleted");
      expect(await state(sql, "a")).toBe("live");
    });
  });

  test("an ambiguous stop lists both sides without a command", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/a.md`]: page("A"), [`${D}/c.md`]: page("C") });
      expect((await go(sql, root, ["import"])).code).toBe(0);
      rmSync(join(root, D, "a.md"));
      rmSync(join(root, D, "c.md"));
      write(root, `${D}/b.md`, page("B"));
      const r = await go(sql, root, ["import"]);
      expect(r.code).toBe(1);
      expect(r.out).toContain("stopped: 2 page(s) gone and 1 new file(s); nothing was created or pruned");
      expect(lines(r.out)).toContain('  gone a "A"');
      expect(lines(r.out)).toContain('  gone c "C"');
      expect(lines(r.out)).toContain(`  new ${D}/b.md "B"`);
      expect(r.out).toContain("pair them with mogging rename <old> <new>, or pass --accept-new-and-gone");
      expect(r.out).not.toContain("run:");
    });
  });

  test("a dry run predicts the stop's exit 4 and changes nothing", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/a.md`]: page("A"), [`${D}/c.md`]: page("C") });
      expect((await go(sql, root, ["import"])).code).toBe(0);
      renameSync(join(root, D, "a.md"), join(root, D, "b.md"));
      write(root, `${D}/c.md`, page("C edited"));
      const r = await go(sql, root, ["import", "--dry-run"]);
      expect(r.code).toBe(4);
      expect(lines(r.out)[0]).toBe("dry run: nothing was written");
      expect(lines(r.out)).toContain(`updated ${D}/c.md`);
      expect(r.out).toContain("run: mogging rename a b");
      const c = (await getDocument(ctxOf(sql), { collection: "docs", slug: "c" }))!;
      expect(c.locales["en"]?.published?.data["title"]).toBe("C");
    });
  });

  test("a dry run predicts the ambiguous stop's exit 1 and changes nothing", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/a.md`]: page("A"), [`${D}/c.md`]: page("C") });
      expect((await go(sql, root, ["import"])).code).toBe(0);
      rmSync(join(root, D, "a.md"));
      rmSync(join(root, D, "c.md"));
      write(root, `${D}/b.md`, page("B"));
      const r = await go(sql, root, ["import", "--dry-run"]);
      expect(r.code).toBe(1);
      expect(lines(r.out)).toContain(`skipped ${D}/b.md`);
      expect(await state(sql, "b")).toBe("absent");
      expect(await state(sql, "a")).toBe("live");
      expect(await state(sql, "c")).toBe("live");
    });
  });

  test("--dry-run writes nothing and says so", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/a.md`]: page("A"), [`${D}/de/a.md`]: page("A de") });
      const r = await go(sql, root, ["import", "--dry-run"]);
      expect(r.code).toBe(0);
      expect(lines(r.out)[0]).toBe("dry run: nothing was written");
      expect(lines(r.out)).toContain(`created ${D}/a.md`);
      const [{ n }] = await sql<{ n: number }[]>`select count(*)::int as n from documents`;
      expect(n).toBe(0);
    });
  });

  test("the safety stop with other files imported exits 4 and prints the command", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/a.md`]: page("A"), [`${D}/c.md`]: page("C") });
      expect((await go(sql, root, ["import"])).code).toBe(0);
      renameSync(join(root, D, "a.md"), join(root, D, "b.md"));
      write(root, `${D}/c.md`, page("C edited"));
      const text = await go(sql, root, ["import"]);
      expect(text.code).toBe(4);
      expect(lines(text.out)).toContain("run: mogging rename a b");
      expect(lines(text.out)).toContain(`updated ${D}/c.md`);
      expect(lines(text.out)).toContain(`skipped ${D}/b.md`);
      // a stop changes nothing else: the gone page is still there
      expect(await state(sql, "a")).toBe("live");
      expect(await state(sql, "b")).toBe("absent");

      write(root, `${D}/c.md`, page("C edited again"));
      const json = await go(sql, root, ["import", "--json"]);
      expect(json.code).toBe(4);
      const doc = JSON.parse(json.out);
      expect(doc.ok).toBe(true);
      expect(doc.partial).toBe(true);
      expect(doc.data.starlight.stop.command).toBe("mogging rename a b");
    });
  });

  test("a safety stop with nothing else exits 1 with ImportStopped", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/a.md`]: page("A") });
      expect((await go(sql, root, ["import"])).code).toBe(0);
      renameSync(join(root, D, "a.md"), join(root, D, "b.md"));
      const text = await go(sql, root, ["import"]);
      expect(text.code).toBe(1);
      expect(text.err).toContain("rename safety stop: nothing was imported");
      const json = await go(sql, root, ["import", "--json"]);
      expect(json.code).toBe(1);
      const doc = JSON.parse(json.out);
      expect(doc.ok).toBe(false);
      expect(doc.error.code).toBe("ImportStopped");
    });
  });

  test("a safety stop where every other file is unchanged exits 1", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/a.md`]: page("A"), [`${D}/c.md`]: page("C") });
      expect((await go(sql, root, ["import"])).code).toBe(0);
      renameSync(join(root, D, "a.md"), join(root, D, "b.md"));
      const r = await go(sql, root, ["import"]);
      expect(lines(r.out)).toContain(`unchanged ${D}/c.md`);
      expect(r.code).toBe(1);
      expect(r.err).toContain("rename safety stop: nothing was imported");
    });
  });

  test("a behind locale file is reported", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/a.md`]: page("A"), [`${D}/de/a.md`]: page("Eins") });
      expect((await go(sql, root, ["import"])).code).toBe(0);
      const doc = (await getDocument(ctxOf(sql), { collection: "docs", slug: "a" }))!;
      await saveDraft(ctxOf(sql), { docId: doc.id, locale: "de", data: { title: "Zwei" } });
      await publish(ctxOf(sql), { docId: doc.id, locale: "de" });
      const r = await go(sql, root, ["import"]);
      expect(r.code).toBe(0);
      expect(lines(r.out)).toContain(`behind ${D}/de/a.md`);
    });
  });

  test("an unsupported extension is reported once", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/a.md`]: page("A"), [`${D}/b.markdown`]: page("B") });
      const r = await go(sql, root, ["import"]);
      expect(r.code).toBe(0);
      expect(lines(r.out).filter((l) => l.includes("does not import"))).toHaveLength(1);
    });
  });

  test("astro warnings reach --json", async () => {
    await withDb(async (sql) => {
      const drifted = ASTRO_ROOT_DE_ZH.replace(/\s*"zh-cn": \{[^}]*\},/, "");
      expect(drifted).not.toContain("zh-cn");
      const root = starlightProject({ [`${D}/a.md`]: page("A"), "astro.config.mjs": drifted });
      const r = await go(sql, root, ["import", "--json"]);
      expect(r.code).toBe(0);
      const doc = JSON.parse(r.out);
      expect(doc.data.warnings[0].file).toBe("astro.config.mjs");
    });
  });

  test("--accept-new-and-gone creates the new page", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/a.md`]: page("A"), [`${D}/c.md`]: page("C") });
      expect((await go(sql, root, ["import"])).code).toBe(0);
      rmSync(join(root, D, "a.md"));
      write(root, `${D}/b.md`, page("B"));
      const r = await go(sql, root, ["import", "--accept-new-and-gone"]);
      expect(r.code).toBe(0);
      expect(lines(r.out)).toContain(`created ${D}/b.md`);
      expect(r.out).not.toContain("pruned");
      expect(await state(sql, "b")).toBe("live");
      expect(await state(sql, "a")).toBe("live");
    });
  });

  test("--accept-new-and-gone with --prune also deletes the gone page", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/d.md`]: page("D"), [`${D}/e.md`]: page("E") });
      expect((await go(sql, root, ["import"])).code).toBe(0);
      rmSync(join(root, D, "d.md"));
      write(root, `${D}/f.md`, page("F"));
      const r = await go(sql, root, ["import", "--accept-new-and-gone", "--prune"]);
      expect(r.code).toBe(0);
      expect(lines(r.out)).toContain(`created ${D}/f.md`);
      expect(lines(r.out)).toContain("pruned d");
      expect(await state(sql, "d")).toBe("deleted");
      expect(await state(sql, "f")).toBe("live");
    });
  });

  test("--restore takes a path relative to the working directory", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/a.md`]: page("A"), [`${D}/de/a.md`]: page("Eins") });
      expect((await go(sql, root, ["import"])).code).toBe(0);
      const doc = (await getDocument(ctxOf(sql), { collection: "docs", slug: "a" }))!;
      await saveDraft(ctxOf(sql), { docId: doc.id, locale: "de", data: { title: "Zwei" } });
      await publish(ctxOf(sql), { docId: doc.id, locale: "de" });
      const cwd = join(root, D);
      const config = join(root, "mogging.config.ts");

      const bad = await go(sql, root, ["import", "--config", config, "--restore", "../../../../elsewhere.md"], cwd);
      expect(bad.code).toBe(2);
      expect(bad.err).toContain("--restore ../../../../elsewhere.md is outside the project");

      const r = await go(sql, root, ["import", "--config", config, "--restore", "de/a.md"], cwd);
      expect(r.err).not.toContain("no locale file");
      expect(r.out).not.toContain("no locale file");
      expect(r.code).toBe(0);
      const after = (await getDocument(ctxOf(sql), { collection: "docs", slug: "a" }))!;
      expect(after.locales["de"]?.draft?.state).toBe("DRAFT_HUMAN");
      expect(after.locales["de"]?.draft?.data["title"]).toBe("Eins");
    });
  });

  /** Imports pages `a` and `b` (each with a German file), then publishes a different German title for both. */
  async function restoreSetup(sql: Sql) {
    const root = starlightProject({
      [`${D}/a.md`]: page("A"), [`${D}/de/a.md`]: page("Eins"),
      [`${D}/b.md`]: page("B"), [`${D}/de/b.md`]: page("Zwei"),
    });
    expect((await go(sql, root, ["import"])).code).toBe(0);
    for (const slug of ["a", "b"]) {
      const doc = (await getDocument(ctxOf(sql), { collection: "docs", slug }))!;
      await saveDraft(ctxOf(sql), { docId: doc.id, locale: "de", data: { title: "Geaendert" } });
      await publish(ctxOf(sql), { docId: doc.id, locale: "de" });
    }
    return root;
  }
  const germanTitle = async (sql: Sql, slug: string): Promise<unknown> =>
    (await getDocument(ctxOf(sql), { collection: "docs", slug }))!.locales["de"]?.draft?.data["title"];

  test("--restore ./de/a.md reaches the SDK as src/content/docs/de/a.md", async () => {
    await withDb(async (sql) => {
      const root = await restoreSetup(sql);
      const cwd = join(root, D);
      const r = await go(sql, root, ["import", "--config", join(root, "mogging.config.ts"), "--restore", "./de/a.md"], cwd);
      expect(r.code).toBe(0);
      expect(r.err + r.out).not.toContain("no locale file");
      expect(await germanTitle(sql, "a")).toBe("Eins");
      expect(await germanTitle(sql, "b")).toBeUndefined(); // b was not named, so it was not restored
    });
  });

  test("--restore with an absolute path inside the project reaches the SDK project-relative", async () => {
    await withDb(async (sql) => {
      const root = await restoreSetup(sql);
      const config = join(root, "mogging.config.ts");
      const r = await go(sql, root, ["import", "--config", config, "--restore", join(root, D, "de", "a.md")], join(root, D, "de"));
      expect(r.code).toBe(0);
      expect(r.err + r.out).not.toContain("no locale file");
      expect(await germanTitle(sql, "a")).toBe("Eins");
    });
  });

  test("two --restore values are both passed", async () => {
    await withDb(async (sql) => {
      const root = await restoreSetup(sql);
      const r = await go(sql, root, ["import", "--restore", `${D}/de/a.md`, "--restore", `./${D}/de/b.md`]);
      expect(r.code).toBe(0);
      expect(r.err + r.out).not.toContain("no locale file");
      expect(await germanTitle(sql, "a")).toBe("Eins");
      expect(await germanTitle(sql, "b")).toBe("Zwei");
    });
  });

  test("a file named ..x.md inside the project is accepted by --restore", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/a.md`]: page("A"), "..x.md": "x" });
      const r = await go(sql, root, ["import", "--restore", "..x.md"]);
      expect(r.err).not.toContain("is outside the project");
      expect(r.code).not.toBe(2);
    });
  });

  test("--restore . (the project root itself) is exit 2", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/a.md`]: page("A") });
      const r = await go(sql, root, ["import", "--restore", "."]);
      expect(r.code).toBe(2);
      expect(r.err).toContain(`--restore . is outside the project ${root}`);
    });
  });

  test("an empty docs folder is exit 1", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/.keep`]: "" });
      const r = await go(sql, root, ["import"]);
      expect(r.code).toBe(1);
      expect(r.err).toContain("no source file found");
    });
  });

  test("locale drift is warned, an unreadable config once", async () => {
    await withDb(async (sql) => {
      const drifted = ASTRO_ROOT_DE_ZH.replace(/\s*"zh-cn": \{[^}]*\},/, "");
      const a = starlightProject({ [`${D}/a.md`]: page("A"), "astro.config.mjs": drifted });
      const r1 = await go(sql, a, ["import"]);
      expect(lines(r1.out)).toContain(
        `warning: astro.config.mjs: locale "zh-CN" (folder zh-cn) is not in Starlight's locales`,
      );

      const unreadable = `import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";
const L = { root: { label: "English", lang: "en" } };
export default defineConfig({ integrations: [starlight({ title: "Docs", locales: L })] });
`;
      const b = starlightProject({ [`${D}/a.md`]: page("A"), "astro.config.mjs": unreadable });
      const r2 = await go(sql, b, ["import"]);
      expect(r2.code).toBe(0);
      expect(lines(r2.out).filter((l) => l.startsWith("warning: astro.config: could not be read statically"))).toHaveLength(1);
    });
  });

  test("the project root is the config's folder", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/a.md`]: page("A") });
      const r = await go(sql, root, ["import", "--config", join(root, "mogging.config.ts")], join(root, "src"));
      expect(r.code).toBe(0);
      expect(lines(r.out)).toContain(`created ${D}/a.md`);
    });
  });
});

describe("mogging import --concurrency", () => {
  const CLAMP = "concurrency: 1 of 4 (the pool allows 1)";

  test("0, 9 and x are exit 2 with a usage message and connect nothing", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/a.md`]: page("A"), "astro.config.mjs": ASTRO_ROOT_DE_ZH });
      const expected: Record<string, string> = {
        "0": "--concurrency must be at least 1, got 0",
        "9": "--concurrency must be at most 8, got 9",
        x: '--concurrency must be a whole number, got "x"',
      };
      for (const [value, message] of Object.entries(expected)) {
        let connected = false;
        const t = starlightDeps(sql, root, {
          connect: () => {
            connected = true;
            throw new Error("connected");
          },
        });
        expect(await run(["import", "--concurrency", value], t)).toBe(2);
        expect(t.stderr()).toContain(message);
        expect(connected).toBe(false);
      }
    });
  });

  test("a generic project is told --concurrency needs a Starlight project, like --prune", async () => {
    await withDb(async (sql) => {
      const dir = mkdtempSync(join(tmpdir(), "mogging-cli-generic-"));
      dirs.push(dir);
      const errs: string[] = [];
      for (const flag of [["--prune"], ["--concurrency", "3"]]) {
        const t = testDeps(sql);
        expect(await run(["import", dir, ...flag], t)).toBe(2);
        errs.push(t.stderr().replace(/ in \S+mogging\.config\.ts\)/, " in <config>)"));
      }
      expect(errs[1]).toContain("import: --concurrency needs a Starlight project (an `export const starlight` in ");
      expect(errs[1]!.replace("--concurrency", "--prune")).toBe(errs[0]);
    });
  });

  test("the default 4 on the test pool (max 1) prints the clamp line as the first line", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/a.md`]: page("A"), "astro.config.mjs": ASTRO_ROOT_DE_ZH });
      const r = await go(sql, root, ["import"]);
      expect(r.code).toBe(0);
      expect(lines(r.out)).toEqual([CLAMP, `created ${D}/a.md`]);
    });
  });

  test("--dry-run prints the clamp line directly after the dry-run line", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/a.md`]: page("A"), "astro.config.mjs": ASTRO_ROOT_DE_ZH });
      const r = await go(sql, root, ["import", "--dry-run"]);
      expect(r.code).toBe(0);
      expect(lines(r.out)).toEqual(["dry run: nothing was written", CLAMP, `created ${D}/a.md`]);
    });
  });

  test("--concurrency 1 prints no clamp line", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/a.md`]: page("A"), "astro.config.mjs": ASTRO_ROOT_DE_ZH });
      const r = await go(sql, root, ["import", "--concurrency", "1"]);
      expect(r.code).toBe(0);
      expect(r.out).not.toContain("concurrency:");
      expect(lines(r.out)).toEqual([`created ${D}/a.md`]);
    });
  });

  test("a pool that allows the request prints no clamp line", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/a.md`]: page("A"), [`${D}/b.md`]: page("B"), "astro.config.mjs": ASTRO_ROOT_DE_ZH });
      const wide = new Proxy(connectionOver(sql), {
        get: (target, prop, receiver) =>
          prop === "options" ? { ...(target as unknown as { options: object }).options, max: 8 } : Reflect.get(target, prop, receiver),
      });
      const t = starlightDeps(sql, root, { connect: () => wide });
      expect(await run(["import", "--concurrency", "3"], t)).toBe(0);
      expect(t.stdout()).not.toContain("concurrency:");
    });
  });

  test("a pool of unknown size prints the unknown reason", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/a.md`]: page("A"), "astro.config.mjs": ASTRO_ROOT_DE_ZH });
      const unknown = new Proxy(connectionOver(sql), {
        get: (target, prop, receiver) => (prop === "options" ? {} : Reflect.get(target, prop, receiver)),
      });
      const t = starlightDeps(sql, root, { connect: () => unknown });
      expect(await run(["import", "--concurrency", "2"], t)).toBe(0);
      expect(lines(t.stdout())[0]).toBe("concurrency: 1 of 2 (the pool size is unknown)");
    });
  });

  test("--json carries starlight.concurrency", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/a.md`]: page("A"), "astro.config.mjs": ASTRO_ROOT_DE_ZH });
      const r = await go(sql, root, ["import", "--json"]);
      expect(r.code).toBe(0);
      expect(JSON.parse(r.out).data.starlight.concurrency).toEqual({
        requested: 4,
        effective: 1,
        limit: "pool",
        poolMax: 1,
      });
      const one = await go(sql, root, ["import", "--json", "--concurrency", "1"]);
      expect(JSON.parse(one.out).data.starlight.concurrency).toEqual({
        requested: 1,
        effective: 1,
        limit: "pool",
        poolMax: 1,
      });
    });
  });
});

describe("mogging import --no-cache", () => {
  const CACHE_FILE = ".mogging/cache/import.json";
  const REUSED = /^cache: (\d+) of (\d+) files reused$/;
  const reuseLines = (out: string): string[] => lines(out).filter((l) => l.startsWith("cache:"));

  test("a generic project is told --no-cache needs a Starlight project, like --prune", async () => {
    await withDb(async (sql) => {
      const dir = mkdtempSync(join(tmpdir(), "mogging-cli-generic-"));
      dirs.push(dir);
      const errs: string[] = [];
      for (const flag of ["--prune", "--no-cache"]) {
        const t = testDeps(sql);
        expect(await run(["import", dir, flag], t)).toBe(2);
        errs.push(t.stderr().replace(/ in \S+mogging\.config\.ts\)/, " in <config>)"));
      }
      expect(errs[1]).toContain("import: --no-cache needs a Starlight project (an `export const starlight` in ");
      expect(errs[1]!.replace("--no-cache", "--prune")).toBe(errs[0]);
    });
  });

  test("the usage string lists [--no-cache]", async () => {
    await withDb(async (sql) => {
      const dir = mkdtempSync(join(tmpdir(), "mogging-cli-generic-"));
      dirs.push(dir);
      const t = testDeps(sql);
      expect(await run(["import"], t)).toBe(2);
      expect(t.stderr()).toContain("[--no-cache]");
    });
  });

  test("a first run prints no reuse line and the second prints N of N files reused", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/a.md`]: page("A"), [`${D}/de/a.md`]: page("Eins") });
      const first = await go(sql, root, ["import"]);
      expect(first.code).toBe(0);
      expect(reuseLines(first.out)).toEqual([]);
      const second = await go(sql, root, ["import"]);
      expect(second.code).toBe(0);
      const reuse = reuseLines(second.out);
      expect(reuse).toHaveLength(1);
      const m = REUSED.exec(reuse[0]!)!;
      expect(m).not.toBeNull();
      expect(Number(m[1])).toBeGreaterThan(0);
      expect(m[1]).toBe(m[2]);
    });
  });

  test("a partial hit prints hits of hits+misses, the denominator counting every loaded file", async () => {
    await withDb(async (sql) => {
      const files = {
        [`${D}/a.md`]: page("A"), [`${D}/b.md`]: page("B"), [`${D}/de/a.md`]: page("Eins"), [`${D}/de/b.md`]: page("Zwei"),
      };
      const root = starlightProject(files);
      expect((await go(sql, root, ["import"])).code).toBe(0);
      // One edited English file is a miss; every other file's bytes, `to` and `ext` are unchanged, so each one hits.
      const edited = [`${D}/a.md`];
      for (const f of edited) write(root, f, page("A edited"));
      const total = Object.keys(files).length;
      const misses = edited.length;
      const hits = total - misses;
      expect(hits).toBeGreaterThan(0);
      expect(misses).toBeGreaterThan(0);
      const second = await go(sql, root, ["import"]);
      expect(second.code).toBe(0);
      expect(reuseLines(second.out)).toEqual([`cache: ${hits} of ${total} files reused`]);
    });
  });

  test("the reuse line comes right after the concurrency line, before the file lines", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/a.md`]: page("A") });
      expect((await go(sql, root, ["import"])).code).toBe(0);
      const second = lines((await go(sql, root, ["import"])).out);
      expect(second[0]).toBe("concurrency: 1 of 4 (the pool allows 1)");
      expect(second[1]).toMatch(REUSED);
      expect(second[2]).toBe(`unchanged ${D}/a.md`);
    });
  });

  test("--no-cache prints no reuse line and leaves the cache file's bytes unchanged", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/a.md`]: page("A") });
      expect((await go(sql, root, ["import"])).code).toBe(0);
      const before = readFileSync(join(root, CACHE_FILE));
      write(root, `${D}/a.md`, page("A edited"));
      const r = await go(sql, root, ["import", "--no-cache"]);
      expect(r.code).toBe(0);
      expect(lines(r.out)).toContain(`updated ${D}/a.md`);
      expect(reuseLines(r.out)).toEqual([]);
      expect(readFileSync(join(root, CACHE_FILE)).equals(before)).toBe(true);
    });
  });

  test("a corrupt cache file prints its note as the last line", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/a.md`]: page("A") });
      expect((await go(sql, root, ["import"])).code).toBe(0);
      writeFileSync(join(root, CACHE_FILE), "{ not json");
      const r = await go(sql, root, ["import", "--json"]);
      const note = JSON.parse(r.out).data.starlight.cache.note as string;
      expect(typeof note).toBe("string");
      writeFileSync(join(root, CACHE_FILE), "{ not json");
      const text = await go(sql, root, ["import"]);
      expect(text.code).toBe(0);
      const all = lines(text.out);
      expect(all[all.length - 1]).toMatch(/^cache: \S/);
      expect(all[all.length - 1]).toBe(`cache: ${note}`);
      expect(all[all.length - 1]).not.toMatch(REUSED);
    });
  });

  test("a note is the last line, after warnings", async () => {
    await withDb(async (sql) => {
      const drifted = ASTRO_ROOT_DE_ZH.replace(/\s*"zh-cn": \{[^}]*\},/, "");
      const root = starlightProject({ [`${D}/a.md`]: page("A"), "astro.config.mjs": drifted });
      expect((await go(sql, root, ["import"])).code).toBe(0);
      writeFileSync(join(root, CACHE_FILE), "{ not json");
      const all = lines((await go(sql, root, ["import"])).out);
      const w = all.findIndex((l) => l.startsWith("warning:"));
      expect(w).toBeGreaterThanOrEqual(0);
      expect(w).toBeLessThan(all.length - 1);
      expect(all[all.length - 1]).toMatch(/^cache: /);
    });
  });

  test("a note is the last line, after the warnings and after the errors (spec 6.6)", async () => {
    await withDb(async (sql) => {
      const drifted = ASTRO_ROOT_DE_ZH.replace(/\s*"zh-cn": \{[^}]*\},/, "");
      const root = starlightProject({
        [`${D}/a.md`]: page("A"),
        // A body and no title: it parses, and fails at apply time because a published page needs its title.
        [`${D}/bad.md`]: "---\ndescription: nothing to call it\n---\nA body without a title\n",
        "astro.config.mjs": drifted,
      });
      expect((await go(sql, root, ["import"])).code, "the page that errors makes the first import fail").not.toBe(0);
      writeFileSync(join(root, CACHE_FILE), "{ not json");
      const r = await go(sql, root, ["import"]);
      const all = lines(r.out);
      const w = all.findIndex((l) => l.startsWith("warning:"));
      const e = all.findIndex((l) => l.startsWith("error:"));
      const c = all.findIndex((l) => l.startsWith("cache:"));
      expect(w, "a warning line").toBeGreaterThanOrEqual(0);
      expect(e, "an error line").toBeGreaterThanOrEqual(0);
      expect(all.filter((l) => l.startsWith("cache:")), "exactly one cache line, the note").toHaveLength(1);
      expect(c, "the note comes after the error").toBeGreaterThan(e);
      expect(c, "the note comes after the warning").toBeGreaterThan(w);
      expect(c, "the note is the last line").toBe(all.length - 1);
    });
  });

  test("--json carries starlight.cache with its five fields", async () => {
    await withDb(async (sql) => {
      const root = starlightProject({ [`${D}/a.md`]: page("A") });
      const first = JSON.parse((await go(sql, root, ["import", "--json"])).out).data.starlight.cache;
      expect(Object.keys(first).sort()).toEqual(["enabled", "hits", "misses", "note", "rebuilt"]);
      expect(first).toMatchObject({ enabled: true, hits: 0, note: null });
      const second = JSON.parse((await go(sql, root, ["import", "--json"])).out).data.starlight.cache;
      expect(Object.keys(second).sort()).toEqual(["enabled", "hits", "misses", "note", "rebuilt"]);
      expect(second.enabled).toBe(true);
      expect(second.hits).toBeGreaterThan(0);
      const off = JSON.parse((await go(sql, root, ["import", "--json", "--no-cache"])).out).data.starlight.cache;
      expect(Object.keys(off).sort()).toEqual(["enabled", "hits", "misses", "note", "rebuilt"]);
      expect(off).toEqual({ enabled: false, hits: 0, misses: 0, rebuilt: 0, note: null });
    });
  });
});
