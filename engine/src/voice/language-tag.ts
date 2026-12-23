// The one reader of a language tag on the voice path. Case is made canonical and script and region are kept; no alias is replaced:
// `Intl` canonicalization would relabel tl as fil or mo as ro, and the voice path applies an alias only where the route manifest
// writes it with its evidence.

export type ParsedTarget = { bcp47: string; base: string; script: string | null; region: string | null };

/** language, optional script, optional region, optional variants (BCP-47 without extensions or private use) */
const TAG = /^([a-z]{2,3}|[a-z]{5,8})(?:-([a-z]{4}))?(?:-([a-z]{2}|\d{3}))?((?:-(?:[a-z\d]{5,8}|\d[a-z\d]{3}))*)$/i;

/** A full tag in canonical case with its parts, or null for an empty or malformed tag. */
export function parseTarget(code: string): ParsedTarget | null {
  const match = TAG.exec(code.trim());
  if (!match) return null;
  const base = match[1]!.toLowerCase();
  const script = match[2] ? match[2][0]!.toUpperCase() + match[2].slice(1).toLowerCase() : null;
  const region = match[3] ? match[3].toUpperCase() : null;
  const bcp47 = [base, script, region].filter((part) => part !== null).join('-') + (match[4] ?? '').toLowerCase();
  return { bcp47, base, script, region };
}
