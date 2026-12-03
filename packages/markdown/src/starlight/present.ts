/** Whether `v` is a plain mapping (not an array, not a `Date`). */
function isPlain(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);
}

/**
 * Whether a value holds something, the test the Starlight import applies to a union `value` field.
 *
 * @param v a canonical value, or `undefined` when absent.
 * @returns `false` for `undefined`, `null` and an empty mapping, otherwise `true`.
 */
export function present(v: unknown): boolean {
  return v !== undefined && v !== null && !(isPlain(v) && Object.keys(v).length === 0);
}
