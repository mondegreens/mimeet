// A side that is being translated is heard by the service that tells its finished clauses. Failures a person meets: the translation waits
// for the end of every long sentence; words are lost, or written and said twice, when the service changes while someone speaks; a
// language nobody named is taken for a neighbouring one; a side without the key, or in a language the service does not know, falls silent.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { journalTexts, withRig, type Rig, type RigOptions } from './fixtures/rig.ts';
import { clauseTokens, END_TOKEN, FIN_TOKEN, wordTokens, type SonioxStream } from './mock-vendors/soniox.ts';
import { field, quietFor, waitFor } from './fixtures/wait.ts';

const RATE = 48000, TICK_MS = 100;
const LONG = 'we agree to begin before the summer';
type Switch = { target: string | null };
const spoken = (text: string, from = 0): { text: string; start: number; end: number }[] =>
  text.split(' ').map((word, i) => ({ text: word, start: from + i * 0.1, end: from + i * 0.1 + 0.08 }));
/** The source keeps sounding until something is so, as it does on a call. */
async function until(rig: Rig, ready: () => boolean, what: string, ms = 6000): Promise<void> {
  const end = Date.now() + ms;
  while (!ready()) {
    assert.ok(Date.now() < end, `not in time: ${what}`);
    rig.write('remote', RATE * TICK_MS / 1000);
    await quietFor(TICK_MS);
  }
}
const during = async (rig: Rig, ms: number): Promise<void> => { const end = Date.now() + ms; await until(rig, () => Date.now() >= end, 'time', ms + 5000); };
const rig = (to: Switch, body: (rig: Rig) => Promise<void>, options: RigOptions = {}) => () => withRig({ interpretingInto: (lane) => (lane === 'listen' ? to.target : null), ...options }, body);
/** The other side says a sentence before anyone asks for a translation. */
async function heardBefore(r: Rig, language = 'en', text = LONG): Promise<void> {
  const first = await r.scribeSession('remote');
  await until(r, () => first.chunks.length >= 10, 'audio at the first service');
  const index = first.commit(text);
  first.timestamps(index, text, spoken(text), language);
  await until(r, () => r.sink.finals().length === 1 && r.journal.keysWithPrefix('meta:').length === 1, 'the first final and its timing');
}
const following = async (r: Rig, nth = 1): Promise<SonioxStream> => { await until(r, () => r.soniox.streams.length >= nth, `stream ${nth}`); return r.soniox.streams[nth - 1]!; };
const firstSample = (s: SonioxStream): number => s.audioBytes[0]!.readInt16LE(0);

