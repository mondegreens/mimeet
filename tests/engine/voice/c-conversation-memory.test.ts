// What the translator is told of the talk before a phrase. Failures a person meets: "she" and "it" are translated without knowing who
// was meant, because the talk before was cut; an hour of translation costs several times what it should, because the same words are
// paid in full with every request.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConversationMemory } from '../../../engine/src/voice/conversation-memory.ts';
import { messageWithTalk, type Told } from '../../../engine/src/voice/translator.ts';

const phrase = (n: number, length = 100): { source: string; translation: string } => ({ source: `${n}:`.padEnd(length / 2, 's'), translation: `${n}:`.padEnd(length / 2, 't') });
const size = (said: Told[]): number => said.reduce((n, s) => n + ('source' in s ? s.source.length + s.translation.length : 0), 0);
const source = (s: Told | undefined): string => (s && 'source' in s ? s.source : '');

describe('the memory of the talk', () => {
  const memory = (characters = 1000, phrases = 100): ConversationMemory => new ConversationMemory(() => ({ characters, phrases }));

  // catches: the memory is cut to less than was promised when it is full
  it('always holds the newest part, never less than promised and never much more', () => {
    const m = memory();
    for (let n = 1; n <= 200; n++) {
      m.add(1, phrase(n));
      const said = m.of(1);
      assert.equal(source(said.at(-1)), phrase(n).source);
      assert.ok(size(said) >= Math.min(1000, n * 100) && size(said) <= 1600, `${size(said)} characters after ${n} phrases`);
    }
  });

  // catches: the oldest phrase goes each time a new one comes, so every request begins anew
  it('keeps its beginning for many phrases', () => {
    const m = memory(), begins = new Set<string>();
    for (let n = 1; n <= 200; n++) { m.add(1, phrase(n)); begins.add(source(m.of(1)[0])); }
    assert.ok(begins.size <= 200 / 5 + 1, `${begins.size} beginnings in 200 phrases`);
  });

  it('keeps the last phrase, also when it alone is longer than the memory', () => {
    const m = memory();
    m.add(1, phrase(1)); m.add(1, phrase(2, 5000));
    assert.equal(source(m.of(1).at(-1)), phrase(2, 5000).source);
    for (let n = 3; n < 40; n++) m.add(1, phrase(n));
    assert.ok(!m.of(1).some((s) => source(s) === phrase(2, 5000).source), 'it goes with its time');
  });

  it('is bounded in phrases too, when each is one word', () => {
    const m = memory(1000, 10);
    for (let n = 1; n <= 100; n++) m.add(1, phrase(n, 8));
    assert.ok(m.of(1).length >= 10 && m.of(1).length <= 15, `${m.of(1).length} phrases`);
  });

  it('begins anew when the person changes the translation, and takes nothing late from before it', () => {
    const m = memory();
    m.add(1, phrase(1)); m.add(2, phrase(2)); m.add(1, phrase(3));
    assert.deepEqual(m.of(2), [phrase(2)]); assert.deepEqual(m.of(1), []);
  });
});

describe('what the other person said', () => {
  const memory = (characters = 1000): ConversationMemory => new ConversationMemory(() => ({ characters, phrases: 100 }));
  // catches: the other person's words are counted among the translations, and an echo or a repeat is looked for in fewer of them
  it('stands in the talk in its place, and is no translation', () => {
    const m = memory();
    m.add(1, phrase(1)); m.add(1, { other_person: 'the elevator is checked' }); m.add(1, phrase(2));
    assert.deepEqual(m.of(1), [phrase(1), { other_person: 'the elevator is checked' }, phrase(2)]);
    assert.deepEqual(m.translations(1, 2), [phrase(1).translation, phrase(2).translation]);
  });
  // catches: it takes no room, and a talkative other person makes every request longer and dearer
  it('takes its room in the memory', () => {
    const m = memory();
    for (let n = 1; n <= 200; n++) m.add(1, { other_person: 'w'.repeat(100) });
    assert.ok(m.of(1).length <= 16, `${m.of(1).length} pieces of 100 characters in a memory of 1000`);
  });
});

describe('the message that carries it', () => {
  const before = { target_language: 'de', glossary_keep_exactly: ['Acme "Labs"'] }, now = { new_words: 'and "so" on,', phrase_ended: false };
  const text = (talk: ReturnType<typeof phrase>[], head: Record<string, unknown> = before): string => messageWithTalk(head, talk, now).map((b) => b.text).join('');

  // catches: a comma or a bracket is lost where the message is cut
  it('is the same JSON as in one piece', () => {
    for (const talk of [[], [phrase(1)], [phrase(1), phrase(2), phrase(3)]]) {
      assert.equal(text(talk), JSON.stringify({ ...before, recent_context: talk, ...now }));
      assert.equal(text(talk, {}), JSON.stringify({ recent_context: talk, ...now }));
    }
  });

  // catches: the mark stands on the words of the moment, which no later request holds
  it('keeps every block when the talk goes on, and marks the last that stays', () => {
    const first = messageWithTalk(before, [phrase(1), phrase(2)], now), next = messageWithTalk(before, [phrase(1), phrase(2), phrase(3)], { new_words: 'other words' });
    assert.deepEqual(next.slice(0, 2).map((b) => b.text), first.slice(0, 2).map((b) => b.text));
    assert.deepEqual(first.map((b) => !!b.cache_control), [false, true, false]);
    assert.deepEqual(next.map((b) => !!b.cache_control), [false, false, true, false]);
  });
});
