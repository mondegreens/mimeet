// Languages and formats of the voice path: language identity, the worker's voice settings and the PCM format an endpoint delivers.
// Which target has which voice route is the route resolver's (`route-resolver.ts`).
import { InterfaceError, type PCMFormat, type SynthesisEndpoint, type FinalLanguage } from './interfaces.ts';
import { parseTarget } from './language-tag.ts';
import { ROUTE_MANIFEST } from './route-resolver.ts';

export type VoiceSettings = {
  /** 1.0 unless the person set another speed by hand; capture applies it, the worker counts playback debt with it */
  speed: number;
  /** the other side is told, before the first translated words, that the call is recorded and translated by an AI voice */
  notice: boolean;
};
export const DEFAULT_VOICE_SETTINGS: VoiceSettings = { speed: 1.0, notice: true };
const SPEED_RANGE = { min: 0.7, max: 1.2 };

/** The worker's voice settings from `voice_out.*`; a value outside its range keeps the default and is named in `issues`. The translator
 *  and the voice come from the lane's VoicePlan. */
export function readVoiceSettings(config: Record<string, unknown>): { settings: VoiceSettings; issues: string[] } {
  const v = (config.voice_out && typeof config.voice_out === 'object' ? config.voice_out : {}) as Record<string, unknown>;
  const issues: string[] = [];
  let speed = DEFAULT_VOICE_SETTINGS.speed;
  if (v.speed !== undefined) {
    if (typeof v.speed === 'number' && Number.isFinite(v.speed) && v.speed >= SPEED_RANGE.min && v.speed <= SPEED_RANGE.max) speed = v.speed;
    else issues.push('voice_out.speed');
  }
  let notice = DEFAULT_VOICE_SETTINGS.notice;
  if (typeof v.notice === 'boolean') notice = v.notice;
  else if (v.notice !== undefined) issues.push('voice_out.notice');
  return { settings: { speed, notice }, issues };
}

/** PCM output formats the dialogue endpoints document (HTTP stream; the WebSocket takes the same list). */
const DIALOGUE_PCM_RATES: readonly number[] = [8000, 16000, 22050, 24000, 32000, 44100, 48000];
/** The PCM format of an endpoint's `output_format` value, or `format_unsupported` for one the endpoint does not list. */
export function parseOutputFormat(endpoint: SynthesisEndpoint, outputFormat: string): PCMFormat {
  const m = /^pcm_(\d+)$/.exec(outputFormat);
  const rate = m ? Number(m[1]) : NaN;
  if (!DIALOGUE_PCM_RATES.includes(rate)) throw new InterfaceError('format_unsupported', `${endpoint} ${outputFormat}`);
  return { sample_rate: rate, channels: 1, encoding: 's16le' };
}

/** Whether a final is already in the target language as the target names it: the same base language, or two bases the route
 *  manifest writes as one language (tl and fil, nb and no), and the script and region when the target names them. */
export function sameLanguage(language: FinalLanguage, target: string): boolean {
  if (language.state !== 'known') return false;
  const spoken = parseTarget(language.bcp47), wanted = parseTarget(target);
  if (!spoken || !wanted) return false;
  const oneLanguage = spoken.base === wanted.base || ROUTE_MANIFEST.aliases.some((alias) =>
    (alias.from === spoken.base && alias.to === wanted.base) || (alias.from === wanted.base && alias.to === spoken.base));
  return oneLanguage && (!wanted.script || spoken.script === wanted.script) && (!wanted.region || spoken.region === wanted.region);
}
/** Scripts a language's usual script tag stands for, where the tag names more than one. */
const SCRIPT_MEMBERS: Readonly<Record<string, readonly string[]>> = { Jpan: ['Hira', 'Kana', 'Hani'], Kore: ['Hang', 'Hani'], Hans: ['Hani'], Hant: ['Hani'] };
/** Whether every letter of a text is in a script the target language is written in: a phrase that mixes in words of another
 *  script holds something to translate even when the recognizer names the target's language for the whole of it. */
export function writtenIn(text: string, target: string): boolean {
  let script: string | undefined;
  try { script = new Intl.Locale(target).maximize().script; } catch { return true; }
  if (!script) return true;
  const allowed = (SCRIPT_MEMBERS[script] ?? [script]).map((name) => `\\p{Script_Extensions=${name}}`).join('');
  try { return !new RegExp(`(?![${allowed}])\\p{L}`, 'u').test(text); } catch { return true; }
}
