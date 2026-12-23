// Binding provider facts to durable source records. Identity is the provider's segment index or a persisted per-session ordinal,
// never text or sample position; word timing comes only from the provider (never from a sent cursor); a full language tag is kept
// next to the vendor's own code, and nothing is ever decided by a base-language comparison.
import { finalKey, sourceEventIdOfFinal, type CommitCause, type FinalId, type FinalLanguage, type FinalTiming, type MetadataRevision,
  type MetadataWord, type RecognizerProvider, type SourceFinal, type SourceRef, formatHostNs } from './interfaces.ts';
import type { ProviderWord } from './source-events.ts';
import { parseTarget } from './language-tag.ts';

/** The full tag a vendor code names: ISO 639-3 and 639-2/B codes some vendors send become the 639-1 form where one exists;
 *  region and script subtags are kept; an unknown code is kept as the vendor sent it. */
const ISO_639_3_TO_1: Readonly<Record<string, string>> = {
  afr: 'af', amh: 'am', ara: 'ar', hye: 'hy', arm: 'hy', asm: 'as', aze: 'az', bak: 'ba', eus: 'eu', baq: 'eu', bel: 'be', ben: 'bn', bos: 'bs',
  bre: 'br', bul: 'bg', mya: 'my', bur: 'my', cat: 'ca', zho: 'zh', chi: 'zh', hrv: 'hr', ces: 'cs', cze: 'cs', dan: 'da', nld: 'nl', dut: 'nl',
  eng: 'en', est: 'et', fao: 'fo', fin: 'fi', fra: 'fr', fre: 'fr', glg: 'gl', kat: 'ka', geo: 'ka', deu: 'de', ger: 'de', ell: 'el', gre: 'el',
  guj: 'gu', hat: 'ht', hau: 'ha', heb: 'he', hin: 'hi', hun: 'hu', isl: 'is', ice: 'is', ibo: 'ig', ind: 'id', gle: 'ga', ita: 'it', jpn: 'ja',
  jav: 'jv', kan: 'kn', kaz: 'kk', khm: 'km', kor: 'ko', kir: 'ky', lao: 'lo', lat: 'la', lav: 'lv', lin: 'ln', lit: 'lt', ltz: 'lb', mkd: 'mk',
  mac: 'mk', mlg: 'mg', msa: 'ms', may: 'ms', mal: 'ml', mlt: 'mt', mri: 'mi', mao: 'mi', mar: 'mr', mon: 'mn', nep: 'ne', nor: 'no', nob: 'nb',
  nno: 'nn', oci: 'oc', ori: 'or', pus: 'ps', fas: 'fa', per: 'fa', pol: 'pl', por: 'pt', pan: 'pa', ron: 'ro', rum: 'ro', rus: 'ru', san: 'sa',
  srp: 'sr', sna: 'sn', snd: 'sd', sin: 'si', slk: 'sk', slo: 'sk', slv: 'sl', som: 'so', spa: 'es', sun: 'su', swa: 'sw', swe: 'sv', tgk: 'tg',
  tam: 'ta', tat: 'tt', tel: 'te', tha: 'th', bod: 'bo', tib: 'bo', tur: 'tr', tuk: 'tk', ukr: 'uk', urd: 'ur', uzb: 'uz', vie: 'vi', cym: 'cy',
  wel: 'cy', xho: 'xh', yid: 'yi', yor: 'yo', zul: 'zu', sqi: 'sq', alb: 'sq', ful: 'ff', kin: 'rw', lug: 'lg', nya: 'ny', orm: 'om', que: 'qu',
  tir: 'ti', wol: 'wo', tgl: 'tl',
};
export function languageOf(vendorCode: string | null | undefined): FinalLanguage {
  const code = String(vendorCode ?? '').trim();
  if (!code) return { state: 'unknown' };
  const [first, ...rest] = code.replace(/_/g, '-').split('-');
  const primary = ISO_639_3_TO_1[first!.toLowerCase()] ?? first!.toLowerCase();
  const bcp47 = parseTarget([primary, ...rest].join('-'))?.bcp47 ?? code;
  return { state: 'known', bcp47, vendor_code: code };
}

export type FinalInput = { ref: SourceRef; provider: RecognizerProvider; ownerId: string; providerSession: string;
  segmentIndex?: number; ordinal?: number; text: string; languageCode: string | null; cause: CommitCause;
  /** provider word timing delivered with the commit, already in source samples */
  timing: FinalTiming };
export function buildFinal(i: FinalInput): SourceFinal {
  const id: FinalId = i.segmentIndex !== undefined
    ? { call_id: i.ref.call_id, source_kind: i.ref.source_kind, source_generation: i.ref.source_generation, provider_session: i.providerSession, provider_segment_index: i.segmentIndex }
    : { call_id: i.ref.call_id, source_kind: i.ref.source_kind, source_generation: i.ref.source_generation, provider_session: i.providerSession, persisted_final_ordinal: i.ordinal! };
  const key = finalKey(id);
  return { id, source_event_id: sourceEventIdOfFinal(key), immutable_text: i.text, source_ref: structuredClone(i.ref), timing: i.timing,
    language: languageOf(i.languageCode), provider: i.provider, owner_id: i.ownerId, commit_cause: i.cause };
}

/** Provider words in source frames of the session that heard them. */
export function metadataWords(words: ProviderWord[], sampleAt: (seconds: number) => number): MetadataWord[] {
  return words.map((w) => {
    const start = sampleAt(w.start_s), end = Math.max(start, sampleAt(w.end_s));
    return { text: w.text, start_frame: start, end_frame: end, type: w.type, speaker_id: w.speaker_id, logprob: w.logprob };
  });
}
/** The half-open span of the spoken words; null when none carries time (audio events and spacing are not speech). */
export function wordSpan(words: MetadataWord[]): { first: number; end_exclusive: number } | null {
  const spoken = words.filter((w) => w.type === 'word');
  if (!spoken.length) return null;
  return { first: Math.min(...spoken.map((w) => w.start_frame)), end_exclusive: Math.max(...spoken.map((w) => w.end_frame)) };
}
export function buildRevision(final: SourceFinal, revision: number, kind: MetadataRevision['kind'], fields: { words?: MetadataWord[];
  languageCode?: string | null; enrichedText?: string | null }, receivedHostNs: bigint): MetadataRevision {
  const language = fields.languageCode ? languageOf(fields.languageCode) : null;
  return { final: finalKey(final.id), revision, kind, ...(fields.words ? { words: fields.words } : {}),
    ...(language?.state === 'known' ? { language: { bcp47: language.bcp47, vendor_code: language.vendor_code } } : {}),
    ...(fields.enrichedText != null ? { enriched_text: fields.enrichedText } : {}), received_host_ns: formatHostNs(receivedHostNs) };
}
/** Enriched text differs only when its words differ; whitespace and Unicode normalization of the provider's rendering are not a conflict. */
export function textConflicts(committed: string, enriched: string | null | undefined): boolean {
  if (enriched == null) return false;
  const norm = (t: string) => t.normalize('NFC').replace(/\s+/g, ' ').trim();
  return norm(committed) !== norm(enriched);
}
