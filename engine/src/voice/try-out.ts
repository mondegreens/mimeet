// A translation of the person's own words outside a call (`copilot voice-out try`): a short recording made in the window goes through
// the recognizer, the translator and the voice a call uses, with the same settings and keys, and comes back as text and as sound. It
// proves the keys, the credit and the voice; it cannot prove the call app's side, so the window does not say that it does.
import { randomUUID } from 'node:crypto';
import type { call } from '../models/anthropic.ts';
import { langBase } from '../speech/lang.ts';
import { voiceReasonText } from '../keys/capabilities.ts';
import { DialogueSocket, readDictionaryLocators } from './dialogue.ts';
import { HttpDialogue } from './dialogue-http.ts';
import { InterfaceError, readTunables, readVoiceOutUrls, type PCMFormat, type UsageRecord, type VoicePlan } from './interfaces.ts';
import { hear, readSentence, writeWav } from './recorded-sentence.ts';
import { resolveVoicePlan, synthesisLanguageCode } from './route-resolver.ts';
import { TranslationClient, type TranslatorEffort, type TranslatorModel } from './translator.ts';
import { UsageMeter } from './usage.ts';

export type TryOut = { ok: true; heard: string; language: string; translated: string; sound: Buffer } | { ok: false; reason: string; message: string };
export type TryOutOptions = {
  recording: Buffer; target: string; config: Record<string, unknown>;
  key: (service: 'elevenlabs' | 'anthropic') => string;
  callFn: typeof call; onUsage: (records: UsageRecord[]) => void;
};

/** The usage of a try-out is kept under this name, apart from any call. */
export const TRY_OUT = 'try-out';
export const TRY_OUT_MAX_S = 15;
/** What a try-out says in its own words; any other reason has the words a call has for it. */
const WORDS: Readonly<Record<string, string>> = {
  nothing_heard: 'Mimeet heard no words. Check that the right microphone is chosen, then say a sentence.',
  same_language: 'You spoke the language you chose. Choose another one to hear a translation.',
  recording_unusable: 'The recording could not be read. Record it again.',
  recognizer_down: 'Speech recognition did not answer. Check the connection and your ElevenLabs key, then try again.',
};
const refused = (reason: string): TryOut => ({ ok: false, reason, message: WORDS[reason] ?? voiceReasonText(reason) });
const reasonOf = (e: unknown): string => e instanceof InterfaceError ? e.reason : 'recognizer_down';

type Tunables = ReturnType<typeof readTunables>['tunables'];

/** The translation in the plan's voice, whole. */
async function speak(o: TryOutOptions, t: Tunables, plan: VoicePlan, text: string, meter: UsageMeter, id: string): Promise<Buffer> {
  const format: PCMFormat = { sample_rate: Number(plan.synthesis.output_format.replace('pcm_', '')), channels: 1, encoding: 's16le' };
  const { urls } = readVoiceOutUrls(o.config), { locators } = readDictionaryLocators(o.config);
  const { model, voice_id: voiceId, output_format: outputFormat, endpoint } = plan.synthesis;
  const common = { key: o.key('elevenlabs'), model, voiceId, outputFormat, format, tunables: t, locators };
  o.onUsage([meter.synthesis({ lane: 'speak', parentKey: id, rangeId: '0', model, voiceId, endpoint, text, role: 'primary' })]);
  const pieces: Buffer[] = [], take = (chunk: { pcm: Buffer }) => { pieces.push(chunk.pcm); };
  let failed: string | null;
  if (endpoint === 'dialogue_http_stream') {
    const http = new HttpDialogue({ ...common, locale: plan.target.bcp47, url: urls.dialogue_http });
    http.on('pcm', take);
    ({ failed } = await http.synthesize(text, new AbortController().signal));
  } else {
    const socket = new DialogueSocket({ ...common, languageCode: synthesisLanguageCode(plan), url: urls.dialogue });
    try {
      failed = await new Promise<string | null>((resolve) => {
        socket.on('fault', (reason: string) => resolve(reason));
        const context = socket.open(id, text);
        context.on('pcm', take);
        context.once('done', (r: { failed: string | null }) => resolve(r.failed));
        context.end();
      });
    } finally { socket.close(); }
  }
  if (failed) throw new InterfaceError(failed);
  return writeWav(Buffer.concat(pieces), format.sample_rate);
}

export async function tryOut(o: TryOutOptions): Promise<TryOut> {
  if (!o.key('elevenlabs') || !o.key('anthropic')) return refused('key_missing');
  const sound = readSentence(o.recording, TRY_OUT_MAX_S);
  if (!sound) return refused('recording_unusable');
  const { tunables } = readTunables(o.config);
  const planned = resolveVoicePlan({ lane: 'speak', target: o.target, target_generation: 0, config: o.config, tunables, persisted: null, source_view_id: TRY_OUT });
  if (!planned.ok) return refused(planned.reason);
  const { plan } = planned, id = randomUUID(), meter = new UsageMeter(TRY_OUT);
  try {
    const heard = await hear({ service: 'elevenlabs', key: o.key('elevenlabs'), tunables, usedFor: TRY_OUT, onUsage: o.onUsage }, sound);
    if (!heard.text) return refused('nothing_heard');
    if (heard.language && heard.language === langBase(plan.target.bcp47)) return refused('same_language');
    const translator = new TranslationClient({ callFn: o.callFn, key: () => o.key('anthropic'), tunables, meter, instance: id, onUsage: async (records) => { o.onUsage(records); } });
    const effort = plan.translator_profile_id.slice(plan.translator_profile_id.lastIndexOf(':') + 1) as TranslatorEffort;
    const translated = await translator.translate({ lane: 'speak', unitId: TRY_OUT, model: plan.translator_model as TranslatorModel, effort, target: plan.target, source_text: heard.text,
      source_language: heard.language || null, context: [], glossary: [], glossary_version: 0 }, new AbortController().signal);
    if (!translated.ok) return refused(translated.reason);
    return { ok: true, heard: heard.text, language: heard.language, translated: translated.target_text, sound: await speak(o, tunables, plan, translated.target_text, meter, id) };
  } catch (e) { return refused(reasonOf(e)); }
}
