// Two people on one call, each with their own Mac and the app on it, in real time and without sound: two real voice workers, and
// between them everything the workers do not do themselves. What one Mac sends into the call is what the other one hears, a moment
// later. The people wear headphones. A person says what the scene gives them, or answers what has reached their ears.
import path from 'node:path';
import { AnthropicMock, type AnthropicCall } from '../mock-vendors/anthropic.ts';
import { DialogueServer } from '../mock-vendors/dialogue.ts';
import { SonioxMock, type SonioxStream } from '../mock-vendors/soniox.ts';
import { FakeCapture, parseParentKey } from './fake-capture.ts';
import { asked, raw } from './interpreter.ts';
import { LineServer } from './line-server.ts';
import { makeSourceRef } from './pcm.ts';
import { RingWriter } from './ring-writer.ts';
import { waitFor } from './wait.ts';
import { CALL, CAPTURE, CLOSED, WorkerPeer, spawnWorker, workerHome } from './worker-process.ts';

const KEYS = { anthropic: 'test-anthropic-key', elevenlabs: 'test-elevenlabs-key', soniox: 'test-soniox-key' };
const ANCHOR_NS = 1_000_000_000n, RATE = 16_000, VOICE_RATE = 48_000, FRAME_MS = 20, SAMPLES_PER_MS = RATE / 1000;
/** One way through the call. */
export const CALL_MS = 400;
/** The recognizer takes so many words for a finished clause. */
export const CLAUSE_WORDS = 5;
/** The services, as slow as they were in a real call: a word is shown, a phrase is settled, a translation is ready, a voice begins. */
const WORD_SHOWN_MS = 620, WORD_SETTLED_MS = 1240, PHRASE_SETTLED_MS = 680, PHRASE_GAP_MS = 700, TRANSLATION_MS = 900, VOICE_BEGINS_MS = 170;
/** The app's own detectors: a sound is told, a quiet is told, speech is told, its end is told. */
const SOUND_TOLD_MS = 40, QUIET_TOLD_MS = 200, SPEECH_TOLD_MS = 180, SPEECH_OVER_MS = 474;
/** A made word and the pause after it; a voice that says a word takes as long as the person did. */
const WORD_MS = 400, WORD_GAP_MS = 40, VOICE_FRAMES_PER_CHAR = 2150;
/** The recorder's way of giving way: VoiceGivesWay.swift. */
const LOWERED = 0.3, GAP_WITHIN_MS = 400;
/** The live voice under the words of a translation, and while it pauses or is being made: OriginalUnderneath.swift. */
const UNDERNEATH = 0.16, WAITING = 0.25;

export type Setting = 'none' | 'speak' | 'listen' | 'both';
type Lane = 'speak' | 'listen';
type Side = 'mic' | 'remote';
const SIDES = ['mic', 'remote'] as const;
type Word = { text: string; from: number; to: number; language: string };
type News = { kind: 'sound' | 'quiet' | 'speech' | 'ended'; at: number; told: number };
/** What reached a person's ear: whose words, in whose voice, when and how loud. */
export type AtEar = { text: string; from: number; to: number; by: 'person' | 'their voice' | 'my voice'; level: number };
export type Turn = { at: number; lane: Lane; what: 'quieter' | 'back' | 'silent' | 'goes on' };

/** Every made word occurs once, so each can be found at the ear and none is taken for an echo by chance. A word of one language is
 *  turned into its own word of the other one, syllable by syllable. */
const SYLLABLES = { de: ['ba', 've', 'do', 'gu', 'lu', 'so', 'mu', 'te', 'ra', 'ke', 'no', 'pa'], en: ['fi', 'xo', 'ja', 'we', 'qu', 'yo', 'hi', 'ca', 'ze', 'fy', 'ju', 'xa'] } as const;
export type Language = keyof typeof SYLLABLES;
const LANGUAGES: readonly Language[] = ['de', 'en'];
const other = (language: Language): Language => (language === 'de' ? 'en' : 'de');
function madeWord(n: number, language: Language): string {
  const table = SYLLABLES[language];
  let rest = (n * 97) % table.length ** 4, text = '';
  for (let i = 0; i < 4; i++) { text += table[rest % table.length]; rest = Math.floor(rest / table.length); }
  return text;
}
export function into(text: string, target: Language): string {
  const source = SYLLABLES[other(target)] as readonly string[];
  return text.split(' ').map((word) => (word.match(/../g) ?? []).map((s) => { const i = source.indexOf(s); return i < 0 ? s : SYLLABLES[target][i]; }).join('')).join(' ');
}

