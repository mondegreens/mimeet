// The translator now and then writes a letter as the two characters its UTF-8 bytes spell in an old code page ("SĂ­" or "SΓ­" for "Sí"),
// and a voice reads both of them. A text that turns back into valid UTF-8 as a whole was written that way, and any other text fails the
// strict decoding. A short word may pass it by chance ("Ні" spells an archaic Greek letter, "Spaß…" one of the N'Ko script), so what
// comes out must be writing: a letter or mark of common use, or several letters of another script.

const PAGES = ['windows-1252', 'iso-8859-2', 'iso-8859-7', 'windows-1251'].map((name) => {
  const page = new TextDecoder(name);
  return new Map<string, number>(Array.from({ length: 256 }, (_, byte) => [page.decode(Uint8Array.of(byte)), byte]));
});
const ASCII_END = 128, NO_BREAK_SPACE = 0xa0, LEADS = { first: 0xc2, last: 0xf4 };
const utf8 = new TextDecoder('utf-8', { fatal: true });

const COMMON = /[\u00a0-\u017f\u0386-\u03ce\u0401-\u045f\u0490\u0491\u2010-\u203a\u20ac]/u, OTHER = /[\u0590-\u1fff\u2c00-\u{10ffff}]/gu, UNREAL = /\p{C}/u, SEVERAL = 2;
const isWriting = (text: string): boolean => !UNREAL.test(text) && (COMMON.test(text) || (text.match(OTHER)?.length ?? 0) >= SEVERAL);

export function mended(text: string): string {
  const chars = Array.from(text);
  if (chars.every((c) => c.codePointAt(0)! < ASCII_END)) return text;
  for (const page of PAGES) {
    const bytes = chars.map((c) => page.get(c) ?? -1);
    // the second byte of "à" is a no-break space, and it comes as a plain one before the space between the words
    const whole = bytes.map((byte, i) => (chars[i] === ' ' && chars[i + 1] === ' ' && bytes[i - 1]! >= LEADS.first && bytes[i - 1]! <= LEADS.last ? NO_BREAK_SPACE : byte));
    if (whole.includes(-1)) continue;
    let read: string;
    try { read = utf8.decode(Uint8Array.from(whole)); } catch { continue; }
    if (isWriting(read)) return read;
  }
  return text;
}