describe('a side that is being translated', { concurrency: 4 }, () => {
  // catches: the lane keeps the service it had
  it('moves to the service that follows it, told both languages, and moves back when translation ends', (() => {
    const to: Switch = { target: null };
    return rig(to, async (r) => {
      await heardBefore(r);
      await during(r, 600);
      assert.equal(r.soniox.streams.length, 0, 'the service changed although nothing is translated');
      to.target = 'ru';
      const stream = await following(r);
      assert.deepEqual(stream.config.translation, { type: 'one_way', target_language: 'ru' });
      assert.deepEqual(stream.config.language_hints, ['en']);
      stream.emit([...clauseTokens(['yes', 'indeed'], 0), END_TOKEN]);
      await until(r, () => r.sink.finals().length === 2, 'a final of the new service');
      // catches: the words are said by nobody in particular
      const speakers = r.journal.eventsOfKind('metadata').map((e) => (e.payload as { words?: { speaker_id: string | null }[] }).words?.[0]?.speaker_id);
      assert.equal(speakers.at(-1), '1');
      const before = r.scribe.sessions.length;
      to.target = null;
      await until(r, () => r.scribe.sessions.length > before, 'the service it had');
      assert.deepEqual(journalTexts(r.journal), [LONG, 'yes indeed']);
      assert.deepEqual(r.soniox.refusalCodes(), []);
      // catches: only the sound is counted, and the text the service bills is not
      const text = () => r.journal.eventsOfKind('usage').map((e) => e.payload as { unit: string; quantity: number }).filter((u) => u.unit === 'text_tokens');
      await until(r, () => text().length === 1, 'what the session cost');
      assert.equal(text()[0]!.quantity, 5);
    });
  })());

  // catches: a phrase that is on its way to the voice is told to be empty, so what was said of it is forgotten and all of it is said again
  it('ends a phrase once when the service ended it just as it was asked to', (() => {
    const to: Switch = { target: null };
    return rig(to, async (r) => {
      await heardBefore(r);
      to.target = 'ru';
      const stream = await following(r), finals = r.sink.finals().length;
      stream.emit(clauseTokens(['we', 'agree,'], 0));
      await until(r, () => r.sink.of('clause').length === 1, 'the clause');
      stream.emit([END_TOKEN, FIN_TOKEN]);
      await until(r, () => r.sink.finals().length === finals + 1, 'the final');
      assert.equal(r.sink.of('phraseEmpty').length, 0, 'the phrase was told to be empty although its words were on their way');
      // words that were open and came to nothing still end the phrase
      stream.emit(wordTokens(['and'], 2000).map((token) => ({ ...token, is_final: false })));
      await until(r, () => r.sink.of('partial').some((c) => JSON.stringify(c).includes('and')), 'the open word');
      stream.emit([FIN_TOKEN]);
      await until(r, () => r.sink.of('phraseEmpty').length === 1, 'the empty phrase');
    });
  })());

  // catches: the new service begins at the live edge, or waits for a pause
  it('is heard again from its last finished word when someone is speaking, so nothing is lost or written twice', (() => {
    const to: Switch = { target: null };
    return rig(to, async (r) => {
      await heardBefore(r);
      const first = await r.scribeSession('remote');
      const talk = setInterval(() => first.partial(`and we go on ${Date.now()}`), 100);
      try {
        await during(r, 500);
        to.target = 'ru';
        const stream = await following(r);
        await until(r, () => stream.audioBytes.length > 0, 'audio at the new service');
        const from = firstSample(stream), committed = Math.round(spoken(LONG).at(-1)!.end * RATE);
        assert.ok(from <= committed + 1 && from > committed - RATE / 2, `the new service hears from ${from}, the last finished word ended at ${committed}`);
        first.commit('and we go on');
        stream.emit([...clauseTokens(['and', 'we', 'go', 'on'], 200), END_TOKEN]);
        await until(r, () => r.sink.finals().length === 2, 'the sentence that was open');
        assert.deepEqual(journalTexts(r.journal).map((t) => t.trim()), [LONG, 'and we go on']);
      } finally { clearInterval(talk); }
    });
  })());

  // catches: the language is left for the service to find out
  it('is not moved while nobody knows which language it speaks', rig({ target: 'ru' }, async (r) => {
    const first = await r.scribeSession('remote');
    const index = first.commit('Hm.');
    first.timestamps(index, 'Hm.', spoken('Hm.'), 'hi');
    await during(r, 1200);
    assert.equal(r.soniox.streams.length, 0);
  }));

  it('starts with that service when the call names its languages', rig({ target: 'ru' }, async (r) => {
    const stream = await following(r);
    assert.equal(r.scribe.sessions.length, 0);
    assert.deepEqual(stream.config.language_hints, ['en']);
  }, { config: { speech: { languages: ['en'] } } }));

  // catches: the first phrase of a call waits for its end although both languages are known from the other direction
  it('starts with that service when the other side is translated into its language', () => withRig({ interpretingInto: (lane) => (lane === 'listen' ? 'ru' : 'en') }, async (r) => {
    const stream = await following(r);
    assert.equal(r.scribe.sessions.length, 0);
    assert.deepEqual([stream.config.language_hints, stream.config.translation], [['en'], { type: 'one_way', target_language: 'ru' }]);
  }));

  // catches: the service keeps guessing among all languages, the language the person answers in is left out, or the languages stay named
  // when they are no longer sure
  it('tells the first service which languages to expect once the other side was heard, and takes it back', (() => {
    const named: { languages: string[] } = { languages: ['de-DE', 'ru'] };
    return () => withRig({ kinds: ['mic', 'remote'], expecting: (lane) => (lane === 'speak' ? named.languages : []) }, async (r) => {
      const told = (n: number) => { const q = r.scribeSessionsOf('mic')[n]!.query; return [q.get('language_code'), ...q.getAll('secondary_languages')]; };
      const speaking = async (ready: () => boolean, what: string) => {
        const end = Date.now() + 6000;
        while (!ready()) { assert.ok(Date.now() < end, `not in time: ${what}`); for (const kind of ['mic', 'remote'] as const) r.write(kind, r.rates[kind] * TICK_MS / 1000); await quietFor(TICK_MS); }
      };
      const mine = await r.scribeSession('mic'), other = await r.scribeSession('remote');
      await speaking(() => mine.chunks.length >= 10 && other.chunks.length >= 10, 'audio at both first sessions');
      assert.equal(r.scribeSessionsOf('mic').length, 1, 'named before the other side was heard');
      assert.deepEqual(told(0), [null]);
      const index = other.commit(LONG);
      other.timestamps(index, LONG, spoken(LONG), 'en');
      await speaking(() => r.scribeSessionsOf('mic').length === 2, 'a session told the languages');
      assert.deepEqual(told(1), ['en', 'de', 'ru']);
      await speaking(() => r.scribeSessionsOf('mic')[1]!.chunks.length >= 12, 'audio at the second session');
      assert.equal(r.scribeSessionsOf('mic').length, 2, 'opened again although nothing changed');
      assert.equal(r.scribeSessionsOf('remote').length, 1, 'the other side was told something');
      named.languages = [];
      await speaking(() => r.scribeSessionsOf('mic').length === 3, 'a session told none');
      assert.deepEqual(told(2), [null]);
      assert.deepEqual(r.scribe.refusals, []);
    });
  })());

  // catches: a language missing from the service's list is asked for anyway
  for (const [what, options, language, target] of [
    ['its key is missing', { keys: { soniox: '' } }, 'en', 'ru'],
    ['the service does not know the spoken language', {}, 'yo', 'ru'],
    ['the service does not know the target', {}, 'en', 'yo'],
    ['the service knows only some of the languages of the call', { config: { speech: { languages: ['en', 'yo'] } } }, 'en', 'ru'],
  ] as const) it(`stays with the service it had when ${what}`, (() => {
    const to: Switch = { target };
    return rig(to, async (r) => {
      await heardBefore(r, language);
      await during(r, 1500);
      assert.equal(r.soniox.streams.length, 0);
      assert.equal(r.scribe.sessions.length, 1);
    }, options as RigOptions);
  })());

  // catches: a refusal is asked again and again
  it('goes on with the service it had when the other one refuses', (() => {
    const to: Switch = { target: null };
    return rig(to, async (r) => {
      await heardBefore(r);
      to.target = 'ru';
      await until(r, () => r.scribe.sessions.length === 2, 'the service it had, again');
      const again = r.scribe.sessions[1]!;
      await until(r, () => again.chunks.length > 0, 'audio at it');
      const index = again.commit('still here');
      again.timestamps(index, 'still here', spoken('still here', 0.2));
      await until(r, () => r.sink.finals().length === 2, 'its final');
      await during(r, 800);
      assert.equal(r.soniox.streams.length, 0);
      assert.deepEqual(journalTexts(r.journal), [LONG, 'still here']);
    }, { soniox: { apiKey: 'a-different-key' } });
  })());

  // catches: the lane goes on from the live edge, and what was being said is lost
  it('loses no word of a phrase that is open when the other service refuses', (() => {
    const to: Switch = { target: null };
    return rig(to, async (r) => {
      await heardBefore(r);
      const first = await r.scribeSession('remote');
      const talk = setInterval(() => first.partial(`and we go on ${Date.now()}`), 100);
      try {
        await during(r, 700);
        to.target = 'ru';
        await until(r, () => r.scribe.sessions.length === 2, 'the service it had, again');
      } finally { clearInterval(talk); }
      const again = r.scribe.sessions[1]!, committed = Math.round(spoken(LONG).at(-1)!.end * RATE);
      await until(r, () => again.chunks.length > 0, 'audio at it');
      const from = again.wireBytes.readInt16LE(0);
      assert.ok(from <= committed + 1 && from > committed - RATE / 2, `heard again from ${from}, the last finished word ended at ${committed}`);
      assert.equal(r.journal.eventsOfKind('gap').filter((e) => (e.payload as { reason?: string }).reason === 'source_gap').length, 0);
    }, { soniox: { apiKey: 'a-different-key' } });
  })());

  // catches: the refusing service is asked again at the same short interval for the whole call
  it('asks a service that refuses less and less often', (() => {
    const to: Switch = { target: null };
    return rig(to, async (r) => {
      await heardBefore(r);
      to.target = 'ru';
      let answered = 1;
      const work = setInterval(() => { const s = r.scribe.sessions.at(-1)!; if (r.scribe.sessions.length > answered && s.chunks.length) { answered = r.scribe.sessions.length; s.commit(`word ${answered}`); } }, 50);
      try { await during(r, 5000); } finally { clearInterval(work); }
      const asked = r.soniox.refusalCodes().length;
      assert.ok(asked >= 2 && asked <= 5, `asked ${asked} times in 5 s; every 0.3 s would be about 14`);
    }, { soniox: { apiKey: 'a-different-key' }, config: { source: { reconnect_backoff_max_ms: 300 } } });
  })());

  it('gets a new session for a new target', (() => {
    const to: Switch = { target: 'ru' };
    return rig(to, async (r) => {
      await following(r);
      to.target = 'de';
      const second = await following(r, 2);
      assert.deepEqual(second.config.translation, { type: 'one_way', target_language: 'de' });
    }, { config: { speech: { languages: ['en'] } } });
  })());

  // catches: a pause for breath ends the phrase, and the words around it are guessed without each other
  it('is given time to finish a phrase', rig({ target: 'ru' }, async (r) => {
    assert.equal((await following(r)).config.max_endpoint_delay_ms, 3000);
  }, { config: { speech: { languages: ['en'] } } }));

  // catches: the first word decides the language of a clause
  it('tells a clause in the language most of it is in', rig({ target: 'ru' }, async (r) => {
    const stream = await following(r);
    await during(r, 1500);
    const words = clauseTokens(['okay', 'we', 'agree', 'today'], 0);
    words[0]!.language = 'ru';
    stream.emit(words);
    await waitFor(() => r.sink.of('clause').length === 1, 3000, 'the clause');
    assert.equal(field(r.sink.of('clause')[0], 'language'), 'en');
  }, { config: { speech: { languages: ['en'] } } }));

  // catches: a clause is told in the samples of the stream, not of the source
  it('tells its clauses while it speaks, in the words and at the place of its final', rig({ target: 'ru' }, async (r) => {
    const stream = await following(r);
    await during(r, 1500);
    stream.emit([...clauseTokens(['we', 'agree'], 0), ...wordTokens(['to'], 900, 280, '1', 'en', false)]);
    await waitFor(() => r.sink.of('clause').length === 1, 3000, 'the clause');
    assert.equal(r.sink.finals().length, 0);
    stream.emit([...clauseTokens(['to', 'begin'], 900), END_TOKEN]);
    await waitFor(() => r.sink.finals().length === 1, 3000, 'the final');
    const clauses = r.sink.of('clause') as { text: string; range: { first: number } }[];
    assert.equal(clauses.map((c) => c.text).join(''), String(field(r.sink.finals()[0], 'immutable_text')));
    assert.equal(clauses[1]!.range.first, 0.9 * RATE);
    assert.equal(r.sink.healthOf('session_ready').length, 1);
  }, { config: { speech: { languages: ['en'] } } }));
  // catches: what comes after a phrase overtakes the final of that phrase, and is counted as words of it
  it('tells the next phrase, open words and clauses, only after the final of the one before', rig({ target: 'ru' }, async (r) => {
    const stream = await following(r);
    await during(r, 2500);
    const clause = (words: string[], at: number) => clauseTokens(words, at, 'so', 'ru', 'en'), more = ['и', 'тогда', 'мы', 'пойдём', 'все', 'вместе', 'на', 'дачу', 'ещё', 'раз'];
    stream.emit([...wordTokens(['we', 'agree', 'on', 'this'], 0), ...clause(['мы', 'согласны', 'с', 'этим'], 1200)]);
    // the next clauses come while the final is still being written down, and just after
    for (const [i, word] of more.entries()) { stream.emit(clause([word], 2400 + i * 280)); await new Promise(setImmediate); }
    await waitFor(() => r.sink.of('clause').length === 1 + more.length && r.sink.finals().length >= 1, 3000, 'a final and the clauses after it');
    await quietFor(200);
    const places = (r.sink.of('clause') as { from: number }[]).map((c) => c.from);
    assert.deepEqual(places, [...places].sort((x, y) => x - y), 'a clause overtook the one before it');
    const order = r.sink.calls.filter((c) => ['final', 'clause', 'partial'].includes(c.method));
    const final = order.findIndex((c) => c.method === 'final');
    assert.equal(String(field(r.sink.finals()[0], 'immutable_text')).trim(), 'we agree on this');
    assert.ok(final < order.findIndex((c) => c.method === 'clause'), 'the clause came before the final');
    assert.ok(order.slice(final).some((c) => c.method === 'partial'), 'the open words came before the final');
  }, { config: { speech: { languages: ['en'] } } }));
});
