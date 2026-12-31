// A conversation in real time for the voice path: people who speak into the rings word by word, a recognizer that hears the words
// from the audio it is really sent, and a capture that plays the voice at its real length. The delays are those of the services on a
// real call; the words are made up.
import { execFileSync } from 'node:child_process';
import type { ScribeMock, ScribeSession, ScribeWord } from '../mock-vendors/scribe.ts';
import type { RingWriter } from './ring-writer.ts';

const CHUNK_MS = 100;
const CHAR_MS = 55;
/** Every sample of a word carries the word's number in its loudness, so what a recognizer hears is what it was sent. */
const LOUD = 3000, PER_WORD = 20;
const SYLLABLES = ['ba', 'de', 'fi', 'go', 'lu', 'ma', 'ne', 'ri', 'so', 'tu'];
export const nameOf = (n: number): string => SYLLABLES[Math.floor(n / 100) % 10]! + SYLLABLES[Math.floor(n / 10) % 10]! + SYLLABLES[n % 10]!;
export const wordsOf = (text: string): string[] => text.toLowerCase().match(/[a-z]+/g) ?? [];

/** `words` spoken from `at_ms`; `clause` of them, then a breath of `breath_ms`; the last one ends the sentence. */
export type Turn = { at_ms: number; words: number; clause?: number; breath_ms?: number };
export type Spoken = { text: string; from_ms: number; to_ms: number };

/** One person's part of the talk, laid out word by word on the time axis. */
export class Speaker {
  readonly words: Spoken[] = [];
  readonly turns: { from_ms: number; to_ms: number; words: string[] }[] = [];
  readonly rate: number;
  readonly language: string;
  constructor(o: { rate: number; language: string; firstWord: number }, turns: Turn[]) {
    this.rate = o.rate; this.language = o.language;
    let n = o.firstWord;
    for (const turn of turns) {
      let at = turn.at_ms;
      const said: string[] = [];
      for (let i = 1; i <= turn.words; i++) {
        const clauseEnds = !!turn.clause && i % turn.clause === 0 && i < turn.words;
        const text = nameOf(n++) + (i === turn.words ? '.' : clauseEnds ? ',' : '');
        this.words.push({ text, from_ms: at, to_ms: at + text.length * CHAR_MS });
        said.push(wordsOf(text)[0]!);
        at += (text.length + 1) * CHAR_MS + (clauseEnds ? turn.breath_ms ?? 0 : 0);
      }
      this.turns.push({ from_ms: turn.at_ms, to_ms: this.words.at(-1)!.to_ms, words: said });
    }
  }
  audio(fromMs: number, ms: number): Buffer {
    const frames = ms * this.rate / 1000, out = Buffer.alloc(frames * 2);
    for (const [n, w] of this.words.entries()) {
      if (w.to_ms <= fromMs || w.from_ms >= fromMs + ms) continue;
      const a = Math.max(0, Math.round((w.from_ms - fromMs) * this.rate / 1000)), b = Math.min(frames, Math.round((w.to_ms - fromMs) * this.rate / 1000));
      for (let i = a; i < b; i++) out.writeInt16LE((i % 2 ? -1 : 1) * (LOUD + n * PER_WORD), i * 2);
    }
    return out;
  }
}
/** Writes both people into their rings as time passes. */
export function speak(parts: { speaker: Speaker; ring: RingWriter }[]): { started_ms: number; stop(): void } {
  const started_ms = Date.now();
  let written = 0;
  const timer = setInterval(() => {
    while (Date.now() - started_ms >= written + CHUNK_MS) {
      for (const p of parts) p.ring.append(p.speaker.audio(written, CHUNK_MS));
      written += CHUNK_MS;
    }
  }, 10);
  return { started_ms, stop: () => clearInterval(timer) };
}

const PARTIAL_AFTER_MS = 250, PARTIAL_EVERY_MS = 200, COMMIT_AFTER_MS = 200, WORDS_AFTER_MS = 150, SENTENCE_SILENCE_S = 0.5;
type Hearing = { read: number; at_s: number; heard: { n: number; start: number; end: number }[]; quiet_s: number; shown: string; shownAt: number; said: number };