/** The time of one scene, so that several may be played at once. */
class Clock {
  private began = performance.now();
  start(): void { this.began = performance.now(); }
  now(): number { return performance.now() - this.began; }
  /** The same moment as the recorder tells it: the sound of a scene begins at the anchor of its views. */
  hostNs(): string { return String(ANCHOR_NS + BigInt(Math.round(this.now() * 1e6))); }
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A list that is read in the order its entries are told, and may grow while it is read. */
class Told<T extends { told: number }> {
  private readonly list: T[] = [];
  add(entry: T): void { let i = this.list.length; while (i > 0 && this.list[i - 1]!.told > entry.told) i--; this.list.splice(i, 0, entry); }
  due(at: number): T[] { let n = 0; while (n < this.list.length && this.list[n]!.told <= at) n++; return this.list.splice(0, n); }
}

/** The detectors on one side of a Mac: they are given how loud it is at every step and tell what they hear. */
class Detectors {
  private readonly tell: (news: News) => void;
  private loudFrom: number | null = null;
  private lastLoud = -Infinity;
  private sounds = false;
  private speaks = false;
  constructor(tell: (news: News) => void) { this.tell = tell; }
  hear(at: number, loud: boolean): void {
    if (loud) {
      this.loudFrom ??= at; this.lastLoud = at;
      if (!this.sounds && at - this.loudFrom >= SOUND_TOLD_MS) { this.sounds = true; this.tell({ kind: 'sound', at: this.loudFrom, told: at }); }
      if (!this.speaks && at - this.loudFrom >= SPEECH_TOLD_MS) { this.speaks = true; this.tell({ kind: 'speech', at: this.loudFrom, told: at }); }
      return;
    }
    if (this.sounds && at - this.lastLoud >= QUIET_TOLD_MS) { this.sounds = false; this.tell({ kind: 'quiet', at: this.lastLoud, told: at }); }
    if (at - this.lastLoud >= QUIET_TOLD_MS) this.loudFrom = null;
    if (this.speaks && at - this.lastLoud >= SPEECH_OVER_MS) { this.speaks = false; this.tell({ kind: 'ended', at: this.lastLoud, told: at }); }
  }
}

/** A lane's voice as the recorder plays it: block after block, held or lowered on the worker's word, reported as it goes. */
type Queued = { key: string; speed: number; written: number; position: number; final: number | null; said: number };
class Playback {
  readonly turns: Turn[] = [];
  readonly speeds: number[] = [];
  /** How loud the voice is at this step; 0 while nothing of it sounds. */
  level = 0;
  private readonly lane: Lane;
  private readonly clock: Clock;
  private readonly tell: { done(key: string, frames: number): void; progress(key: string, frames: number): void; text(key: string): string; word(text: string, ms: number, level: number): void };
  private readonly queue: Queued[] = [];
  private heldUntil = 0;
  private loweredUntil = 0;
  private askedAt: number | null = null;
  private silent = false;
  /** The worker gave the live voice back in full, until it has something to say again. */
  private givenBack = false;
  private quieter = false;
  private last = 0;
  private toldAt = 0;
  constructor(lane: Lane, clock: Clock, tell: Playback['tell']) { this.lane = lane; this.clock = clock; this.tell = tell; }
  get empty(): boolean { return this.queue.length === 0; }
  /** How loud the live voice is beside this one. */
  get underneath(): number { return this.level > 0 ? UNDERNEATH : this.givenBack && this.empty ? 1 : WAITING; }
  message(m: any): void {
    if (m.type === 'pcm_block' && m.block.lane === this.lane) {
      const b = m.block, key = JSON.stringify([b.call_id, b.lane, b.parent_id, b.attempt, b.output_epoch]);
      let q = this.queue.find((x) => x.key === key);
      if (!q) { q = { key, speed: m.speed ?? 1, written: 0, position: 0, final: null, said: 0 }; this.queue.push(q); this.speeds.push(q.speed); }
      q.written = b.first_frame + b.frame_count; this.givenBack = false;
    }
    if (m.type === 'parent_end') for (const q of this.queue) if (q.key === m.parent_key) q.final = m.final_frame_count;
    if (m.lane !== this.lane) return;
    if (m.type === 'cancel_lane') this.givenBack = true;
    if (m.type === 'hold_voice') this.heldUntil = this.clock.now() + m.hold_ms;
    if (m.type === 'lower_voice') this.loweredUntil = this.clock.now() + m.lower_ms;
  }
  step(at: number): void {
    const ms = at - this.last;
    this.last = at;
    const q = this.queue[0], ready = q !== undefined && q.position < q.written;
    if (at >= this.heldUntil) { if (this.silent) this.turn(at, 'goes on'); this.silent = false; this.askedAt = null; }
    else if (ready && !this.silent) {
      this.askedAt ??= at;
      if (this.inGap(q) || at - this.askedAt >= GAP_WITHIN_MS) { this.silent = true; this.turn(at, 'silent'); }
    }
    const lower = at < this.loweredUntil;
    if (ready && lower && !this.quieter) { this.quieter = true; this.turn(at, 'quieter'); }
    if (!lower && this.quieter) { this.quieter = false; this.turn(at, 'back'); }
    if (!ready || this.silent) { this.level = 0; if (q && !this.silent) this.finish(q); return; }
    this.level = this.inGap(q) ? 0 : this.quieter ? LOWERED : 1;
    q.position = Math.min(q.written, q.position + ms * VOICE_RATE / 1000 * q.speed);
    this.sayWords(q);
    if (at - this.toldAt >= 100 && q.position !== q.final) { this.toldAt = at; this.tell.progress(q.key, Math.floor(q.position)); }
    this.finish(q);
  }
  private turn(at: number, what: Turn['what']): void { this.turns.push({ at, lane: this.lane, what }); }
  /** The short quiet between two words. */
  private inGap(q: Queued): boolean { const perWord = 9 * VOICE_FRAMES_PER_CHAR; return q.position % perWord > perWord * 0.88; }
  private sayWords(q: Queued): void {
    const text = this.tell.text(q.key).trim(), words = text.split(/\s+/).filter(Boolean);
    while (q.said < words.length) {
      const through = words.slice(0, q.said + 1).join(' ').length * VOICE_FRAMES_PER_CHAR;
      if (q.position < Math.min(through, q.final ?? Infinity) - 1) return;
      this.tell.word(words[q.said]!, words[q.said]!.length * VOICE_FRAMES_PER_CHAR / VOICE_RATE * 1000 / q.speed, this.quieter ? LOWERED : 1);
      q.said++;
    }
  }
  private finish(q: Queued): void { if (q.final === null || q.position < q.final) return; this.queue.shift(); this.tell.done(q.key, q.final); }
}

/** What the scene gives a person to say: so many words, a pause between two words where it names one, at a time or after something. */
export type Line = { words: number; /** after how many words a pause, and how long */ pauses?: readonly { after: number; ms: number }[];
  /** where the line is loud, in ms from its beginning, when it was taken from a real voice */ sound?: readonly { from: number; to: number }[] };
/** How long the translator and the voice take, asked for each time; the usual times of a real call when nothing is given. */
export type Services = { translation: () => number; voice: () => number };
const USUAL: Services = { translation: () => TRANSLATION_MS, voice: () => VOICE_BEGINS_MS };
export type Planned = Line & { at: number };
/** What the person does about what they hear: asked at every step, it may say something once. */
export type Reaction = { when: (ear: readonly AtEar[], at: number) => boolean; /** the time a person takes to begin */ takes: number; says: Line };
export type Person = { language: Language; setting: Setting; says?: readonly Planned[]; /** sounds near their microphone that are no words */ noises?: readonly { at: number; ms: number }[]; reacts?: readonly Reaction[]; /** the live voice goes under the translation into the call */ underneath?: boolean; /** when they turn their Speak as off */ turnsOffAt?: number };

class Mac {
  readonly atEar: AtEar[] = [];
  readonly said: Word[] = [];
  readonly playback: Partial<Record<Lane, Playback>> = {};
  readonly person: Person;
  private readonly clock: Clock;
  worker!: ReturnType<typeof spawnWorker>;
  /** What this Mac's voice into the call and its person send to the other one. */
  toOther: { word: (w: Word) => void; level: (at: number, loud: boolean) => void } = { word: () => {}, level: () => {} };
  private readonly heardWords: Record<Side, Word[]> = { mic: [], remote: [] };
  private readonly news: Record<Side, Told<News>> = { mic: new Told(), remote: new Told() };
  private readonly detectors: Record<Side, Detectors>;
  private readonly arriving = new Told<{ told: number; word: Word; loud?: undefined } | { told: number; loud: boolean; word?: undefined }>();
  private readonly beganAt: Record<Side, Record<'sound' | 'speech', number>> = { mic: { sound: 0, speech: 0 }, remote: { sound: 0, speech: 0 } };
  private readonly soniox = new SonioxMock({ apiKey: KEYS.soniox });
  private readonly dialogue: DialogueServer;
  private readonly anthropic: AnthropicMock;
  private readonly recognizers = new Map<SonioxStream, Recognizer>();
  private readonly reacted = new Set<Reaction>();
  private readonly planned = new Set<Planned>();
  private readonly expected: AtEar[] = [];
  private recorder!: WorkerPeer;
  private readonly cleanup: (() => unknown)[] = [];
  private detector!: LineServer;
  private converted!: Record<Side, any>;
  private rings!: Record<Side, RingWriter>;
  private written = 0;
  private nextWord: number;
  private speaksUntil = 0;
  /** the sound of the lines that came with their own, and the words whose sound that is */
  private readonly loud: { from: number; to: number }[] = [];
  private readonly silentWords: Word[] = [];

