// One form for a language code, whatever form a service sends: ElevenLabs documents both ISO 639-1 ("ja") and ISO 639-3 ("jpn"),
// Deepgram and Soniox send 639-1, a locale may carry a region ("en-US", "zh_CN"). Compared on their first two letters, "jpn" and
// "ja" differed ("jp"), so a Japanese line was translated into Japanese again; "spa", "por", "zho" the same. Every language goes
// through the same table; a code it does not know is kept as it is.

/** ISO 639-3 and 639-2/B codes of the languages the speech services transcribe, to their ISO 639-1 code. */
const TO_639_1: Record<string, string> = {
  afr: 'af', amh: 'am', ara: 'ar', hye: 'hy', arm: 'hy', asm: 'as', aze: 'az', bak: 'ba', eus: 'eu', baq: 'eu', bel: 'be', ben: 'bn',
  bos: 'bs', bre: 'br', bul: 'bg', mya: 'my', bur: 'my', cat: 'ca', zho: 'zh', chi: 'zh', cmn: 'zh', hrv: 'hr', ces: 'cs', cze: 'cs',
  dan: 'da', nld: 'nl', dut: 'nl', eng: 'en', est: 'et', fao: 'fo', fin: 'fi', fra: 'fr', fre: 'fr', glg: 'gl', kat: 'ka', geo: 'ka',
  deu: 'de', ger: 'de', ell: 'el', gre: 'el', guj: 'gu', hat: 'ht', hau: 'ha', haw: 'haw', heb: 'he', hin: 'hi', hun: 'hu', isl: 'is',
  ice: 'is', ibo: 'ig', ind: 'id', gle: 'ga', ita: 'it', jpn: 'ja', jav: 'jv', kan: 'kn', kaz: 'kk', khm: 'km', kor: 'ko', kir: 'ky',
  lao: 'lo', lat: 'la', lav: 'lv', lin: 'ln', lit: 'lt', ltz: 'lb', mkd: 'mk', mac: 'mk', mlg: 'mg', msa: 'ms', may: 'ms', mal: 'ml',
  mlt: 'mt', mri: 'mi', mao: 'mi', mar: 'mr', mon: 'mn', nep: 'ne', nor: 'no', nob: 'nb', nno: 'nn', oci: 'oc', ori: 'or', pus: 'ps',
  fas: 'fa', per: 'fa', pol: 'pl', por: 'pt', pan: 'pa', ron: 'ro', rum: 'ro', rus: 'ru', san: 'sa', srp: 'sr', sna: 'sn', snd: 'sd',
  sin: 'si', slk: 'sk', slo: 'sk', slv: 'sl', som: 'so', spa: 'es', sun: 'su', swa: 'sw', swe: 'sv', tgl: 'tl', fil: 'tl', tgk: 'tg',
  tam: 'ta', tat: 'tt', tel: 'te', tha: 'th', bod: 'bo', tib: 'bo', tur: 'tr', tuk: 'tk', ukr: 'uk', urd: 'ur', uzb: 'uz', vie: 'vi',
  cym: 'cy', wel: 'cy', xho: 'xh', yid: 'yi', yor: 'yo', zul: 'zu', sqi: 'sq', alb: 'sq', ful: 'ff', kin: 'rw', lug: 'lg', nya: 'ny',
  orm: 'om', que: 'qu', tir: 'ti', wol: 'wo', ast: 'ast', ceb: 'ceb', yue: 'yue',
};

/** The language's base code: lower case, region dropped, ISO 639-1 where one exists ("jpn" → "ja", "en-US" → "en", "zh_CN" → "zh"). */
export function langBase(code: string | undefined | null): string {
  const c = String(code ?? '').trim().toLowerCase().split(/[-_]/)[0] ?? '';
  return TO_639_1[c] ?? c;
}

/** Languages a service speaks or hears that the system's own list has no name for. */
const NAMES: Record<string, string> = { bci: 'Baoulé', bhb: 'Bhili', gcf: 'Guadeloupean Creole', ryu: 'Okinawan' };
const SYSTEM_NAMES = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'code' });

/** A language's English name, for the window and for a prompt; the code itself when nobody names it. */
export function langTitle(tag: string): string {
  try { return NAMES[tag] ?? SYSTEM_NAMES.of(tag) ?? tag; } catch { return tag; }
}
