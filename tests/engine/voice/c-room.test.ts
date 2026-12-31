// People in one room at the person's microphone. Failures a person meets: a colleague's words and promises are written as the person's
// own; a person alone at the microphone is asked who they are; a call on two sides turns into a room; a name given after the meeting
// does not reach the notes, or a wrong one cannot be corrected.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { micLinesOf, RoomVoices, type RoomOptions } from '../../../engine/src/people/room-voices.ts';
import { keepNumberedNotes, lineRuns, nameNotes, readRoom, SOMEONE, writeRoom, type RoomPart } from '../../../engine/src/people/room.ts';
import { meetingText } from '../../../engine/src/recall/passages.ts';
import type { Segment, Word } from '../../../engine/src/speech/types.ts';

const RATE = 16_000, ME = 'Anna Berg';
type Said = [speaker: string | undefined, text: string][];
const wordsOf = (said: Said, from = 0): Word[] => {
  let at = from;
  return said.flatMap(([speaker, text]) => text.split(' ').map((w) => { const s0 = at; at += RATE / 2; return { w, s0, s1: at, conf: 1, ...(speaker ? { speaker } : {}) }; }));
};
let place = 0;
const lineOf = (said: Said, over: Partial<Segment> = {}): Segment => {
  const words = wordsOf(said, place); place = words.at(-1)!.s1;
  return { vendor: 'elevenlabs', channel: 'mic', epoch: 0, session: 's1', first_sample: words[0]!.s0, last_sample: place, text: said.map(([, t]) => t).join(' '), words, final: true, source_timing: 'known', ...over };
};
function roomOf(over: Partial<RoomOptions> = {}) {
  const told = new Map<string, RoomPart[]>(); let n = 0;
  const room = new RoomVoices({ possible: true, sampleRate: () => RATE, embed: async () => null, ownerName: () => ME, isOwner: (name) => name === ME || name === 'Anna',
    onState: () => {}, onLine: (id, parts) => { told.set(id, structuredClone(parts)); }, ...over });
  const say = (said: Said, segment: Partial<Segment> = {}) => { const id = `line-${++n}`; room.line(id, lineOf(said, segment)); return id; };
  const read = (id: string) => room.spoken(id)?.map((p) => `${p.who}: ${p.text}`) ?? null;
  /** two people, two lines each */
  const two = () => [say([['a', 'I will start with the plan']]), say([['b', 'I can send the budget']]), say([['a', 'Good, thank you very much']]), say([['b', 'You will have it Friday']])];
  return { room, told, say, read, two };
}
const folder = (t: TestContext) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mimeet-room-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };

describe('a line cut by its speakers', () => {
  const cut = (said: Said, text = said.map(([, t]) => t).join(' ')) => lineRuns(text, wordsOf(said)).map((r) => [r.label, r.text]);
  it('is cut where the speaker changes, in its own letters', () => {
    assert.deepEqual(cut([['a', 'Can you do it?'], ['b', 'Yes, on Friday.']]), [['a', 'Can you do it?'], ['b', 'Yes, on Friday.']]);
  });
  it('keeps one word inside a sentence with the sentence', () => {
    assert.deepEqual(cut([['a', 'we will send'], ['b', 'the'], ['a', 'plan today']]), [['a', 'we will send the plan today']]);
  });
  // catches: every single word is a slip, and a short answer is written as the asker's
  it('keeps a one-word answer between two sentences', () => {
    assert.deepEqual(cut([['a', 'Is it ready?'], ['b', 'Yes.'], ['a', 'Then send it.']]), [['a', 'Is it ready?'], ['b', 'Yes.'], ['a', 'Then send it.']]);
  });
  it('cuts a script written without spaces', () => {
    assert.deepEqual(lineRuns('はいそうです', [{ w: 'はい', s0: 0, s1: 1, conf: 1, speaker: 'a' }, { w: 'そう', s0: 1, s1: 2, conf: 1, speaker: 'b' }, { w: 'です', s0: 2, s1: 3, conf: 1, speaker: 'b' }]).map((r) => r.text), ['はい', 'そうです']);
  });
  it('loses no letter when the words differ from the line', () => {
    assert.deepEqual(cut([['a', 'twenty five'], ['b', 'percent of it all']], '25 percent of it all'), [['b', '25 percent of it all']]);
  });
  it('says nothing about a line without labels', () => { assert.deepEqual(cut([[undefined, 'hello there']]), []); });
});