/** The recognizer: drafts of the open phrase, its end at a finished sentence, after the silence the session asked for, or when the
 *  client asks, then the words with their times. A phrase that is asked for with nothing open is refused as having no speech. */
export class Hearer {
  private readonly scribe: ScribeMock;
  /** each person's source has its own sample rate, so a session's rate says whom it hears */
  private readonly speakers: Speaker[];
  private readonly state = new Map<ScribeSession, Hearing>();
  private readonly timer: NodeJS.Timeout;
  constructor(scribe: ScribeMock, speakers: Speaker[]) {
    this.scribe = scribe; this.speakers = speakers;
    scribe.setSafeguard('ignore');
    this.timer = setInterval(() => { for (const s of this.scribe.sessions) this.hear(s); }, 20);
  }
  stop(): void { clearInterval(this.timer); }
  private hear(s: ScribeSession): void {
    let h = this.state.get(s);
    if (!h) this.state.set(s, h = { read: 0, at_s: 0, heard: [], quiet_s: 0, shown: '', shownAt: 0, said: 0 });
    while (h.read < s.chunks.length) {
      const chunk = s.chunks[h.read++]!;
      if (chunk.commit) { if (h.heard.length) this.end(s, h); else s.errorEvent('insufficient_audio_activity', 'no speech to commit'); continue; }
      this.take(h, chunk.bytes, s.rate);
    }
    if (!h.heard.length) return;
    const text = this.textOf(s, h);
    const silence = Number(s.query.get('vad_silence_threshold_secs') ?? 1.5);
    if (h.quiet_s >= silence || (h.quiet_s >= SENTENCE_SILENCE_S && text.endsWith('.'))) { this.end(s, h); return; }
    if (text !== h.shown && Date.now() - h.shownAt >= PARTIAL_EVERY_MS) {
      h.shown = text; h.shownAt = Date.now();
      const round = h.said;
      setTimeout(() => { if (h.said === round) s.partial(text, text.endsWith('.') ? 0.9 : 0.1); }, PARTIAL_AFTER_MS);
    }
  }
  private take(h: Hearing, pcm: Buffer, rate: number): void {
    const samples = pcm.length / 2;
    for (let i = 0; i < samples; i += 48) {
      const v = Math.abs(pcm.readInt16LE(i * 2)), at = h.at_s + i / rate;
      if (v < LOUD) { h.quiet_s += 48 / rate; continue; }
      h.quiet_s = 0;
      const n = Math.round((v - LOUD) / PER_WORD), last = h.heard.at(-1);
      if (last?.n === n) last.end = at; else h.heard.push({ n, start: at, end: at });
    }
    h.at_s += samples / rate;
  }
  private speakerOf(s: ScribeSession): Speaker { return this.speakers.find((p) => p.rate === s.rate)!; }
  private textOf(s: ScribeSession, h: Hearing): string { return h.heard.map((w) => this.speakerOf(s).words[w.n]!.text).join(' '); }
  private end(s: ScribeSession, h: Hearing): void {
    const speaker = this.speakerOf(s), text = this.textOf(s, h);
    const words: ScribeWord[] = h.heard.map((w) => ({ text: speaker.words[w.n]!.text, start: w.start, end: w.end }));
    h.heard = []; h.shown = ''; h.said++;
    setTimeout(() => { const index = s.commit(text); setTimeout(() => s.timestamps(index, text, words, speaker.language), WORDS_AFTER_MS); }, COMMIT_AFTER_MS);
  }
}

