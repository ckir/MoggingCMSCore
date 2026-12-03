import { hashValue } from "@mogging/core";
import type { Collection } from "@mogging/core";
import type { StarlightLayout } from "./layout.js";

/** The class of a Starlight locale file against a (document, locale)'s stored versions (spec 5.4). */
export type FileClass = "published" | "pending" | "behind" | "hand work";

type Rec = Record<string, unknown>;

const isEmptyObject = (v: unknown): boolean =>
  typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v).length === 0;

/** The union `value` fields of the layout (the per-locale values a follows-English toggle can suppress). */
function unionValues(layout: StarlightLayout): string[] {
  const out: string[] = [];
  for (const e of layout.entries) if (e.kind === "union") out.push(e.value);
  return out;
}

/** A copy of `rec` without the `drop` fields and with every top-level richText value's root mode set to `md`. */
function prepared(col: Collection, rec: Rec, drop: ReadonlySet<string>): Rec {
  const out: Rec = {};
  for (const [k, v] of Object.entries(rec)) {
    if (drop.has(k)) continue;
    const f = Object.hasOwn(col.fields, k) ? col.fields[k] : undefined;
    if (f !== undefined && f.kind === "richText" && typeof v === "object" && v !== null && !Array.isArray(v)
      && (v as Rec).type === "root") {
      out[k] = { ...(v as Rec), mode: "md" };
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * What the locale comparison needs from a file, so it can run without the file's values (spec 6.2, 6.3): the hash of
 * the file's values as the comparison sees them, and the union value names the comparison ignores.
 */
export type LocalizedDigest = {
  /** The canonical hash of the file's localized values after the `drop` fields are removed and every richText root mode is `md`. */
  compareHash: string;
  /** The sorted names of the suppressible union values the file lacks or holds as undefined, `null` or `{}`. */
  dropNames: string[];
};

/**
 * The digest of a locale file's localized values under the one comparison rule of spec 5.4. A suppressible union value
 * (a layout union's `value` field) that the file lacks or holds as `{}` is ignored on both sides, and the root `mode` of
 * every top-level richText value is set to `md` on both sides (the mode follows the file extension, not the content).
 * When no name in the drop set is an own key of `file` and no top-level richText root has a mode other than `md`, the
 * preparation changes nothing, so `compareHash` is `knownHash` when given, else `hashValue(file)`; otherwise it is the
 * hash of the prepared copy and `knownHash` is ignored. The file is never mutated.
 *
 * @param layout the validated Starlight layout.
 * @param col the collection the record belongs to.
 * @param file the localized values parsed from the file, normalized and un-rebased to canonical form.
 * @param knownHash `hashValue(file)` when the caller already has it (it is trusted, not checked).
 * @returns the digest.
 */
export function localizedDigest(layout: StarlightLayout, col: Collection, file: Rec, knownHash?: string): LocalizedDigest {
  const drop = new Set<string>();
  for (const name of unionValues(layout)) {
    if (!Object.hasOwn(file, name) || file[name] === undefined || file[name] === null || isEmptyObject(file[name])) {
      drop.add(name);
    }
  }
  const dropNames = [...drop].sort();
  let changes = false;
  for (const name of dropNames) if (Object.hasOwn(file, name)) changes = true;
  if (!changes) {
    for (const [k, v] of Object.entries(file)) {
      const f = Object.hasOwn(col.fields, k) ? col.fields[k] : undefined;
      if (f !== undefined && f.kind === "richText" && typeof v === "object" && v !== null && !Array.isArray(v)
        && (v as Rec).type === "root" && (v as Rec).mode !== "md") {
        changes = true;
        break;
      }
    }
  }
  return { compareHash: changes ? hashValue(prepared(col, file, drop)) : knownHash ?? hashValue(file), dropNames };
}

/**
 * Whether a file's digest equals a stored version's localized values under the comparison rule.
 *
 * @param col the collection the records belong to.
 * @param digest the file's `localizedDigest`.
 * @param version the localized values of a stored version, normalized.
 * @returns `true` when the version, prepared with the digest's drop names, hashes to the digest's `compareHash`.
 */
export function sameLocalizedDigest(col: Collection, digest: LocalizedDigest, version: Rec): boolean {
  return hashValue(prepared(col, version, new Set(digest.dropNames))) === digest.compareHash;
}

/**
 * The comparison rule of spec 5.4: whether a locale file's localized values equal a stored version's. The records are
 * compared by canonical hash and are never mutated. It is `localizedDigest` then `sameLocalizedDigest`.
 *
 * @param layout the validated Starlight layout.
 * @param col the collection the records belong to.
 * @param file the localized values parsed from the file, normalized and un-rebased to canonical form.
 * @param version the localized values of a stored version, normalized.
 * @returns `true` when both records hash equally under the rule.
 */
export function sameLocalized(layout: StarlightLayout, col: Collection, file: Rec, version: Rec): boolean {
  return sameLocalizedDigest(col, localizedDigest(layout, col, file), version);
}

/**
 * First classification pass from a digest: compares the file with the current published head, then the current draft head.
 *
 * @param col the collection the records belong to.
 * @param digest the file's `localizedDigest`.
 * @param heads the localized values of the (document, locale) published head and draft head, `null` when absent.
 * @returns `"published"`, `"pending"`, or `null` when the file needs the earlier-version pass.
 */
export function classifyHeadsByDigest(
  col: Collection, digest: LocalizedDigest,
  heads: { published: Rec | null; draft: Rec | null },
): "published" | "pending" | null {
  if (heads.published !== null && sameLocalizedDigest(col, digest, heads.published)) return "published";
  if (heads.draft !== null && sameLocalizedDigest(col, digest, heads.draft)) return "pending";
  return null;
}

/**
 * First classification pass: compares a file with the current published head, then the current draft head.
 *
 * @param layout the validated Starlight layout.
 * @param col the collection the records belong to.
 * @param file the file's localized values (normalized, canonical).
 * @param heads the localized values of the (document, locale) published head and draft head, `null` when absent.
 * @returns `"published"`, `"pending"`, or `null` when the file needs the earlier-version pass (`classifyEarlier`).
 */
export function classifyHeads(
  layout: StarlightLayout, col: Collection, file: Rec,
  heads: { published: Rec | null; draft: Rec | null },
): "published" | "pending" | null {
  return classifyHeadsByDigest(col, localizedDigest(layout, col, file), heads);
}

/**
 * Second classification pass, for a file `classifyHeads` returned `null` for.
 *
 * @param layout the validated Starlight layout.
 * @param col the collection the records belong to.
 * @param file the file's localized values (normalized, canonical).
 * @param earlier the localized values of the earlier published versions of the (document, locale).
 * @returns `"behind"` when the file equals one of them, otherwise `"hand work"`.
 */
export function classifyEarlier(
  layout: StarlightLayout, col: Collection, file: Rec, earlier: Rec[],
): "behind" | "hand work" {
  return earlier.some((v) => sameLocalized(layout, col, file, v)) ? "behind" : "hand work";
}

/**
 * Whether a stored value holds something: not absent, not an empty mapping, not a body tree without blocks.
 *
 * @param v a stored (canonical) value, or `undefined`.
 * @returns `false` for `undefined`, `null`, `{}` and a `root` node with no children.
 */
export function hasContent(v: unknown): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v === "object" && !Array.isArray(v) && !(v instanceof Date)) {
    const o = v as Rec;
    if (Object.keys(o).length === 0) return false;
    if (o["type"] === "root" && Array.isArray(o["children"]) && o["children"].length === 0) return false;
  }
  return true;
}

/**
 * The completeness rule of spec 5.4, shared by export and import: the localized fields a translation must hold
 * because the English page has them. A localized field is required when the collection marks it `required`, when it
 * is the body, or when the layout lists it in `requiredWhenSource`; it is missing when English holds it and the
 * translation does not.
 *
 * @param layout the validated Starlight layout.
 * @param col the collection the records belong to.
 * @param english the localized values of the English page's published head.
 * @param head the localized values of the translation (a published head, or a file's canonical values).
 * @returns the names of the missing fields, in the collection's field order.
 */
export function missingLocalized(layout: StarlightLayout, col: Collection, english: Rec, head: Rec): string[] {
  const out: string[] = [];
  for (const [name, f] of Object.entries(col.fields)) {
    if (!f.localized || !hasContent(english[name])) continue;
    if ((f.required || f.body || layout.requiredWhenSource.includes(name)) && !hasContent(head[name])) out.push(name);
  }
  return out;
}