describe('voices at one microphone', () => {
  it('leaves a person alone as they were, also when the service gives one stray label', () => {
    const { room, say, read } = roomOf();
    const first = say([['a', 'I am recording a note']]); say([['a', 'It has several parts']]); say([['b', 'and a stray label for one long line']]); say([['a', 'That is all for today']]);
    assert.equal(room.on, false); assert.equal(read(first), null);
  });
  it('writes two people apart, from the first line on, and calls nobody the person', () => {
    const { read, two } = roomOf(); const ids = two();
    assert.deepEqual(ids.map((id) => read(id)?.[0]?.split(':')[0]), ['Speaker 1', 'Speaker 2', 'Speaker 1', 'Speaker 2']);
  });
  it('writes both speakers of one line', () => {
    const { say, read, two } = roomOf(); two();
    assert.deepEqual(read(say([['a', 'Can you do it?'], ['b', 'Yes, on Friday.']])), ['Speaker 1: Can you do it?', 'Speaker 2: Yes, on Friday.']);
  });
  it('gives the lines their person once they are said', () => {
    const { room, read, two } = roomOf(); const [a, b] = two();
    assert.ok(room.pick({ voice: 'p2', choice: 'me' })); assert.ok(room.pick({ voice: 'p1', name: 'Jonas' }));
    assert.deepEqual([read(a!)?.[0], read(b!)?.[0]], ['Jonas: I will start with the plan', `${ME}: I can send the budget`]);
    assert.ok(room.pick({ voice: 'p2', choice: 'not_me' })); assert.equal(read(b!)?.[0], 'Speaker 2: I can send the budget');
    assert.equal(room.pick({ voice: 'p9', choice: 'me' }), false); assert.equal(room.pick({ voice: 'p1', name: '  ' }), false);
  });
  it('takes the own name typed for a voice as "this is me"', () => {
    const { room, two } = roomOf(); two(); room.pick({ voice: 'p1', name: 'Anna' }); assert.deepEqual(room.state.owner, ['p1']);
  });
  it('is over when the person says it is only them', () => {
    const { room, read, two, say } = roomOf(); const [a] = two();
    room.pick({ choice: 'only_me' }); assert.equal(read(a!), null); say([['b', 'more of the other voice']]); assert.equal(room.on, false);
  });
  it('is a call when the other side speaks before a second voice is heard here', () => {
    const call = roomOf(); call.room.otherSide('Hello, can you hear me'); call.two(); assert.equal(call.room.on, false);
    const noise = roomOf(); noise.room.otherSide('uh'); noise.two(); assert.equal(noise.room.on, true);
  });
  // catches: a film played at the table writes the colleagues' words as the person's
  it('stays a room with two voices heard, whoever speaks from the Mac later', () => {
    const { room, two } = roomOf(); two(); room.otherSide('A film plays in the room'); room.otherSide(null); assert.equal(room.on, true);
  });
  it('is never a room in a call of a call app', () => { const { room, two } = roomOf({ possible: false }); two(); assert.equal(room.on, false); });
  // catches: a line without labels is the person's
  it('gives a line nobody could tell to nobody, and says so while it lasts', () => {
    const { room, say, read, two } = roomOf(); two(); room.pick({ voice: 'p1', choice: 'me' });
    const lost = say([[undefined, 'I promise to pay for it']], { vendor: 'local' });
    assert.deepEqual(read(lost), [`${SOMEONE}: I promise to pay for it`]); assert.equal(room.untold, true);
    say([['a', 'and we are back']]); assert.equal(room.untold, false);
  });
  it('knows a voice again after the service lost the connection', async () => {
    const prints: Record<string, Float32Array> = { a: new Float32Array([1, 0]), b: new Float32Array([0, 1]), x: new Float32Array([0, 1]), y: new Float32Array([1, 0]) };
    const { room, say, read, two } = roomOf({ embed: async (s) => prints[s.label]! }); two(); room.pick({ voice: 'p1', choice: 'me' });
    await new Promise((r) => setImmediate(r));
    const again = say([['y', 'I am still the same person here']], { session: 's2' });
    assert.deepEqual(read(again), [`${SOMEONE}: I am still the same person here`]);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(read(again), [`${ME}: I am still the same person here`]);
  });
  it('reads two labels the service joined as one voice, and changes nobody else\'s number', () => {
    const { room, say, read, two } = roomOf(); const [, b] = two(); say([['c', 'a third person speaks here']]); const c = say([['c', 'and says one more thing']]);
    room.pick({ voice: 'p2', name: 'Jonas' }); room.merged('s1', 'b', 'a');
    assert.equal(read(b!)?.[0], 'Jonas: I can send the budget'); assert.equal(read(c)?.[0], 'Speaker 3: and says one more thing');
  });
  it('stays one person when the only two voices turn out to be one', () => { const { room, two } = roomOf(); two(); room.merged('s1', 'b', 'a'); assert.equal(room.on, false); });
});

