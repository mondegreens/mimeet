// Which recognizer carries a source. One rule for both sources and every language: a provider that can serve the call's languages
// and has its key outranks a preferred one that cannot; the saved preference stays the person's (this never writes it). While a lane
// is being translated, the recognizer that tells each clause as it is finished comes first, when it can serve the lane; voice setup
// alone is no input here, so it can never promote a provider. Deepgram Flux carries the microphone only when speech.mic_primary
// names it. Local recognition is the last resort and serves only the languages its model lists.
import type { RecognizerProvider, SourceKind, VoiceTunables } from './interfaces.ts';
import { parseTarget } from './language-tag.ts';

export type CloudProvider = Exclude<RecognizerProvider, 'local'>;
/** What is known of a provider serving a language: from the route manifest; 'unknown' never disqualifies. */
export type Capability = 'capable' | 'incapable' | 'unknown';
export interface SourceCapabilities {
  cloud(provider: CloudProvider, kind: SourceKind, bcp47: string): Capability;
  /** the local model's listed languages, or null when local speech is not reachable */
  localLanguages(): readonly string[] | null;
}
export type ResolverInput = { kind: SourceKind; tunables: VoiceTunables; keys: Partial<Record<CloudProvider, boolean>>;
  /** the call's expected source languages (full tags); empty in an open-language call */
  languages: readonly string[];
  /** providers that refused or are down for this lane right now; they rank last until they recover */
  unavailable: ReadonlySet<CloudProvider>;
  capabilities: SourceCapabilities;
  /** the provider that can interpret the lane along with its speech, while the lane is translated */
  interpreter?: CloudProvider | null };
export type SourceChoice = { provider: RecognizerProvider | null; reason: 'interprets_along' | 'preferred' | 'preferred_incapable' | 'preferred_unavailable' | 'no_cloud_key' | 'local_last_resort' | 'none' };

const DEFAULT_ORDER: readonly CloudProvider[] = ['elevenlabs', 'soniox'];

function capableFor(c: SourceCapabilities, p: CloudProvider, kind: SourceKind, languages: readonly string[]): boolean {
  return languages.every((l) => c.cloud(p, kind, l) !== 'incapable');
}
export function resolveSource(i: ResolverInput): SourceChoice {
  const preferred: CloudProvider = i.kind === 'mic' ? i.tunables.speech.mic_primary : i.tunables.speech.remote_primary;
  // Flux is never a fallback: it is used only as the explicitly saved microphone preference
  const order = [preferred, ...DEFAULT_ORDER.filter((p) => p !== preferred)];
  const usable = (p: CloudProvider) => !!i.keys[p] && !i.unavailable.has(p) && capableFor(i.capabilities, p, i.kind, i.languages);
  if (i.interpreter && usable(i.interpreter)) return { provider: i.interpreter, reason: 'interprets_along' };
  if (usable(preferred)) return { provider: preferred, reason: 'preferred' };
  for (const p of order.slice(1)) if (usable(p)) {
    const why = !i.keys[preferred] ? 'no_cloud_key' : i.unavailable.has(preferred) ? 'preferred_unavailable' : 'preferred_incapable';
    return { provider: p, reason: why };
  }
  // the Mac's model is the last resort: for every language the call names when it names any, and for a call that names none (the
  // app offers a transcript with no keys); a named language the model does not list keeps a source gap instead
  const local = i.capabilities.localLanguages();
  if (local?.length && i.languages.every((l) => local.some((x) => sameBase(x, l)))) return { provider: 'local', reason: 'local_last_resort' };
  return { provider: null, reason: 'none' };
}
/** Language identity is the full tag; only the local model's own list is matched by its primary subtag, as the model lists bases. */
function sameBase(listed: string, tag: string): boolean {
  const a = parseTarget(listed), b = parseTarget(tag);
  return a !== null && b !== null && a.base === b.base;
}

/** Until a route manifest supplies evidence: nothing is known to be incapable, and the local model's list comes from local speech. */
export class OpenCapabilities implements SourceCapabilities {
  private local: readonly string[] | null = null;
  setLocalLanguages(languages: readonly string[] | null): void { this.local = languages; }
  cloud(): Capability { return 'unknown'; }
  localLanguages(): readonly string[] | null { return this.local; }
}