  constructor(person: Person, firstWord: number, clock: Clock, services: Services) {
    this.dialogue = new DialogueServer({ apiKey: KEYS.elevenlabs, framesPerChar: VOICE_FRAMES_PER_CHAR, fragmentSizes: [9600], delayMs: () => services.voice() });
    this.person = person;
    this.clock = clock;
    this.nextWord = firstWord;
    this.detectors = { mic: new Detectors((n) => this.news.mic.add(n)), remote: new Detectors((n) => this.news.remote.add(n)) };
    this.anthropic = new AnthropicMock({ apiKey: KEYS.anthropic, script: async (call) => {
      if (call.kind !== 'translation') return { kind: 'labels' };
      const a = asked(call);
      if (a.kind === 'check') return raw({ wrong: [], correction: '' });
      await sleep(services.translation());
      const text = this.translated(call, a.kind === 'whole' ? a.source : a.words);
      if (a.kind === 'whole') return { kind: 'translated', target_text: text };
      if (a.kind === 'piece') return raw({ order: 'same', left: '', pairs: [{ source: a.words, translation: text }] });
      return raw(a.mayWait === null ? { translation: text } : { translation: text, wait: false, already_said_as: '' });
    } });
  }
  /** Every word in the language that is asked for, also of a phrase that has some in it already. */
  private translated(call: AnthropicCall, text: string): string {
    const d = JSON.parse(call.userText) as { target_language?: string }, to = d.target_language ?? /Target language: ([a-z]+)/.exec(JSON.stringify(call.request.system))?.[1];
    const target = LANGUAGES.find((l) => to?.startsWith(l));
    if (!target) throw new Error('a translation was asked for without its language');
    return into(text, target);
  }
  private get lanes(): Lane[] { return this.person.setting === 'both' ? ['speak', 'listen'] : this.person.setting === 'none' ? [] : [this.person.setting]; }

