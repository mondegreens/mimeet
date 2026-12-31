// The service that hears a side can catch itself in a loop: it writes one word hundreds of times ("okay. okay. okay.") while the person
// goes on speaking, and gives no error, often until its session ends. Failures a person meets: the other side is no longer heard for the rest of the call, and the
// listener hears hundreds of translated "okay"s. The other way round: "no, no, no, no" that was really said must not be lost.
// Told a wrong language, the service falls into loops more often, so it is told anew when the person speaks another one.
// A person who changes language in the middle of a call can also make it stop: a word comes out, and then nothing. What was said then
// must be heard by a service that finds the language itself, and never be written off as silence.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { makeSourceRef } from './fixtures/pcm.ts';
import { CALL_ID, CAPTURE_INSTANCE, journalTexts, withRig, type Rig, type RigOptions } from './fixtures/rig.ts';
import { clauseTokens, END_TOKEN, FIN_TOKEN, wordTokens, type SonioxStream, type SonioxToken } from './mock-vendors/soniox.ts';
import { quietFor } from './fixtures/wait.ts';

const RATE = 48000, TICK_MS = 100;
/** As the service writes them: a piece, the rest of the word, a sentence end; three to five a second, each a clause of its own. */
const okay = (atMs: number): SonioxToken[] => [
  { text: ' Ok', start_ms: atMs, end_ms: atMs + 60, confidence: 0.86, is_final: true, speaker: '1', language: 'en', translation_status: 'original' },
  { text: 'ay.', start_ms: atMs + 60, end_ms: atMs + 60, confidence: 0.6, is_final: true, speaker: '1', language: 'en', translation_status: 'original' },
  { text: ' Ладно.', confidence: 0.9, is_final: true, language: 'ru', source_language: 'en', translation_status: 'translation' }];
const EN = { config: { speech: { languages: ['en'] } } };
const rig = (body: (r: Rig) => Promise<void>, options: RigOptions = {}) => () => withRig({ interpretingInto: (lane) => (lane === 'listen' ? 'ru' : null), ...EN, ...options }, body);
async function until(r: Rig, ready: () => boolean, what: string, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!ready()) { assert.ok(Date.now() < end, `not in time: ${what}`); r.write('remote', RATE * TICK_MS / 1000); await quietFor(TICK_MS); }
}
const stream = async (r: Rig, nth = 1): Promise<SonioxStream> => { await until(r, () => r.soniox.streams.length >= nth, `stream ${nth}`); return r.soniox.streams[nth - 1]!; };
/** Loops from `atMs` on, whatever is sent to it. */
async function loops(r: Rig, s: SonioxStream, atMs: number, times = 40): Promise<void> {
  for (let i = 0; i < times; i++) { s.emit(okay(atMs + i * 220)); if (i % 5 === 4) r.write('remote', RATE / 10); await quietFor(10); }
}
const okays = (texts: string[]): number => texts.join(' ').match(/okay/gi)?.length ?? 0;
const told = (r: Rig): string[] => (r.sink.of('clause') as { text: string }[]).map((c) => c.text.trim());

describe('a service that writes one word over and over', { concurrency: 4 }, () => {
  // catches: a loop is taken for speech
  it('is left for the other service, which hears the person from the last word before the loop', rig(async (r) => {
    const first = await stream(r);
    await until(r, () => first.audioBytes.length >= 10, 'a second of sound');
    first.emit([...clauseTokens(['we', 'sold', 'it'], 0), END_TOKEN]);
    await until(r, () => r.sink.finals().length === 1, 'what was said before');
    await loops(r, first, 1000);
    await until(r, () => r.scribe.sessions.length === 1, 'the other service');
    const other = r.scribe.sessions[0]!;
    await until(r, () => other.chunks.length > 0, 'sound at it');
    const said = 'for two hundred';
    const index = other.commit(said);
    other.timestamps(index, said, said.split(' ').map((text, i) => ({ text, start: 1 + i * 0.2, end: 1.15 + i * 0.2 })), 'en');
    await until(r, () => journalTexts(r.journal).some((t) => t.includes(said)), 'the words said during the loop');
    assert.ok(okays(journalTexts(r.journal)) <= 4, `written: ${journalTexts(r.journal)}`);
    assert.ok(okays(told(r)) <= 4, `given to the voice: ${told(r)}`);
    assert.equal(r.sink.healthOf('word_loop').length, 1);
  }));

  // catches: with no other service the person is not heard until the service is trusted again
  it('is asked once more when there is no other service, and then goes on from now', rig(async (r) => {
    await loops(r, await stream(r), 200);
    await loops(r, await stream(r, 2), 200);
    const third = await stream(r, 3);
    await until(r, () => third.audioBytes.length > 0, 'sound at the third session');
    third.emit([...clauseTokens(['hello', 'again'], 0), END_TOKEN]);
    await until(r, () => journalTexts(r.journal).some((t) => t.includes('hello again')), 'the person is heard');
    assert.ok(okays(journalTexts(r.journal)) <= 8, `written: ${journalTexts(r.journal)}`);
  }, { keys: { elevenlabs: '', deepgram: '' } }));

  // catches: every repeated word is thrown away
  it('is believed when a person says a word nine times, though the phrase ends in the middle', rig(async (r) => {
    const s = await stream(r);
    for (let i = 0; i < 9; i++) s.emit([...okay(i * 400), ...(i === 5 ? [END_TOKEN] : [])]);
    s.emit([...wordTokens([' so', 'be', 'it'], 4000), END_TOKEN]);
    await until(r, () => journalTexts(r.journal).length === 2, 'both phrases');
    assert.equal(okays(journalTexts(r.journal)), 9);
    assert.match(journalTexts(r.journal)[1]!, /so be it$/);
    assert.equal(r.scribe.sessions.length, 0);
  }));

  // catches: repeated words wait for a word that never comes
  it('gives the repeated words when the person says nothing more', rig(async (r) => {
    const s = await stream(r);
    for (let i = 0; i < 6; i++) s.emit(okay(i * 400));
    s.emit([END_TOKEN]);
    await until(r, () => r.sink.finals().length === 1, 'the phrase', 3000);
    assert.equal(okays(journalTexts(r.journal)), 6);
  }));
});

