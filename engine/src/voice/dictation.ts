// What the person says into a text field of the window (`copilot voice-out hear`): the words come back in the language they were said in.
// The person's speech service hears them; when it does not answer, the other one does, if its key is there. Without a speech key the
// window uses the Mac's own dictation and does not come here.
import { SERVICE_NAME, can, type Present } from '../keys/capabilities.ts';
import { InterfaceError, readTunables, type UsageRecord } from './interfaces.ts';
import { hear, readSentence, type HearingService } from './recorded-sentence.ts';

export type Dictated = { ok: true; heard: string; language: string } | { ok: false; reason: string; message: string };
export type DictationOptions = { recording: Buffer; config: Record<string, unknown>; key: (service: HearingService) => string; onUsage: (records: UsageRecord[]) => void };

/** The usage of dictation is kept under this name, apart from any call. */
export const DICTATION = 'dictation';
export const DICTATION_MAX_S = 65;
const SERVICES: readonly HearingService[] = ['elevenlabs', 'soniox'];

const failed = (reason: string, message: string): Dictated => ({ ok: false, reason, message });
function unanswered(service: HearingService, reason: string): Dictated {
  const name = SERVICE_NAME[service];
  if (reason === 'recognizer_refused:quota_exceeded') return failed(reason, `Your ${name} account has no credit left. Add credit there, or type instead.`);
  if (reason.startsWith('recognizer_refused')) return failed(reason, `${name} refused the recording. Check its key in Settings › Keys.`);
  return failed(reason, `${name} did not answer. Check the connection and its key in Settings › Keys, then try again.`);
}

export async function dictate(o: DictationOptions): Promise<Dictated> {
  const have: Present = { anthropic: false, deepgram: false, pokee: false, elevenlabs: !!o.key('elevenlabs'), soniox: !!o.key('soniox') };
  if (!can('speech_you', have)) return failed('key_missing', 'Mimeet needs a speech key to write down what you say: add one in Settings › Keys.');
  const sound = readSentence(o.recording, DICTATION_MAX_S);
  if (!sound) return failed('recording_unusable', 'The recording could not be read. Try again.');
  const { tunables } = readTunables(o.config);
  let first: Dictated | null = null;
  for (const service of SERVICES.filter((s) => have[s])) {
    try {
      const { text, language } = await hear({ service, key: o.key(service), tunables, usedFor: DICTATION, onUsage: o.onUsage }, sound);
      return text ? { ok: true, heard: text, language } : failed('nothing_heard', 'Mimeet heard no words. Check that the right microphone is chosen, then try again.');
    } catch (e) { first ??= unanswered(service, e instanceof InterfaceError ? e.reason : 'recognizer_down'); }
  }
  return first!;
}
