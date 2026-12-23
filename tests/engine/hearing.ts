// The hearing rule (engine/src/health/hearing.ts): named cases for false alarms and missed ones,
// then a seeded random walk over call timelines with properties that must hold in any call. No model call, no audio.
// Usage: node --experimental-strip-types tests/engine/hearing.ts <out.json> [seed]
import '../persona.mts';   // the test owner (tests/persona.mts)
import fs from 'node:fs';
import { hearing, type HearingIn } from '../../engine/src/health/hearing.ts';

const out = process.argv[2] ?? 'hearing.json';
const R: Record<string, { pass: boolean; [k: string]: unknown }> = {};
const rule = (k: string, pass: boolean, d: object = {}) => { R[k] = { pass, ...d }; console.log(k, pass ? 'PASS' : 'FAIL', JSON.stringify(d).slice(0, 300)); };
const S = 1000, T0 = 1_000_000;
const at = (over: Partial<HearingIn>): HearingIn => ({ now: T0, from: T0, lastRemote: 0, lastMic: 0, remoteTranscribing: true, askedOwner: [], micDenied: false, ...over });
const reasons = (h: HearingIn) => hearing(h).map((w) => w.reason);

// named cases
rule('H1_broken_tap_owner_talking_warns_at_45s', reasons(at({ now: T0 + 46 * S, lastMic: T0 + 30 * S })).includes('nothing_since_start')
  && !reasons(at({ now: T0 + 44 * S, lastMic: T0 + 30 * S })).length);
rule('H1b_his_long_opening_is_not_their_silence', !reasons(at({ now: T0 + 70 * S, lastMic: T0 + 68 * S })).length);
rule('H1c_nonstop_talk_over_a_broken_tap_warns_by_5_min', reasons(at({ now: T0 + 301 * S, lastMic: T0 + 300 * S })).includes('nothing_since_start'), { seed_found: 931848986 });
rule('H1d_lasting_warning_does_not_flap_while_he_talks', reasons(at({ now: T0 + 60 * S, lastMic: T0 + 59 * S, latched: true })).includes('nothing_since_start') && !reasons(at({ now: T0 + 60 * S, lastMic: T0 + 59 * S })).length
  && !reasons(at({ now: T0 + 60 * S, lastMic: T0 + 59 * S, lastRemote: T0 + 58 * S, latched: true })).includes('nothing_since_start'));
rule('H2_lobby_alone_and_silent_waits_120s', !reasons(at({ now: T0 + 100 * S })).length && reasons(at({ now: T0 + 121 * S })).includes('nothing_since_start'));
rule('H3_long_monologue_is_not_their_silence', !reasons(at({ now: T0 + 400 * S, lastRemote: T0 + 200 * S, lastMic: T0 + 399 * S })).length);
rule('H4_no_reply_after_he_stops_warns', reasons(at({ now: T0 + 400 * S, lastRemote: T0 + 200 * S, lastMic: T0 + 360 * S })).includes('silent_after_you'));
rule('H5_listening_alone_to_nobody_for_long_does_not_nag', !reasons(at({ now: T0 + 900 * S, lastRemote: T0 + 600 * S, lastMic: T0 + 500 * S })).length,
  { why: 'Alex silent for 400 s and them for 300 s: a pause in the meeting, not a broken tap he can act on' });
rule('H6_restart_or_wake_resets_the_clock', !reasons(at({ now: T0 + 30 * S, from: T0, lastRemote: T0 - 500 * S, lastMic: T0 + 20 * S })).length);
rule('H7_recording_turned_on_midcall_is_not_silence', !reasons(at({ now: T0 + 40 * S, from: T0, lastRemote: T0 - 900 * S, lastMic: T0 - 900 * S })).length);
const down = reasons(at({ now: T0 + 20 * S, lastRemote: T0 + 2 * S, remoteTranscribing: false }));
rule('H8_speech_outage_names_the_service_not_the_speaker', down.length === 1 && down[0] === 'speech_down', { down });
rule('H9_mic_denied_warns_at_once', reasons(at({ now: T0 + 1 * S, micDenied: true })).includes('mic_denied'));
rule('H10_dead_mic_after_two_questions', reasons(at({ now: T0 + 130 * S, lastRemote: T0 + 128 * S, askedOwner: [T0 + 60 * S, T0 + 110 * S] })).includes('mic_silent')
  && !reasons(at({ now: T0 + 130 * S, lastRemote: T0 + 128 * S, lastMic: T0 + 115 * S, askedOwner: [T0 + 60 * S, T0 + 110 * S] })).length
  && !reasons(at({ now: T0 + 100 * S, lastRemote: T0 + 98 * S, askedOwner: [T0 + 60 * S] })).length);
rule('H11_their_voice_clears_it', !reasons(at({ now: T0 + 300 * S, lastRemote: T0 + 299 * S, lastMic: T0 + 250 * S })).length);
// the other side's sound stopped (no I/O after a device change): said at once, by name, until it is back
const stopped = hearing(at({ now: T0 + 40 * S, lastRemote: T0 + 35 * S, lastMic: T0 + 39 * S, remoteAudioDown: true }));
rule('H16_their_sound_stopped_says_so_at_once', stopped.length === 1 && stopped[0]!.reason === 'audio_stopped' && stopped[0]!.lead === 'Not hearing the other side' && stopped[0]!.lasting
  && !reasons(at({ now: T0 + 40 * S, lastRemote: T0 + 35 * S, lastMic: T0 + 39 * S, remoteAudioDown: false })).length, { stopped });
