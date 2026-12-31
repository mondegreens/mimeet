// What works with the keys this Mac has: a missing key never breaks anything; the app says which function is
// off. The one table of which feature needs which service key, what the person
// gets without it, and the one wording the windows show. The engine decides from it before any model or speech request (no
// request goes out with an empty key) and sends it to the windows (`capabilities` in the attach snapshot, `copilot capabilities`
// for Home and the menu bar); every message about a missing key comes from offText() or summaryLines().
export type Service = 'anthropic' | 'elevenlabs' | 'deepgram' | 'soniox' | 'pokee';
/** As Settings › Keys names them. */
export const SERVICE_NAME: Record<Service, string> = { anthropic: 'Anthropic', elevenlabs: 'ElevenLabs', deepgram: 'Deepgram', soniox: 'Soniox', pokee: 'Pokee' };

export type Feature = 'speech_them' | 'speech_you' | 'room_voices' | 'ask' | 'catch_up' | 'notes' | 'summaries' | 'library_answer' | 'prep_reading' | 'voice';
type Rule = {
  label: string;
  /** the same in a list ("Ask, Catch me up and voice translation are off") */
  short: string;
  /** any one of these sets of keys is enough */
  needs: Service[][];
  /** what the person gets without them ('off' when nothing) */
  without: string;
};
export const FEATURES: Record<Feature, Rule> = {
  speech_them: { label: "Their side's transcript", short: "their side's transcript", needs: [['elevenlabs'], ['soniox']], without: 'made on this Mac, slower and less exact' },
  // your side: ElevenLabs, as for the other side; Deepgram only when the settings name it for the microphone
  speech_you: { label: 'Your side\'s transcript', short: 'your side\'s transcript', needs: [['elevenlabs'], ['soniox']], without: 'made on this Mac, slower and less exact' },
  // the recognizer on this Mac writes words, not who said them
  room_voices: { label: 'Telling apart people in one room', short: 'telling apart people in one room', needs: [['elevenlabs'], ['soniox']], without: 'everyone at your microphone is written as you' },
  ask: { label: 'Ask in a call', short: 'written answers in a call', needs: [['anthropic'], ['pokee']], without: 'what was found is shown without a written answer' },
  catch_up: { label: 'Catch me up', short: 'Catch me up', needs: [['anthropic']], without: 'off' },
  notes: { label: 'Notes after a call', short: 'notes after calls', needs: [['anthropic']], without: 'kept waiting and written once the key is added' },
  summaries: { label: 'Running summaries', short: 'running summaries', needs: [['anthropic']], without: 'off' },
  library_answer: { label: 'A written answer in Ask your meetings', short: 'written answers on Home', needs: [['anthropic'], ['pokee']], without: 'what was found is shown without a written answer' },
  prep_reading: { label: 'Reading a meeting from one sentence', short: 'the closer reading of a new meeting', needs: [['anthropic']], without: 'read on this Mac; people and goal may be missed' },
  voice: { label: 'Voice translation', short: 'voice translation', needs: [['elevenlabs', 'anthropic']], without: 'off' },
};

export type Capability = { feature: Feature; label: string; on: boolean; missing: Service[]; without: string; text: string };
export type Present = Record<Service, boolean>;

/** The fewest keys that would turn a feature on: the set with the fewest missing services. */
function missingFor(rule: Rule, have: Present): Service[] {
  const options = rule.needs.map((set) => set.filter((s) => !have[s]));
  return options.reduce((a, b) => (b.length < a.length ? b : a), options[0] ?? []);
}
const names = (ss: Service[], joiner = ' and '): string => ss.map((s) => SERVICE_NAME[s]).join(joiner);
const article = (s: string) => (/^[AEIOU]/.test(s) ? 'an' : 'a');

/** Whether a feature can run with these keys: every feature asks this before any request, so none goes out with an empty key. */
export function can(feature: Feature, have: Present): boolean {
  return missingFor(FEATURES[feature], have).length === 0;
}

export function capabilities(have: Present): Capability[] {
  return (Object.keys(FEATURES) as Feature[]).map((f) => {
    const r = FEATURES[f], missing = missingFor(r, have), on = missing.length === 0;
    return { feature: f, label: r.label, on, missing, without: r.without, text: on ? '' : offText(f, have) };
  });
}

