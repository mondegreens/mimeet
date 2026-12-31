// The voices at the microphone while a call goes on (people/room.ts says what they mean). The speech service's labels are linked to one
// voice each across its sessions by the same linker the other side has; a voice counts once it said two lines, because a service now and
// then gives a stray word to nobody's label.
import type { Segment } from '../speech/types.ts';
import { SpeakerLinker, type Span, type VoiceVector } from './relink.ts';
import { applyPick, emptyRoom, lineRuns, roomParts, spokenLine, type RoomPart, type RoomPick, type RoomState, type Spoken } from './room.ts';

/** From here a voice is somebody: lines it spoke in, and how long. */
const MIN_LINES = 2, MIN_SECONDS = 2;
/** Their side said something, more than a sound the recognizer took for a word. */
const THEIR_WORDS = 3;
/** The services that say who speaks. */
const TELLS_VOICES = new Set(['elevenlabs', 'soniox']);

type RoomLine = { text: string; parts?: RoomPart[] };
/** The microphone's lines of a call from its transcript, with the voices known so far. */
export function micLinesOf(rows: readonly Record<string, unknown>[]): Map<string, RoomLine> {
  const parts = roomParts(rows);
  return new Map(rows.flatMap((row): [string, RoomLine][] => {
    if (row.kind !== 'final' || row.used === false || row.channel !== 'mic' || typeof row.seg_id !== 'string' || typeof row.text !== 'string') return [];
    const told = parts.get(row.seg_id);
    return [[row.seg_id, { text: row.text, ...(told ? { parts: told } : {}) }]];
  }));
}

export type RoomOptions = {
  /** a recording started by hand, not a practice */
  possible: boolean;
  sampleRate: () => number;
  embed: (s: Span) => Promise<Float32Array | null>;
  ownerName: () => string;
  isOwner: (name: string) => boolean;
  /** what the call had before the engine started again */
  saved?: { state: RoomState; lines: Map<string, RoomLine> } | undefined;
  onState: () => void;
  onLine: (segId: string, parts: RoomPart[]) => void;
};

export class RoomVoices {
  readonly state: RoomState;
  private readonly o: RoomOptions;
  private readonly linker: SpeakerLinker;
  private readonly lines: Map<string, RoomLine>;
  private readonly heard = new Map<string, { lines: Set<string>; samples: number }>();
  /** the last line came from a recognizer that does not tell voices apart */
  untold = false;
  constructor(o: RoomOptions) {
    this.o = o; this.state = o.saved?.state ?? emptyRoom(); this.lines = o.saved?.lines ?? new Map();
    this.linker = new SpeakerLinker({ embed: o.embed, asks: false });
    this.linker.on('mapped', (e: { raw: string; key: string }) => { this.state.labels[e.raw] = e.key; });
    this.linker.on('relinked', () => { this.count(); this.o.onState(); });
    if (o.saved) {
      this.linker.restore(Object.entries(this.state.labels).map(([raw, key]) => ({ raw, key })));
      this.count();
    }
  }
  get possible(): boolean { return this.o.possible && !this.state.over; }
  get on(): boolean { return this.state.on; }

  /** A line of the microphone; its voices come with it or later (`told`). */
  line(segId: string, s: Segment): void {
    if (!this.possible) return;
    this.lines.set(segId, { ...this.lines.get(segId), text: s.text });
    const untold = !TELLS_VOICES.has(s.vendor);
    if (untold !== this.untold) { this.untold = untold; this.o.onState(); }
    this.told(segId, s);
  }
  /** The service said whose words they are. */
  told(segId: string, s: Segment): void {
    const line = this.lines.get(segId);
    if (!line || !this.possible || s.source_timing === 'pending') return;
    const runs = lineRuns(s.text, s.words); if (!runs.length) return;
    line.parts = runs.map((run) => ({ voice: this.linker.resolve({ session: s.session, label: run.label, epoch: s.epoch, first_sample: run.first_sample, last_sample: run.last_sample }).key,
      text: run.text, samples: run.last_sample - run.first_sample }));
    this.o.onLine(segId, line.parts);
    this.count(); this.o.onState();
  }
  /** The service found that two of a session's labels are one voice. */
  merged(session: string, from: string, to: string): void {
    const a = this.state.labels[`${session}|${from}`], b = this.state.labels[`${session}|${to}`];
    if (!this.possible || !b || a === b) return;
    if (a) for (const line of this.lines.values()) for (const part of line.parts ?? []) if (part.voice === a) part.voice = b;
    this.state.labels[`${session}|${from}`] = b; this.linker.restore([{ raw: `${session}|${from}`, key: b }]);
    if (a) this.forget(a, b);
    for (const [segId, line] of this.lines) if (line.parts?.some((p) => p.voice === b)) this.o.onLine(segId, line.parts);
    this.count(); this.o.onState();
  }
  /** Voice `a` was `b` all along: what the person said about `a` holds for `b`, unless they said something about `b` itself. */
  private forget(a: string, b: string): void {
    const s = this.state, name = s.names[a];
    if (!s.names[b] && !s.owner.includes(b)) { if (s.owner.includes(a)) s.owner.push(b); else if (name) s.names[b] = name; }
    // the place stays empty when both had one, so nobody else's number changes
    s.voices = s.voices.map((v) => (v !== a ? v : s.voices.includes(b) ? '' : b)); s.owner = s.owner.filter((v) => v !== a); delete s.names[a];
  }
  /** Somebody spoke on the other side, or a call app joined: a call. Two voices heard at the microphone before that stay a room, because a
   *  film or a colleague who dials in does not empty it. */
  otherSide(text: string | null): void {
    if (!this.possible || this.state.on || this.state.settled || (text !== null && text.split(/\s+/).filter(Boolean).length < THEIR_WORDS)) return;
    this.state.over = true; this.o.onState();
  }
  pick(pick: RoomPick): boolean {
    if (!applyPick(this.state, pick, this.o.isOwner)) return false;
    this.o.onState(); return true;
  }
  /** What a line of the microphone reads like in the room; null while there is none, or for a line that is not the microphone's. */
  spoken(segId: string): Spoken[] | null {
    const line = this.state.on ? this.lines.get(segId) : undefined;
    return line ? spokenLine(this.state, line.parts, line.text, this.o.ownerName()) : null;
  }
  vectors(): VoiceVector[] { return this.linker.vectors(); }
  remember(vectors: VoiceVector[]): void { this.linker.remember(vectors); }
  end(): void { this.linker.end(); }

  private count(): void {
    this.heard.clear();
    for (const [segId, line] of this.lines) for (const part of line.parts ?? []) {
      const voice = part.voice.startsWith('pending:') ? this.state.labels[part.voice.slice('pending:'.length)] : part.voice;
      if (!voice) continue;
      const h = this.heard.get(voice) ?? { lines: new Set<string>(), samples: 0 };
      h.lines.add(segId); h.samples += part.samples; this.heard.set(voice, h);
    }
    for (const [voice, h] of this.heard) if (!this.state.voices.includes(voice) && h.lines.size >= MIN_LINES && h.samples >= MIN_SECONDS * this.o.sampleRate()) this.state.voices.push(voice);
    if (this.possible && !this.state.settled) this.state.on = this.state.voices.filter(Boolean).length >= 2;
  }
}