rule('H12_texts_are_plain_words', hearing(at({ now: T0 + 500 * S, micDenied: true, lastMic: T0 + 10 * S })).every((w) => !/[_{}]|undefined|NaN/.test(w.lead + w.text)));

// seeded random walk: 300 calls of 10-40 min, a tick every 5 s like the engine. Turn-taking is a Markov chain (after the person they
// usually answer); a third of the calls have a broken remote tap; one call in eight is the person presenting (long turns with pauses,
// them silent for minutes), the one case the rule cannot tell from a tap that broke mid-call, reported separately.
let seed = Number(process.argv[3] ?? Date.now() % 1e9); const seed0 = seed;
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const pick = (p: [string, number][]) => { let x = rnd(); for (const [k, w] of p) { if ((x -= w) < 0) return k; } return p[p.length - 1][0]; };
const NEXT: Record<string, Record<string, [string, number][]>> = {
  talk: { v: [['r', 0.75], ['q', 0.15], ['v', 0.10]], r: [['v', 0.6], ['r', 0.25], ['q', 0.15]], q: [['r', 0.55], ['v', 0.45]] },
  present: { v: [['q', 0.45], ['v', 0.4], ['r', 0.15]], r: [['v', 0.9], ['q', 0.1]], q: [['v', 0.85], ['r', 0.15]] } };
const whyWarn: Record<string, number> = {}; const bad: string[] = []; let warnsBroken = 0, brokenCalls = 0; const working = { talk: [0, 0], present: [0, 0] }; const fading = { talk: 0, present: 0 };
for (let c = 0; c < 300; c++) {
  const len = (600 + Math.floor(rnd() * 1800)) * S, broken = rnd() < 0.33, kind = rnd() < 0.125 ? 'present' : 'talk'; if (broken) brokenCalls++;
  let lastRemote = 0, lastMic = 0, from = T0, warnedAt = 0, lastingAt = 0; const asked: number[] = [];
  let who = rnd() < 0.5 ? 'r' : 'v', until = T0 + Math.floor(rnd() * 20) * S;
  for (let now = T0; now < T0 + len; now += 5 * S) {
    if (now >= until) {
      who = pick(NEXT[kind][who]);
      until = now + (who === 'v' ? 5 + rnd() * (kind === 'present' ? 235 : 90) : who === 'r' ? 5 + rnd() * 60 : 3 + rnd() * (kind === 'present' ? 40 : 12)) * S;
      if (who === 'r' && rnd() < 0.3) asked.push(now);
      if (rnd() < 0.02) from = now;   // a restart, wake or recording turned on
    }
    if (who === 'r' && !broken) lastRemote = now;
    if (who === 'v') lastMic = now;
    const w = hearing({ now, from, lastRemote, lastMic, remoteTranscribing: true, askedOwner: asked, micDenied: false }).filter((x) => x.id === 'hearing' && (x.lasting || !broken));
    if (w.length && lastRemote && now - lastRemote < 6 * S) bad.push(`c${c}: warned ${Math.round((now - lastRemote) / S)} s after their voice`);
    if (w.some((x) => x.reason === 'silent_after_you') && now - lastMic < 30 * S) bad.push(`c${c}: warned while Alex was still talking`);
    if (w.length && now - from < 45 * S) bad.push(`c${c}: warned ${Math.round((now - from) / S)} s after listening restarted`);
    if (w.some((x) => x.lasting) && !lastingAt) lastingAt = now;
    if (w.length && !warnedAt) { warnedAt = now; if (!broken && w[0].lasting) whyWarn[`${kind}:${w[0].reason}`] = (whyWarn[`${kind}:${w[0].reason}`] ?? 0) + 1; }
  }
  if (broken && warnedAt) warnsBroken++;
  if (broken && !warnedAt && lastMic > from && T0 + len - from > 50 * S) bad.push(`c${c}: broken tap, Alex spoke after listening restarted, never warned`);
  if (!broken) { working[kind as 'talk' | 'present'][0]++; if (lastingAt) working[kind as 'talk' | 'present'][1]++; if (warnedAt && !lastingAt) fading[kind as 'talk' | 'present']++; }
}
rule('H13_random_calls_hold_the_properties', bad.length === 0, { seed: seed0, calls: 300, problems: bad.slice(0, 8), problems_n: bad.length });
rule('H14_broken_tap_is_caught', warnsBroken === brokenCalls, { broken: brokenCalls, warned: warnsBroken });
// success criterion set before the run: a lasting false warning in under 3 % of working conversations
rule('H15_working_conversations_rarely_warn', working.talk[1] / Math.max(1, working.talk[0]) < 0.03, { calls: working.talk[0], lasting_warned: working.talk[1], fading_once: fading.talk, why: whyWarn });
const known = { H16_presentations_known_limit: { status: 'NOT GATED', calls: working.present[0], lasting_warned: working.present[1], fading_once: fading.present, why: 'Alex presenting with them silent for minutes looks the same as a tap broken mid-call; reported, not gated' } };
// a known limit is reported apart from the rules: it is not a PASS
console.log('H16_presentations_known_limit NOT GATED', JSON.stringify(known.H16_presentations_known_limit));

const pass = Object.values(R).every((r) => r.pass);
fs.writeFileSync(out, JSON.stringify({ all: pass, seed: seed0, rules: R, known_limits: known }, null, 2));
console.log('ALL', pass);
process.exit(pass ? 0 : 1);