describe('a room on the disk', () => {
  const row = (id: string, text: string, channel = 'mic') => ({ kind: 'final', used: true, seg_id: id, channel, who: channel === 'mic' ? ME : 'Remote', text });
  function saved(t: TestContext) {
    const dir = folder(t); fs.mkdirSync(path.join(dir, 'live')); fs.writeFileSync(path.join(dir, 'call.json'), '{"call_id":"c1"}');
    const rows: Record<string, unknown>[] = [];
    const it = roomOf({ onLine: (seg_id, parts) => { rows.push({ kind: 'room', seg_id, parts: structuredClone(parts) }); } });
    const say = (said: Said) => { const id = it.say(said); rows.push(row(id, said.map(([, x]) => x).join(' '))); };
    say([['a', 'I will start with the plan']]); say([['b', 'I can send the budget']]); say([['a', 'Can you do it today?'], ['b', 'Yes, I can.']]); say([['b', 'You will have it Friday']]);
    rows.push(row('untold', 'words nobody was named for'));
    const write = () => { fs.writeFileSync(path.join(dir, 'live', 'transcript.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n')); writeRoom(dir, it.room.state); };
    write();
    return { dir, rows, room: it.room, write };
  }
  it('is read by Ask and memory as the window shows it', (t) => {
    const { dir, room, write } = saved(t); room.pick({ voice: 'p1', choice: 'me' }); write();
    const text = meetingText(dir);
    for (const line of [`${ME}: I will start with the plan`, 'Speaker 2: I can send the budget', `${ME}: Can you do it today?`, 'Speaker 2: Yes, I can.', `${SOMEONE}: words nobody was named for`]) assert.ok(text.includes(line), `${line}\n${text}`);
  });
  it('goes on after the engine starts again', (t) => {
    const { dir, rows } = saved(t);
    const again = roomOf({ saved: { state: readRoom(dir)!, lines: micLinesOf(rows) } });
    assert.equal(again.room.on, true); assert.deepEqual(again.read('untold'), [`${SOMEONE}: words nobody was named for`]);
    const next = again.say([['b', 'the same session, the same voice']]); assert.deepEqual(again.read(next), ['Speaker 2: the same session, the same voice']);
  });
  it('puts a name into the notes, and a corrected one in its place', (t) => {
    const { dir, room } = saved(t);
    fs.writeFileSync(path.join(dir, 'after.json'), JSON.stringify({ summary: 'Speaker 1 asked, Speaker 2 agreed.', actions: [{ who: 'Speaker 2', what: 'send the "budget"' }] }));
    fs.writeFileSync(path.join(dir, 'after.md'), '- **Speaker 2**: send the budget'); keepNumberedNotes(dir);
    const notes = () => ({ json: JSON.parse(fs.readFileSync(path.join(dir, 'after.json'), 'utf8')) as { summary: string; actions: { who: string; what: string }[] }, md: fs.readFileSync(path.join(dir, 'after.md'), 'utf8') });
    room.pick({ voice: 'p2', choice: 'me' }); nameNotes(dir, room.state, ME); assert.equal(notes().json.actions[0]?.who, ME);
    room.pick({ voice: 'p2', name: 'Jonas "Joe" $& Weber' }); nameNotes(dir, room.state, ME);
    assert.equal(notes().json.actions[0]?.who, 'Jonas "Joe" $& Weber'); assert.equal(notes().json.summary, 'Speaker 1 asked, Jonas "Joe" $& Weber agreed.'); assert.equal(notes().md, '- **Jonas "Joe" $& Weber**: send the budget');
  });
  it('a file that cannot be read is no room', (t) => { const dir = folder(t); assert.equal(readRoom(dir), null); fs.writeFileSync(path.join(dir, 'room.json'), '{"on":'); assert.equal(readRoom(dir), null); });
});
