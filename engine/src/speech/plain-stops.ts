// The speech service guesses the language of every phrase, and on a short one it often guesses wrong: an English "OK, this is it."
// then comes back as "OK，this is it。", with the wide stops of Chinese and Japanese and no space after them, so two words are read
// as one. Where a line holds no letter of a script that writes such stops, they are written the way the rest of the line is.

const WIDE_STOP = /[，、。．？！：；]/u;
const WRITES_WIDE_STOPS = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Bopomofo}]/u;
const LETTER = /\p{L}/u;
const PLAIN: Record<string, string> = { '，': ',', '、': ',', '。': '.', '．': '.', '？': '?', '！': '!', '：': ':', '；': ';' };

/** `text` with the stops of its own script; `line` is the whole line when `text` is one word of it. */
export function plainStops(text: string, line: string = text): string {
  if (!WIDE_STOP.test(text) || WRITES_WIDE_STOPS.test(line) || !LETTER.test(line)) return text;
  return text.replace(/([，、。．？！：；])(?=(\p{L})?)/gu, (_, stop: string, next: string | undefined) => PLAIN[stop]! + (next ? ' ' : ''));
}

/** A service message whose `text` and words carry the stops of their own script. */
export function withPlainStops<M extends Record<string, unknown>>(message: M): M {
  const words = Array.isArray(message.words) ? message.words as ({ text?: unknown } | null)[] : [];
  const line = typeof message.text === 'string' ? message.text : words.map((w) => (typeof w?.text === 'string' ? w.text : '')).join(' ');
  if (!WIDE_STOP.test(line)) return message;
  return { ...message, ...(typeof message.text === 'string' ? { text: plainStops(message.text) } : {}),
    ...(Array.isArray(message.words) ? { words: words.map((w) => (typeof w?.text === 'string' ? { ...w, text: plainStops(w.text, line) } : w)) } : {}) };
}
