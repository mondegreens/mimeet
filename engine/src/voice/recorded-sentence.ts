// A sentence recorded outside a call, heard by the recognizers a call uses: for Try the Translation (try-out.ts) and for the microphone
// buttons of the text fields (dictation.ts).
import { randomUUID } from 'node:crypto';
import { langBase } from '../speech/lang.ts';
import { ScribeRecognizer } from '../speech/recognizers/scribe.ts';
import { SonioxRecognizer } from '../speech/recognizers/soniox.ts';
import { InterfaceError, scribeProfile, sonioxProfile, type UsageRecord, type VoiceTunables } from './interfaces.ts';

export type Sound = { rate: number; pcm: Buffer };
export type HearingService = 'elevenlabs' | 'soniox';
export type HearOptions = {
  service: HearingService; key: string; tunables: VoiceTunables;
  /** the name its usage is kept under, apart from any call */
  usedFor: string; onUsage: (records: UsageRecord[]) => void;
};
const MODEL: Readonly<Record<HearingService, string>> = { elevenlabs: 'scribe_v3_live', soniox: 'stt-rt-v6' };
const PIECE_MS = 100, TICK_MS = 250;
/** After the last words the service still names their language and speaker; text without them is good enough. */
const LAST_DETAILS_MS = 1500;
const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

const WAV_HEADER = 44, SAMPLE_BYTES = 2, WAV_PCM = 1, MONO = 1;
/** The sound of a WAV file of 16-bit mono PCM, or null for any other file. */
export function readWav(file: Buffer): Sound | null {
  if (file.length < WAV_HEADER || file.toString('latin1', 0, 4) !== 'RIFF' || file.toString('latin1', 8, 12) !== 'WAVE') return null;
  let rate = 0;
  for (let at = 12; at + 8 <= file.length;) {
    const id = file.toString('latin1', at, at + 4), size = file.readUInt32LE(at + 4), body = at + 8;
    if (id === 'fmt ' && size >= 16 && body + 16 <= file.length) {
      if (file.readUInt16LE(body) !== WAV_PCM || file.readUInt16LE(body + 2) !== MONO || file.readUInt16LE(body + 14) !== SAMPLE_BYTES * 8) return null;
      rate = file.readUInt32LE(body + 4);
    }
    if (id === 'data') {
      const end = Math.min(body + size, file.length);
      return rate ? { rate, pcm: file.subarray(body, end - (end - body) % SAMPLE_BYTES) } : null;
    }
    at = body + size + size % 2;
  }
  return null;
}
export function writeWav(pcm: Buffer, rate: number): Buffer {
  const head = Buffer.alloc(WAV_HEADER);
  head.write('RIFF', 0, 'latin1'); head.writeUInt32LE(WAV_HEADER - 8 + pcm.length, 4); head.write('WAVEfmt ', 8, 'latin1');
  head.writeUInt32LE(16, 16); head.writeUInt16LE(WAV_PCM, 20); head.writeUInt16LE(MONO, 22); head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * SAMPLE_BYTES, 28); head.writeUInt16LE(SAMPLE_BYTES, 32); head.writeUInt16LE(SAMPLE_BYTES * 8, 34);
  head.write('data', 36, 'latin1'); head.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([head, pcm]);
}

/** The recording when it holds sound of at most this length, or null. */
export function readSentence(file: Buffer, maxSeconds: number): Sound | null {
  const sound = readWav(file);
  return sound && sound.pcm.length && sound.pcm.length <= maxSeconds * sound.rate * SAMPLE_BYTES ? sound : null;
}

/** The words of the recording and their language, as a call's recognizer hears them. Throws an `InterfaceError` when the service does
 *  not answer or refuses. */
export async function hear(o: HearOptions, sound: Sound): Promise<{ text: string; language: string }> {
  const t = o.tunables, common = { url: t.speech.urls[o.service], key: o.key, startSample: 0, sampleRate: sound.rate, openTimeoutMs: t.source.open_timeout_ms };
  const rec = o.service === 'elevenlabs'
    ? new ScribeRecognizer({ ...common, profile: scribeProfile(t), pieceAfterMs: t.source.piece_after_ms, keyterms: [], pingEveryMs: t.source.network_deadline_ms / 3,
      pendingMetadata: t.source.pending_metadata })
    : new SonioxRecognizer({ ...common, profile: sonioxProfile(t), languageHints: [], context: null, clientReferenceId: `${o.usedFor}:${randomUUID()}`,
      retentionMs: t.source.wire_replay_ms });
  const openedMs = Date.now(), said: string[] = [];
  let language = '', timers: NodeJS.Timeout[] = [];
  try {
    await new Promise<void>((resolve, reject) => {
      const failed = (reason: string) => reject(new InterfaceError(reason));
      const wait = (ms: number, then: () => void) => { timers.push(setTimeout(then, ms)); };
      rec.on('vendor_error', (e) => { if (e.fatal) failed(`recognizer_refused:${e.type}`); });
      rec.on('closed', (c) => { if (!c.expected) failed('recognizer_down'); });
      rec.on('committed', (c) => { said.push(c.text.trim()); language ||= langBase(c.language_code); if (rec.finishing) wait(LAST_DETAILS_MS, resolve); });
      rec.on('metadata', (m) => { language ||= langBase(m.language_code); });
      rec.on('drained', () => resolve());
      rec.on('ready', () => { void (async () => {
        const piece = Math.round(sound.rate * PIECE_MS / 1000);
        for (let first = 0; first * SAMPLE_BYTES < sound.pcm.length; first += piece) {
          const bytes = sound.pcm.subarray(first * SAMPLE_BYTES, (first + piece) * SAMPLE_BYTES);
          if (!rec.sendAudio({ range: { first, end_exclusive: first + bytes.length / SAMPLE_BYTES }, bytes } as Parameters<typeof rec.sendAudio>[0])) { failed('recognizer_down'); return; }
          await sleep(PIECE_MS / t.source.backlog_speed);
        }
        rec.drain(); wait(t.source.drain_timeout_ms, resolve);
      })(); });
      timers.push(setInterval(() => rec.tick(Date.now()), TICK_MS));
      rec.open().catch(() => failed('recognizer_down'));
    });
  } finally {
    for (const timer of timers) clearTimeout(timer);
    timers = [];
    rec.close();
    if (rec.sentSamples) {
      const id = `${o.usedFor}:${rec.providerSession || randomUUID()}`;
      o.onUsage([{ usage_id: `${id}:recognition`, idempotency_key: `${id}:${rec.sentSamples}`, call_id: o.usedFor, lane: 'speak', provider: rec.provider, model: MODEL[o.service],
        endpoint: common.url, voice_id: null, kind: 'recognition', role: 'primary', quantity: rec.sentSamples / sound.rate, unit: 'audio_seconds',
        cumulative_watermark: rec.sentSamples, exact: false, price_version: null, connected_ms: Date.now() - openedMs }]);
    }
  }
  return { text: said.join(' ').trim(), language };
}