describe('a side that speaks another language than the service was told', { concurrency: 2 }, () => {
  const says = async (r: Rig, s: SonioxStream, text: string, atMs: number, language: string) => {
    const before = r.sink.finals().length;
    s.emit([...clauseTokens(text.split(' '), atMs, 'перевод', language), END_TOKEN]);
    await until(r, () => r.sink.finals().length > before, text);
  };
  // catches: what the service was told at first stands for the whole call
  it('has the service told anew after two phrases in it', rig(async (r) => {
    const s = await stream(r);
    await says(r, s, 'wir beginnen vor dem Sommer', 0, 'de');
    await says(r, s, 'das haben wir so besprochen', 3000, 'de');
    const next = await stream(r, 2);
    assert.deepEqual([...(next.config.language_hints as string[])].sort(), ['de', 'en']);
  }));
  // catches: one misheard phrase changes what the service is told
  it('has nothing changed by one phrase taken for a neighbouring language', rig(async (r) => {
    const s = await stream(r);
    await says(r, s, 'wir beginnen vor dem Sommer', 0, 'nl');
    await says(r, s, 'we begin before the summer', 3000, 'en');
    await says(r, s, 'we begin after the summer', 6000, 'nl');
    const end = Date.now() + 1200;
    await until(r, () => Date.now() >= end, 'time');
    assert.equal(r.soniox.streams.length, 1);
  }));

  const SAID = 'dat kan ik zelf niet zien', KNOWN = [...'we begin before the summer'.split(' ')];
  const QUICK = { final_tail_ms: 300, silence_settled_ms: 300, progress_deadline_ms: 1200, unanswered_speech_ms: 600, reconnect_backoff_max_ms: 2000 };
  /** Local speech's messages: speech began (an empty range), and speech of `ms` ended. */
  const heard = (r: Rig, ms = 0): void => {
    const ref = makeSourceRef({ kind: 'remote', rate: RATE, callId: CALL_ID, captureInstance: CAPTURE_INSTANCE });
    (r.path as unknown as { local: { emit(event: string, payload: unknown): boolean } }).local.emit('vad', { ref, range: { first: 0, end_exclusive: ms * RATE / 1000 }, speech: true });
  };
  /** The person has spoken the known language; now speaks another one for a second, and the service writes a word and stops. */
  const stops = async (r: Rig): Promise<void> => {
    const s = await stream(r);
    await until(r, () => s.audioBytes.length >= 10, 'a second of sound');
    s.emit([...clauseTokens(KNOWN, 0), END_TOKEN]);
    await until(r, () => r.sink.finals().length === 1, 'the phrase in the known language');
    heard(r);
    const end = Date.now() + 1000;
    await until(r, () => Date.now() >= end, 'the other language');
    heard(r, 1000);
    s.emit(wordTokens([' this'], 1600, 200, '1', 'en', false));
  };
  // catches: the service that stopped is asked again with the same languages, and answers nothing again
  it('is heard by the service that finds the language itself when this one stops, from the last word it gave', rig(async (r) => {
    await stops(r);
    await until(r, () => r.scribe.sessions.length === 1, 'the other service');
    const other = r.scribe.sessions[0]!;
    await until(r, () => other.chunks.length > 0, 'sound at it');
    const from = other.wireBytes.readInt16LE(0), known = 1.4 * RATE;
    assert.ok(from <= known, `heard again from ${from}, the last word given ended before ${known}`);
    const index = other.commit(SAID);
    other.timestamps(index, SAID, SAID.split(' ').map((text, i) => ({ text, start: 0.4 + i * 0.2, end: 0.55 + i * 0.2 })), 'nl');
    await until(r, () => journalTexts(r.journal).includes(SAID), 'what was said in the other language');
    // catches: the service comes back told the old language only, and stops at the next phrase
    const back = await stream(r, 2);
    assert.deepEqual([...(back.config.language_hints as string[])].sort(), ['en', 'nl']);
  }, { config: { speech: { languages: ['en'] }, source: QUICK } }));
  // catches: speech heard before the replacement opened is forgotten, and the stretch is settled as silence
  it('is reported as missing, not taken for silence, when no service can hear it', rig(async (r) => {
    await stops(r);
    const second = await stream(r, 2);
    await until(r, () => second.audioBytes.length > 0, 'the stretch sent again');
    await until(r, () => r.sink.faultReasons('listen').includes('source_gap'), 'the missing stretch', 6000);
  }, { keys: { elevenlabs: '', deepgram: '' }, config: { speech: { languages: ['en'] }, source: { ...QUICK, final_tail_ms: 200, progress_deadline_ms: 2000 } } }));
});

