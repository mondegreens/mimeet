// The person the copilot works for (config `owner`, Settings › General): the names others call them by (lowercase, every form,
// for the local cues) and the name the models and the transcript use. Nothing personal is built in: a fresh install has no
// names until Settings set them, and then the models call the person "Me".
// Prompts name the person with the token {OWNER}; the model client puts the name in at the boundary (models/anthropic.ts
// `call`), so a prompt written once at load time follows the name set later.
export const OWNER_NAMES: string[] = [];
export const OWNER_TOKEN = '{OWNER}';
let display = '';
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** names: every form others use for the person; name: how the person is written (default: the first Latin form, capitalised). */
export function setOwner(names: unknown, name?: unknown): void {
  const n = Array.isArray(names) ? names.map((x) => String(x).toLowerCase().trim()).filter(Boolean) : [];
  OWNER_NAMES.splice(0, OWNER_NAMES.length, ...n);
  const given = typeof name === 'string' ? name.trim() : '';
  display = given || (n.length ? cap(n.find((x) => /^[a-z]/.test(x)) ?? n[0]!) : '');
}
/** The person's name in prompts and transcript lines; "Me" when none is set. */
export const ownerName = (): string => display || 'Me';
/** A transcript line's speaker is the person (the transcript writes the person's lines under ownerName()). */
export const isOwner = (who: string): boolean => { const w = who.trim().toLowerCase(); return !!w && (w === ownerName().toLowerCase() || OWNER_NAMES.includes(w)); };
/** A request with every {OWNER} replaced by the person's name (system, messages, tool texts). */
export function withOwnerReq<T>(req: T): T {
  const s = JSON.stringify(req); if (!s || !s.includes(OWNER_TOKEN)) return req;
  return JSON.parse(s.split(OWNER_TOKEN).join(JSON.stringify(ownerName()).slice(1, -1))) as T;
}
// A process with no config (a test, a CLI run) may name the person in MC_OWNER_NAMES (a comma list); config wins later.
if (process.env.MC_OWNER_NAMES) setOwner(process.env.MC_OWNER_NAMES.split(','));