  async start(): Promise<void> {
    await Promise.all([this.anthropic.listen(), this.dialogue.listen(), this.soniox.listen()]);
    this.cleanup.push(() => this.anthropic.close(), () => this.dialogue.close(), () => this.soniox.close());
    const home = workerHome({
      voice_out: { notice: false, transport: 'api', urls: { dialogue: this.dialogue.endpoint, dialogue_http: CLOSED.http, anthropic: this.anthropic.endpoint } },
      speech: { languages: LANGUAGES, mic_primary: 'soniox', remote_primary: 'soniox', urls: { elevenlabs: CLOSED.ws, soniox: this.soniox.endpoint, deepgram: CLOSED.ws } } });
    this.cleanup.push(() => home.remove());
    this.detector = new LineServer(path.join(home.mc, 'run', 'localspeech.sock'));
    this.detector.onConnection = (c) => { c.send({ type: 'hello', model: 'parakeet', languages: [...LANGUAGES] }); };
    await this.detector.listen();
    this.cleanup.push(() => this.detector.close());
    this.worker = spawnWorker(home);
    // its folder is removed next, and only a worker that is gone writes nothing more into it
    this.cleanup.push(async () => { if (this.worker.child.exitCode === null && this.worker.child.signalCode === null) { this.worker.child.kill('SIGKILL'); await this.worker.exit; } });
    const main = await WorkerPeer.connect(home.sock);
    this.cleanup.push(() => main.close());
    main.onMessage = (m) => { if (m.type === 'keys_request') main.send({ type: 'keys_reply', request_id: m.request_id, keys: KEYS }); };
    main.send({ type: 'main_hello', request_id: 'main-1', consumer: 'main', after_cursor: 0 });
    await this.connectRecorder(home.sock, path.join(home.mc, 'run', 'voice-master'));
  }
  private async connectRecorder(sock: string, ringDir: string): Promise<void> {
    const capture = this.recorder = await WorkerPeer.connect(sock), recorder = new FakeCapture(), pass = (m: any): void => { capture.send(m); };
    this.cleanup.push(() => capture.close());
    recorder.attach({ receipt: pass, progress: pass, cancelStatusReply: pass, pinResult: pass } as never, { callId: CALL, captureInstance: CAPTURE });
    const text = (key: string): string => this.dialogue.mock.allContexts().filter((c) => c.id.split(':')[0] === parseParentKey(key as never).parentId).map((c) => c.texts.join('')).join('');
    for (const lane of this.lanes) this.playback[lane] = new Playback(lane, this.clock, { text,
      done: (key, frames) => { void recorder.deliverTerminal(key as never, { rendered: frames }); },
      progress: (key, frames) => { void recorder.deliverProgress(key as never, { rendered: frames }); },
      word: (word, ms, level) => { const w = { text: word, from: this.clock.now() - ms, to: this.clock.now(), language: lane === 'speak' ? other(this.person.language) : this.person.language };
        if (lane === 'speak') this.toOther.word(w); else this.atEar.push({ text: word, from: w.from, to: w.to, by: 'my voice', level }); } });
    capture.onMessage = (m) => { recorder.send(m as never); for (const p of Object.values(this.playback)) p.message(m); };
    const of = <T>(make: (k: Side) => T): Record<Side, T> => ({ mic: make('mic'), remote: make('remote') });
    const ref = { rate: RATE, callId: CALL, captureInstance: CAPTURE }, view = of((k) => makeSourceRef({ kind: k, ...ref }));
    this.converted = of((k) => makeSourceRef({ kind: k, ...ref, viewKind: 'converted', parentViewId: view[k].view_id }));
    this.rings = of((k) => new RingWriter({ file: path.join(ringDir, `${k}.ring`), kind: k, sampleRate: RATE, capacityFrames: RATE * 60 }));
    this.cleanup.push(() => this.rings.mic.close(), () => this.rings.remote.close());
    const epochs = (k: Side) => ({ capture_epoch: this.rings[k].captureEpoch, processing_generation: this.rings[k].processingGenerationNow });
    const own = { mode: 'own', target: null, target_generation: 0, cut: null, voice_plan_id: null };
    capture.send({ type: 'capture_hello', request_id: 'hello-1', views: [view.mic, view.remote], lanes: { speak: own, listen: own }, inventory: { complete: true, parents: [] },
      sources: of((k) => ({ source_generation: view[k].source_generation, ...epochs(k), view: view[k], start_sample: 0, start_host_ns: view[k].anchor.host_ns })),
      receipts: [], command_intervals: [], privacy_stopped: false, call_ended: false });
    await this.accepted(capture, 'hello-1');
    capture.startHeartbeat(200, () => this.clock.hostNs());
    for (const lane of this.lanes) {
      const target = lane === 'speak' ? other(this.person.language) : this.person.language, side: Side = lane === 'speak' ? 'mic' : 'remote', control_id = `c-${lane}`;
      capture.send({ type: 'device_route', request_id: `route-${lane}`, lane, output_epoch: 1, state: 'ready', uid: `uid-${lane}`, format: { sample_rate: VOICE_RATE, channels: 1, encoding: 's16le' }, latency_frames: 480 });
      capture.send({ type: 'lane_prepare', request_id: `prepare-${lane}`, control_id, lane, target, target_generation: 1, voice_plan: null });
      if ((await this.accepted(capture, `prepare-${lane}`) as { pending?: true } | undefined)?.pending) await waitFor(() => capture.ofType('lane_ready').some((m) => m.lane === lane), 8000, `${lane} ready`);
      capture.send({ type: 'lane_commit', request_id: `commit-${lane}`, control_id, cut: { lane, target_generation: 1, source_kind: side, ...epochs(side), cut_sample: 0, host_ns: String(process.hrtime.bigint()), requested_target: target, control_id } });
      await this.accepted(capture, `commit-${lane}`);
    }
  }
  private async accepted(capture: WorkerPeer, id: string): Promise<unknown> {
    const reply = await capture.waitForReply(id);
    if (!reply.ok) throw new Error(`${id} refused: ${JSON.stringify(reply)}`);
    return reply.value;
  }

