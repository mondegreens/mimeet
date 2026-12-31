// Checks capture on the COPILOT_TEST synthetic sources. Usage: node synthetic.mjs <capture-binary> <out.json>
process.env.MC_OWNER_NAMES ??= 'alex,alexander,алекс,александр';   // the test owner (tests/persona.mts)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Client, Ring, CAP, sleep, rmsDb, peakHz, readMarks, validateMsg, validate, pctl, schema } from './lib.mjs';

const [bin, outFile] = process.argv.slice(2);
// a folder of its own: two runs at once in one folder replace each other's rings
const MC = path.join(process.env.TMPDIR || '/tmp', `mc-c1-${process.pid}`);
const SOCK = path.join(MC, 'run', 'capture.sock');
const R = { rules: {}, notes: [] };
const rule = (k, pass, data) => { R.rules[k] = { pass: !!pass, ...data }; console.log(k, pass ? 'PASS' : 'FAIL', JSON.stringify(data, (q, v) => (typeof v === 'bigint' ? Number(v) : v)).slice(0, 400)); };
const save = () => fs.writeFileSync(outFile, JSON.stringify(R, (k, v) => (typeof v === 'bigint' ? Number(v) : v), 1));

fs.rmSync(MC, { recursive: true, force: true });
fs.mkdirSync(MC, { recursive: true });
fs.writeFileSync(path.join(MC, 'config.json'), JSON.stringify({ capture: { autostart: false } })); // a real call app can never open real devices here
let proc;
async function startCapture() {
  proc = spawn(bin, [], { env: { ...process.env, MC_HOME: MC, MC_LOGS: path.join(MC, 'logs'), COPILOT_TEST: '1', MC_T_REJOIN_S: '6', MC_T_QUIET_S: '3' }, stdio: ['ignore', 'ignore', 'pipe'] });
  proc.stderr.on('data', () => {});
  for (let i = 0; i < 100 && !fs.existsSync(SOCK); i++) await sleep(50);
  await sleep(100);
}
async function stopCapture() { const p = proc; const done = new Promise((r) => p.on('exit', (c, s) => r({ c, s }))); p.kill('SIGTERM'); return done; }