/** The one sentence for a feature that is off or reduced: "Ask in a call needs an Anthropic key: add it in Settings › Keys." */
export function offText(f: Feature, have: Present): string {
  const r = FEATURES[f], miss = missingFor(r, have);
  if (!miss.length) return '';
  const alternatives = r.needs.length > 1 && r.needs.every((s) => s.length === 1);
  const keys = alternatives ? `${article(SERVICE_NAME[r.needs[0]![0]!])} ${names(r.needs.map((s) => s[0]!), ' or ')} key` : miss.length === 1 ? `${article(SERVICE_NAME[miss[0]!])} ${SERVICE_NAME[miss[0]!]} key` : `${names(miss)} keys`;
  const now = r.without === 'off' ? '' : ` Until then: ${r.without}.`;
  return `${r.label} needs ${keys}: add ${miss.length > 1 && !alternatives ? 'them' : 'it'} in Settings › Keys.${now}`;
}

/** The lines a window shows when keys are missing, one per missing service group, in plain words:
 *  "No Anthropic key: Ask in a call, Catch me up, … are off; notes wait for it. Add it in Settings › Keys." */
export function summaryLines(caps: Capability[]): string[] {
  const groups = new Map<string, Capability[]>();
  for (const c of caps) if (!c.on) { const k = c.missing.join('+'); groups.set(k, [...(groups.get(k) ?? []), c]); }
  const speech = caps.filter((c) => !c.on && (c.feature === 'speech_them' || c.feature === 'speech_you'));
  const out: string[] = [];
  if (speech.length) {
    const which = speech.length === 2 ? 'Both sides' : speech[0]!.feature === 'speech_them' ? 'Their side' : 'Your side';
    const need = 'an ElevenLabs or Soniox key';
    out.push(`${which} of the transcript ${speech.length === 2 ? 'are' : 'is'} made on this Mac, slower and less exact: add ${need} in Settings › Keys.`);
  }
  for (const [k, cs] of groups) {
    const rest = cs.filter((c) => c.feature !== 'speech_them' && c.feature !== 'speech_you' && c.feature !== 'room_voices'); if (!rest.length) continue;
    const off = rest.filter((c) => c.feature !== 'notes').map((c) => FEATURES[c.feature].short), notes = rest.some((c) => c.feature === 'notes');
    const svc = k.split('+') as Service[], one = svc.length === 1;
    const parts = [off.length ? `${cap(list(off))} ${off.length === 1 ? 'is' : 'are'} off` : '', notes ? `notes after calls wait for ${one ? 'it' : 'them'}` : ''].filter(Boolean);
    out.push(`No ${names(svc)} key${one ? '' : 's'}: ${parts.join('; ')}. Add ${one ? 'it' : 'them'} in Settings › Keys.`);
  }
  return out;
}
const list = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Voice translation as its real chain of services: any one key set per stage is enough. */
export type VoiceStage = 'recognition' | 'translation' | 'synthesis';
export const VOICE_STAGES: Record<VoiceStage, { label: string; needs: Service[][] }> = {
  recognition: { label: 'Hearing speech', needs: [['elevenlabs'], ['soniox']] },
  translation: { label: 'Translating', needs: [['anthropic']] },
  synthesis: { label: 'Speaking the translation', needs: [['elevenlabs']] },
};
export function voiceStages(have: Present): { stage: VoiceStage; label: string; on: boolean; missing: Service[] }[] {
  return (Object.keys(VOICE_STAGES) as VoiceStage[]).map((stage) => {
    const rule = VOICE_STAGES[stage], cheapest = missingFor({ label: rule.label, short: rule.label, needs: rule.needs, without: 'off' }, have);
    // a stage any of several keys can run names every one of them while none is there
    const missing = cheapest.length && rule.needs.length > 1 ? [...new Set(rule.needs.flat().filter((s) => !have[s]))] : cheapest;
    return { stage, label: rule.label, on: cheapest.length === 0, missing };
  });
}

/** The words the windows show for every voice-translation reason. A reason is a stable code from the voice path; the person reads
 *  only these sentences: what happened, then what to do. */