// A phrase whose end the service does not tell: its text stands still while nobody speaks any more. A session replaced for it hears the
// kept sound again hardly faster than it was spoken, so everything said for a long time after it is translated seconds late.
describe('a phrase whose end the service does not tell', { concurrency: 4 }, () => {
  const TAIL = { config: { speech: { languages: ['en'] }, source: { final_tail_ms: 400 } } };
  const asked = (s: SonioxStream): number => s.messages.filter((m) => m.kind === 'finalize').length;
  const during = async (r: Rig, ms: number): Promise<void> => { const end = Date.now() + ms; await until(r, () => Date.now() >= end, 'time'); };
  // catches: this service is never asked, and the session is thrown away with everything it has heard
  it('is asked for on the same session, which goes on', rig(async (r) => {
    const s = await stream(r);
    await until(r, () => s.audioBytes.length >= 10, 'a second of sound');
    s.emit(wordTokens(['see', 'you', 'tomorrow'], 200, 200, '1', 'en', false));
    await until(r, () => asked(s) > 0, 'the phrase to be asked for');
    s.emit([...wordTokens(['see', 'you', 'tomorrow'], 200, 200, '1', 'en', true), FIN_TOKEN]);
    await until(r, () => r.sink.finals().length === 1, 'the phrase');
    await during(r, 1200);
    assert.deepEqual(journalTexts(r.journal), ['see you tomorrow']);
    assert.equal(asked(s), 1, 'asked again for a phrase that was given');
    assert.equal(r.soniox.streams.length + r.scribe.sessions.length, 1, 'the session was replaced');
    assert.deepEqual(r.soniox.refusalCodes(), []);
  }, TAIL));
  // catches: an answer without words counts as no answer, and the session is replaced for a breath
  it('is closed when it held no words', rig(async (r) => {
    const s = await stream(r);
    await until(r, () => s.audioBytes.length >= 10, 'a second of sound');
    s.emit(wordTokens(['mm'], 200, 200, '1', 'en', false));
    await until(r, () => asked(s) > 0, 'the phrase to be asked for');
    s.emit([FIN_TOKEN]);
    await during(r, 1200);
    assert.equal(r.soniox.streams.length + r.scribe.sessions.length, 1, 'the session was replaced');
    assert.deepEqual(journalTexts(r.journal), []);
  }, TAIL));
  // catches: late words leave no trace, and nobody can tell afterwards where the seconds went
  it('leaves in the log where the time of late words went', rig(async (r) => {
    const s = await stream(r);
    await until(r, () => s.audioBytes.length >= 30, 'three seconds of sound');
    s.emit([...clauseTokens(['good', 'morning'], 0), END_TOKEN]);
    await until(r, () => r.sink.healthOf('words_late').length > 0, 'the line in the log');
    const { detail } = r.sink.healthOf('words_late')[0] as { detail: string };
    assert.match(detail, /^late_ms=\d+ unsent_ms=\d+ unheard_ms=\d+ session_ms=\d+$/);
    assert.ok(Number(/late_ms=(\d+)/.exec(detail)![1]) >= 1500, detail);
  }));
});