try {
  // ---- R2 ring files, header, epoch +1 per start ----
  await startCapture();
  const h1 = ['remote', 'mic', 'mic_raw'].map((c) => new Ring(path.join(MC, 'ring', `${c}.ring`)).header());
  const sizes = ['remote', 'mic', 'mic_raw'].map((c) => fs.statSync(path.join(MC, 'ring', `${c}.ring`)).size);
  // first start on a fresh $MC: the marks files must exist (or every first-run mark is lost)
  const marksFirstRun = ['remote', 'mic', 'mic_raw'].map((c) => fs.existsSync(path.join(MC, 'ring', `${c}.events.jsonl`)));
  const ex1 = await stopCapture();
  await startCapture();
  const h2 = ['remote', 'mic', 'mic_raw'].map((c) => new Ring(path.join(MC, 'ring', `${c}.ring`)).header());
  const epochFile = fs.readFileSync(path.join(MC, 'ring', 'epoch'), 'utf8').trim();
  const hdrOk = h2.every((h, i) => h.magic === 'MCRB' && h.version === 1 && h.channel === i && h.rate === 16000 && h.format === 1 && h.capacity === CAP);
  rule('R2_ring_files', hdrOk && sizes.every((s) => s === 4096 + 2 * 14_400_000) && h1.every((h) => h.epoch === 1n) && h2.every((h) => h.epoch === 2n) && epochFile === '2' && marksFirstRun.every(Boolean),
    { sizes, header: h2[0], channels: h2.map((h) => h.channel), epochs_first_start: h1.map((h) => h.epoch), epochs_second_start: h2.map((h) => h.epoch), epoch_file: epochFile, marks_files_on_first_start: marksFirstRun, sigterm_exit: ex1 });

  // ---- connections ----
  const A = await new Client(SOCK).connect();
  const helloA = await A.waitFor((m) => m.type === 'hello', 2000, 'hello');
  const epoch = helloA.epoch;
  const P = await new Client(SOCK, { proto: 2 }).connect();
  await sleep(800);
  const mismatchClosed = P.closed;
  const hbStart = Date.now();

  // ---- R3 seqlock under a 200x pattern writer ----
  let ack = await A.cmd('test_capture', { source: 'pattern', max_s: 600 });
  const ring = new Ring(path.join(MC, 'ring', 'remote.ring'));
  const t3 = Date.now();
  let okCopies = 0, mismatches = 0, overrunsSeen = 0, overrunAsked = 0, maxWi = 0n, samplesChecked = 0;
  while (Date.now() - t3 < 35_000) {
    const [, wi] = ring.seqWi();
    if (wi > maxWi) maxWi = wi;
    if (wi < 200_000n) { await sleep(1); continue; }
    const valid = wi > CAP - 16000n ? wi - CAP + 16000n : 0n;
    // half the reads sit at the overwrite edge of the valid range, half are random; one in 20 asks for an overwritten range
    let from;
    const r = Math.random();
    if (r < 0.05 && valid > 1000n) { from = valid - 1000n; overrunAsked++; }
    else if (r < 0.5) from = valid;
    else from = valid + BigInt(Math.floor(Math.random() * Number(wi - valid - 70_000n)));
    const n = 4000 + Math.floor(Math.random() * 60_000);
    const res = ring.read(from, n);
    if (res.overrun) { overrunsSeen++; continue; }
    if (!res.ok) continue;
    okCopies++;
    for (let i = 0; i < n; i += 7) { if (res.samples[i] !== Number((from + BigInt(i)) % 32749n)) { mismatches++; break; } }
    samplesChecked += Math.ceil(n / 7);
    if (okCopies % 200 === 0) await sleep(0);
  }
  ack = await A.cmd('test_capture', { on: false });
  const wraps = Number(maxWi) / Number(CAP);
  rule('R3_seqlock', okCopies >= 1000 && ring.retries > 0 && mismatches === 0 && overrunsSeen >= overrunAsked && overrunAsked > 0 && wraps >= 3,
    { ok_copies: okCopies, retries: ring.retries, mismatched_copies: mismatches, samples_checked: samplesChecked, overrun_requests: overrunAsked,
      overruns_reported: overrunsSeen, write_index_max: maxWi, ring_wraps: Math.round(wraps * 10) / 10, rate_mult: 200 });

  // ---- R4 pipeline + R5 gap + R6 zero-run alarm (one synthetic session) ----
  ack = await A.cmd('test_capture', { source: 'synthetic', max_s: 600 });
  await sleep(2000);
  const s0 = await A.cmd('status');
  // R5: drop the I/O for 100 ms, 500 ms and 2 s (a device change takes 100-800 ms, a sleep longer): each hole is written as zeros of
  // exactly its length and marked, and the audio on both sides of it is kept, so later words keep their times. The capture command
  // answers within 200 ms while it rebuilds (R7 under load)
  const gapRes = [];
  for (const ms of [100, 500, 2000]) {
    const nG = A.events('gap').length;
    const dropAck = await A.cmd('test_drop_io', { ms });
    const gapEv = await A.waitFor((m) => m.type === 'gap' && m.cause === 'rebuild' && m.channel === 'remote' && A.events('gap').indexOf(m) >= nG, ms + 3000, `gap ${ms}`).catch(() => null);
    const busyAck = await A.cmd('status');
    await sleep(300);
    if (!gapEv) { gapRes.push({ ms, found: false }); continue; }
    const span = gapEv.last_sample - gapEv.first_sample + 1;
    const z = ring.read(gapEv.first_sample, span);
    const before = ring.read(gapEv.first_sample - 1600, 1600), after = ring.read(gapEv.last_sample + 1, 1600);
    const gapMark = readMarks(MC, 'remote').find((m) => m.type === 'gap' && m.first_sample === gapEv.first_sample && m.cause === 'rebuild');
    gapRes.push({ ms, found: true, span_samples: span, expected: ms * 16, zeros: z.ok && z.samples.every((v) => v === 0), mark: !!gapMark,
      edges_db: [rmsDb(before.samples), rmsDb(after.samples)].map((x) => Math.round(x)), ack_ms_while_rebuilding: busyAck._ms ?? null, drop_ack_ms: dropAck._ms ?? null });
    await sleep(1000);
  }
  rule('R5_gap', gapRes.every((g) => g.found && Math.abs(g.span_samples - g.expected) <= 160 && g.zeros && g.mark && g.edges_db.every((d) => d > -30) && (g.ack_ms_while_rebuilding ?? 0) <= 200),
    { gaps: gapRes });

  // R6a: zero run with reference energy → alarm 2.0–2.6 s after start
  await A.cmd('test_reference', { db: -30 });
  const zAck = await A.cmd('test_zero_tap', { ms: 3000 });
  const alarm = await A.waitFor((m) => m.type === 'liveness' && m.alarm === true, 4000, 'liveness alarm').catch(() => null);
  const rbS = alarm && await A.waitFor((m) => m.type === 'rebuild_start' && m.cause === 'liveness', 1000, 'rebuild_start').catch(() => null);
  const rbD = alarm && await A.waitFor((m) => m.type === 'rebuild_done' && m.cause === 'liveness', 2000, 'rebuild_done').catch(() => null);
  const sus = alarm && await A.waitFor((m) => m.type === 'gap' && m.cause === 'suspect_zero' && m.suspect === true, 2000, 'suspect gap').catch(() => null);
  const alarmAfter = alarm ? (alarm.t_ns - zAck.t_ns) / 1e9 : null;
  await sleep(2500);
  rule('R6a_zero_alarm_with_reference', alarm && alarmAfter >= 2.0 && alarmAfter <= 2.6 && rbS && rbD && sus,
    { alarm_after_s: alarmAfter, liveness: alarm, rebuild_ms: rbD?.ms, suspect_gap: sus && { first: sus.first_sample, last: sus.last_sample } });
  // R6b: same with the reference silent → no alarm, suspect gap still written
  await A.cmd('test_reference', { db: -90 });
  const nAlarms = A.events('liveness').filter((m) => m.alarm).length;
  const nSus = A.events('gap').filter((m) => m.cause === 'suspect_zero').length;
  await A.cmd('test_zero_tap', { ms: 3000 });
  await sleep(4500);
  const alarms2 = A.events('liveness').filter((m) => m.alarm).length - nAlarms;
  const sus2 = A.events('gap').filter((m) => m.cause === 'suspect_zero').slice(nSus);
  rule('R6b_zero_no_reference', alarms2 === 0 && sus2.length === 1 && sus2[0].last_sample - sus2[0].first_sample + 1 >= 32000,
    { alarms: alarms2, suspect_gaps: sus2.map((g) => ({ first: g.first_sample, last: g.last_sample, samples: g.last_sample - g.first_sample + 1 })) });
  await A.cmd('test_reference', { db: null });

  // R4: tone and timebase over 60 s since s0
  const wait = 60_000 - (Date.now() - s0._rx);
  if (wait > 0) await sleep(wait);
  const s1 = await A.cmd('status');
  const dWi = s1.write_index.remote - s0.write_index.remote;
  const dT = (s1.t_ns - s0.t_ns) / 1e9;
  const driftMs = (dWi / 16 - dT * 1000);
  const wiR = BigInt(s1.write_index.remote);
  const tail = ring.read(wiR - 16000n, 16000);
  const mring = new Ring(path.join(MC, 'ring', 'mic.ring'));
  const mtail = mring.read(BigInt(s1.write_index.mic) - 16000n, 16000);
  const rawRing = new Ring(path.join(MC, 'ring', 'mic_raw.ring'));
  const mraw = rawRing.read(BigInt(s1.write_index.mic_raw) - 16000n, 16000);
  const rDb = rmsDb(tail.samples), rHz = peakHz(tail.samples), mDb = rmsDb(mtail.samples), mHz = peakHz(mtail.samples);
  rule('R4_pipeline', Math.abs(rHz - 440) <= 10 && Math.abs(rDb + 20) <= 1 && Math.abs(driftMs) <= 20 && Math.abs(mHz - 220) <= 10 && mraw.ok,
    { remote_peak_hz: rHz, remote_rms_db: Math.round(rDb * 100) / 100, mic_peak_hz: mHz, mic_rms_db: Math.round(mDb * 100) / 100,
      seconds: Math.round(dT * 10) / 10, samples_written: dWi, drift_ms: Math.round(driftMs * 10) / 10, mic_raw_equals_mic: mraw.ok && Buffer.compare(Buffer.from(mraw.samples.buffer), Buffer.from(mtail.samples.buffer)) === 0,
      spsc_overruns: s1.counters.spsc_overruns_remote, aec: s1.aec });

  // ---- R8 off switch ----
  const offAck = await A.cmd('set_capture', { enabled: false, by: 'test' });
  await sleep(300);
  const hOff = ring.header();
  const wiOff0 = hOff.write_index;
  await sleep(5000);
  const wiOff1 = ring.header().write_index;
  const stFile = JSON.parse(fs.readFileSync(path.join(MC, 'capture-state.json'), 'utf8'));
  const stOff = await A.cmd('status');
  const nReanchor = readMarks(MC, 'remote').filter((m) => m.type === 'reanchor').length;
  await A.cmd('set_capture', { enabled: true, by: 'test' });
  await sleep(500);
  const reanchors = readMarks(MC, 'remote').filter((m) => m.type === 'reanchor');
  const wiOn = ring.header().write_index;
  rule('R8_off', hOff.state === 3 && hOff.enabled === 0 && wiOff0 === wiOff1 && stFile.enabled === false && stOff.state === 'off' && reanchors.length === nReanchor + 1 && wiOn > wiOff1
    && stOff.sources_running?.remote === false && stOff.sources_running?.mic === false,
    { header_state: hOff.state, header_enabled: hOff.enabled, sources_running_when_off: stOff.sources_running ?? null, write_index_frozen_5s: wiOff0 === wiOff1, capture_state_json: stFile, status_state: stOff.state,
      reanchor_after_on: reanchors.at(-1), write_index_after_on: wiOn - wiOff1, ack_ms: offAck._ms });
  await A.cmd('test_capture', { on: false });

  // ---- call state machine on injected app observations ----
  const app = 'us.zoom.xos';
  // short candidate: let go after 0.5 s (under the 1.0 s start limit) → closed within 1 s, not_a_call
  await A.cmd('test_fake_app', { bundle_id: app, input: true, output: true });
  const cand1 = await A.waitFor((m) => m.type === 'call_candidate', 2000, 'candidate');
  await sleep(500);
  const offT = await A.cmd('test_fake_app', { bundle_id: app, input: false, output: true });
  const end1 = await A.waitFor((m) => m.type === 'call_ended' && m.call_id === cand1.call_id, 2000, 'not_a_call end').catch(() => null);
  await sleep(300);
  const nac = readMarks(MC, 'remote').find((m) => m.type === 'gap' && m.cause === 'not_a_call');
  const started1 = A.events('call_started').some((m) => m.call_id === cand1.call_id);
  await A.cmd('test_fake_app', { bundle_id: app, remove: true });
  await sleep(500);
  // full call: started ≤ 2 s after the app holds mic and speakers; ended ≤ 2 s after it lets go of both
  // measured from the moment the app holds mic and speakers (the injection's ack), not from capture's own candidate event: the delay
  // of seeing the app at all must be inside the number
  const holdT = await A.cmd('test_fake_app', { bundle_id: app, input: true, output: true });
  const cand2 = await A.waitFor((m) => m.type === 'call_candidate' && m.call_id !== cand1.call_id, 2000, 'candidate 2');
  const st2 = await A.waitFor((m) => m.type === 'call_started' && m.call_id === cand2.call_id, 5000, 'call_started');
  const startDelay = (st2.t_ns - holdT.t_ns) / 1e9, seenDelay = (cand2.t_ns - holdT.t_ns) / 1e9;
  await sleep(2000);
  const inOff = await A.cmd('test_fake_app', { bundle_id: app, input: false, output: false });
  const end2 = await A.waitFor((m) => m.type === 'call_ended' && m.call_id === cand2.call_id, 10_000, 'call_ended').catch(() => null);
  const endDelay = end2 ? (end2.t_ns - inOff.t_ns) / 1e9 : null;
  rule('R9_call_state', end1?.reason === 'not_a_call' && !started1 && (end1.t_ns - offT.t_ns) / 1e9 <= 1.0 && !!nac &&
    startDelay >= 0.9 && startDelay <= 2.0 && seenDelay <= 0.6 && st2.start_sample && 'remote' in st2.start_sample && 'mic' in st2.start_sample &&
    end2?.reason === 'app_released' && endDelay !== null && endDelay <= 2.0,
    { short: { closed_after_s: end1 && (end1.t_ns - offT.t_ns) / 1e9, reason: end1?.reason, not_a_call_mark: nac, started: started1 },
      full: { seen_after_s: seenDelay, started_after_s: startDelay, start_sample: st2.start_sample, ended_after_mic_released_s: endDelay, reason: end2?.reason, call_id: cand2.call_id } });

  // ---- R9b/R9c: no delay guards against splitting a call; the same app back within the rejoin limit (60 s real, 6 s
  // here) continues the same call at once; back after it is a new call ----
  await sleep(1500);
  const backT = await A.cmd('test_fake_app', { bundle_id: app, input: true, output: true });
  const re = await A.waitFor((m) => m.type === 'call_started' && m.call_id === cand2.call_id, 3000, 'rejoined').catch(() => null);
  const rejoinDelay = re ? (re.t_ns - backT.t_ns) / 1e9 : null;
  rule('R9b_back_within_a_minute_is_the_same_call', !!re && re.rejoined === true && rejoinDelay !== null && rejoinDelay <= 1.0,
    { call_id: cand2.call_id, rejoined: re?.rejoined ?? null, started_again_after_s: rejoinDelay });
  const off2 = await A.cmd('test_fake_app', { bundle_id: app, input: false, output: false });
  const end3 = await A.waitFor((m) => m.type === 'call_ended' && m.call_id === cand2.call_id && m.t_ns > off2.t_ns, 10_000, 'call_ended again').catch(() => null);
  await sleep(7000);
  await A.cmd('test_fake_app', { bundle_id: app, input: true, output: true });
  const cand4 = await A.waitFor((m) => m.type === 'call_candidate' && m.t_ns > off2.t_ns + 6e9, 3000, 'candidate after the limit').catch(() => null);
  const st4 = cand4 && await A.waitFor((m) => m.type === 'call_started' && m.call_id === cand4.call_id, 5000, 'call_started 4').catch(() => null);
  await A.cmd('test_fake_app', { bundle_id: app, remove: true });
  rule('R9c_back_after_the_limit_is_a_new_call', end3?.reason === 'app_released' && !!st4 && st4.call_id !== cand2.call_id && st4.rejoined !== true,
    { ended_again: end3?.reason, new_call: st4?.call_id ?? null, old_call: cand2.call_id });
  await sleep(500);
  // ---- R9d: the app lets go of the mic but keeps its output (a browser after leaving Meet; an app that drops
  // the mic on mute): a muted listener is not cut while the other side talks; the call ends once they are quiet for the quiet limit
  // (5 s real, 3 s here); with them silent from the start it ends that limit after the mic was let go ----
  await sleep(7000);   // past the rejoin limit: a new call
  await A.cmd('test_fake_app', { bundle_id: app, input: true, output: true });
  const cand5 = await A.waitFor((m) => m.type === 'call_candidate' && m.t_ns > (st4?.t_ns ?? 0) + 1e9, 3000, 'candidate 5').catch(() => null);
  const st5 = cand5 && await A.waitFor((m) => m.type === 'call_started' && m.call_id === cand5.call_id, 5000, 'call_started 5').catch(() => null);
  const muteT = await A.cmd('test_fake_app', { bundle_id: app, input: false, output: true });
  let lastTalk = muteT.t_ns;
  for (let i = 0; i < 8; i++) { const t = await A.cmd('status'); lastTalk = t.t_ns; await A.cmd('speech_activity', { channel: 'remote', last_speech_ns: t.t_ns }); await sleep(1000); }
  const cutWhileTalking = !!st5 && A.events('call_ended').some((m) => m.call_id === cand5.call_id);
  const end5 = st5 && await A.waitFor((m) => m.type === 'call_ended' && m.call_id === cand5.call_id, 10_000, 'call_ended 5').catch(() => null);
  const afterTalk = end5 ? (end5.t_ns - lastTalk) / 1e9 : null;
  await A.cmd('test_fake_app', { bundle_id: app, remove: true });
  rule('R9d_muted_listener_not_cut', !!st5 && !cutWhileTalking && end5?.reason === 'app_released' && afterTalk !== null && afterTalk >= 2.5 && afterTalk <= 5,
    { started: !!st5, cut_while_they_talked: cutWhileTalking, ended_after_their_last_word_s: afterTalk, reason: end5?.reason ?? null });
  await sleep(500);

  // ---- R9g: the engine's clock (Node's hrtime) counts the time the Mac slept, capture's does not: on any Mac that slept since it
  // started the engine's readings are hours ahead. Its speech time must reach capture as an age,
  // or capture clamps it to "now" every second and "they went quiet" never comes (a call whose app kept only the speakers never
  // ended). The engine's reading here is an hour ahead and its age says 7 s ----
  { const s0 = await A.cmd('status');
    await A.cmd('speech_activity', { channel: 'remote', age_ms: 7000, last_speech_ns: s0.t_ns + 3600e9 });
    const s1 = await A.cmd('status'); const agoMs = s1.engine_speech_ms_ago?.remote ?? null;
    rule('R9g_engine_speech_time_from_another_clock', agoMs !== null && agoMs >= 6800 && agoMs <= 8000, { engine_speech_ms_ago: agoMs, want: '7000 ± 200' }); }

  // ---- R9e: Meet in Chrome holds the mic and speakers through its helper process, and macOS sends NO notification
  // that the process list changed: the call must still be offered within 2 s of the helper taking the mic 0.5 s read of the list
  // finds it). ----
  await sleep(7000);   // past the rejoin limit
  const injT = await A.cmd('test_process', { bundle_id: 'com.google.Chrome.helper', input: true, output: true });
  const cand6 = await A.waitFor((m) => m.type === 'call_candidate' && m.app_bundle_id === 'com.google.Chrome' && m.t_ns > injT.t_ns, 5000, 'candidate 6').catch(() => null);
  const st6 = cand6 && await A.waitFor((m) => m.type === 'call_started' && m.call_id === cand6.call_id, 5000, 'call_started 6').catch(() => null);
  const seenAfter = st6 ? (st6.t_ns - injT.t_ns) / 1e9 : null;
  await A.cmd('test_process', { bundle_id: 'com.google.Chrome.helper', remove: true });
  const end6 = st6 && await A.waitFor((m) => m.type === 'call_ended' && m.call_id === cand6.call_id, 5000, 'call_ended 6').catch(() => null);
  rule('R9e_call_seen_without_a_notification', !!st6 && seenAfter !== null && seenAfter <= 2.0 && end6?.reason === 'app_released',
    { offered: !!cand6, started_after_s: seenAfter, ended: end6?.reason ?? null });
  await sleep(500);

  // ---- R9f: Chrome holds the mic in one helper process and plays through another (a renderer); the call is the app's, ORed over its
  // helpers. A lookalike id (com.google.Chromey…) is not Chrome. ----
  await sleep(7000);
  const inj1 = await A.cmd('test_process', { bundle_id: 'com.google.Chrome.helper', input: true, output: false });
  await A.cmd('test_process', { bundle_id: 'com.google.Chrome.helper.Renderer', input: false, output: true });
  const cand7 = await A.waitFor((m) => m.type === 'call_candidate' && m.app_bundle_id === 'com.google.Chrome' && m.t_ns > inj1.t_ns, 5000, 'candidate 7').catch(() => null);
  const st7 = cand7 && await A.waitFor((m) => m.type === 'call_started' && m.call_id === cand7.call_id, 5000, 'call_started 7').catch(() => null);
  const split = st7 ? (st7.t_ns - inj1.t_ns) / 1e9 : null;
  for (const b of ['com.google.Chrome.helper', 'com.google.Chrome.helper.Renderer']) await A.cmd('test_process', { bundle_id: b, remove: true });
  st7 && await A.waitFor((m) => m.type === 'call_ended' && m.call_id === cand7.call_id, 5000, 'call_ended 7').catch(() => null);
  await sleep(7000);
  const inj2 = await A.cmd('test_process', { bundle_id: 'com.google.Chromey.helper', input: true, output: true });
  const cand8 = await A.waitFor((m) => m.type === 'call_candidate' && m.t_ns > inj2.t_ns, 2500, 'lookalike').catch(() => null);
  await A.cmd('test_process', { bundle_id: 'com.google.Chromey.helper', remove: true });
  rule('R9f_split_helpers_are_one_call_and_a_lookalike_is_not', split !== null && split <= 2.0 && !cand8,
    { chrome_started_after_s: split, lookalike_candidate: cand8?.app_bundle_id ?? null });
  await sleep(500);

  // ---- R9h: some apps hold the mic and speakers in a process not named after them: FaceTime in the system's avconferenced, Safari in
  // WebKit's GPU process, which other apps with a web view have too. The call is the owner's; another app's web view is no call. ----
  const heard = async (proc) => {
    await sleep(7000);
    const t = await A.cmd('test_process', { ...proc, input: true, output: true });
    const c = await A.waitFor((m) => m.type === 'call_started' && m.t_ns > t.t_ns, 3000, `call of ${proc.bundle_id}`).catch(() => null);
    await A.cmd('test_process', { ...proc, remove: true });
    if (c) await A.waitFor((m) => m.type === 'call_ended' && m.call_id === c.call_id, 5000, 'its end').catch(() => null);
    return c?.app_bundle_id ?? null;
  };
  const byService = await heard({ bundle_id: 'com.apple.avconferenced' });
  const byHelper = await heard({ bundle_id: 'com.apple.WebKit.GPU', owner: 'com.apple.Safari' });
  const notACallApp = await heard({ bundle_id: 'com.apple.WebKit.GPU', owner: 'com.apple.mail' });
  rule('R9h_a_call_carried_by_another_process_is_its_apps', byService === 'com.apple.FaceTime' && byHelper === 'com.apple.Safari' && notACallApp === null,
    { byService, byHelper, notACallApp });
  await sleep(500);

  // ---- R4b: the devices people really have. A Mac's own mic is 48 kHz, many USB and older devices 44.1 kHz, AirPods on a call
  // 24 kHz or 16 kHz (Bluetooth HFP); callbacks come in 256-4096 frames, in bursts after a sleep; a headset's clock runs fast. Each
  // must come out of the resampler as the same tone at the same level, with every sample kept: the ring advances by exactly the
  // audio the device delivered (a fast clock: that much more; no drop, no doubling). Word times stay right because the engine maps a
  // sample to time from the channel's own position (main.ts sampleToMs), not from the host clock. ----
  const shapes = [{ device_rate: 44100, chunk_frames: 512 }, { device_rate: 24000, chunk_frames: 256 }, { device_rate: 16000, chunk_frames: 4096, burst_every_s: 5 },
    { device_rate: 48000, chunk_frames: 480, clock_ppm: 1000 }];
  const shapeRes = [];
  for (const sh of shapes) {
    await A.cmd('test_capture', { source: 'synthetic', max_s: 60, ...sh });
    await sleep(2000);
    // The ring advances a whole callback at a time (4096 frames at 16 kHz is 256 ms), so one status between two callbacks reads up to a
    // callback short: two single reads cannot see a 20 ms drift. The audio ahead of the
    // clock is read every 25 ms for 3 s at the start and at the end; its highest value is the moment just after a callback landed, and
    // the two highs differ only by audio lost, doubled or late.
    const ahead = async (ms) => { const end = Date.now() + ms; let hi = -Infinity, last = null;
      while (Date.now() < end) { last = await A.cmd('status'); hi = Math.max(hi, last.write_index.remote / 16 - (last.t_ns / 1e6) * (1 + (sh.clock_ppm ?? 0) * 1e-6)); await sleep(25); }
      return { hi, last }; };
    const first = await ahead(3000); await sleep(6000); const second = await ahead(3000); const b = second.last;
    const drift2 = second.hi - first.hi;
    const rt = ring.read(BigInt(b.write_index.remote) - 16000n, 16000), mt = new Ring(path.join(MC, 'ring', 'mic.ring')).read(BigInt(b.write_index.mic) - 16000n, 16000);
    shapeRes.push({ ...sh, remote_hz: peakHz(rt.samples), remote_db: Math.round(rmsDb(rt.samples) * 10) / 10, mic_hz: peakHz(mt.samples), drift_ms: Math.round(drift2 * 10) / 10,
      overruns: b.counters?.spsc_overruns_remote ?? null });
    await A.cmd('test_capture', { on: false }); await sleep(500);
  }
  rule('R4b_real_device_rates_and_bursts', shapeRes.every((x) => Math.abs(x.remote_hz - 440) <= 10 && Math.abs(x.remote_db + 20) <= 1 && Math.abs(x.mic_hz - 220) <= 10 && Math.abs(x.drift_ms) <= 20 && !x.overruns),
    { shapes: shapeRes });

  // ---- R7 IPC: replay, replay_gap, non-ASCII, acks, hb, schemas ----
  const B = await new Client(SOCK).connect();
  await B.waitFor((m) => m.type === 'hello', 2000);
  await sleep(300);
  const lastSeen = (await B.cmd('status')).last_eseq;
  B.close();
  // a non-ASCII name in a command must come back escaped (\uXXXX), never as raw bytes; the check reads the same name it sent (the
  const NON_ASCII_BY = 'Алекс';
  for (let i = 0; i < 5; i++) await A.cmd('set_capture', { enabled: i % 2 === 0, by: NON_ASCII_BY });
  await A.cmd('set_capture', { enabled: true, by: 'test' });
  const B2 = await new Client(SOCK).connect();
  await B2.waitFor((m) => m.type === 'hello', 2000);
  const rp = await B2.cmd('replay', { epoch, since_eseq: lastSeen });
  await sleep(300);
  const replayed = B2.msgs.filter((m) => m.replayed === true).map((m) => m.eseq);
  const nowE = (await B2.cmd('status')).last_eseq;
  const contiguous = replayed.length === nowE - lastSeen - 1 || replayed.length === nowE - lastSeen; // status itself emits no event
  // nothing lost: the replayed events follow lastSeen in order, and with the events that arrived live around the replay (capture
  // keeps emitting meanwhile; a client keeps one per eseq) they cover every event up to now
  const received = new Set(B2.msgs.filter((m) => typeof m.eseq === 'number' && m.eseq > lastSeen && m.eseq <= nowE).map((m) => m.eseq));
  const exact = replayed.length > 0 && replayed.every((e, i) => e === lastSeen + 1 + i) && received.size === nowE - lastSeen;
  const wrongEpoch = await B2.cmd('replay', { epoch: epoch + 5, since_eseq: 0 });
  // overflow the 10,000 kept events, then ask for the start
  for (let i = 0; i < 10_050; i++) await A.cmd('set_capture', { enabled: true, by: 'test' });
  const gapR = await B2.cmd('replay', { epoch, since_eseq: lastSeen });
  const rawNonAscii = A.raw.filter((l) => /[^\x00-\x7f]/.test(l)).length;
  const escaped = A.raw.some((l) => l.includes([...NON_ASCII_BY].map((ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`).join('')));
  const ackMs = A.msgs.filter((m) => m.type === 'ack').map((m) => m._ms).filter((x) => x !== undefined);
  const hb = A.events('hb').filter((m) => m._rx >= hbStart).map((m) => m._rx);
  const hbI = hb.slice(1).map((t, i) => t - hb[i]);
  rule('R7_ipc', mismatchClosed && rp.ok && contiguous && exact && wrongEpoch.err === 'replay_gap' && gapR.err === 'replay_gap' && rawNonAscii === 0 && escaped &&
    Math.max(...ackMs) <= 200 && pctl(hbI, 0.95) <= 300,
    { protocol_mismatch_closed: mismatchClosed, replay: { since: lastSeen, replayed_count: replayed.length, first: replayed[0], last: replayed.at(-1), now: nowE, contiguous: exact },
      replay_wrong_epoch: wrongEpoch.err, replay_after_overflow: gapR.err, raw_lines_with_non_ascii_bytes: rawNonAscii, cyrillic_escaped: escaped,
      acks: { n: ackMs.length, max_ms: Math.max(...ackMs), p99_ms: pctl(ackMs, 0.99) }, hb: { n: hbI.length, p50_ms: pctl(hbI, 0.5), p95_ms: pctl(hbI, 0.95), max_ms: Math.max(...hbI) } });

  // schemas: every message received validates; one mutation per type fails; unsupported keyword throws
  const all = [...A.msgs, ...B2.msgs];
  const bad = all.map((m) => { const { _rx, _rxns, _used, _ms, ...clean } = m; return [m.type, validateMsg(clean)]; }).filter(([, e]) => e.length);
  const types = [...new Set(all.map((m) => m.type))];
  const mut = types.map((t) => {
    const { _rx, _rxns, _used, _ms, ...m } = all.find((x) => x.type === t);
    const req = schema.$defs[t].required.filter((k) => !['v', 'type', 'src', 'seq', 't_ns'].includes(k));
    if (req.length) delete m[req[0]]; else m.seq = 'x';
    return [t, validateMsg(m).length > 0];
  });
  let throws = false; try { validate({ oneOf: [] }, 1); } catch { throws = true; }
  rule('R7_schemas', bad.length === 0 && mut.every(([, f]) => f) && throws,
    { messages: all.length, types, invalid: bad.slice(0, 5), mutation_fails: Object.fromEntries(mut), unsupported_keyword_throws: throws });
  A.close(); B2.close();
  R.exit = await stopCapture();
} catch (e) {
  R.error = String(e.stack || e);
  console.log('ERROR', e);
  try { await stopCapture(); } catch {}
}
fs.rmSync(MC, { recursive: true, force: true });
R.all_pass = Object.values(R.rules).every((r) => r.pass) && !R.error;
save();
console.log('ALL', R.all_pass);