const SAVE_FAILED = 'Translation could not save its progress and stopped this direction. Your call audio continues.';
const NOT_STORED = 'Translated speech could not be stored for playback, so that phrase is kept unsaid.';
const LAST_WORDS = 'The last words of the call may be missing from the transcript: recognition did not finish in time.';
const NO_VOICE_CREDIT = 'Your ElevenLabs account has no credit left, so the phrase is kept unsaid. Add credit there; Mimeet tries again with the next phrase.';
const PAYMENT_ASKED = 'ElevenLabs asks for a payment before it speaks, so the phrase is kept unsaid. Check there that your plan allows voices from its library, and that credit is left.';
const NOT_IN_PLAN = 'Your ElevenLabs plan does not allow this voice, so the phrase is kept unsaid. Choose another voice in Settings › Translation, or check your ElevenLabs plan.';
export const VOICE_REASON_WORDS: Readonly<Record<string, string>> = {
  protocol_version: 'Parts of Mimeet are out of step after an update. Restart Mimeet.',
  stale_identity: 'Not applied: translation restarted in the meantime. Choose again.',
  stale_call: 'Not applied: the call changed. Choose again.',
  stale_generation: 'Not applied: a newer choice replaced it.',
  decode_error: 'Translation could not read a request. Try again, and restart Mimeet if it repeats.',
  line_too_long: 'Translation refused a request that was too long. Try again, and restart Mimeet if it repeats.',
  queue_full: 'Too many switches at once. Wait a moment, then choose again.',
  main_is_read_only: 'Translation refused a request it does not accept.',
  worker_start_timeout: 'Translation did not start in time. Mimeet tries again by itself.',
  worker_lost: 'Translation stopped unexpectedly and is restarting. Your call audio continues.',
  worker_restart_limit: 'Translation stopped after repeated failures. Your call audio continues; restart Mimeet to try again.',
  capture_authority_lost: 'Translation paused because the recorder restarted. It resumes once the call is confirmed.',
  journal_unavailable: SAVE_FAILED, journal_mailbox_full: SAVE_FAILED, journal_identity_conflict: SAVE_FAILED,
  journal_revision_conflict: SAVE_FAILED, journal_lane_full: SAVE_FAILED, journal_timeout: SAVE_FAILED,
  key_missing: 'Voice translation needs an ElevenLabs key and an Anthropic key: add them in Settings › Keys.',
  key_read_timeout: 'Your keys could not be read in time. Try again; if it repeats, open Settings › Keys.',
  api_route_not_selected: 'Voice translation uses the Anthropic API, and it is not selected for translation. Select it in Settings › Translation, then choose the language again.',
  route_unavailable: 'A translation setting names a route Mimeet does not offer. Change it in Settings › Translation.',
  price_unknown: 'Mimeet has no list price for this voice, so its spend is not counted yet. Translation works as usual.',
  source_not_acknowledged: 'Translation is waiting for the recorder to confirm the audio.',
  source_epoch_changed: 'The audio restarted. Translation continues from the new audio.',
  source_gap: 'Some audio was missed, so part of what was said may not be translated.',
  source_view_mismatch: 'The audio format changed unexpectedly, so this direction paused.',
  recognizer_down: 'Speech recognition is unavailable. Mimeet keeps trying.',
  'recognizer_refused:quota_exceeded': 'Your speech service account has no credit left, so translation cannot go on. Add credit there; Mimeet tries again by itself.',
  'synthesis_refused:voice_not_found': 'ElevenLabs no longer has this voice, so the phrase is kept unsaid. Choose another voice in Settings › Translation.',
  'synthesis_refused:quota_exceeded': NO_VOICE_CREDIT, 'synthesis_refused:insufficient_credits': NO_VOICE_CREDIT,
  'synthesis_refused:payment_required': PAYMENT_ASKED, 'synthesis_refused:paid_plan_required': PAYMENT_ASKED, 'synthesis_refused:http_402': PAYMENT_ASKED,
  'synthesis_refused:subscription_required': NOT_IN_PLAN, 'synthesis_refused:voice_access_denied': NOT_IN_PLAN, 'synthesis_refused:feature_not_available': NOT_IN_PLAN,
  commit_safeguard_unavailable: 'A long stretch without a pause could not be closed early. It is translated when the speaker pauses.',
  drain_timeout: LAST_WORDS, call_end_drain_timeout: LAST_WORDS,
  reconnect_failed: 'Speech recognition could not reconnect. Mimeet keeps trying.',
  retention_exhausted: 'The audio from that moment is no longer kept, so it cannot be recognized again.',
  rotation_due: 'Speech recognition is moving to a fresh connection.',
  local_language_unsupported: 'Recognition on this Mac does not know this language, so nothing is transcribed while the online service is down.',
  pending_bound_reached: 'Translation fell too far behind and stopped taking new phrases on this side.',
  translation_unresolved: 'A phrase could not be translated. Its text is kept.',
  translation_truncated: 'A translation was cut short, so that phrase is kept unsaid.',
  translation_refused: 'The translation service declined a phrase. Its text is kept.',
  translation_invalid: 'A translation came back unusable, so that phrase is kept unsaid.',
  translation_timeout: 'A translation took too long, so that phrase is kept unsaid.',
  literal_check_failed: 'A phrase could not be prepared for the voice, so it is kept unsaid.',
  translation_doubt_numbers: 'A number in the spoken translation may differ from what was said.',
  translation_doubt_names: 'A name in the spoken translation may differ from what was said.',
  handoff_timing_unknown: 'Speech recognition reconnected while this phrase was said. It may repeat earlier words, so it was not spoken.',
  worker_restarted: 'Translation restarted while this phrase was being spoken.',
  capture_has_no_parent: 'Translation restarted while this phrase was being spoken.',
  call_end: 'The call ended before this phrase was spoken.',
  synthesis_protocol_error: 'The voice did not finish a phrase, so it is kept unsaid.',
  synthesis_timeout: 'The voice took too long, so that phrase is kept unsaid.',
  format_unsupported: 'The voice sent audio in a format Mimeet cannot play.',
  pcm_conflict: NOT_STORED, pcm_file_unavailable: NOT_STORED, pcm_file_short_read: NOT_STORED, spool_write_failed: NOT_STORED,
  generation_exceeds_reservation: NOT_STORED,
  spool_full: 'Too much translated speech is waiting, so new phrases are kept unsaid until it plays.',
  device_lost: 'An audio device disconnected. Reconnect it or choose another in Settings › Translation.',
  route_changed: 'Your audio devices changed, and translation moved with them.',
  vpio_failed: 'Your microphone could not be prepared for translation, so Speak as is off.',
  bridge_underflow: 'Their audio skipped for a moment.',
  bridge_overflow: 'Their audio skipped for a moment.',
  headphones_needed: 'Mimeet cannot keep the translation from your speakers out of your microphone now. Connect headphones, then choose the language again.',
  call_app_unknown: 'Listen as works once the call app is using your microphone and speakers. Join the call, then choose the language again.',
  uplink_unavailable: 'Speak as needs BlackHole 2ch. Install it in Settings › Translation, then choose it as the microphone in your call app.',
  tap_failed: 'Mimeet cannot hear the call app\u2019s audio.',
  unmute_failed: 'The call app\u2019s sound could not be restored. Check its volume.',
  receipt_outbox_full: 'Playback reports piled up, so this direction paused.',
  effect_underrun: 'The voice speed effect ran short and skipped a moment.',
  already_in_target: 'They already speak your language, so you hear them as they are.',
  prepare_superseded: 'Replaced by your newer choice.',
  prepare_timeout: 'The language switch took too long and was cancelled. Choose it again.',
  target_unsupported: 'No voice can speak this language yet.',
  control_expired: 'The switch did not finish in time and was cancelled. Choose it again.',
  capture_unavailable: 'The recorder is not running, so translation cannot be switched now.',
  replay_unavailable: 'That part is no longer kept, so it cannot be played again.',
  config_value_invalid: 'A setting has a value Mimeet cannot use. Your call audio continues; correct the setting, or remove it from Mimeet\u2019s settings file to use the default.',
};
/** Reasons that carry a detail after a colon: the words name the kind of failure, never the detail. A few details have words of their
 *  own above: no credit left, a voice that is gone or not in the plan, where the key is right. */
export const VOICE_REASON_PREFIX_WORDS: Readonly<Record<string, string>> = {
  recognizer_refused: 'Speech recognition refused the audio. Check that service\u2019s key in Settings › Keys.',
  synthesis_refused: 'The voice service refused a phrase, so it is kept unsaid. Check your ElevenLabs key in Settings › Keys.',
  return_echo_bypassed: 'Their voice may reach your translation as an echo, because echo removal is off for this audio route.',
};
export const VOICE_REASON_FALLBACK = 'Translation hit a problem on this side. Your call audio continues.';
export function voiceReasonText(reason: string): string {
  const known = VOICE_REASON_WORDS[reason];
  if (known) return known;
  const prefix = reason.split(':')[0] ?? '';
  return VOICE_REASON_PREFIX_WORDS[prefix] ?? VOICE_REASON_FALLBACK;
}
