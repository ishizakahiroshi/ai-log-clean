/**
 * Integer values on the command line (`--retention-days`, `--max-deletes`).
 *
 * `Number.parseInt` reads only the leading digits, so `7.5`, `7days` and
 * `1e3` would quietly become 7, 7 and 1, and a value past
 * Number.MAX_SAFE_INTEGER would be rounded. A mistyped value must stop the
 * command instead of changing which logs it cleans, so only plain ASCII
 * digits whose value a JS number holds exactly are accepted.
 */

/**
 * @param {unknown} raw  the option value as given
 * @param {{ min: number }} opts  smallest allowed value
 * @returns {number | null}  the integer, or null when the value is rejected
 */
export function parseCliInteger(raw, { min }) {
  const s = String(raw);
  if (!/^[0-9]+$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < min) return null;
  return n;
}
