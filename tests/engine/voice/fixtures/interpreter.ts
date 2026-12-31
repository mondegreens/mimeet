// A stand-in for the interpreting model, told apart by what the request holds: it says each word of the source in capitals, so that a
// test can count every word at the ear. It answers in the form the request asks for and in no other, its fields in the schema's order.
import type { AnthropicCall, AnthropicReply } from '../mock-vendors/anthropic.ts';

export type Asked = { kind: 'piece' | 'finished' | 'check' | 'whole'; words: string; after: string; ended: boolean; said: string; source: string; refused: boolean; /** the request says whether the words may be kept for the next ones; one that does not has no way to keep them */ mayWait: boolean | null };
export function asked(call: AnthropicCall): Asked {
  const d = JSON.parse(call.userText) as Record<string, unknown>, text = (k: string): string => (typeof d[k] === 'string' ? d[k] : '');
  const kind = 'said' in d ? 'check' : 'coming_words' in d && !('may_wait' in d) ? 'piece' : 'new_words' in d ? 'finished' : 'whole';
  return { kind, words: text('new_words'), after: text('coming_words'), ended: d.phrase_ended === true, said: text('said') || text('already_spoken'), source: text('source'), refused: 'previous_answer_refused' in d,
    mayWait: typeof d.may_wait === 'boolean' ? d.may_wait : null };
}
export const loud = (text: string): string => text.toUpperCase();
export const raw = (value: unknown): AnthropicReply => ({ kind: 'raw', text: JSON.stringify(value) });
/** The answer that says every word it was given. */
export function interpret(call: AnthropicCall): AnthropicReply {
  if (call.kind !== 'translation') return { kind: 'labels' };
  const a = asked(call);
  if (a.kind === 'check') return raw({ wrong: [], correction: '' });
  if (a.kind === 'finished') return raw(a.mayWait === null ? { translation: loud(a.words) } : { translation: loud(a.words), wait: false, already_said_as: '' });
  if (a.kind === 'whole') return { kind: 'translated', target_text: loud(a.source) };
  return raw({ order: 'same', left: '', pairs: [{ source: a.words, translation: loud(a.words) }] });
}