type Playing = { key: string; lane: string; rate: number; speed: number; written: number; position: number; final: number | null; from_ms: number | null; parts: Part[]; dry: boolean };
/** 16-bit mono played `speed` times faster at its own pitch, as capture plays it: skipping samples would raise the voice too. */
export function atSpeed(pcm: Buffer, rate: number, speed: number): Buffer {
  if (speed === 1 || !pcm.length) return pcm;
  const raw = ['-f', 's16le', '-ar', String(rate), '-ac', '1'];
  return execFileSync('ffmpeg', ['-v', 'error', ...raw, '-i', '-', '-af', `atempo=${speed}`, ...raw, '-'], { input: pcm, maxBuffer: 256 << 20, timeout: 30_000 });
}
/** Sound heard without a break: when it began and which frames of the phrase it was. */
export type Part = { at_ms: number; first: number; end: number };
export type Played = { key: string; lane: string; from_ms: number; to_ms: number; speed: number; parts: Part[] };
/** Plays each lane's phrases one after another for as long as they really last, both lanes at the same time. */
export class Player {
  readonly played: Played[] = [];
  /** when a voice was silent because it was held, with sound still to play */
  readonly held: { lane: string; from_ms: number; to_ms: number }[] = [];
  private readonly lanes = new Map<string, Playing[]>();
  private readonly heldUntil = new Map<string, number>();
  private readonly done: (key: string, frames: number) => void;
  private readonly progress: ((key: string, frames: number) => void) | undefined;
  private told = Date.now();
  private readonly timer: NodeJS.Timeout;
  private last = Date.now();
  /** `progress`: told of every phrase being played, each 100 ms */
  constructor(done: (key: string, frames: number) => void, progress?: (key: string, frames: number) => void) { this.done = done; this.progress = progress; this.timer = setInterval(() => this.play(), 10); }
  stop(): void { clearInterval(this.timer); }
  message(m: Record<string, any>): void {
    if (m.type === 'pcm_block') {
      const b = m.block, key = JSON.stringify([b.call_id, b.lane, b.parent_id, b.attempt, b.output_epoch]);
      const lane = this.lanes.get(b.lane) ?? [];
      this.lanes.set(b.lane, lane);
      let p = lane.find((x) => x.key === key);
      if (!p) lane.push(p = { key, lane: b.lane, rate: b.format.sample_rate, speed: m.speed ?? 1, written: 0, position: 0, final: null, from_ms: null, parts: [], dry: true });
      p.written = b.first_frame + b.frame_count;
    }
    if (m.type === 'hold_voice') this.heldUntil.set(m.lane, Date.now() + m.hold_ms);
    if (m.type === 'parent_end') for (const lane of this.lanes.values()) for (const p of lane) if (p.key === m.parent_key) p.final = m.final_frame_count;
  }
  private play(): void {
    const now = Date.now(), ms = now - this.last;
    this.last = now;
    const telling: Playing[] = [];
    for (const lane of this.lanes.values()) {
      const p = lane[0];
      if (!p) continue;
      if (now < (this.heldUntil.get(p.lane) ?? 0)) {
        const held = this.held.at(-1);
        if (held?.lane === p.lane && now - held.to_ms < 100) held.to_ms = now; else this.held.push({ lane: p.lane, from_ms: now, to_ms: now });
        continue;
      }
      p.from_ms ??= now;
      const before = p.position;
      p.position = Math.min(p.written, p.position + ms * p.rate * p.speed / 1000);
      // a phrase whose next words are not voiced yet is silent until they are
      if (p.dry && p.position > before) p.parts.push({ at_ms: now, first: before, end: before });
      if (p.position > before) p.parts.at(-1)!.end = p.position;
      p.dry = p.position >= p.written;
      if (this.progress && now - this.told >= 100 && p.position > before && !(p.final !== null && p.position >= p.final)) { telling.push(p); }
      if (p.final === null || p.position < p.final) continue;
      lane.shift();
      this.played.push({ key: p.key, lane: p.lane, from_ms: p.from_ms, to_ms: now, speed: p.speed, parts: p.parts });
      this.done(p.key, p.final);
    }
    if (telling.length) { this.told = now; for (const p of telling) this.progress!(p.key, Math.floor(p.position)); }
  }
}