  /** The person says a line from this moment on; a line begun while they still speak follows it. */
  say(line: Line, at: number): void {
    const began = Math.max(at, this.speaksUntil);
    let from = began;
    for (let i = 0; i < line.words; i++) {
      const w = { text: madeWord(this.nextWord++, this.person.language), from, to: from + WORD_MS - WORD_GAP_MS, language: this.person.language };
      this.said.push(w); this.heardWords.mic.push(w);
      from += WORD_MS + (line.pauses?.find((p) => p.after === i + 1)?.ms ?? 0);
    }
    for (const s of line.sound ?? []) this.loud.push({ from: began + s.from, to: began + s.to });
    this.silentWords.push(...(line.sound ? this.said.slice(-line.words) : []));
    this.speaksUntil = from;
  }
  speaks(at: number): boolean { return this.loud.some((s) => at >= s.from && at < s.to) || this.said.some((w) => at >= w.from && at < w.to + WORD_GAP_MS && !this.silentWords.includes(w)); }
  /** Whether anything sounds at their microphone: they speak, or something in the room. */
  sounds(at: number): boolean { return this.speaks(at) || (this.person.noises ?? []).some((n) => at >= n.at && at < n.at + n.ms); }
  /** Something of the other Mac is on its way through the call to this one. */
  arrives(word: Word, by: AtEar['by'], level: number): void {
    const w = { ...word, from: word.from + CALL_MS, to: word.to + CALL_MS };
    this.arriving.add({ told: w.to, word: w });
    // quiet speech with nothing over it is recognized; under the words of a translation it is lost
    if (level > UNDERNEATH || by === 'their voice') this.toBeRecognized(w);
    this.expected.push({ text: w.text, from: w.from, to: w.to, by, level });
  }
  private toBeRecognized(w: Word): void { this.heardWords.remote.push({ ...w, from: Math.max(w.from, this.heardWords.remote.at(-1)?.to ?? 0) }); }
  soundArrives(at: number, loud: boolean): void { this.arriving.add({ told: at + CALL_MS, loud }); }

  step(at: number): void {
    if (this.playback.speak && at >= (this.person.turnsOffAt ?? Infinity)) this.turnOff();
    for (const line of this.person.says ?? []) if (at >= line.at && !this.planned.has(line)) { this.planned.add(line); this.say(line, at); }
    for (const r of this.person.reacts ?? []) if (!this.reacted.has(r) && r.when(this.atEar, at)) { this.reacted.add(r); this.say(r.says, at + r.takes); }
    this.detectors.mic.hear(at, this.sounds(at));
    for (const p of Object.values(this.playback)) p.step(at);
    for (const a of this.arriving.due(at)) if (a.loud !== undefined) this.detectors.remote.hear(a.told, a.loud);
    for (let i = 0; i < this.expected.length;) { const e = this.expected[i]!; if (e.to > at) { i++; continue; } this.expected.splice(i, 1); this.atEar.push({ ...e, level: e.level * (this.playback.listen?.underneath ?? 1) }); }
    this.appendSound(at); this.tellDetected(at); this.recognize(at);
  }
  /** Speak as off: from now on the live voice goes into the call. */
  private turnOff(): void {
    delete this.playback.speak;
    this.recorder.send({ type: 'lane_stop', request_id: 'stop-speak', control_id: 'c-off', lane: 'speak', mode: 'own', at_block: 0 });
  }
  /** Each 20 ms of sound carries its own number and side, so whoever is sent a piece of it knows which moment of the call it is. */
  private appendSound(at: number): void {
    for (const upto = Math.floor(at / FRAME_MS); this.written < upto; this.written++) for (const [n, side] of SIDES.entries()) {
      const frame = Buffer.alloc(FRAME_MS * SAMPLES_PER_MS * 2);
      for (let i = 0; i < frame.length; i += 2) frame.writeInt16LE(this.written * 2 + n - 32768, i);
      this.rings[side].append(frame);
    }
  }
  private tellDetected(at: number): void {
    for (const side of SIDES) for (const n of this.news[side].due(at)) {
      const speech = n.kind === 'speech' || n.kind === 'ended', begins = n.kind === 'sound' || n.kind === 'speech', slot = speech ? 'speech' : 'sound', sample = Math.max(1, Math.round(n.at * SAMPLES_PER_MS));
      if (begins) this.beganAt[side][slot] = sample;
      this.detector.lastConnection?.send({ type: 'vad', source_ref: this.converted[side], range: { first: begins ? sample : Math.min(sample - 1, this.beganAt[side][slot]), end_exclusive: sample }, speech });
    }
  }
  private recognize(at: number): void {
    for (const stream of this.soniox.streams) {
      let r = this.recognizers.get(stream);
      if (!r) this.recognizers.set(stream, r = new Recognizer(stream));
      r.step(at, this.heardWords, (w) => into(w.text, other(w.language as Language)));
    }
  }
  get quiet(): boolean { return this.clock.now() >= this.speaksUntil && Object.values(this.playback).every((p) => p.empty) && this.expected.length === 0; }
  async stop(): Promise<void> { for (const step of this.cleanup.reverse()) await step(); }
}

/** One recognition session: it is sent the numbered sound, shows the words of that time, settles them, and translates clause by clause. */
class Recognizer {
  private readonly stream: SonioxStream;
  private side: Side | null = null;
  private read = 0;
  private position = 0;
  private offset = 0;
  private from = 0;
  private sentMs = 0;
  private shown = '';
  private finalize = false;
  private readonly settled = new Set<Word>();
  constructor(stream: SonioxStream) { this.stream = stream; }
  step(at: number, heard: Record<Side, readonly Word[]>, translate: (w: Word) => string): void {
    if (this.stream.finished) return;
    this.finalize = false;
    for (; this.read < this.stream.messages.length; this.read++) { const m = this.stream.messages[this.read]!; if (m.kind === 'finalize') this.finalize = true; if (m.kind === 'audio' && m.bytes.length >= 2) this.listen(m.bytes); }
    if (!this.side) return;
    const words = heard[this.side], final: any[] = [], open: any[] = [];
    for (let i = 0; i < words.length; i++) {
      const w = words[i]!;
      if (this.settled.has(w) || w.from < this.from - 50 || w.to > this.position || w.to + WORD_SHOWN_MS > at) continue;
      const next = words[i + 1], last = !next || next.from - w.to >= PHRASE_GAP_MS;
      if (open.length || !(this.finalize || at >= w.to + (last ? PHRASE_SETTLED_MS : WORD_SETTLED_MS))) { open.push(this.token(w, false)); continue; }
      this.settled.add(w); final.push(this.token(w, true));
      if (this.stream.config.translation && (last || (i + 1) % CLAUSE_WORDS === 0)) final.push(...this.clauseUpTo(words, i).map((x) => ({ text: ` ${translate(x)}`, confidence: 0.9, is_final: true, language: other(x.language as Language), source_language: x.language, translation_status: 'translation' })));
      if (last) final.push({ text: '<end>', is_final: true });
    }
    if (this.finalize) final.push({ text: '<fin>', is_final: true });
    const shown = JSON.stringify(open);
    if (!final.length && shown === this.shown) return;
    this.shown = shown;
    this.stream.emit([...final, ...open]);
  }
  private clauseUpTo(words: readonly Word[], end: number): Word[] {
    let first = end;
    while (first > 0 && first % CLAUSE_WORDS !== 0 && words[first]!.from - words[first - 1]!.to < PHRASE_GAP_MS) first--;
    return words.slice(first, end + 1).filter((w) => this.settled.has(w));
  }
  private token(w: Word, final: boolean): Record<string, unknown> {
    return { text: ` ${w.text}`, start_ms: Math.max(0, Math.round(w.from - this.offset)), end_ms: Math.max(1, Math.round(w.to - this.offset)), confidence: 0.95, is_final: final, speaker: '1', language: w.language, translation_status: 'original' };
  }
  private listen(bytes: Buffer): void {
    const number = bytes.readInt16LE(0) + 32768, frame = number >> 1, ms = bytes.length / (2 * SAMPLES_PER_MS);
    let same = 2;
    while (same < bytes.length && bytes.readInt16LE(same) + 32768 === number) same += 2;
    const whole = this.side && Math.abs(this.position - (frame + 0.5) * FRAME_MS) <= FRAME_MS ? this.position : frame * FRAME_MS;
    const at = same < bytes.length ? (frame + 1) * FRAME_MS - same / (2 * SAMPLES_PER_MS) : whole;
    if (!this.side) this.from = at;
    if (!this.side || Math.abs(at - this.position) > 25) this.offset = at - this.sentMs;
    this.side = SIDES[number & 1]!; this.position = at + ms; this.sentMs += ms;
  }
}

export type Heard = { said: readonly { text: string; from: number; to: number }[]; atEar: readonly AtEar[]; turns: readonly Turn[]; speeds: readonly number[] };
/** Plays a scene of `ms` milliseconds, or until it is `over` if that comes first, then waits until every voice has finished; what each of the two
 *  said and heard. */
export async function talk(a: Person, b: Person, ms: number, over: () => boolean = () => false, services: Services = USUAL): Promise<{ a: Heard; b: Heard }> {
  const clock = new Clock(), macs = [new Mac(a, 1, clock, services), new Mac(b, 7001, clock, services)] as const;
  try {
    await Promise.all(macs.map((m) => m.start()));
    return await play(macs, clock, ms, over);
  } finally { await Promise.all(macs.map((m) => m.stop())); }
}
async function play(macs: readonly [Mac, Mac], clock: Clock, ms: number, over: () => boolean): Promise<{ a: Heard; b: Heard }> {
  clock.start();
  for (const [me, them] of [[macs[0], macs[1]], [macs[1], macs[0]]] as const) me.toOther = { word: (w) => them.arrives(w, 'their voice', 1), level: (at, loud) => them.soundArrives(at, loud) };
  const sent = new Map<Mac, number>(macs.map((m) => [m, 0]));
  const step = (): void => {
    const at = clock.now();
    for (const [me, them] of [[macs[0], macs[1]], [macs[1], macs[0]]] as const) {
      me.step(at);
      const voice = me.playback.speak, level = voice?.level ?? 0, live = !voice || me.person.underneath === true;
      me.toOther.level(at, level > 0 || (live && me.sounds(at)));
      for (let i = sent.get(me)!; i < me.said.length && me.said[i]!.to <= at; i++) { sent.set(me, i + 1); if (live) them.arrives(me.said[i]!, 'person', voice?.underneath ?? 1); }
    }
  };
  const timer = setInterval(step, 10);
  try {
    while (clock.now() < ms && !over()) await sleep(Math.min(100, ms));
    await waitFor(() => macs.every((m) => m.quiet), 30_000, 'every voice to finish');
    for (const m of macs) if (m.worker.child.exitCode !== null) throw new Error(`a worker ended: ${m.worker.stderr().slice(-600)}`);
  } finally { clearInterval(timer); }
  const of = (m: Mac): Heard => ({ said: m.said, atEar: m.atEar, turns: Object.values(m.playback).flatMap((p) => p.turns).sort((x, y) => x.at - y.at), speeds: Object.values(m.playback).flatMap((p) => p.speeds) });
  return { a: of(macs[0]), b: of(macs[1]) };
}
