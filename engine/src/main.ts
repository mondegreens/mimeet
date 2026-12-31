// copilot-engine: speech clients, trigger, tiers, spine, stores, attach server. Also the `copilot` CLI entry
// (`attach`, `status`). Config: $MC/config.json; keys: Keychain service "meeting-copilot", read once at start (keys/provider.ts).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { LineClient, type Msg } from './ipc/client.ts';
import { LineServer, type Peer } from './ipc/server.ts';
import { AudioFeed } from './speech/feed.ts';
import { LevelMeter } from './speech/levels.ts';
import { VoiceRows, type KeptVoice, type VoicePrint } from './people/voices.ts';
import { micLinesOf, RoomVoices } from './people/room-voices.ts';
import { applyPick, nameNotes, readRoom, writeRoom, type RoomPick } from './people/room.ts';
import { langBase } from './speech/lang.ts';
import { speechProblemText } from './speech/problems.ts';
import { HeardScripts } from './voice/non-speech.ts';
import { mainWritesLocalFinals, SpeechView } from './voice/source-view.ts';
import { meetingTerms } from './voice/meeting-terms.ts';
import { VoiceMarks } from './voice/marks.ts';
import { NoticeLines, type NoticeRow } from './voice/notice.ts';
import { VoiceSourceConsumer } from './voice/source-consumer.ts';
type SpeechChannel = SpeechView;
import { SegmentStore } from './stores/segments.ts';
import { LiveCardCache } from './stores/live-card-cache.ts';
import { Watermark } from './speech/watermark.ts';
import { JsonlLog } from './stores/live.ts';
import { CardBoard } from './tiers/cards.ts';
import { AskEngine } from './tiers/ask.ts';
import { CALL_SEARCH_MS, foundText, Library, matchLines, passageChars, startIndexer } from './recall/library.ts';
import { personLocales } from './text/locale.ts';
import { learnedNames, meetingText, namesByVoice, transcriptRows } from './recall/passages.ts';
import { SpendLedger, pricesFile } from './models/spend.ts';
import { KEY_ACCOUNTS, KeySnapshot } from './keys/provider.ts';
import { CostGovernor, readCostPolicy } from './models/cost-governor.ts';
import { E5Embedder } from './models/embedder.ts';
import { MaterialsIndex } from './stores/materials.ts';
import { runAttach } from './attach/attach.ts';
import type { Segment } from './speech/types.ts';
import { PeopleStore } from './people/store.ts';
import { IdentityTracker } from './people/identity.ts';
import { INTRO_READS, readIntroduction } from './people/introduction.ts';
import { EchoGuard, type TWord } from './speech/echo.ts';
import net from 'node:net';
import { samplesToMs } from './voice/contracts.ts';
import { CaptureClock } from './voice/source-clock.ts';
import { DEFAULT_TUNABLES, callPaths, formatHostNs, readTunables, sourceEventIdOfFinal, type SourceEventPayload } from './voice/interfaces.ts';
import { isTwin } from './speech/twins.ts';
import { contentWords, addressedName as otherVocativeIn } from './text/words.ts';
import { uuidv7, hostNs } from './clock/host.ts';
import { counters as pfCounters } from './answer/verify.ts';

/** Brief matching: pending/<slug>/brief.md front-matter expected_start, window_min (30), call_app; newest first. */
function frontMatter(file: string): Record<string, string> {
  const m = fs.readFileSync(file, 'utf8').match(/^---\n([\s\S]*?)\n---/); if (!m) return {};
  return Object.fromEntries(m[1].split('\n').filter((l) => /^\w+:/.test(l)).map((l) => [l.slice(0, l.indexOf(':')).trim(), l.slice(l.indexOf(':') + 1).trim().replace(/^["']|["']$/g, '')]));
}
export function matchBrief(meetings: string, app: string, nowMs: number): { slug: string; dir: string } | null {
  const pend = path.join(meetings, 'pending'); if (!fs.existsSync(pend)) return null;
  const c = fs.readdirSync(pend).map((slug) => ({ slug, dir: path.join(pend, slug) })).filter((x) => fs.existsSync(path.join(x.dir, 'brief.md')))
    .map((x) => ({ ...x, fm: frontMatter(path.join(x.dir, 'brief.md')) }))
    .filter((x) => x.fm.expected_start && Math.abs(nowMs - Date.parse(x.fm.expected_start)) <= Number(x.fm.window_min ?? 30) * 60_000 && (!x.fm.call_app || x.fm.call_app.toLowerCase() === 'any' || app.toLowerCase().includes(x.fm.call_app.toLowerCase())))
    .sort((a, b) => Math.abs(nowMs - Date.parse(a.fm.expected_start)) - Math.abs(nowMs - Date.parse(b.fm.expected_start)));   // the closest start wins (two meetings 30 min apart)
  return c[0] ? { slug: c[0].slug, dir: c[0].dir } : null;
}

const MC = process.env.MC_HOME ?? path.join(os.homedir(), 'Library/Application Support/MeetingCopilot');
/** capture keeps a saved live call resumable for 2 minutes after it restarts (CallMachine resumeS): the engine checks again just after */
const RESUME_RECHECK_MS = process.env.COPILOT_TEST === '1' && process.env.MC_T_RESUME_S ? (Number(process.env.MC_T_RESUME_S) + 2) * 1000 : 130_000;
/** A call its app just left may continue (the same app back within capture's rejoin minute): its notes wait this long first. */
/** Test builds follow capture's test limit (MC_T_REJOIN_S, off unless a check sets it), so a stand's notes are not held a minute. */
const REJOIN_NOTES_DELAY_MS = process.env.COPILOT_TEST === '1' ? (process.env.MC_T_REJOIN_S ? (Number(process.env.MC_T_REJOIN_S) + 2) * 1000 : 0) : 65_000;
// In the app bundle import.meta.filename is this file: the tokenizer build child imports it with MC_NO_MAIN set.
export { UnigramTokenizer } from './models/embedder.ts';
import { OWNER_NAMES, setOwner, ownerName, isOwner as isOwnerName } from './owner.ts';
import { CLI_COMMANDS, runCli } from './prep/cli.ts';
import { TranscriptContext, linesFromTranscript, summariesFromLog } from './tiers/context.ts';
import { AfterQueue } from './after/after.ts';
import { AgreementMeter } from './speech/agreement.ts';
import { SpeakerLinker, type VoiceVector } from './people/relink.ts';
import { hearing, type HearingWarn } from './health/hearing.ts';
import { carryOver, type CarryOver } from './prep/carryover.ts';
import { call as call_ } from './models/anthropic.ts';
import { withOrigin } from './models/origin.ts';
import { capabilities, offText, summaryLines, type Feature, type Present } from './keys/capabilities.ts';
/** the model this Mac's own transcription cannot do without, as local speech names it */
const LOCAL_SPEECH_MODEL = 'tdt_v3';
/** Half-second tries to get the voice prints back after an engine restart in a call. */
const KEPT_VOICES_TRIES = 20;
/** Local speech holds at most this many voice prints of a call. */
const KEPT_VOICES = 8;
/** The app name of a recording the person started by hand, with no call app behind it. */
const MANUAL_APP = 'manual';
const ROOM_ON_THIS_MAC = "Voices at your microphone can't be told apart right now. The words are still written.";
/** How many of the newest lines wait for the speech service to say who spoke them. */
const UNTIMED_LINES = 50;
const argv = process.argv.slice(2);
if (process.env.MC_NO_MAIN) { /* imported as a library (the tokenizer build child) */ } else if (argv[0] === 'attach') { runAttach(argv); }
else if (Object.hasOwn(CLI_COMMANDS, argv[0] ?? '')) { void runCli(argv).then((code) => process.exit(code)); }
else if (argv[0] === 'status') { void engineStatus().then((code) => process.exit(code)); }
else if (argv[0] === 'permissions') { void capturePermissions().then((code) => process.exit(code)); }
else if (argv.length === 0 || argv[0] === '--engine') { void main(); }   // launchd starts copilot-engine with no arguments
else { process.stderr.write(`copilot: unknown command "${argv[0]}". Commands: status, attach, permissions, ${Object.keys(CLI_COMMANDS).join(', ')}\n`); process.exit(2); }   // never a second engine

/** `copilot permissions`: capture asks macOS for the microphone and system audio now (at install, not mid-call), then
 *  reports what is granted. */
async function capturePermissions(): Promise<number> {
  const c = new LineClient(path.join(MC, 'run/capture.sock'), 'cli', 'cli'); c.start();
  for (let i = 0; i < 30 && !c.connected; i++) await new Promise((r) => setTimeout(r, 100));
  if (!c.connected) { process.stdout.write(JSON.stringify({ capture: 'not running' }) + '\n'); return 1; }
  try {
    // capture acks at once and reports the answers as a `permissions` event once the person has clicked (or within 2 min)
    const result = new Promise<Record<string, unknown> | null>((res) => { const t = setTimeout(() => res(null), 120_000); c.on('msg', (m: Msg) => { if (m.type === 'permissions') { clearTimeout(t); res(m); } }); });
    await c.cmd('request_permissions', {}, 5000);
    const r = await result; const st = await c.cmd('permissions_status', {}, 3000);
    process.stdout.write(JSON.stringify({ asked: r ? { mic: r.mic, screen: r.screen, system_audio_probe: r.tap_probe } : 'no answer within 2 minutes', now: st }) + '\n');
    return (st as { mic?: string }).mic === 'authorized' ? 0 : 1;
  } finally { c.stop(); }
}
/** `copilot status`: asks the running engine (never starts one). */
async function engineStatus(): Promise<number> {
  const c = new LineClient(path.join(MC, 'run/engine.sock'), 'cli', 'cli'); c.start();
  for (let i = 0; i < 20 && !c.connected; i++) await new Promise((r) => setTimeout(r, 100));
  if (!c.connected) { process.stdout.write(JSON.stringify({ engine: 'not running' }) + '\n'); return 1; }
  try { const a = await c.cmd('status', {}, 3000); process.stdout.write(JSON.stringify(a) + '\n'); return 0; } catch (e) { process.stdout.write(JSON.stringify({ engine: 'no answer', error: String(e) }) + '\n'); return 1; } finally { c.stop(); }
}


async function main(): Promise<void> {
  // a missing or broken config starts the engine with defaults (and says so) instead of a crash loop under launchd
  let cfg: Record<string, any> = {};   // any: the config file is user-editable JSON, read field by field below
  try { cfg = JSON.parse(fs.readFileSync(path.join(MC, 'config.json'), 'utf8')); } catch (e) { console.error(JSON.stringify({ event: 'config_default', reason: String((e as Error).message).slice(0, 120) })); }
  if (Array.isArray(cfg.owner?.names) && cfg.owner.names.length) setOwner(cfg.owner.names, cfg.owner?.name);   // else MC_OWNER_NAMES or none (owner.ts)
  // each key read asynchronously and bounded; a locked Keychain or an access prompt counts the key as missing after 5 s
  const keySnapshot = await KeySnapshot.load();
  const keys: Record<string, string> = Object.fromEntries(KEY_ACCOUNTS.map((k) => [k, keySnapshot.get(k)]));
  const anthropicApiKey = keys.anthropic || null;   // the API key itself, for the reads that run only on the API
  const missing = Object.entries(keys).filter(([k, v]) => !v && k !== 'pokee').map(([k]) => k);   // Pokee is optional
  // what works with these keys (keys/capabilities.ts): the one table every feature asks before a request, and the windows show
  const present: Present = { anthropic: !!keys.anthropic, elevenlabs: !!keys.elevenlabs, deepgram: !!keys.deepgram, soniox: !!keys.soniox, pokee: !!keys.pokee };
  const caps = capabilities(present);
  const can = (f: Feature): boolean => caps.find((c) => c.feature === f)?.on ?? false;
  const capsView = () => ({ items: caps.map(({ feature, on, text }) => ({ feature, on, text })), lines: summaryLines(caps) });
  const meetings = (cfg.paths?.meetings ?? '~/meetings').replace(/^~/, os.homedir());
  // Transcripts and notes are the person's alone: on a Mac shared by several accounts every local user is in the home folder's group,
  // and a folder made in the home folder (not Documents or Desktop) is readable by them, so without this ~/meetings and its transcripts would be too
  // New files are owner-only, and Mimeet's meetings folder (one holding its databases) is closed to others; a folder the
  // person chose that is not Mimeet's keeps its own permissions.
  process.umask(0o077);
  try { if (['spend.sqlite', 'people.sqlite'].some((f) => fs.existsSync(path.join(meetings, f))) && (fs.statSync(meetings).mode & 0o077)) fs.chmodSync(meetings, 0o700); } catch { /* not there yet */ }
  fs.mkdirSync(meetings, { recursive: true });            // the spend ledger and the after-call queue open files here at start
  const v = cfg.vendors ?? {};
  const fault: Record<string, { state: string; reason: string; since_ns: number; detail?: string }> = {};
  // setFault may run before the attach stream exists (missing keys at start): it records the fault, and emits once the stream is up.
  let emitAttach: ((m: Record<string, unknown>) => void) | null = null;
  // detail: plain words for the window (why a speech service is not carrying its side: "Deepgram refused (HTTP 400 …)")
  const setFault = (dep: string, state: string, reason: string, detail?: string) => { fault[dep] = { state, reason, since_ns: Number(process.hrtime.bigint()), ...(detail ? { detail } : {}) }; emitAttach?.({ type: 'fault', dep, state, reason, ...(detail ? { detail } : {}) }); };
  for (const k of missing) setFault(`key_${k}`, 'down', 'missing_keychain_item');

  // one engine per data folder: a second one would take the socket and both would run the same calls (every card twice).
  // An engine still exiting gets 3 s.
  for (let i = 0; ; i++) {
    if (!(await LineServer.answers(path.join(MC, 'run/engine.sock')))) break;
    if (i >= 6) { console.error(JSON.stringify({ event: 'engine_already_running' })); process.exit(0); }
    await new Promise((r) => setTimeout(r, 500));
  }
  const srv = new LineServer(path.join(MC, 'run/engine.sock'));
  // after-call notes: a durable queue, drained at call end, at start, on wake and every minute (O6)
  const afterLedger = new SpendLedger(path.join(meetings, 'spend.sqlite'), pricesFile());
  // COPILOT_TEST only: a stand can see a failed notes answer retried in seconds (MC_T_AFTER_RETRY_MS), not after a minute
  const afterRetryMs = process.env.COPILOT_TEST === '1' ? Number(process.env.MC_T_AFTER_RETRY_MS) || 0 : 0;
  const after = new AfterQueue({ mc: MC, key: () => keys.anthropic, ledger: afterLedger, log: (e) => console.error(JSON.stringify(e)), ...(afterRetryMs ? { backoffMs: [afterRetryMs, afterRetryMs, afterRetryMs] } : {}),
    onState: (n, reason) => { if (n) setFault('after_notes', 'degraded', `notes pending: ${reason ?? 'queued'}`); else if (fault.after_notes && fault.after_notes.state !== 'ok') setFault('after_notes', 'ok', 'written'); } });
  setInterval(() => void after.drain(), afterRetryMs || 60_000);
  // launchd sends the engine's stderr (its event log) to copilot-engine.err.log, which launchd does not rotate: once it passes 10 MB it is
  // emptied, at start and every ten minutes (launchd opens it to append, so the next line starts it again)
  const capStderr = () => { try { const st = fs.fstatSync(2); if (st.isFile() && st.size > 10_000_000) fs.ftruncateSync(2, 0); } catch { /* not a file */ } };
  capStderr(); setInterval(capStderr, 600_000).unref();
  const emb = new E5Embedder(); try { await emb.load(); } catch (e) { setFault('embedder', 'down', String(e)); }
  // Push-to-talk state, declared before the call so every speech handler can read it.
  let pttDown = false, pttUntil = 0, pttTimer: NodeJS.Timeout | undefined, pttDownAt = 0, pttGuard: NodeJS.Timeout | undefined; const pttBuf: string[] = [];
  let askSeq = 0;   // Unique ask IDs; question and answer claims live in the call's durable card cache.
  const pttRequests = new Map<string, { callId: string; captureEpoch: number; generation: number }>();
  let pttGeneration = 0;
  let pttCaptureEpoch = -1;
  let pttCallId: string | null = null;

  const pttActive = () => pttDown || Date.now() < pttUntil;
  // A lost key-up never leaves the mic muted. The key lets go by itself only after 30 s with no speech from the person while it is
  // held (so a long dictation is not cut); every bit of the person's speech while held starts the 30 s again.
  const armPttGuard = () => { clearTimeout(pttGuard); pttGuard = setTimeout(() => { if (pttDown) { call?.logs.events.append({ type: 'ptt_timeout' }); endTalkKey(); } }, 30_000); };
  let lastSpend: Record<string, unknown> | null = null;   // the call's spend by model, for a late window
  const voiceMarks = new VoiceMarks();
  let lastNamesHeard: string[] = [];   // names said in the call
  const lastVadWall: Record<string, number> = {};
  // the call's voice worker connection and the source stream it feeds main
  let voiceWorkerSock: net.Socket | null = null;
  let sourceDetach: (() => void) | null = null;
  /** files added to the live call's meeting: set at call start, cleared at its end */
  let addMaterialsRef: ((paths: string[]) => Promise<void>) | null = null;
  let call: null | { id: string; app: string; dir: string; silent: boolean; cardCache: LiveCardCache; logs: Record<string, JsonlLog>; channels: SpeechChannel[]; feeds: AudioFeed[];
    ask: AskEngine;
    board: CardBoard; store: SegmentStore; findPieces: (q: string, note?: string) => Promise<string>; writeObserved: () => void; peoplePage: (offset: number, limit: number) => { people: unknown[]; group: unknown; total: number; offset: number; next_offset: number | null }; ctx: TranscriptContext; relinkPick: (chip: string, choice: string) => void; drainSpeech: () => void; endExtra: () => void; timers: NodeJS.Timeout[]; unsub: (() => void)[] } = null;
  // everything earlier, for Ask (recall/library.ts): the index of every meeting, kept current between calls; this engine is its only
  // writer (`copilot ask all` reads it). It waits while a call runs: reading folders and embedding stop the engine for a moment.
  const library = Library.open(path.join(MC, 'library.sqlite'), meetings, { embedderId: emb.ready ? `e5:${path.basename(emb.dir)}` : null, log: (e) => console.error(JSON.stringify(e)) });
  // the Mac's languages are read once now, outside any call (a blocking read of a few tens of milliseconds): month and day names in
  // Ask's search come from them (text/locale.ts)
  personLocales();
  const indexer = startIndexer(library, { embed: emb.ready ? (t, k) => emb.embed(t, k) : null, busy: () => !!call, log: (e) => console.error(JSON.stringify(e)) });
  /** Earlier meetings for a question asked in the call `dir`: the index only, within the in-call deadline. */
  const earlierFor = async (q: string, dir: string, known: string[], signal?: AbortSignal) => (await library.search({ q, nowLocal: new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16),
    owner: [...OWNER_NAMES], known, queryVec: emb.ready ? (await emb.embed([q], 'query'))[0] ?? null : null, exclude: [dir], chars: passageChars('sonnet', 'call'), deadlineMs: CALL_SEARCH_MS, signal }));
  let captureOn = true;
  /** devices already warned about, once each per engine run; the last device of each side, for a call that starts after it */
  const deviceWarned = new Set<string>(); const lastDevice: Record<string, Msg> = {};
  const warnDevices = () => {
    if (!call) return;
    for (const m of Object.values(lastDevice)) {
      if (m.transport !== 'iphone' && m.transport !== 'airplay') continue;
      const id = `device-${String(m.transport)}-${String(m.uid ?? '')}`; if (deviceWarned.has(id)) continue; deviceWarned.add(id);
      attachOut(m.transport === 'iphone'
        ? { type: 'card_show', hint_id: id, class: 'must_warn', lead: 'Microphone: iPhone', text: `This Mac is using the iPhone's microphone (${String(m.name ?? 'iPhone')}). If you meant another, choose it in System Settings › Sound › Input.` }
        : { type: 'card_show', hint_id: id, class: 'must_warn', lead: 'Sound: AirPlay', text: `The call plays on an AirPlay speaker (${String(m.name ?? 'AirPlay')}), not on this Mac. If you cannot hear it, choose this Mac in System Settings › Sound › Output.` });
    }
  };
  // When listening last (re)started; recording turned on, sleep and wake move it, so a gap never reads as their silence
  let listenFrom = Date.now();
  // the last message of each new kind, for a window that opens late (snapshot.live)
  const liveExtra: Record<string, unknown> = {}; const keepLive = (m: Record<string, unknown>) => { liveExtra[String(m.type)] = m; };
  const CALL_LIVE = ['speaker_relinks', 'meeting_files', 'room'];   // per call
  let micSpeechAt = 0;   // when the person's current stretch of speech began (mic voice detector), for "has the person started to say it"
  let current: Record<string, unknown> | null = null; const forLater: unknown[] = []; let lastPeople: unknown[] = []; let lastPeopleTotal = 0, lastPeopleNextOffset: number | null = null; let lastGroup: unknown = null; let captureCounters: unknown = null;

  const cap = new LineClient(path.join(MC, 'run/capture.sock'), 'engine', 'engine');
  // capture stamps its messages with its own clock (mach_absolute_time), which this process's clock does not equal after the Mac
  // slept: every capture host time is mapped to wall time through this estimate, never through process.hrtime directly
  const captureClock = new CaptureClock(DEFAULT_TUNABLES.source.clock_jump_tolerance_ms);
  let captureInstanceId = '';
  const observeCapture = (m: Msg) => {
    if (typeof m.t_ns === 'number' && Number.isFinite(m.t_ns) && m.t_ns > 0) captureClock.observe(BigInt(Math.round(m.t_ns)));
    if (typeof m.capture_instance === 'string' && m.capture_instance) captureInstanceId = m.capture_instance;
  };
  cap.on('msg', observeCapture); cap.on('hello', observeCapture);
  /** a time of this process's clock as capture's clock (null until capture's clock was observed) */
  const inCaptureClock = (localNs: number): number | null => { const c = captureClock.now(BigInt(Math.round(localNs))); return c === null ? null : Number(c); };
  const ls = new LineClient(path.join(MC, 'run/localspeech.sock'), 'engine', 'engine');
  /** this Mac's speech service runs without its speech model: the download has not finished, or the model did not load */
  let speechModelMissing = false;
  ls.on('msg', (m: Msg) => { if (m.type === 'hb' && Array.isArray(m.models)) speechModelMissing = m.models_state === 'ready' && !m.models.includes(LOCAL_SPEECH_MODEL); });
  ls.on('msg', (message: Msg) => {
    const request = pttRequests.get(String(message.id));
    if (!request) return;
    if (call?.id !== request.callId || request.generation !== pttGeneration || request.captureEpoch !== pttCaptureEpoch) { pttRequests.delete(String(message.id)); return; }
    if (message.type === 'transcribe_result') {
      pttRequests.delete(String(message.id));
      const words = Array.isArray(message.words) ? message.words as { w: string }[] : [];
      const text = words.map(word => word.w).join(' ').trim();
      if (text) voiceCommand(text, request.callId); else attachOut({ type: 'ptt', state: 'heard', text: '' });
    } else if (message.type === 'err') { pttRequests.delete(String(message.id)); attachOut({ type: 'ptt', state: 'heard', text: '', why: String(message.err) }); }
  });
  // Capture's call-end rule hears speech activity from the local VAD every second (it falls back to its own RMS
  // detector after 5 s without it); `speaking` keeps it current while a voice is still going. Sent as an age (`age_ms`, this
  // process's clock on both ends of the subtraction): capture's clock does not count sleep and this one does.
  const lastSpeech: Record<string, number> = {}; const speaking: Record<string, boolean> = {}; const activity = { vad_events: 0, sent: 0, acked: 0, failed: 0 };
  // the window keeps the card the person answers from while the person speaks (stable card): owner_speaking from the mic's voice detector
  // (a mic line stands in when local speech is not running); the talk key's speech is a command, not an answer
  let ownerOn = false, ownerOff: NodeJS.Timeout | undefined;
  let onOwnerPause: () => void = () => {}; let pauseTimer: NodeJS.Timeout | undefined;   // bound per call: "still to say"
  const ownerSpeaking = (on: boolean) => { if (!call || on === ownerOn) return; ownerOn = on; emitAttach?.({ type: 'owner_speaking', on });
    clearTimeout(pauseTimer); if (!on) pauseTimer = setTimeout(() => { if (!ownerOn) onOwnerPause(); }, 1500); };
  // Local speech says with each heartbeat who is speaking: a start this engine never got (it connected, or the call began, in the
  // middle of a sentence) counts as heard now, unless their end came after it.
  const lastEnd: Record<string, { epoch: number; sample: number }> = {};
  ls.on('msg', (m: Msg) => {
    if (m.type === 'vad' && m.kind === 'end') lastEnd[String(m.channel)] = { epoch: Number(m.epoch), sample: Number(m.sample) };
    if (m.type !== 'hb') return;
    for (const [ch, since] of Object.entries((m.talking ?? {}) as Record<string, { epoch: number; sample: number }>)) {
      if (lastEnd[ch]?.epoch === since.epoch && since.sample < lastEnd[ch].sample) continue;
      if (speaking[ch]) { lastVadWall[ch] = Date.now(); continue; }
      ls.emit('msg', { type: 'vad', channel: ch, kind: 'start', ...since });
    }
  });
  ls.on('msg', (m: Msg) => { if (m.type !== 'vad') return; const ch = String(m.channel); lastSpeech[ch] = hostNs(); lastVadWall[ch] = Date.now(); if (ch === 'mic' && m.kind === 'start' && !speaking.mic) micSpeechAt = Date.now(); speaking[ch] = m.kind === 'start'; activity.vad_events++; 
    if (ch === 'mic' && pttDown) armPttGuard();
    if (ch === 'mic' && !(pttDown || Date.now() < pttUntil)) { clearTimeout(ownerOff); ownerSpeaking(m.kind === 'start'); } });
  // Local speech dying mid-speech must not leave a channel "speaking" (the call would never end by silence, the hearing
  // warning would be masked and answers held back): reset on its disconnect, and a voice with no VAD event and no final for 60 s
  // is not still going (a long turn keeps producing finals)
  const finalWall: Record<string, number> = {};
  const unstick = (why: string) => { for (const ch of Object.keys(speaking)) if (speaking[ch]) { speaking[ch] = false; call?.logs.events.append({ type: 'speaking_reset', channel: ch, why }); } clearTimeout(ownerOff); ownerSpeaking(false); };
  ls.on('down', () => unstick('localspeech_down'));
  // a process of the app that died or hangs is said in the window, and taken back when it answers again: without this,
  // nothing would say that the Mac's own speech is gone, and a hung recorder would be silent. Both send a heartbeat every
  // 250 ms, so 1.5 s without a byte on a live socket is a hang, not a slow moment
  const procState: Record<string, string> = {};
  const watchProc = (cl: typeof cap, dep: string) => {
    const set = (state: string, reason: string) => { if (procState[dep] === `${state}:${reason}`) return; const was = procState[dep]; procState[dep] = `${state}:${reason}`;
      if (state === 'ok' && !was) return;   // up from the start: nothing to say
      setFault(dep, state, reason); };
    cl.on('down', () => set('down', 'process_not_running'));
    cl.on('hello', () => set('ok', 'running'));
    setInterval(() => { if (!cl.connected || !cl.lastRx) return; if (hostNs() - cl.lastRx > 1.5e9) set('down', 'not_responding'); else if (procState[dep]?.startsWith('down')) set('ok', 'running'); }, 250);
  };
  watchProc(cap, 'capture_proc'); watchProc(ls, 'localspeech_proc');
  setInterval(() => { const now = Date.now(); for (const ch of Object.keys(speaking)) if (speaking[ch] && now - Math.max(lastVadWall[ch] ?? 0, finalWall[ch] ?? 0) > 60_000) { speaking[ch] = false; call?.logs.events.append({ type: 'speaking_reset', channel: ch, why: 'stale_60s' }); if (ch === 'mic') { clearTimeout(ownerOff); ownerSpeaking(false); } } }, 5000);
  setInterval(() => { for (const ch of Object.keys(lastSpeech)) { activity.sent++; cap.cmd('speech_activity', { channel: ch, age_ms: speaking[ch] ? 0 : Math.max(0, Math.round((hostNs() - lastSpeech[ch]!) / 1e6)), last_speech_ns: inCaptureClock(speaking[ch] ? hostNs() : lastSpeech[ch]!) }, 900).then((a) => { if (a.ok) activity.acked++; else activity.failed++; }).catch(() => { activity.failed++; }); } }, 1000);
  // Attach stream: every message carries the engine epoch and a monotonic seq; a page reattaching with --since <seq> of
  // the same epoch gets the missed messages, otherwise a fresh snapshot. The last 2,000 messages are kept for replay.
  const engineEpoch = uuidv7();                     // a UUIDv7 per engine start
  let attachSeq = 0; const attachLog: Record<string, unknown>[] = [];
  let liveCardCache: LiveCardCache | null = null;
  let cardStorageFaulted = false;
  const reportCardStorage = () => {
    if (!liveCardCache?.degraded) return;
    if (cardStorageFaulted) return;
    cardStorageFaulted = true;
    setFault('card_storage', 'degraded', `Card history is temporarily in memory only: ${liveCardCache.lastError || 'storage unavailable'}`);
  };
  const attachOut = (raw: Record<string, unknown>) => {
    let m = raw;
    if (raw.type === 'card_show') {                    // card_show shape
      const id = String(raw.hint_id ?? `${raw.class ?? 'card'}-${Date.now()}`);
      const previous = liveCardCache?.get(id);
      const base = previous ? { ...previous } : { hint_id: id, class: 'answer', state: 'unchecked', asked_by: null, question: '',
        likely_means: '', lead: '', options: [], opener: '', points: [], covered: [], persist: false, text: '', format_tag: null,
        age_ms: 0, tier: null, card_id: null, workspace_reference_label: null, shown_at: Date.now() };
      const meta = { ...base, ...raw, hint_id: id, shown_at: previous?.shown_at ?? Date.now() } as Record<string, unknown>;
      liveCardCache?.put(meta as Record<string, unknown> & { hint_id: string; shown_at: number });
      m = { ...raw, type: 'card_show', ...meta };   // repeated IDs retain previous layer fields; extra fields (why, text, rule) pass through
    } else if (raw.type === 'card_update') liveCardCache?.updateField(String(raw.hint_id), String(raw.field), raw.value);
    else if (raw.type === 'card_state') liveCardCache?.updateField(String(raw.hint_id), 'state', raw.state);
    reportCardStorage();
    // ping is liveness only: it carries head_seq, takes no seq and is not replayed, so a gap in seq always means a lost message.
    if (raw.type === 'ping') { srv.broadcast('attach', { attach: { type: 'ping', epoch: engineEpoch, head_seq: attachSeq } }, 'attach'); return; }
    attachSeq++; const out = { ...m, seq: attachSeq, epoch: engineEpoch };
    attachLog.push(out); if (attachLog.length > 2000) attachLog.shift();
    srv.broadcast('attach', { attach: out }, 'attach');
  };
  emitAttach = attachOut;

  // A call that fails to start is reported (the bar and the window show the fault); the engine keeps running
  const callStartFailed = (e: unknown) => { console.error(JSON.stringify({ event: 'call_start_failed', error: String((e as Error)?.stack ?? e).slice(0, 800) })); setFault('call_start', 'down', `the call could not start: ${String((e as Error)?.message ?? e).slice(0, 120)}`); };
  async function startCall(e: Msg): Promise<void> {
    const id = String(e.call_id), app = String(e.app_bundle_id);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    // A call folder is created once and never renamed: an engine restart finds it again by call_id.
    const existing = fs.existsSync(meetings) ? fs.readdirSync(meetings).map((d) => path.join(meetings, d)).find((d) => { try { return JSON.parse(fs.readFileSync(path.join(d, 'call.json'), 'utf8')).call_id === id; } catch { return false; } }) : undefined;
    // a practice is a call by hand bound to the prepared meeting it practises; that meeting stays prepared for the real one
    const brief = existing ? null : matchBrief(meetings, app, Date.now());
    const dir = existing ?? path.join(meetings, `${stamp}-${app.split('.').at(-1)}-${brief?.slug ?? 'default'}`); fs.mkdirSync(path.join(dir, 'live'), { recursive: true });
    if (brief) { fs.cpSync(brief.dir, dir, { recursive: true }); fs.rmSync(brief.dir, { recursive: true, force: true }); }   // copied in once
    if (!existing) fs.writeFileSync(path.join(dir, 'call.json'), JSON.stringify({ call_id: id, slug: brief?.slug ?? 'default', app, started_at: new Date().toISOString() }));
    // the app it had left came back within a minute (capture's rejoin): the same meeting goes on; its notes wait for the real end
    const rejoined = !!existing && e.rejoined === true;
    if (voicesGo?.callId === id) { clearTimeout(voicesGo.timer); voicesGo = null; }
    if (rejoined) { const cancelled = after.cancel(id);
      try { const cf = path.join(dir, 'call.json'); const cj = JSON.parse(fs.readFileSync(cf, 'utf8')); delete cj.ended_at; delete cj.end_reason; delete cj.duration_s; fs.writeFileSync(cf + '.tmp', JSON.stringify(cj)); fs.renameSync(cf + '.tmp', cf); }
      catch (err) { console.error(JSON.stringify({ event: 'call_json_rejoin_failed', error: String(err) })); }
      console.error(JSON.stringify({ event: 'call_rejoined', call_id: id, notes_cancelled: cancelled })); }
    const cardCache = new LiveCardCache(path.join(dir, 'live', 'card-metadata.sqlite'), id);
    liveCardCache = cardCache; cardStorageFaulted = false; reportCardStorage();
    if (!cardCache.degraded && fault.card_storage?.state === 'degraded') setFault('card_storage', 'ok', 'Card history storage is available');
    const silentCall = false;
    const logs = Object.fromEntries(['transcript', 'events', 'health', 'summaries', 'notes'].map((n) => [n, new JsonlLog(path.join(dir, 'live', `${n}.jsonl`), id, (t) => logs.events?.append({ type: 'torn_tail', ...t }))]));
    const store = new SegmentStore();
    const ledger = new SpendLedger(path.join(meetings, 'spend.sqlite'), pricesFile());
    const costPolicy = readCostPolicy(cfg.cost?.policy);
    const governor = new CostGovernor('default', Date.now(), costPolicy.policy);
    logs.events.append({ type: 'cost_policy', policy: governor.policy, error: costPolicy.error ?? null });
    governor.on('observation', (observation) => logs.events.append({ type: 'cost_observation', ...observation }));
    if (costPolicy.error) setFault('cost_policy', 'degraded', 'The cost policy is invalid; cost observation remains active');
    governor.on('step', (st) => { logs.events.append({ type: 'governor', ...st }); setFault('cost_governor', st.level ? 'degraded' : 'healthy', `level_${st.level}`); });
    /** The people Ask can name in a question ("what did Anna say?"): everyone in the people store. */
    const knownNames = (): string[] => { try { return people.everyone().map((p) => p.name); } catch { return []; } };
    let mat: MaterialsIndex | null = fs.existsSync(path.join(dir, 'index.sqlite')) ? new MaterialsIndex(path.join(dir, 'index.sqlite'), dir, emb.ready ? emb : undefined) : null; mat?.load();
    // the files Ask reads in this meeting, always on screen under the transcript: which are ready, being read, or could not be read
    const reading = new Set<string>(), unreadable = new Set<string>();
    const showFiles = () => {
      const m = { type: 'meeting_files', ready: (mat?.docNames() ?? []).filter((n) => !reading.has(n)), reading: [...reading], unreadable: [...unreadable] };
      if (m.ready.length || m.reading.length || m.unreadable.length) { keepLive(m); attachOut(m); }
    };
    // files added during the call: indexed into this meeting's own index (only these files; the others stay), used by Ask at once
    addMaterialsRef = async (paths) => {
      const files = paths.filter((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } });
      if (!files.length) { attachOut({ type: 'material_added', added: [], skipped: paths.map((f) => path.basename(f)) }); return; }
      mat ??= new MaterialsIndex(path.join(dir, 'index.sqlite'), dir, emb.ready ? emb : undefined);
      const names = files.map((f) => path.basename(f));
      for (const n of names) { reading.add(n); unreadable.delete(n); }
      showFiles();
      const r = await mat.build(files).finally(() => { for (const n of names) reading.delete(n); });
      const skipped = new Set(r.skipped.map((x) => x.file));
      const added = files.filter((f) => !skipped.has(f)).map((f) => path.basename(f));
      for (const f of skipped) unreadable.add(path.basename(f));
      showFiles();
      logs.events.append({ type: 'material_added', added, skipped: r.skipped });
      attachOut({ type: 'material_added', added, skipped: [...skipped].map((f) => path.basename(f)) });
    };
    // Append-only transcript blocks with 10-minute summaries; rebuilt from the call's own logs after an engine restart
    // COPILOT_TEST only: shorter summary windows, so the scenario bench can run a "long call" in minutes
    const testWin = process.env.COPILOT_TEST ? { windowMs: Number(process.env.MC_SUMMARY_WINDOW_MS) || undefined, tailMs: Number(process.env.MC_SUMMARY_TAIL_MS) || undefined } : {};
    roomRef = null;
    const ctx = new TranscriptContext({ key: keys.anthropic, callId: id, ledger, onSummary: (s) => logs.summaries.append(s), nameOf: (k) => nameOfRef?.(k) ?? null, spoken: (segId) => roomRef?.spoken(segId) ?? null, ...(testWin.windowMs ? { windowMs: testWin.windowMs } : {}), ...(testWin.tailMs ? { tailMs: testWin.tailMs } : {}) });
    if (existing) {
      const read = (n: string) => fs.existsSync(path.join(dir, 'live', `${n}.jsonl`)) ? fs.readFileSync(path.join(dir, 'live', `${n}.jsonl`), 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }) : [];
      ctx.restore(linesFromTranscript(read('transcript'), ownerName()), summariesFromLog(read('summaries')));
    }
    const briefRaw = fs.existsSync(path.join(dir, 'brief.md')) ? fs.readFileSync(path.join(dir, 'brief.md'), 'utf8') : '';
    const briefFm = briefRaw ? frontMatter(path.join(dir, 'brief.md')) : {};
    // A meeting with no materials draws on the app's notes of earlier calls with the same goal or people (prep/carryover.ts; the person's profile only
    // with `me: on`): one short block in the call's frozen prompt, the panel's "last time" items and the memory of earlier meetings. A restart
    // of the engine mid-call reads the block it wrote, so the prompt does not change under a running call.
    const carryNames = (briefRaw.match(/name:\s*([^,}\n]+)/g) ?? []).map((x) => x.replace(/name:\s*/, '').trim());
    const docsIndexed = (() => { try { return mat ? Number((mat.db.prepare('SELECT count(*) AS n FROM docs').get() as { n: number }).n) : 0; } catch { return 0; } })();
    let carry: CarryOver = { text: '', calls: [], lastTime: [], chars: 0 };
    if (briefRaw) {
      carry = carryOver({ meetings, currentDir: dir, fm: briefFm, names: carryNames, owner: [...OWNER_NAMES], hasMaterials: docsIndexed > 0, meOn: false, profile: null });
      const carryFile = path.join(dir, 'carryover.md');
      try { if (existing && fs.existsSync(carryFile)) carry = { ...carry, text: fs.readFileSync(carryFile, 'utf8') }; else if (carry.text) fs.writeFileSync(carryFile, carry.text); } catch { /* the block is optional */ }
      if (carry.text) logs.events.append({ type: 'carryover', calls: carry.calls.length, chars: carry.chars, why: carry.calls.map((c) => c.why) });
    }
    const briefForCall = carry.text ? `${briefRaw}\n\n${carry.text}` : briefRaw;
    const listOf = (v?: string) => (v ?? '').replace(/^\[|\]$/g, '').split(',').map((x) => x.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
    for (const k of CALL_LIVE) delete liveExtra[k];
    let nameOfRef: ((k: string) => string) | null = null;   // bound below, once the identity tracker exists
    // the Ask box (tiers/ask.ts): one quick answer from the call so far, the brief and the prepared materials
    const ask = new AskEngine({ keys: { anthropic: keys.anthropic ?? '', pokee: keys.pokee ?? '' }, ledger, callId: id, frozenSystem: briefForCall || 'No brief.', lines: () => ctx.named(),
      files: () => mat?.fullTexts() ?? [], snippets: async (q) => mat ? await mat.search(q) : [],
      earlier: (q, signal) => earlierFor(q, dir, knownNames(), signal), readMeeting: (d) => meetingText(d),
      emit: (n, a) => { logs.events.append({ type: `ask_${n}`, hint_id: a.hint_id, field: a.field }); attachOut({ ...a, type: n }); } });
    const board = new CardBoard();
    board.on('card', (a) => { logs.events.append({ type: `card_${a.state}`, ...a }); attachOut({ type: 'card_state', hint_id: a.hint_id, state: a.state }); });
    // ---- people and the cost governor ----
    const people = new PeopleStore(path.join(meetings, 'people.sqlite'), path.join(meetings, 'people')); people.addCall(id, app, brief?.slug ?? 'default');
    const counterpartNames = (fs.existsSync(path.join(dir, 'brief.md')) ? fs.readFileSync(path.join(dir, 'brief.md'), 'utf8').match(/name:\s*([^,}\n]+)/g) ?? [] : []).map((x) => x.replace(/name:\s*/, '').trim());
    const ident = new IdentityTracker(counterpartNames);
    // a voice that gives its own name in a way no brief foresaw: its first lines read by the model (any language)
    const introLines = new Map<string, string[]>(), introReads = new Map<string, number>();
    /** Asks the model for the name a not yet named voice gave in its first lines; `linked` says whether the voice is a call person. */
    const readNameByModel = (label: string, text: string, segId: string, linked: boolean): void => {
      if (!anthropicApiKey || !ident.unnamedNew(label) || (introReads.get(label) ?? 0) >= INTRO_READS) return;
      const lines = [...(introLines.get(label) ?? []), text].slice(0, 2); introLines.set(label, lines); introReads.set(label, (introReads.get(label) ?? 0) + 1);
      void readIntroduction(anthropicApiKey, lines, [...OWNER_NAMES], { ledger, callId: id }).then((name) => {
        if (!name || call?.id !== id) return;
        const ev = ident.fromModel(label, name, segId); if (!ev) return;
        logs.events.append({ type: 'identity', by: 'model', ...(linked ? {} : { pending: true }), ...ev });
        if (!linked) linker.byName(label, name); else attachOut({ type: 'speaker_named', label, name: displayName(label) });
      });
    };
    const peoplePage = (offset: number, limit: number) => {
      const boundedLimit = Math.max(1, Math.min(64, Math.trunc(limit) || 64));
      const page = cardCache.turnLabelPage(['owner'], boundedLimit, Math.max(0, Math.trunc(offset) || 0));
      const labels = page.labels;
      const cards = labels.map((l) => {
        const who = ident.labelToName.get(l)?.name ?? null;
        return { label: l, person: who, chip: ident.chip(l) };
      });
      // the group map: who talks how much, who decides, who is quiet; the person counts in the shares
      const gm = cardCache.groupStats(labels) ?? { shares: {}, answers: [], edges: [], decision_maker: null, quiet: [] }; if (cardCache.degraded) reportCardStorage();
      const shown = cards.filter((c) => c.label !== 'remote' || cards.length === 1).map((c) => ({ ...c, name: displayName(c.label), share: gm.shares[c.label] ?? null,
        decides: gm.decision_maker === c.label, quiet: gm.quiet.includes(c.label),
      }));
      const group = { owner_share: gm.shares.owner ?? null, decision_maker: gm.decision_maker ? displayName(gm.decision_maker) : null, quiet: gm.quiet.filter((q) => q !== 'owner').map(displayName) };
      return { people: shown, group, total: page.total, offset: page.offset, next_offset: page.nextOffset };
    };
    const peopleTimer = setInterval(() => {
      const page = peoplePage(0, 64);
      lastGroup = page.group; lastPeople = page.people; lastPeopleTotal = page.total; lastPeopleNextOffset = page.next_offset;
      attachOut({ type: 'people', people: page.people, group: page.group, people_total: page.total, people_offset: page.offset, people_next_offset: page.next_offset });
      // Include the configured speech model and glossary add-ons in the governor.
      for (const c of channels) for (const d of c.drainConnected()) ledger.recordSpeech(id, d.vendor, c.opt.channel, d.seconds, Date.now(), { keyterms: !!c.opt.keyterms?.length });
      governor.tick(ledger.recent(id, Date.now() - 3_600_000), Date.now());
    }, Number(process.env.MC_PEOPLE_TICK_MS ?? 30_000));
    const feeds = (['remote', 'mic'] as const).map(ch => new AudioFeed(ch, path.join(MC, 'run/voice-source', `${ch}.ring`)));
    // The meeting's names list and context go to the speech services: glossary.txt → keyterms (all three
    // vendors), the brief's goal and people → Soniox context. A call without prep sends the person's names only.
    const glossary = fs.existsSync(path.join(dir, 'glossary.txt')) ? fs.readFileSync(path.join(dir, 'glossary.txt'), 'utf8').split('\n').map((t) => t.trim()).filter(Boolean) : [];
    const bfm = fs.existsSync(path.join(dir, 'brief.md')) ? frontMatter(path.join(dir, 'brief.md')) : {};
    const names = [...new Set([...(bfm.counterparts ?? '').matchAll(/name:\s*([^,}\]]+)/g)].map((m) => m[1].trim()))];
    const speechContext = { goal: bfm.goal ?? '', names, text: '' };
    const terms = meetingTerms(glossary, { title: bfm.title ?? '', counterparts: bfm.counterparts ?? '' });
    const localSpeechView = 'processed';
    // an engine that restarted mid-call: per side, where the last word it had written ended (its ring epoch too); the channel reads the
    // missed span back from the ring (resumeFrom). A ring that started again since (another epoch) gives nothing back
    const resumeAt: Record<string, { sample: number; epoch: number }> = {};
    if (existing) { try { for (const l of fs.readFileSync(path.join(dir, 'live', 'transcript.jsonl'), 'utf8').split('\n')) { if (!l) continue; let x: Record<string, unknown>; try { x = JSON.parse(l); } catch { continue; }
      if (x.kind !== 'final' || typeof x.last_sample !== 'number' || typeof x.epoch !== 'number' || typeof x.channel !== 'string') continue;
      const cur = resumeAt[x.channel]; if (!cur || x.epoch > cur.epoch || (x.epoch === cur.epoch && x.last_sample + 1 > cur.sample)) resumeAt[x.channel] = { sample: x.last_sample + 1, epoch: x.epoch }; } } catch { /* no transcript yet */ } }
    const scripts = new HeardScripts();
    // the cloud recognizer each side is meant to run on (the worker reads the same setting): another one carrying it is the backup
    const speechTunables = readTunables(cfg).tunables.speech;
    const preferredOf = (channel: string) => channel === 'remote' ? speechTunables.remote_primary : speechTunables.mic_primary;
    const channels = feeds.map((f) => new SpeechView({ channel: f.channel, callId: id, preferred: preferredOf(f.channel), scripts }, f, store));
    // a side whose own recognizer has no key runs on another one or on this Mac from the start: the window says why
    for (const ch of channels) if (ch instanceof SpeechView) { const p = preferredOf(ch.opt.channel); if (!present[p]) ch.setProblems([{ role: 'primary', kind: p, why: 'no_key', retry_in_s: 0 }]); }
    // Watermark: events across both channels are processed in audio-time order (or after 300 ms)
    const wm = new Watermark<() => void>((fn, timedOut) => { if (timedOut) logs.health.append({ event: 'watermark_timeout' }); fn(); });
    // the 300 ms timeout must fire without a next event: a question followed by silence on the other channel would wait forever
    // the other side's voice reaching the mic is removed from the person's lines before anything reads them (speech/echo.ts)
    const echo = new EchoGuard(); let echoWarned = false; let lastPartial: { seg: Segment; at: number } | null = null; let lastRemoteFinalAt = 0; const recentRemote: Segment[] = []; const echoCounters = { remote_twins: 0 };
    const wmTimer = setInterval(() => { wm.flush(); echo.tick(Date.now()); }, 100);
    // a sample of a line (main's consumer view or the practice ring) as wall time: the view's host anchor at its actual rate, through
    // capture's clock; before capture's clock is known the line is placed now
    const sampleToMs = (ch: SpeechChannel, sample: number): number => {
      const m = ch.feed.sourceMap;
      const host = m ? BigInt(m.anchor_ns) + BigInt(Math.round((sample - m.anchor_sample) * 1e9 / m.sample_rate)) : null;
      const since = host !== null && host >= 0n ? captureClock.msSince(formatHostNs(host)) : null;
      return since === null ? Date.now() : Date.now() - since;
    };
    // the person's own words in a mic segment: words heard while the other side spoke at the same moment are dropped
    const ownWords = (ch: SpeechChannel, s: Segment): { text: string; words: Segment['words'] } | null => {
      const ws = s.words ?? [];
      if (!ws.length) return echo.liveKeep([{ w: s.text, t0: sampleToMs(ch, s.first_sample), t1: sampleToMs(ch, s.last_sample) }], Date.now(), false)[0] ? { text: s.text, words: [] } : null;
      const keep = echo.liveKeep(ws.map((w) => ({ w: w.w, t0: sampleToMs(ch, w.s0), t1: sampleToMs(ch, w.s1) })), Date.now(), false);
      if (keep.every(Boolean)) return { text: s.text, words: ws };
      const kept = ws.filter((_, i) => keep[i]);
      return kept.length ? { text: kept.map((w) => w.w).join(' '), words: kept } : null;
    };
    // the words being said right now, shown under the transcript until their final line comes (which can take 4-6 s
    // after the person spoke). At most 4 a second per side; the person's pass the same echo filter as Speak as, so the other side's
    // voice or a played translation never shows as "You". An empty text clears it (a final came, or the guard dropped the line).
    const speakingAt: Record<string, { at: number; text: string }> = {};
    // `placed`: the words carry their own audio position. A worker's partial does not: the window times it when it arrives, and it
    // passes no text echo filter (the voice path removes echo from the audio and never filters the words)
    const showSpeaking = (ch: SpeechChannel, s: Segment | null, placed = true) => {
      const c = ch.opt.channel; const v = !s ? null : c === 'mic' && placed ? ownWords(ch, s) : { text: s.text, words: s.words };
      const text = v?.text.trim() ?? '', last = speakingAt[c], now = Date.now();
      if (last && last.text === text) return; if (text && last && now - last.at < 250) return;
      speakingAt[c] = { at: now, text }; attachOut({ type: 'speaking', channel: c, text, ...(s && text && placed ? { start: Math.round(sampleToMs(ch, s.first_sample)) } : {}) });
    };
    // Speaker re-link: voice vectors come from copilot-localspeech's `embed` (CAM++, call-local, in memory only)
    const embedWaiters = new Map<string, (v: Float32Array | null) => void>(), embedDone = new Map<string, Float32Array | null>();
    const onEmbed = (m: Msg) => {
      if (m.type !== 'embed_result' && !(m.type === 'err' && String(m.id ?? '').length)) return;
      const v = m.type === 'embed_result' ? (() => { const b = Buffer.from(String(m.vec_b64), 'base64'); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); })() : null;
      const w = embedWaiters.get(String(m.id)); if (w) { embedWaiters.delete(String(m.id)); w(v); } else { embedDone.set(String(m.id), v); setTimeout(() => embedDone.delete(String(m.id)), 10_000); }
    };
    ls.on('msg', onEmbed);
    const embedSpan = async (epoch: number, first: number, last: number, channel: 'remote' | 'mic' = 'remote'): Promise<Float32Array | null> => {
      try {
        const ack = await ls.cmd('embed', { channel, epoch, view: localSpeechView, spans: [{ first_sample: first, last_sample: last }] }, 2000);
        if (!ack.ok) return null; const aid = String(ack.id);
        if (embedDone.has(aid)) { const v = embedDone.get(aid)!; embedDone.delete(aid); return v; }
        return await new Promise<Float32Array | null>((res) => { embedWaiters.set(aid, res); setTimeout(() => { if (embedWaiters.delete(aid)) res(null); }, 5000); });
      } catch { return null; }
    };
    // a line carries the voice worker's own epoch number; local speech knows the sound by the ring's
    const remoteEpoch = () => feeds.find((f) => f.channel === 'remote')?.sourceMap?.epoch;
    // people in one room at the person's microphone (people/room.ts): only a recording started by hand can be one
    const micFeed = feeds.find((f) => f.channel === 'mic')!;
    const byHand = app === MANUAL_APP;
    const roomSaved = existing ? readRoom(dir) : null;
    const room: RoomVoices = new RoomVoices({ possible: byHand, sampleRate: () => micFeed.sampleRate, ownerName, isOwner: isOwnerName,
      embed: (sp) => embedSpan(micFeed.sourceMap?.epoch ?? sp.epoch, sp.first_sample, sp.last_sample, 'mic'),
      ...(roomSaved ? { saved: { state: roomSaved, lines: micLinesOf(transcriptRows(dir)) } } : {}),
      onLine: (segId, parts) => { logs.transcript.append({ kind: 'room', seg_id: segId, parts }); attachOut({ type: 'room_line', seg_id: segId, parts }); },
      onState: () => roomChanged() });
    let roomShown = '';
    /** The room as the window and the files have it, each time it changes. */
    function roomChanged(): void {
      const m = { type: 'room', ...room.state, note: room.possible && room.untold ? offText('room_voices', present) || ROOM_ON_THIS_MAC : '' }, sig = JSON.stringify(m);
      if (sig === roomShown) return;
      roomShown = sig; keepLive(m); attachOut(m);
      try { writeRoom(dir, room.state); } catch (error) { console.error(JSON.stringify({ event: 'room_not_saved', error: String(error).slice(0, 200) })); }
    }
    if (roomSaved) roomChanged();
    roomRef = room;
    const linker = new SpeakerLinker({ nameOf: (k) => ident.labelToName.get(k)?.name ?? null, embed: (sp) => embedSpan(remoteEpoch() ?? sp.epoch, sp.first_sample, sp.last_sample) });
    // the window's per-person rows: voice prints on each 1.5 s of the other side's speech, names from introductions (people/voices.ts)
    const voices = new VoiceRows(embedSpan, names);
    if (existing) try {
      const kept = JSON.parse(fs.readFileSync(path.join(dir, 'voices.json'), 'utf8')).persons as Partial<KeptVoice>[];
      voices.restore(kept.flatMap((v) => Number.isInteger(v.voice) ? [{ voice: v.voice!, joined: v.joined ?? [], given: v.given ?? null, labels: v.labels ?? [] }] : []));
    } catch { /* the call had no voices yet */ }
    // local speech outlives the engine and holds the call's voice prints; its socket may connect a moment after the call resumes
    if (existing) void (async () => {
      for (let tries = 0; tries < KEPT_VOICES_TRIES; tries++) {
        try { const kept = (await ls.cmd('kept_voices', { call_id: id })).voices; if (Array.isArray(kept)) { voices.remember(kept.filter((v) => 'voice' in v) as VoicePrint[]); room.remember(kept.filter((v) => 'key' in v) as VoiceVector[]); } return; }
        catch { await new Promise((r) => setTimeout(r, 500)); }
      }
    })();
    const onRemoteVad = (m: Msg) => { if (m.type === 'vad' && m.channel === 'remote') { voices.vad(String(m.kind), Number(m.epoch), Number(m.sample)); echo.remoteVad(m.kind === 'start' ? 'start' : 'end', Date.now());
      } };
    ls.on('msg', onRemoteVad);
    // they may have been speaking when the call began: its start was told before there was a call to tell
    const onTalking = (m: Msg) => { const since = m.type === 'hb' ? (m.talking as Record<string, { epoch: number; sample: number }> | undefined)?.remote : undefined;
      if (since) voices.vad('start', since.epoch, since.sample); };
    ls.on('msg', onTalking);
    voiceName = (p, name) => {
      voices.click(p, name); const n = name.trim(); if (!n) return true;
      // the name reaches everything that names people (cards, the people strip, the memory of earlier meetings), not only the row
      const v = voices.resolve(p);
      for (let offset = 0; ; ) {
        const page = cardCache.listValues('voice:', 512, offset);
        for (const [key, rawVoice] of page.entries) {
          const segId = key.slice('voice:'.length), q = Number(rawVoice);
          if (voices.resolve(q) === v) { const t = cardCache.getTurn(segId); if (t && t.label !== 'owner' && t.label !== 'remote') ident.click(t.label, n); }
        }
        if (page.nextOffset === null) break;
        offset = page.nextOffset;
      }
      logs.events.append({ type: 'identity', label: `voice${v}`, name: n, kind: 'click' });
      noteNames(''); return true;
    };
    // a remote line's voice (people/voices.ts): kept in the transcript log so a window opened later and the notes after the call see it
    // serviceLabel: the speech service's speaker, linked (p1, p2…) or waiting to be known; when there is one it decides the person
    const tagVoice = (segId: string, a: number, b: number, retryMs: number[], serviceLabel: string | null): number | null => {
      const raw = voices.personOf(a, b);
      // a label that still waits to be known is one speaker too; without a row of its own the print says whose line it is
      const p = serviceLabel ? voices.labelled(serviceLabel, raw) ?? (serviceLabel.startsWith('pending:') ? raw : null) : raw;
      if (p !== null) { cardCache.setValue(`voice:${segId}`, p); logs.transcript.append({ kind: 'voice', seg_id: segId, voice: p }); return p; }
      const [wait, ...rest] = retryMs;
      if (wait !== undefined) setTimeout(() => { if (call?.id !== id || cardCache.getValue(`voice:${segId}`) != null) return; const q = tagVoice(segId, a, b, rest, serviceLabel); if (q !== null) attachOut({ type: 'transcript_voice', seg_id: segId, voice: q }); }, wait);
      return null;
    };
    /** Lines whose words had no times yet when they came. The service sends the times first and the speaker after: the line gets its
     *  voice with the times and is settled when the speaker comes, whose person decides. */
    const untimed = new Set<string>();
    // a line's voice by the name its row has in the window ("Speaker 2" until named); a voice with no row has no name here (
    // a number would be a name the window never shows), so the notes call it what the window does
    const voiceNames = () => { const n = voices.names(); return (p0: number): string | null => { const p = voices.resolve(p0); const i = voices.persons.findIndex((x) => x.id === p); return n[String(p)] ?? (i >= 0 ? `Speaker ${i + 1}` : null); }; };
    linker.on('chip', (c) => { logs.events.append({ type: 'relink_asked', ...c }); attachOut({ type: 'chip', ...c }); });
    const relinks: Record<string, string> = {};   // pending label → person, for a window opened mid-call (snapshot `live.speaker_relinks`)
    linker.on('relinked', (e) => {
      logs.events.append({ type: 'relink', ...e });
      const nm = ident.labelToName.get(e.from); if (nm && !ident.labelToName.has(e.to)) ident.labelToName.set(e.to, nm); ident.labelToName.delete(e.from);
      if (e.chip_id) attachOut({ type: 'chip', id: e.chip_id, resolved: true });
      ctx.moveVoice(e.from, e.to);
      voices.relabelled(e.from, e.to);
      // the window moves this voice's earlier lines to the person they turned out to be: one name per voice, never "Them" for the
      // first lines and "Speaker 1" after
      attachOut({ type: 'speaker_relinked', from: e.from, to: e.to, name: displayName(e.to) });
      relinks[e.from] = e.to; keepLive({ type: 'speaker_relinks', map: { ...relinks }, names: Object.fromEntries(Object.values(relinks).map((k) => [k, displayName(k)])) });
    });
    linker.on('reset', (e) => logs.events.append({ type: 'speaker_labels_reset', ...e }));
    linker.on('mapped', (e) => logs.events.append({ type: 'speaker_map', ...e }));
    // An engine restarted mid-call rebuilds who is who from its own log (the map and the names learned in the call)
    if (existing) {
      const evs = fs.existsSync(path.join(dir, 'live', 'events.jsonl')) ? fs.readFileSync(path.join(dir, 'live', 'events.jsonl'), 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }) : [];
      const maps = evs.filter((e) => e.type === 'speaker_map').map((e) => ({ raw: String(e.raw), key: String(e.key) }));
      linker.restore(maps); for (const m of maps) ctx.moveVoice(`pending:${m.raw}`, m.key);
      for (const e of evs.filter((x) => x.type === 'identity' && !x.pending && String(x.label).startsWith('p'))) ident.labelToName.set(String(e.label), { name: String(e.name), kind: e.kind });
    }
    // "your turn": quiet = no VAD speech and no final on either channel for 1 s (VAD when localspeech runs, finals always)
    let turnAskedAt = 0, turnOnAt = 0; const lastFinalWall: Record<string, number> = {};
    // Either side not heard. The rule is health/hearing.ts (lobby, monologue, restart, recording
    // on, wake, a speech-service outage, a dead or blocked mic); here it gets the times and keeps each warning on the window until
    // its cause is gone. An engine restart mid-call counts their voice as heard at the restart when the call already had it.
    listenFrom = Date.now(); const askedOwner: number[] = []; let micDenied = false;
    const remoteHeardBefore = existing && ctx.tail(400).some((l) => !l.startsWith(`${ownerName()}: `));
    if (remoteHeardBefore) lastFinalWall.remote = listenFrom;
    void cap.cmd('permissions_status', {}, 3000).then((r) => { micDenied = r.ok !== false && (r.mic === 'denied' || r.mic === 'restricted'); logs.events.append({ type: 'permissions', mic: r.mic ?? null, screen: r.screen ?? null }); }).catch(() => {});
    const shownWarn = new Map<string, string>();   // id -> the hint id on screen
    // a full disk: the transcript's lines show in the window but fail to save. A lasting warning says so while lines fail, and goes
    // once a line saves again
    let diskWarn = '', diskFails = 0;
    const hearingTimer = setInterval(() => {
      const now = Date.now();
      const fails = logs.transcript.writeFailures;
      if (fails > diskFails && !diskWarn) {
        diskWarn = `disk-${now}`; logs.events.append({ type: 'transcript_not_saved', error: logs.transcript.lastError });
        attachOut({ type: 'card_show', hint_id: diskWarn, class: 'must_warn', persist: true, lead: 'Transcript not saved',
          text: "This Mac's disk is full: new lines show here but are not saved to the meeting. Free some space and saving goes on." });
      } else if (diskWarn && logs.transcript.lastOk) {
        attachOut({ type: 'card_state', hint_id: diskWarn, state: 'dismissed', reason: 'cause_gone' }); logs.events.append({ type: 'transcript_saved_again', lost: fails });
        diskWarn = '';
      }
      diskFails = fails;
      const remoteCh = channels.find((c) => c.opt.channel === 'remote');
      // with no key for a speech service nothing else can write their lines, and with no model here no route is ever taken
      const madeHere = !can('speech_them') || remoteCh?.router.active === 'local';
      const heardWarnings: HearingWarn[] = !captureOn ? [] : hearing({ now, from: listenFrom,
        lastRemote: Math.max(lastFinalWall.remote ?? 0, lastVadWall.remote ?? 0, speaking.remote ? now : 0),
        lastMic: Math.max(lastFinalWall.mic ?? 0, lastVadWall.mic ?? 0, speaking.mic ? now : 0),
        remoteTranscribing: !(remoteCh && remoteCh.router.active === 'local' && !ls.connected), askedOwner, micDenied, remoteAudioDown: fault.capture_remote?.state === 'down',
        micAudioDown: fault.capture_mic?.state === 'down', speechModelMissing: madeHere && ls.connected && speechModelMissing, latched: shownWarn.get('hearing') === 'hearing-nothing_since_start' });
      // in a room nobody is on the other side to be heard
      const want = heardWarnings.filter((w) => !(room.on && ['nothing_since_start', 'silent_after_you'].includes(w.reason)));
      for (const [id, hid] of shownWarn) if (!want.some((w) => `${w.id}-${w.reason}` === hid)) {
        shownWarn.delete(id); logs.events.append({ type: id === 'hearing' ? 'hearing_ok' : 'mic_ok', was: hid });
        attachOut({ type: 'card_state', hint_id: hid, state: 'dismissed', reason: 'cause_gone' });
      }
      for (const w of want) { const hid = `${w.id}-${w.reason}`; if (shownWarn.get(w.id) === hid) continue;
        shownWarn.set(w.id, hid); logs.events.append({ type: w.id === 'hearing' ? 'hearing_warning' : 'mic_warning', reason: w.reason });
        // nothing from them since the start gets a lasting warning, never a fading tip (a broken
        // tap is invisible otherwise); the softer, ambiguous ones (their silence after the person's turn, the person's silent mic) stay tips
        const quietObservation = ['silent_after_you', 'mic_silent'].includes(w.reason);
        attachOut({ type: 'card_show', hint_id: hid, class: quietObservation ? 'coaching' : 'must_warn', persist: !quietObservation && w.lasting, lead: w.lead, text: w.text });
      }
    }, 5000);
    // An engine restart mid-call cannot recover what was said while it was down; it says how long the gap may be
    if (existing && !rejoined) { try { const gap = Math.round((Date.now() - fs.statSync(path.join(dir, 'live', 'transcript.jsonl')).mtimeMs) / 1000);
      logs.events.append({ type: 'engine_resumed', gap_s: gap });
      // the channels read the missed span back from the recording (resumeFrom) when this Mac's own speech can transcribe it; the
      // person is told either way, since what comes back depends on that transcription
      const readingBack = ls.connected && Object.keys(resumeAt).length > 0;
      if (gap >= 5) attachOut({ type: 'card_show', hint_id: `resumed-${Date.now()}`, class: 'must_warn', lead: 'Mimeet restarted',
        text: `About ${gap} s of the call may be missing from the transcript${readingBack ? '; this Mac is transcribing them from the recording' : ''}.` }); } catch { /* no transcript yet */ } }
    const displayName = (k: string) => k === 'owner' ? ownerName() : ident.labelToName.get(k)?.name ?? (k.startsWith('pending:') ? 'Unconfirmed speaker' : k === 'remote' ? 'Remote' : /^p\d+$/.test(k) ? `Speaker ${k.slice(1)}` : k);   // "Speaker Speaker 1" when a model named the person itself
    nameOfRef = displayName;
    const warnedMic: [number, number][] = []; let monoStart = 0, nudged = false;
    const cap1 = (n: string) => n.charAt(0).toUpperCase() + n.slice(1);
    // the one asked: the name said, else the other person who spoke just before (asked right after their report), else unknown
    let prevRemoteWho: string | null = null;
    // names said in the call ("Anna, …", "…, Mark?"), offered when the person names a voice; plus the names the call already knows
    const noteNames = (text: string) => {
      const n = otherVocativeIn(text, new Set()); const known = [...ident.labelToName.values()].map((x) => x.name);
      const next = [...new Set([...lastNamesHeard, ...(n ? [cap1(n)] : []), ...known])].filter((x) => x && !/^speaker\b/i.test(x)).slice(-12);
      if (next.join('|') !== lastNamesHeard.join('|')) { lastNamesHeard = next; attachOut({ type: 'names_heard', names: next }); }
    };
    // Share one exact source identity across direct trigger and late spine question routes.
    // SegmentStore.key includes channel, epoch, session, and both sample bounds; wording is deliberately not part of the key.
    function claimQuestionSourceOnce(segment: Segment): boolean {
      return cardCache.claimEssentialOnce(`question-source:${store.key(segment)}`, 'question_hinted');
    }
    // every request a line causes carries its seg_id in the model trace
    function onFinal(ch: SpeechChannel, s: Segment): void { withOrigin({ seg_id: (s.source_event_id ?? `${s.channel}-${s.first_sample}`), src: 'line' }, () => onFinalLine(ch, s)); }
    function onFinalLine(ch: SpeechChannel, s: Segment): void {
        const segId = (s.source_event_id ?? `${s.channel}-${s.first_sample}`);
        // A remote vendor label maps to a call-local person (p1, p2, …) within its session; after a label reset it
        // is "pending" until relinked, and a pending speaker adds no people evidence (turns, identity writes).
        let label = 'owner', linked = true;
        if (s.channel !== 'mic') {
          if (s.speaker && s.source_timing !== 'pending') { const r = linker.resolve({ session: s.session, label: s.speaker, epoch: s.epoch, first_sample: s.first_sample, last_sample: s.last_sample }); label = r.key; linked = r.linked; }
          else label = 'remote';
        }
        if (s.channel !== 'mic') room.otherSide(s.text);
        const who = displayName(label);
        // the transcript's line gets the voice its row shows: now if a voice print already covers it, else when one does
        if (s.channel !== 'mic' && s.source_timing === 'pending') { untimed.add(segId); if (untimed.size > UNTIMED_LINES) untimed.delete(untimed.values().next().value!); }
        const voice = s.channel === 'mic' || s.source_timing === 'pending' ? null : tagVoice(segId, s.first_sample, s.last_sample, [2500, 6000], label === 'remote' ? null : label);
        ctx.add({ t: Date.now(), who, text: s.text, id: segId, ...(label === 'owner' || label === 'remote' ? {} : { voice: label }) });
        // the meeting window's live transcript (words said on the talk key never get here: they are a command)
        // start: when the words began (the window places a line by when it was said, not by when its final came:
        // the person's finals can come 3-4 s later than the other side's)
        attachOut({ type: 'transcript', seg_id: segId, who, label, channel: s.channel, text: s.text, t: Date.now(), start: s.source_timing === 'pending' ? null : Math.round(sampleToMs(ch, s.first_sample)), voice, source: s.source ?? '', lang: langBase(s.lang) });   // source: the window marks a backup or on-Mac line; lang: it offers translation from another language
        if (s.channel === 'mic') room.line(segId, s);
        const msPerSample = 1000 / ch.feed.sampleRate, startMs = s.first_sample * msPerSample, endMs = s.last_sample * msPerSample;
        // Crosstalk spans are not style evidence
        if (linked && !s.overlap) { cardCache.putTurn({ seg_id: segId, person: label, start_ms: startMs, end_ms: endMs, words: s.text.split(/\s+/).filter(Boolean).length }); reportCardStorage(); }
        cardCache.setValue(`utterance:${segId}`, { channel: s.channel, who, text: s.text });
        const idEv = ident.onFinal(label, s.text, segId);
        if (s.source_timing !== 'pending') voices.onFinal(s.channel, s.first_sample, s.last_sample, s.text, segId);
        if (idEv && !linked) { logs.events.append({ type: 'identity', pending: true, ...idEv }); linker.byName(label, idEv.name); }
        else if (idEv) logs.events.append({ type: 'identity', ...idEv });   // No people.sqlite write mid-call; the name reaches people_observed.json, kept on `after confirm`
        // the window renames this speaker's earlier lines too, the introducing line included
        if (idEv && linked && idEv.label === label) attachOut({ type: 'speaker_named', label, name: displayName(label) });
        if (!idEv && s.channel !== 'mic') readNameByModel(label, s.text, segId, linked);
        noteNames(s.text);
        lastFinalWall[s.channel] = Date.now(); finalWall[s.channel] = lastFinalWall[s.channel];
        if (s.channel === 'mic' && Date.now() - (lastVadWall.mic ?? 0) > 5000) { ownerSpeaking(true); clearTimeout(ownerOff); ownerOff = setTimeout(() => ownerSpeaking(false), 1500); }
    }
    // The person's line, from any route, is written and acted on only after the echo guard: what is left is the person's, what was theirs is gone.
    // With no speech key too: writing the on-Mac finals straight to the transcript would turn the other side's words,
    // played by the speakers into the mic, into the person's, and the guard would never get theirs.
    // a line's words on the wall clock; a line with no word times (this Mac's own speech writes none) has its words spread over its own
    // sound, whose start and end are exact: the echo guard compares words by time, and with no times it would let the other
    // side's words through as the person's
    const wallWordsOf = (ch: SpeechChannel, s: Segment): TWord[] => {
      if (s.words?.length) return s.words.map((w) => ({ w: w.w, t0: sampleToMs(ch, w.s0), t1: sampleToMs(ch, w.s1) }));
      const ws = s.text.split(/\s+/).filter(Boolean); if (!ws.length || !(s.last_sample > s.first_sample)) return [];
      const a = sampleToMs(ch, s.first_sample), span = (sampleToMs(ch, s.last_sample) - a) / ws.length;
      return ws.map((w, i) => ({ w, t0: a + span * i, t1: a + span * (i + 1), approx: true }));
    };
    const guardMic = (ch: SpeechChannel, s: Segment, words: TWord[], write: (text: string, used: boolean, extra?: Record<string, unknown>) => void, onRelease?: (kept: string | null) => void) => {
      const segId = (s.source_event_id ?? `${s.channel}-${s.first_sample}`);
      echo.mic(segId, words, s.text, Date.now(), (kept, info) => {
        if (call?.id !== id) return;
        onRelease?.(kept);
        write(kept ?? s.text, kept !== null, info.echo ? { echo_words: info.echo, echo_by: info.by, ...(kept !== null && kept !== s.text ? { raw_text: s.text } : {}) } : {});
        if (info.echo) {
          logs.events.append({ type: 'echo', seg_id: segId, words: info.words, echo: info.echo, by: info.by, held_ms: info.held_ms, dropped: kept === null });
          if (!echoWarned && echo.counters.echo_lines >= 3) { echoWarned = true; const hid = `echo-${Date.now()}`;
            if (board.show(hid, 'must_warn', 'Their voice reaches your mic')) attachOut({ type: 'card_show', hint_id: hid, class: 'must_warn', lead: 'Their voice reaches your mic', text: 'Mimeet takes their words out of your lines. Headphones keep it exact.' }); }
        }
        wm.advance(s.channel, s.last_sample);
        if (kept === null) return;
        const s2: Segment = kept === s.text ? s : { ...s, text: kept };
        wm.push(s2.last_sample, () => onFinal(ch, s2));
      });
    };
    // Route "local": both cloud vendors down → localspeech's shadow finals carry the transcript
    const agreement = new AgreementMeter();   // local vs vendor words, every call
    const onLocalFinal = (m: Msg) => {
      if (m.type === 'asr_final' && m.channel === 'mic' && pttActive()) { if (call && channels.find((c) => c.opt.channel === 'mic')?.router.active === 'local') { pttBuf.push(String(m.text ?? '')); if (pttDown) armPttGuard(); } return; }
      if (!mainWritesLocalFinals(channels)) return;
      if (m.type === 'asr_final' && call) agreement.addLocal(String(m.channel), Number(m.first_sample), Number(m.last_sample), String(m.text ?? ''));
      if (m.type !== 'asr_final' || !call) return;
      const ch = channels.find((c) => c.opt.channel === m.channel); if (!ch || ch.router.active !== 'local') return;
      const s: Segment = { vendor: 'local_shadow', channel: ch.opt.channel, epoch: Number(m.epoch), session: 'local', first_sample: Number(m.first_sample), last_sample: Number(m.last_sample), text: String(m.text), words: (m.words as Segment['words']) ?? [], final: true, source: 'local' };
      if (!store.put(s)) return;
      const write = (text: string, used: boolean, extra: Record<string, unknown> = {}) => logs.transcript.append({ kind: 'final', used, t_ms: Date.now(), who: s.channel === 'mic' ? ownerName() : 'Remote', seg_id: (s.source_event_id ?? `${s.channel}-${s.first_sample}`), rev: 0, channel: s.channel, vendor: 'local_shadow', first_sample: s.first_sample, last_sample: s.last_sample, text, source: 'local', route: 'local', ...extra });
      if (s.channel === 'mic') { guardMic(ch, s, wallWordsOf(ch, s), write); return; }
      write(s.text, true);
      if (s.channel === 'remote') echo.remoteFinal(wallWordsOf(ch, s), Date.now());
      wm.advance(s.channel, s.last_sample); wm.push(s.last_sample, () => onFinal(ch, s));
    };
    const onVadEnd = (m: Msg) => { if (m.type === 'vad' && (m.kind === 'end' || m.kind === 'start')) wm.vad(m.channel as 'remote' | 'mic', m.kind, Number(m.sample)); };
    // counters per call, every 10 s (atomic write), and the latest capture counters it reported
    const countersTimer = setInterval(() => {
      const c = { at: new Date().toISOString(), ask: ask.counters, board: { ...board.counters, suppressed: board.suppressed }, channels: channels.map((x) => ({ channel: x.feed.channel, ...x.counters })),
        context: ctx.counters, postfilter: pfCounters, capture: captureCounters, speech_activity: activity, voices: voices.counters, local_vendor_agreement: agreement.summary(), relink: linker.counters, echo: { ...echo.counters, ...echoCounters }, spend_usd: ledger.callTotal(id) };
      try { fs.writeFileSync(path.join(dir, 'live', 'counters.json.tmp'), JSON.stringify(c, null, 1)); fs.renameSync(path.join(dir, 'live', 'counters.json.tmp'), path.join(dir, 'live', 'counters.json')); } catch { /* the folder went away at call end */ }
    }, 10_000);
    ls.on('msg', onLocalFinal); ls.on('msg', onVadEnd);
    const unsub = [() => ls.off('msg', onLocalFinal), () => ls.off('msg', onVadEnd), () => ls.off('msg', onRemoteVad), () => ls.off('msg', onTalking), () => { voiceName = () => false; }];
    for (const ch of channels) {
      // a metadata revision updates the line with the same identity; its own durable record makes a replay apply it once
      ch.on('persist_metadata', (s: Segment, revision?: { revision: number; kind: string; speakers?: { from: string; to: string } }) => {
        const identity = s.source_event_id; if (!identity) return;
        logs.transcript.appendDurable({ kind: 'source_metadata', seg_id: identity, source_event_id: identity, revision: revision?.revision ?? 0, metadata_kind: revision?.kind ?? null,
          projection_cursor: s.projection_cursor, source_timing: s.source_timing, words: s.words, lang: s.lang ?? null, speaker: s.speaker ?? null,
          master_range: s.master_range ?? null, raw_range: s.raw_range ?? null, ...(revision?.speakers ? { speakers_merged: revision.speakers } : {}) });
        if (!logs.transcript.lastOk) throw new Error('voice_transcript_append_failed');
      });
      ch.on('metadata', (s: Segment, revision?: { speakers?: { from: string; to: string } }) => {
        const identity = s.source_event_id; if (!identity) return;

        try {
          // the other side's speaker label often comes only now (Scribe sends it with the timestamps): it is linked to a person as a
          // label on the final itself would have been, and the window renames the line
          let speaker: { label: string; who: string } | null = null;
          if (s.channel !== 'mic' && s.speaker && s.source_timing === 'known') {
            const r = linker.resolve({ session: s.session, label: s.speaker, epoch: s.epoch, first_sample: s.first_sample, last_sample: s.last_sample });
            const turn = cardCache.getTurn(identity);
            if (r.linked && turn && turn.label === 'remote') {
              cardCache.updateTurn(identity, { person: r.key });
              const late = ident.onLabel(r.key, identity); if (late) { logs.events.append({ type: 'identity', ...late }); attachOut({ type: 'speaker_named', label: r.key, name: displayName(r.key) }); }
              else readNameByModel(r.key, s.text, identity, true);
            }
            ctx.setVoice(identity, r.key);
            speaker = { label: r.key, who: displayName(r.key) };
          }
          if (s.channel === 'mic') { if (revision?.speakers) room.merged(s.session, revision.speakers.from, revision.speakers.to); else room.told(identity, s); }
          attachOut({ type: 'transcript_metadata', seg_id: identity, words: s.words, lang: langBase(s.lang), speaker: s.speaker ?? null,
            start: s.source_timing === 'pending' ? null : Math.round(sampleToMs(ch, s.first_sample)), ...(speaker ?? {}) });
          if (s.source_timing === 'known') {
            if (untimed.has(identity)) {
              const person = speaker?.label ?? null; if (person) untimed.delete(identity);
              const voice = tagVoice(identity, s.first_sample, s.last_sample, [2500, 6000], person);
              if (voice !== null) attachOut({ type: 'transcript_voice', seg_id: identity, voice });
            }
            voices.onFinal(s.channel, s.first_sample, s.last_sample, s.text, identity);
          }
        } catch (error) { logs.events.append({ type: 'voice_secondary_consumer_fault', consumer: 'metadata', seg_id: identity, reason: String(error) }); }
      });
      ch.on('persist_final', (s: Segment) => {
        if (s.source_event_id) {
          // a final the worker made a correction interval is kept as evidence, never as a used line
          // `who` as every reader of the transcript expects it (recall, the record the notes are written from): the person by name,
          // the other side by the service's speaker label until the window names it
          logs.transcript.appendDurable({ kind: 'final', used: s.admitted !== false, t_ms: Date.now(), who: s.channel === 'mic' ? ownerName() : (s.speaker ?? 'Remote'),
            seg_id: s.source_event_id, channel: s.channel, session_id: s.session, vendor: s.vendor, epoch: s.epoch,
            source_event_id: s.source_event_id, projection_cursor: s.projection_cursor, source_ref: s.source_ref, master_source_ref: s.master_source_ref, master_range: s.master_range, raw_range: s.raw_range, source_timing: s.source_timing ?? 'known',
            first_sample: s.first_sample, last_sample: s.last_sample, text: s.text, words: s.words, source: s.source });
          if (!logs.transcript.lastOk) throw new Error('voice_transcript_append_failed');
        }
      });
      ch.on('final', (s: Segment) => {
        // a worker final the source owner made a correction interval is evidence only: written unused, never acted on
        if (ch instanceof SpeechView && !s.admitted) return;
        if (s.source_event_id && s.admitted) {
          showSpeaking(ch, null);                                                     // the words being said became this line
          // secondary consumers (cards, people, notes, model tasks) run once, after the durable transcript line; their failure is
          // logged and never retried, so a replay cannot repeat a model task
          try { onFinal(ch, s); } catch (error) { logs.events.append({ type: 'voice_secondary_consumer_fault', consumer: 'final', seg_id: s.source_event_id, reason: String(error) }); }
          return;
        }

        // While the talk key is held (and 2.5 s after), the person's words are a command: out of the transcript, the context,
        // the triggers, the spine and the contract. Only their count is logged.
        // A final whose speech began before the key press (by its first sample) is ordinary speech, not a command
        if (s.channel === 'mic' && pttActive() && sampleToMs(ch, s.first_sample) >= pttDownAt - 300) { if (s.source === (ch.router.active === 'primary' ? 'cloud' : ch.router.active === 'standby' ? 'standby' : 'local') || s.source === 'gap') { pttBuf.push(s.text); if (pttDown) armPttGuard(); logs.events.append({ type: 'ptt_final', words: s.text.split(/\s+/).filter(Boolean).length }); wm.advance(s.channel, s.last_sample); } return; }
        // Only the active route's finals drive the pipeline: the other vendor's are counted and logged, not acted on.
        const active = ch.router.active === 'primary' ? 'cloud' : ch.router.active === 'standby' ? 'standby' : 'local';
        const usedRoute = s.source === active || s.source === 'gap';    // logged, so a restart rebuilds the context from the used finals only
        if (s.source === active) showSpeaking(ch, null);                    // the words being said become this final (or nothing, if it was echo)
        const segId = (s.source_event_id ?? `${s.channel}-${s.first_sample}`);
        // ElevenLabs sends each remote turn twice (committed and diarized); the first drives the call, the twin is logged unused
        let twin = false;
        // A final with a provider identity is its own record (the voice worker already admits committed text once by
        // session/segment); the overlap/word-bag matcher applies only to legacy finals with no identity, so it cannot delete a
        // distinct repeated "yes"
        if (usedRoute && s.channel === 'remote' && s.source !== 'gap' && !s.source_event_id && s.vendor_segment_index === undefined) {
          twin = recentRemote.some((o) => isTwin(o, s));
          if (twin) { echoCounters.remote_twins++; if (s.speaker) {
            // the kept line had no speaker label: its twin's label names the turn (people strip, group map, who asked)
            const kept = recentRemote.find((o) => isTwin(o, s)); const t = kept && cardCache.getTurn(`remote-${kept.first_sample}`);
            if (t && t.label === 'remote') { const r = linker.resolve({ session: s.session, label: s.speaker, epoch: s.epoch, first_sample: s.first_sample, last_sample: s.last_sample }); if (r.linked) { cardCache.updateTurn(t.seg_id, { person: r.key }); ctx.setVoice(t.seg_id, r.key);
              const late = ident.onLabel(r.key, t.seg_id); if (late) { logs.events.append({ type: 'identity', ...late }); attachOut({ type: 'speaker_named', label: r.key, name: displayName(r.key) }); } } } } } else { recentRemote.push(s); if (recentRemote.length > 40) recentRemote.shift(); }
        }
        const used = usedRoute && !twin;
        if (used && (s.source === 'cloud' || s.source === 'standby')) setTimeout(() => agreement.compare(s.channel, s.first_sample, s.last_sample, s.text), 1500);   // the local final of the same speech lands within ~1 s
        const logLine = (text: string, isUsed: boolean, extra: Record<string, unknown> = {}) => logs.transcript.append({ kind: 'final', used: isUsed, t_ms: Date.now(), who: s.channel === 'mic' ? ownerName() : (s.speaker ?? 'Remote'), seg_id: segId, rev: 0, channel: s.channel, session_id: s.session, vendor: s.vendor, epoch: s.epoch, first_sample: s.first_sample, last_sample: s.last_sample, text, words: s.words, source: s.source, route: ch.router.active, start_ms: Math.round(sampleToMs(ch, s.first_sample)), ...(s.eot ? { eot: s.eot, eot_conf: s.eot_conf } : {}),
          // how long after the person's/their last word this final arrived, by the audio clock the engine reads
          speech_delay_ms: Math.round(samplesToMs(Math.max(0, ch.feed.position - s.last_sample), ch.feed.sampleRate)), ...extra });
        const wallWords = (): TWord[] => wallWordsOf(ch, s);
        if (s.channel === 'mic' && used) {
          // the mic line is written and acted on only after the echo guard: what is left is the person's, what was theirs is gone
          guardMic(ch, s, wallWords(), logLine, () => {});
          return;
        }
        // a practice: the speakers carry its voice (its exact line is injected) and the mic the person's words with its echo (written once the
        // practice's echo filter has kept the person's part, in onFinal): the raw speech lines stay in the file, marked unused
        logLine(s.text, used, twin ? { twin: true } : {});
        if (!used) return;
        if (s.channel === 'remote') {
          echo.remoteFinal(wallWords(), Date.now()); lastRemoteFinalAt = Date.now();
        }
        wm.advance(s.channel, s.last_sample);
        wm.push(s.last_sample, () => onFinal(ch, s));
      });
      // A partial that already ends with "?" starts the draft at once, without waiting for 300 ms of silence
      if (ch.opt.channel === 'mic') ch.on('partial', (s: Segment) => {
        // the person's words as they say them, from the active route only and never while the talk key is held (a command is not speech)
        const active = ch.router.active === 'primary' ? 'cloud' : ch.router.active === 'standby' ? 'standby' : 'local';
        if (s.source === active && !pttActive()) showSpeaking(ch, s); });
      if (ch.opt.channel === 'remote') ch.on('partial', (s: Segment) => { if (s.text) { echo.remotePartial(s.text, Date.now()); lastPartial = { seg: s, at: Date.now() };
        if (s.source === (ch.router.active === 'primary' ? 'cloud' : ch.router.active === 'standby' ? 'standby' : 'local')) showSpeaking(ch, s);   // their words as they say them
      } });
      { const seen = new Set<string>(); ch.on('vendor_open_failed', (role: string, why: string, retryMs?: number) => { const k = `${role} ${why}`; if (seen.has(k)) return; seen.add(k);
        logs.health.append({ event: 'speech.open_failed', dependency: ch.opt.channel, role, why: why.slice(0, 300), ...(retryMs !== undefined ? { retry_ms: retryMs } : {}) }); });   // each distinct reason once per call
        ch.on('vendor_error', (role: string, why: string) => { const k = `error ${role} ${why}`; if (seen.has(k)) return; seen.add(k);
          logs.health.append({ event: 'speech.vendor_error', dependency: ch.opt.channel, role, why: why.slice(0, 300) }); }); }
      // why a service is not carrying the side, in plain words, with the route (an HTTP 400 must be visible)
      const routeState = () => ch.router.active;
      const speechFault = () => { const r = routeState(); setFault(`speech_${ch.opt.channel}`, r === 'primary' ? 'healthy' : 'degraded', `route_${r}`, speechProblemText(ch.problems())); };
      ch.on('vendor_problem', (role: string, kind: string, why: string, retryMs: number) => {
        logs.health.append({ event: 'speech.problem', dependency: ch.opt.channel, role, vendor: kind, why: why.slice(0, 300), retry_ms: retryMs }); speechFault(); });
      ch.on('route', (r: string) => { logs.health.append({ event: 'speech.failover', dependency: ch.opt.channel, outcome: r }); speechFault(); });
      if (!silentCall) ch.start();   // a text call or text practice: no speech service, no audio read (never the microphone)
    }
    if (!silentCall) feeds.forEach((f) => f.start());
    // Capture owns all normal-call audio. There is no standalone voice player,
    // raw Own loop or DuckedSink in this path.
    voiceWorkerSock = null;
    if (!silentCall) {
      let stopped = false;
      // main's durable consumer of the worker's source stream (voice/source-consumer.ts): an event is acknowledged only after its
      // durable effect, a failure keeps it unacknowledged and the replay brings it again; secondary consumers never move the cursor
      const viewOf = (kind: string) => channels.find((c): c is SpeechView => c instanceof SpeechView && c.opt.channel === kind);
      const viewOfFinal = (key: string) => channels.find((c): c is SpeechView => c instanceof SpeechView && !!c.store.get(sourceEventIdOfFinal(key)));
      const durableEvent = (event: SourceEventPayload, cursor: number, fields: Record<string, unknown>) => {
        logs.transcript.appendDurable({ kind: 'source_event', used: false, t_ms: Date.now(), consumed_event_id: event.source_event_id, event_kind: event.kind, projection_cursor: cursor, ...fields });
        if (!logs.transcript.lastOk) throw new Error('voice_transcript_append_failed');
      };
      // what Mimeet told the other side when Speak as was turned on, and whether they heard it
      const notices = new NoticeLines((row) => {
        logs.transcript.append(row);
        attachOut({ type: 'transcript', seg_id: row.seg_id, who: row.who, label: '', channel: row.channel, text: row.text, t: row.t_ms, start: row.start_ms });
      });
      // main restarted mid-call: the lines already written come back into the views, so later revisions update them in place
      if (existing) {
        let saved = '';
        try { saved = fs.readFileSync(path.join(dir, 'live', 'transcript.jsonl'), 'utf8'); } catch { /* no transcript yet */ }
        for (const line of saved.split('\n')) {
          if (!line) continue;
          let x: Segment & { kind?: string; event_kind?: string; unsaid?: Parameters<VoiceMarks['unsaid']>[0] };
          try { x = JSON.parse(line); } catch { continue; }
          if (x.kind === 'notice') notices.restore(x as unknown as NoticeRow);
          if (x.kind === 'final' && typeof x.source_event_id === 'string' && x.source_ref) viewOf(x.channel)?.restoreLine({ ...x, words: x.words ?? [] });
          // its marks too: those already played again are taken away by what the voice worker tells after its hello
          if (x.kind === 'source_event' && x.event_kind === 'unsaid' && x.unsaid) voiceMarks.unsaid(x.unsaid);
        }
      }
      const consumer = new VoiceSourceConsumer({ socketPath: callPaths.workerSocket(MC, id), callId: id, captureInstance: () => captureInstanceId,
        liveDir: path.join(dir, 'live'), maxLineBytes: DEFAULT_TUNABLES.ipc.max_line_bytes, reconnectMs: DEFAULT_TUNABLES.capture.worker_reply_timeout_ms / 4,
        onSocket: (sock) => { voiceWorkerSock = sock; },
        context: () => ({ glossary: terms.names.map((term) => ({ term })), context: { participants: speechContext.names, meeting_terms: terms.heard, goal: speechContext.goal } }),
        keys: async (vendors) => keySnapshot.select(vendors),
        log: (e) => logs.events.append(e),
        consume: (event, cursor) => {
          switch (event.kind) {
            case 'final': viewOf(event.final.source_ref.source_kind)?.receive(event, cursor); return;
            case 'metadata': viewOfFinal(event.revision.final)?.receive(event, cursor); return;
            case 'correction_interval':
              viewOf(event.source_kind)?.receive(event, cursor);
              durableEvent(event, cursor, { channel: event.source_kind, interval: event.interval, reason: event.reason, final_ids: event.final_ids ?? [] });
              try { attachOut({ type: 'transcript_correction', channel: event.source_kind, reason: event.reason, cursor }); }
              catch (error) { logs.events.append({ type: 'voice_secondary_consumer_fault', consumer: 'attach', reason: String(error) }); }
              return;
            case 'gap':
              viewOf(event.source_kind)?.receive(event, cursor);
              durableEvent(event, cursor, { channel: event.source_kind, interval: event.interval, reason: event.reason });
              // the health line under the notes counts these
              { const feed = feeds.find((f) => f.channel === event.source_kind);
                if (feed) logs.health.append({ event: 'gap', dependency: event.source_kind, seconds: samplesToMs(event.interval.end_exclusive - event.interval.first, feed.sampleRate) / 1000 }); }
              setFault(`voice_${event.source_kind}`, 'degraded', event.reason, event.reason);
              return;
            case 'handoff':
              viewOf(event.source_kind)?.receive(event, cursor);
              durableEvent(event, cursor, { channel: event.source_kind, from_owner: event.from_owner, to_owner: event.to_owner, boundary_sample: event.boundary_sample });
              return;
            case 'conflict': durableEvent(event, cursor, { final: event.conflict.final, revision: event.conflict.revision, audible: event.conflict.audible }); return;
            case 'unsaid':
              durableEvent(event, cursor, { lane: event.lane, admission_id: event.admission_id, final_ids: event.final_ids, reason: event.reason,
                unsaid: { lane: event.lane, admission_id: event.admission_id, final_ids: event.final_ids, reason: event.reason, state: event.state } });
              // the window marks the line and offers to play it again (capture forwards the replay to the worker by this admission)
              try { attachOut({ type: 'voice_mark', ...voiceMarks.unsaid(event) }); }
              catch (error) { logs.events.append({ type: 'voice_secondary_consumer_fault', consumer: 'attach', reason: String(error) }); }
              return;
            case 'usage': {
              const outcome = ledger.recordUsage(id, event.usage);
              if (outcome === 'identity_conflict' || outcome === 'duplicate_charge') {
                logs.events.append({ type: 'voice_usage_conflict', usage_id: event.usage.usage_id, outcome });
                setFault('voice_usage', 'degraded', outcome, outcome);
              }
              durableEvent(event, cursor, { usage: event.usage });
              return;
            }
          }
        },
        // every voice event is kept with its ids and host times (the acceptance collector reads the timing chain from here); a
        // partial carries transcript text, so only its kind is kept
        voiceEvent: (lane, event) => {
          const { type, ...fields } = event;
          // the words being said, from the worker's recognizer, as the window shows them before the line's final; never while the
          // talk key is held (a command is not speech)
          if (event.type === 'source_health') {
            const view = channels.find((c): c is SpeechView => c instanceof SpeechView && c.opt.channel === event.source_kind);
            if (view && event.reason !== 'session_failed') view.chose(String(event.provider), event.chosen === true);
            if (view && event.reason === 'session_ready') view.recovered(String(event.provider));
            if (view && event.reason === 'session_failed') view.problem(String(event.provider), String(event.detail ?? 'recognizer_down'));
          }
          if (event.type === 'partial') {
            const view = channels.find((c) => c.opt.channel === event.source_kind);
            if (view && !(event.source_kind === 'mic' && pttActive())) {
              showSpeaking(view, { vendor: 'worker', channel: event.source_kind, epoch: 0, session: '', first_sample: 0, last_sample: 0, text: event.text, words: [], final: false }, false);
            }
          }
          if (event.type === 'translation_done' && (event.doubt === 'numbers' || event.doubt === 'names')) {
            const doubt = voiceMarks.doubt({ lane, final_ids: event.final_ids as string[], doubt: event.doubt });
            if (doubt) attachOut({ type: 'voice_mark', ...doubt });
          }
          if (event.type === 'notice') notices.tell(event);
          if (event.type === 'replayed') for (const mark of voiceMarks.replayed({ lane, admission_id: String(event.admission_id) })) attachOut({ type: 'voice_mark', ...mark });
          if ('again' in event) return;
          logs.events.append({ type: `vw_${type}`, lane, ...(type === 'partial' ? { source_kind: event.source_kind } : fields) });
        } });
      if (!(stopped || call && call.id !== id)) consumer.start();
      // This callback detaches the consumer only. It must never close capture's worker.
      const detach = () => { stopped = true; consumer.stop(); voiceWorkerSock = null; };
      sourceDetach = detach;
    }
    // the window's speaker rows: each side's loudness, every 100 ms chunk, to the main window only (speech/levels.ts)
    const meter = new LevelMeter(); feeds.forEach((f) => f.on('chunk', (c) => meter.add(c)));
    let voicesSig = '', voicesAt = 0;
    const levelsTimer = setInterval(() => {
      const toWindow = (m: object) => { for (const p of srv.peers) if (p.helloed && p.role === 'attach' && p.hello?.client === 'window') p.send('attach', { attach: { ...m, epoch: engineEpoch } }); };
      const remotePos = feeds.find((f) => f.channel === 'remote')!.position;
      voices.tick(remotePos);
      const b = meter.take(); if (b) toWindow({ type: 'levels', ...b });
      // who is who on the other side: sent when it changed, and once a second so a window opened mid-call catches up
      const v = voices.view(remotePos); const sig = JSON.stringify(v);
      if (v.persons.length && (sig !== voicesSig || Date.now() - voicesAt >= 1000)) { voicesSig = sig; voicesAt = Date.now(); toWindow({ type: 'speakers', ...v }); }
    }, Number(process.env.MC_LEVELS_TICK_MS ?? 100));
    const writeObserved = () => {
      const target = path.join(dir, 'live', 'people_observed.json'), temp = `${target}.tmp`, fd = fs.openSync(temp, 'w', 0o600); fs.writeSync(fd, '['); let first = true;
      for (let offset = 0; ; ) {
        const page = cardCache.turnLabelPage(['owner'], 64, offset);
        for (const l of page.labels) {
          const name = ident.labelToName.get(l)?.name ?? null;
          const row = { ref: name ?? ident.chip(l)?.replace(/\?$/, '') ?? l, label: l, person_name: name, style: null };
          fs.writeSync(fd, `${first ? '' : ','}${JSON.stringify(row)}`); first = false;
        }
        if (page.nextOffset === null) break;
        offset = page.nextOffset;
      }
      fs.writeSync(fd, ']'); fs.fsyncSync(fd); fs.closeSync(fd); fs.renameSync(temp, target);
    };
    if (fault.call_start?.state === 'down') setFault('call_start', 'ok', 'started');
    // the window's cost line: speech time drained into the
    // ledger and the call's spend by model sent every 5 s when it changed; at the end the last seconds are drained and spend.json kept
    const drainSpeech = () => { for (const c of channels) for (const d of c.drainConnected()) ledger.recordSpeech(id, d.vendor, c.opt.channel, d.seconds, Date.now(), { keyterms: !!c.opt.keyterms?.length }); };
    let spendSig = '';
    const sendSpend = () => {
      const b = ledger.breakdown(id); const sig = JSON.stringify([b.total_usd.toFixed(6), b.lost, b.unpriced, b.speech.map((x) => Math.round(x.seconds)), b.voice]);
      if (sig === spendSig) return; spendSig = sig; lastSpend = b; attachOut({ type: 'spend', ...b });
    };
    /** The other side's voices as voices.json keeps them. Saved while the call goes on, so an engine that stops in the middle does not
     *  take the names with it; each line's own name is written at the end. */
    const voicesNow = () => { const nm = voiceNames(); return voices.kept().map((v) => ({ ...v, name: nm(v.voice) })); };
    let voicesSaved = '', printsHeld = 0;
    const saveVoices = () => {
      const roomPrints = room.vectors(), prints = voices.counters.prints + roomPrints.reduce((n, v) => n + v.n, 0);
      if (prints !== printsHeld) { printsHeld = prints; void ls.cmd('keep_voices', { call_id: id, voices: [...voices.prints(), ...roomPrints].slice(0, KEPT_VOICES) }).catch(() => { printsHeld = 0; }); }
      const persons = JSON.stringify(voicesNow()); if (persons === voicesSaved || persons === '[]') return;
      const target = path.join(dir, 'voices.json');
      fs.writeFileSync(`${target}.tmp`, `{"lines":{},"persons":${persons}}`, { mode: 0o600 }); fs.renameSync(`${target}.tmp`, target); voicesSaved = persons;
    };
    const spendTimer = setInterval(() => { try { drainSpeech(); sendSpend(); saveVoices(); } catch (e) { console.error(JSON.stringify({ event: 'spend_tick_failed', error: String(e).slice(0, 200) })); } }, Number(process.env.MC_SPEND_TICK_MS ?? 5000));
    sendSpend();
    /** Ask with no model key: what this call, its files and earlier meetings hold for the question, shown as found. */
    const findPieces = async (q: string, note = offText('ask', present).replace(/ Until then:.*$/, '')): Promise<string> => {
      const inCall = matchLines(q, ctx.named(), 3).map((l) => ({ where: `This call, ${l.who || 'someone'}`, text: l.text }));
      const files = mat ? (await mat.search(q, 3)).map((x) => ({ where: path.basename(x.doc), text: x.text })) : [];
      const earlier = ((await earlierFor(q, dir, knownNames()).catch(() => null))?.passages ?? []).slice(0, 3).map((p) => ({ where: [p.meeting, p.date, p.who].filter(Boolean).join(', '), text: p.text }));
      return foundText(note, [...inCall, ...files, ...earlier]);
    };
    call = { id, app, dir, silent: silentCall, cardCache, logs, channels, feeds, ask, board, store, findPieces, writeObserved, peoplePage, ctx, relinkPick: (c, ch) => { linker.pick(c, ch); }, drainSpeech, endExtra: () => { sourceDetach?.(); sourceDetach = null; if (voiceWorkerSock) { voiceWorkerSock.destroy(); voiceWorkerSock = null; } addMaterialsRef = null; ask.stop(); linker.end(); room.end(); ls.off('msg', onEmbed);
    warnDevices();   // a device report that came before the call
      const writeSpendSnapshot = () => { try { drainSpeech(); fs.writeFileSync(path.join(dir, 'spend.json'), JSON.stringify(ledger.breakdown(id), null, 1)); } catch { /* the folder went away */ } };
      writeSpendSnapshot();
      // who said each remote line, by the names the rows had at the end (the notes and the past transcript read it)
      try {
        const nm = voiceNames(), given = voices.names(), learned = learnedNames(dir), target = path.join(dir, 'voices.json'), temp = `${target}.tmp`, fd = fs.openSync(temp, 'w', 0o600);
        fs.writeSync(fd, '{"lines":{'); let first = true;
        const writeName = (seg: string, name: string) => { fs.writeSync(fd, `${first ? '' : ','}${JSON.stringify(seg)}:${JSON.stringify(name)}`); first = false; };
        for (let offset = 0; ; ) {
          const page = cardCache.listValues('voice:', 512, offset);
          for (const [key, raw] of page.entries) {
            const seg = key.slice('voice:'.length);
            // the row's own name, else the name the call learned for the service's label, else the row's number
            const name = given[String(voices.resolve(Number(raw)))] ?? learned.get(seg) ?? nm(Number(raw)); if (name === null) continue;
            learned.delete(seg); writeName(seg, name);
          }
          if (page.nextOffset === null) break;
          offset = page.nextOffset;
        }
        for (const [seg, name] of learned) writeName(seg, name);   // lines no voice print covered
        fs.writeSync(fd, `},"persons":${JSON.stringify(voicesNow())}}`); fs.fsyncSync(fd); fs.closeSync(fd); fs.renameSync(temp, target);
      } catch { /* a degraded cache is surfaced as card_storage */ }
      }, timers: [spendTimer, levelsTimer, hearingTimer, peopleTimer, wmTimer, countersTimer, setInterval(() => void ctx.tick(), process.env.COPILOT_TEST && process.env.MC_SUMMARY_WINDOW_MS ? 1000 : 15_000)], unsub };
    attachOut({ type: 'call', call: { call_id: id, app, dir } });
    showFiles();
    logs.events.append({ type: 'call_start', app, dir });
    // the call is open from now on: if the engine dies (a crash, SIGKILL) and the call ends before it is back, the next start finds
    // it here and writes its notes (finishOrphan). A marker left only by a clean stop would lose a crashed call's notes

    try { fs.writeFileSync(openCallFile, JSON.stringify({ call_id: id, dir })); } catch (e) { console.error(JSON.stringify({ event: 'open_call_marker_failed', error: String(e) })); }
    attachOut({ type: 'snapshot', ...snapshot() });
  }
  // An engine stop (SIGTERM: an update, a restart) is not the end of the call (notes were written mid-call): it only closes
  // the logs and leaves a marker; the call resumes in the same folder, and its notes come at the real end (or, if it ended while the
  // engine was down, on the next start: finishOrphan).
  const openCallFile = path.join(MC, 'run/engine-open-call.json');
  /** The call that ended last and the timer that lets its voices go. The call continuing stops it: left running, it would take the
   *  voices away while the app is gone a second time. */
  let voicesGo: { callId: string; timer: NodeJS.Timeout } | null = null;
  function endCall(reason: string, final = true): void {
    if (!call) return;
    if (!final) {
      call.logs.events.append({ type: 'engine_stop', reason });
      try { fs.writeFileSync(openCallFile, JSON.stringify({ call_id: call.id, dir: call.dir })); } catch { /* the next start then finds no marker */ }
      if (voiceWorkerSock) { voiceWorkerSock.destroy(); voiceWorkerSock = null; }
      call.timers.forEach((t) => clearInterval(t)); call.channels.forEach((c) => c.stop()); call.feeds.forEach((f) => f.stopFeed()); call.endExtra();
      call.drainSpeech();
      call.cardCache.close('interrupted'); if (liveCardCache === call.cardCache) liveCardCache = null;
      Object.values(call.logs).forEach((l) => l.close()); call = null; return;
    }
    try { fs.rmSync(openCallFile, { force: true }); } catch { /* none */ }
    call.logs.events.append({ type: 'call_end', reason });
    setTimeout(() => indexer.wake(), 0);   // the call just ended goes into the index once the call is closed
    // the meetings list shows each call's length: call.json keeps when it ended and why
    try { const cf = path.join(call.dir, 'call.json'); const cj = JSON.parse(fs.readFileSync(cf, 'utf8')); cj.ended_at = new Date().toISOString(); cj.end_reason = reason;
      cj.duration_s = Math.round((Date.parse(cj.ended_at) - Date.parse(cj.started_at)) / 1000); fs.writeFileSync(cf + '.tmp', JSON.stringify(cj)); fs.renameSync(cf + '.tmp', cf); } catch (e) { console.error(JSON.stringify({ event: 'call_json_end_failed', error: String(e) })); }
    lastSpend = null; lastNamesHeard = []; lastPeople = []; lastPeopleTotal = 0; lastPeopleNextOffset = null;   // window state is per call
    voiceMarks.clear();
    // what was observed per speaker (style, name) goes to the after-call job as proposals
    try { call.writeObserved(); } catch (e) { console.error(JSON.stringify({ event: 'people_observed_failed', error: String(e) })); }
    after.enqueue(call.id, call.dir, reason === 'app_released' ? REJOIN_NOTES_DELAY_MS : 0);
    call.timers.forEach((t) => clearInterval(t)); call.unsub.forEach((f) => f()); call.channels.forEach((c) => c.stop()); call.feeds.forEach((f) => f.stopFeed()); call.endExtra();
    // the prints go with the call; an app that comes back within the minute goes on with the same call and the same voices
    const ended = call.id;
    voicesGo = { callId: ended, timer: setTimeout(() => void ls.cmd('keep_voices', { call_id: ended, voices: [] }).catch(() => {}), reason === 'app_released' ? REJOIN_NOTES_DELAY_MS : 0) };
    call.cardCache.close('closed'); if (liveCardCache === call.cardCache) liveCardCache = null;
    Object.values(call.logs).forEach((l) => l.close());
    call = null; lastPeople = [];
    attachOut({ type: 'call', call: null });
  }
  const snapshot = () => {
    const page = call?.cardCache.visiblePage(Date.now(), 60_000, 256);
    const currentId = current ? String((current as { hint_id?: string }).hint_id ?? '') : '';
    return { epoch: engineEpoch, seq: attachSeq, call: call ? { call_id: call.id, app: call.app, dir: call.dir } : null, capabilities: capsView(), voice_marks: call ? voiceMarks.all() : [],
    card: currentId ? call?.cardCache.get(currentId) ?? current : current, cards: page?.cards ?? [], cards_total: page?.total ?? 0, cards_next_offset: page?.nextOffset ?? null,
    deeper: null, spend: call ? lastSpend : null, people: call ? lastPeople : [], people_total: call ? lastPeopleTotal : 0, people_next_offset: call ? lastPeopleNextOffset : null, group: call ? lastGroup : null, names_heard: call ? lastNamesHeard : [], owner_speaking: !!call && ownerOn, live: call ? liveExtra : Object.fromEntries(Object.entries(liveExtra).filter(([k]) => !CALL_LIVE.includes(k))), fault_matrix: fault, last_success: {}, versions: { engine: process.env.COPILOT_BUILD_SHA ?? 'dev', node: process.version } };
  };

  // A call becomes a meeting only once it is recorded (otherwise a meeting and its live window would come up before the person
  // presses Record, and every unrecorded call would leave an empty meeting behind). Until then capture's
  // "Record this call?" is all there is. A call that already has a folder (an engine restart, recording paused) goes on as before.
  let pendingCall: Msg | null = null;
  /** The meeting folder of a call, whether it still runs or not. */
  function folderOf(id: string): string | null {
    const name = fs.existsSync(meetings) ? fs.readdirSync(meetings).find((d) => { try { return JSON.parse(fs.readFileSync(path.join(meetings, d, 'call.json'), 'utf8')).call_id === id; } catch { return false; } }) : undefined;
    return name === undefined ? null : path.join(meetings, name);
  }
  /** Who is who in a room, said after the call: the transcript, Ask and the notes already written follow. */
  function pickInFinishedCall(callId: string, pick: RoomPick): boolean {
    const dir = folderOf(callId), state = dir ? readRoom(dir) : null;
    if (!dir || !state || !applyPick(state, pick, isOwnerName)) return false;
    writeRoom(dir, state);
    nameNotes(dir, state, ownerName());
    attachOut({ type: 'room_saved', call_id: callId });
    return true;
  }
  const hasFolder = (id: string) => folderOf(id) !== null;
  const startWhenRecorded = (m: Msg) => {
    if (!captureOn && !hasFolder(String(m.call_id))) { pendingCall = m; return; }
    pendingCall = null; startCall(m).catch(callStartFailed);
  };
  cap.on('msg', (m: Msg) => {
    if (m.replayed) return;                                   // replays only fill gaps; the live call comes from capture's status
    if (m.type === 'call_started') {
      // A capture restart re-announces the live call; a different call while one runs ends the old one first
      if (call && call.id === String(m.call_id)) return;
      if (call) endCall('superseded');
      startWhenRecorded(m);
    }
    else if (m.type === 'fault') setFault(String(m.dep), String(m.state), String(m.reason));                  // Capture failures reach the window and the bar
    // a device the person may not have chosen (macOS switches by itself): the iPhone's microphone, or the call's sound on an AirPlay
    // speaker. Said once per device in the window, with where to change it
    if (m.type === 'device') { lastDevice[String(m.channel)] = m; warnDevices(); }
    else if (m.type === 'headset') { if (m.present === false) setFault('headset', 'degraded', 'no headphones: their voice can reach your mic and count as yours'); else if (fault.headset) setFault('headset', 'ok', 'headphones'); }
    // a recording by hand took over the call app that started with it: the meeting is named after it, and it ends with it
    else if (m.type === 'call_app' && call && call.id === String(m.call_id)) { roomRef?.otherSide(null); const app = String(m.app_bundle_id); call.logs.events.append({ type: 'call_app', app });
      try { const cf = path.join(call.dir, 'call.json'); const cj = JSON.parse(fs.readFileSync(cf, 'utf8')); cj.app = app; fs.writeFileSync(cf + '.tmp', JSON.stringify(cj)); fs.renameSync(cf + '.tmp', cf); } catch (err) { console.error(JSON.stringify({ event: 'call_json_app_failed', error: String(err) })); } }
    else if (m.type === 'tap_exclude') { call?.logs.events.append({ type: 'tap_exclude', excluded: m.excluded ?? null, players: m.players ?? null }); }
    else if (m.type === 'call_ended') { if (pendingCall && String(pendingCall.call_id) === String(m.call_id)) pendingCall = null; if (call?.silent) return; endCall(String(m.reason)); }   // capture never owns a text call or text practice
    else if (m.type === 'capture_state') { const on = Boolean(m.enabled); if (on && !captureOn) listenFrom = Date.now(); captureOn = on;
      if (on && pendingCall && !call) startWhenRecorded(pendingCall); }   // Record pressed: the call becomes a meeting now
    else if (m.type === 'counters') captureCounters = m;
  });
  // On (re)connect: ask capture what is live; an engine restarted mid-call resumes that call in the same folder.
  // A failure here is logged and retried (no hidden fallback); a new hello (capture restarted) starts a fresh attempt.
  /** The call the engine stopped in, when capture no longer has it live: it ended while the engine was down. */
  function finishOrphan(liveId: string | null): void {
    let m: { call_id?: string; dir?: string } = {};
    try { m = JSON.parse(fs.readFileSync(openCallFile, 'utf8')); } catch { return; }
    if (!m.call_id || !m.dir || m.call_id === liveId || m.call_id === call?.id) return;      // still live (capture's, or a silent call of the engine's own)
    try { fs.rmSync(openCallFile, { force: true }); } catch { /* ignore */ }
    try { const cf = path.join(m.dir, 'call.json'); const cj = JSON.parse(fs.readFileSync(cf, 'utf8'));
      if (!cj.ended_at) { cj.ended_at = new Date().toISOString(); cj.end_reason = 'ended_while_engine_down'; cj.duration_s = Math.round((Date.parse(cj.ended_at) - Date.parse(cj.started_at)) / 1000); fs.writeFileSync(cf + '.tmp', JSON.stringify(cj)); fs.renameSync(cf + '.tmp', cf); }
    } catch (e) { console.error(JSON.stringify({ event: 'orphan_call_json_failed', error: String(e) })); }
    void ls.cmd('keep_voices', { call_id: m.call_id, voices: [] }).catch(() => {});
    try {
      const file = path.join(m.dir, 'voices.json'), names = namesByVoice(m.dir);
      let persons: unknown = []; try { persons = JSON.parse(fs.readFileSync(file, 'utf8')).persons; } catch { /* no voice was saved: the names learned from the lines are enough */ }
      if (names.size) { fs.writeFileSync(`${file}.tmp`, JSON.stringify({ lines: Object.fromEntries(names), persons }), { mode: 0o600 }); fs.renameSync(`${file}.tmp`, file); }
    } catch (e) { console.error(JSON.stringify({ event: 'orphan_names_failed', error: String(e) })); }
    after.enqueue(m.call_id, m.dir);
    console.error(JSON.stringify({ event: 'orphan_call_finished', call_id: m.call_id }));
  }
  let resumeGen = 0;
  cap.on('hello', () => {
    const gen = ++resumeGen;
    const attempt = async (n: number): Promise<void> => {
      if (gen !== resumeGen) return;
      try {
        const st = await cap.cmd('status');
        // capture turns recording off at start without a capture_state event (autostart off): its status is the truth
        if (typeof st.enabled === 'boolean') { if (st.enabled && !captureOn) listenFrom = Date.now(); captureOn = st.enabled; }
        const c = st.call as { call_id: string; app_bundle_id: string } | null;
        finishOrphan(c?.call_id ?? null);
        // capture came back without the call this engine still holds: when capture will not continue it (another boot, or its saved
        // call is gone), the call is over and its meeting is ended (left open, it stayed "live" with nothing to end it). When capture
        // still may continue it (it restarted mid-call and waits for the app), the meeting stays open and is checked again after
        // capture's 2-minute window.
        const resumable = typeof st.resumable_call === 'string' ? st.resumable_call : null;
        if (call && !call.silent && call.id !== c?.call_id) {
          if (resumable !== call.id) endCall('recorder_restarted');
          else { const held = call.id; setTimeout(() => { void cap.cmd('status').then((s2) => { const c2 = s2.call as { call_id?: string } | null;
            if (call?.id === held && c2?.call_id !== held && s2.resumable_call !== held) endCall('recorder_restarted'); }).catch(() => {}); }, RESUME_RECHECK_MS).unref(); }
        }
        // a call that began before this engine was there and is not recorded yet: known from here on, so that Record makes its meeting
        const going = c ?? (st.unrecorded_call as typeof c | undefined) ?? null;
        if (going && !call) startWhenRecorded({ call_id: going.call_id, app_bundle_id: going.app_bundle_id } as unknown as Msg);
        if (fault.resume) setFault('resume', 'ok', 'resumed');
      } catch (e) {
        console.error(JSON.stringify({ event: 'resume_failed', attempt: n, error: String((e as Error)?.stack ?? e).slice(0, 600) }));
        setFault('resume', 'degraded', 'resume_retrying');
        setTimeout(() => void attempt(n + 1), Math.min(5000, 250 * 2 ** n));
      }
    };
    void attempt(0);
  });
  srv.helloFields = () => ({ epoch: cap.peerHello?.epoch ?? 0 });
  srv.on('peer', (p: Peer) => {
    if (p.role !== 'attach') return;
    const since = Number(p.hello.since ?? 0), ep = String(p.hello.epoch ?? '');
    p.send('attach', { attach: { type: 'hello', epoch: engineEpoch, call_id: call?.id ?? null, head_seq: attachSeq } });   // not a stream message: no seq
    if (ep === engineEpoch && since > 0 && (attachLog[0]?.seq as number ?? Infinity) <= since + 1) { for (const m of attachLog) if ((m.seq as number) > since) p.send('attach', { attach: m }); }
    else p.send('attach', { attach: { type: 'snapshot', ...snapshot(), seq: attachSeq, epoch: engineEpoch } });
  });
  // ---- catch me up, ask, push-to-talk (the functions use the live call's context and tools) ----
  async function catchUp(): Promise<void> {
    if (!call) return;
    const lines = call.ctx.since(Date.now() - 180_000);
    if (!can('catch_up')) { attachOut({ type: 'catch_up', bullets: [offText('catch_up', present)] }); return; }
    if (!lines.length) { attachOut({ type: 'catch_up', bullets: ['Nothing was said in the last 3 minutes.'] }); return; }
    const sm = await call.ctx.summarise(lines);
    attachOut({ type: 'catch_up', bullets: sm ? [sm.summary, ...sm.open_questions.map((q) => `Open: ${q}`), ...sm.commitments.map((c) => `Promise: ${c}`)] : ['The summary did not come. Try again in a moment.'] });
  }
  /** A typed or spoken question to the copilot: an answer card through the deep answer and its tools. */
  function ask(text: string): void {
    if (!call) return;
    const c = call;
    const aid = `ask-${Date.now()}-${++askSeq}`;
    c.board.show(aid, 'answer', '');
    attachOut({ type: 'card_show', hint_id: aid, class: 'answer', tier: 'ask', question: text, asked_by: { person_id: null, label: 'owner', name: 'You' }, lead: '',
    });
    // no key, no request: the card says which key a written answer needs (keys/capabilities.ts) and shows what was found on this Mac
    if (!can('ask')) {
      void c.findPieces(text).catch(() => offText('ask', present)).then((value) => { if (call === c && c.cardCache.claimEssentialOnce(aid, 'ask_answer_claimed')) attachOut({ type: 'card_update', hint_id: aid, field: 'answer', value }); });
      return;
    }
// the answer from the reader the keys allow (tiers/ask.ts); when every reader fails, the Mac's pieces stay with the reason
    void c.ask.explain(aid, text, () => c.cardCache.claimEssentialOnce(aid, 'ask_answer_claimed')).then((r) => { if (!r.ok && call === c && c.cardCache.claimEssentialOnce(aid, 'ask_answer_claimed')) void c.findPieces(text, `No written answer: ${r.why}. Try again in a moment.`).then((value) => { if (call === c) attachOut({ type: 'card_update', hint_id: aid, field: 'answer', value }); }); });
  }
  // The talk key: capture acknowledges each press and release and the attach child forwards them here, so the key works
  // while this engine restarts. While it is down, and 2.5 s after it is released, the person's mic finals are a command, kept out of
  // the transcript, the context, the triggers, the spine and the contract; the released interval is read by the local command
  // recognizer. A press or release of another call, or of an older press, changes nothing.
  function talkKeyAcknowledged(m: Msg): void {
    const callId = typeof m.call_id === 'string' ? m.call_id : null;
    if (!callId || call?.id !== callId) return;
    const value = (m.value && typeof m.value === 'object' ? m.value : {}) as Record<string, unknown>;
    const generation = value.command_generation;
    if (typeof generation !== 'number' || !Number.isSafeInteger(generation)) return;
    if (m.state === 'down') {
      if (generation <= pttGeneration && pttCallId === callId) return;
      // A second press before the first command was handled sends the first one now instead of dropping it
      if (pttTimer && pttBuf.length) { clearTimeout(pttTimer); const prev = pttBuf.join(' ').trim(); pttBuf.length = 0; if (prev) voiceCommand(prev); }
      pttGeneration = generation; pttCallId = callId;
      clearTimeout(pttTimer); pttDown = true; pttDownAt = Date.now();
      armPttGuard();
      attachOut({ type: 'ptt', state: 'down' });
      return;
    }
    if (m.state !== 'up' || generation !== pttGeneration || pttCallId !== callId) return;
    endTalkKey();
    // the interval is capture's, in host time: the command recognizer maps it onto its own unmasked microphone ring
    const epoch = value.capture_epoch, startNs = value.start_host_ns, endNs = value.end_host_ns;
    const span = typeof epoch === 'number' && Number.isSafeInteger(epoch) && typeof startNs === 'string' && typeof endNs === 'string'
      && /^\d+$/.test(startNs) && /^\d+$/.test(endNs) && BigInt(endNs) > BigInt(startNs);
    if (!span || !ls.connected) { attachOut({ type: 'ptt', state: 'heard', text: '', why: 'local_command_recognizer_unavailable' }); return; }
    pttCaptureEpoch = epoch as number;
    void ls.cmd('transcribe_span', { channel: 'mic', first_host_ns: startNs, end_host_ns: endNs, view: 'raw_command' }, 2000,
      (id) => pttRequests.set(id, { callId, captureEpoch: epoch as number, generation }))
      .then((ack) => { if (ack.ok === false) pttRequests.delete(String(ack.id)); })
      .catch((error) => attachOut({ type: 'ptt', state: 'heard', text: '', why: String(error) }));
  }
  /** The key is up (acknowledged by capture, or the local guard let go): the person's words are ordinary speech again. */
  function endTalkKey(): void {
    clearTimeout(pttGuard); pttDown = false; pttUntil = 0;
    clearTimeout(pttTimer); pttBuf.length = 0;
    attachOut({ type: 'ptt', state: 'up' });
  }
  function voiceCommand(text: string, expectedCall = call?.id): void {
    if (!expectedCall || call?.id !== expectedCall) return;
    // A command is the whole short utterance ("go deeper", "next option", "recording off"); a question or a longer
    // sentence that only contains such a word ("what is the next step?", "is the recording on or off?") is an Ask
    const t = text.toLowerCase().replace(/[.!?,;:]+/g, ' ').replace(/\b(please|mimeet)\b/g, ' ').replace(/\s+/g, ' ').trim();
    const rec = (on: boolean) => { void cap.cmd('set_capture', { enabled: on, by: 'voice', expected_call_id: expectedCall }).catch(() => {}); return true; };
    // the commands are the app's own words, like its buttons; anything else said is an Ask, read by the model in any language
    const C: [RegExp, string][] = [[/^(catch me up|what did i miss)$/, 'catch_up'], [/^(recording off|stop recording)$/, 'rec_off'],
      [/^(recording on|start recording)$/, 'rec_on'], [/^(mark|mark this|mark it|mark this moment)$/, 'mark'], [/^status$/, 'status']];
    const cmd = /\?\s*$/.test(text) ? null : C.find(([r]) => r.test(t))?.[1] ?? null;
    call?.logs.events.append({ type: 'voice_command', command: cmd ?? 'ask', words: text.split(/\s+/).length });
    attachOut({ type: 'ptt', state: 'heard', text, command: cmd ?? 'ask' });
    if (cmd === 'rec_off') rec(false); else if (cmd === 'rec_on') rec(true);
    else if (cmd) { if (!act(cmd, null, { via: 'voice' })) attachOut({ type: 'ptt', state: 'heard', text, command: 'nothing_to_act_on' }); }
    else ask(text);
  }
  // Page commands and bar hotkeys share one handler: both act on a named card, or on the current one.
  let roomRef: RoomVoices | null = null;   // the voices at the microphone of the call that runs
  let voiceName: (p: number, name: string) => boolean = () => false;   // bound per call (the person names a voice in the window)
  const act = (cmd: string, hintId: string | null, extra: Record<string, unknown> = {}): boolean => {
    call?.logs.events.append({ type: 'user_action', cmd, hint_id: hintId, ...extra });
    const id = hintId ?? (current ? String((current as { hint_id?: string }).hint_id ?? '') : '') ?? '';
    switch (cmd) {
      case 'pin': case 'unpin': if (call && id) call.board.pin(id, cmd === 'pin'); return true;
      case 'dismiss': if (id) { call?.ask.cancel(id); attachOut({ type: 'card_state', hint_id: id, state: 'dismissed' }); } return true;
      case 'cards_page': {
        if (!call) return false;
        const requestToken = extra.request_token;
        if (typeof requestToken !== 'number' || !Number.isSafeInteger(requestToken) || requestToken <= 0) return false;
        const requested = Number(extra.limit ?? 256), limit = Number.isInteger(requested) ? Math.max(1, Math.min(256, requested)) : 256;
        const offsetValue = Number(extra.offset ?? 0), offset = Number.isInteger(offsetValue) ? Math.max(0, offsetValue) : 0;
        if (String(extra.call_id ?? '') !== call.id || String(extra.epoch ?? '') !== engineEpoch) return false;
        const page = call.cardCache.visiblePage(Date.now(), 60_000, limit, offset);
        attachOut({ type: 'cards_page', call_id: call.id, cards: page.cards, total: page.total, offset: page.offset, next_offset: page.nextOffset, request_token: requestToken });
        reportCardStorage(); return true;
      }
      case 'card_lookup': {
        const requestToken = extra.request_token;
        if (typeof requestToken !== 'number' || !Number.isSafeInteger(requestToken) || requestToken <= 0 || !call || !id || String(extra.call_id ?? '') !== call.id || String(extra.epoch ?? '') !== engineEpoch) return false;
        attachOut({ type: 'card_lookup', call_id: call.id, hint_id: id, card: call.cardCache.get(id), request_token: requestToken });
        reportCardStorage(); return true;
      }
      case 'people_page': {
        const requestToken = extra.request_token;
        if (typeof requestToken !== 'number' || !Number.isSafeInteger(requestToken) || requestToken <= 0 || !call || String(extra.call_id ?? '') !== call.id || String(extra.epoch ?? '') !== engineEpoch) return false;
        const requested = Number(extra.limit ?? 64), limit = Number.isInteger(requested) ? Math.max(1, Math.min(64, requested)) : 64;
        const offsetValue = Number(extra.offset ?? 0), offset = Number.isInteger(offsetValue) ? Math.max(0, offsetValue) : 0;
        const page = call.peoplePage(offset, limit);
        attachOut({ type: 'people_page', call_id: call.id, ...page, request_token: requestToken });
        reportCardStorage(); return true;
      }
      case 'status': attachOut({ type: 'show_status' }); return true;
      case 'pick': { const chip = String(extra.chip_id ?? ''); if (call && chip.startsWith('relink')) call.relinkPick(chip, String(extra.choice ?? '')); return true; }
      case 'catch_up': void catchUp(); return !!call;
      case 'add_material': { const ps = Array.isArray(extra.paths) ? extra.paths.filter((x): x is string => typeof x === 'string' && path.isAbsolute(x)) : [];
        if (!call || !addMaterialsRef || !ps.length) return false; const c = call; void addMaterialsRef(ps).catch((e) => c.logs.events.append({ type: 'material_add_error', why: String(e) })); return true; }
      case 'ask': { const t = String(extra.text ?? '').trim(); if (t && call) { ask(t); return true; } return false; }
      case 'room_voice': {
        const voice = String(extra.chip_id ?? ''), choice = extra.value;
        const pick: RoomPick | null = choice === 'only_me' ? { choice } : choice === 'me' || choice === 'not_me' ? { voice, choice } : typeof extra.choice === 'string' ? { voice, name: extra.choice } : null;
        if (!pick) return false;
        return call && (!extra.call_id || extra.call_id === call.id) ? !!roomRef?.pick(pick) : pickInFinishedCall(String(extra.call_id ?? ''), pick);
      }
      case 'speaker_name': { const m = /^voice:(\d+)$/.exec(String(extra.chip_id ?? '')); return !!call && !!m && voiceName(Number(m[1]), String(extra.choice ?? '')); }
      // "mark this moment" : the last lines go to the notes' "Marked in the call"
      case 'mark': { if (!call) return false; const lines = call.ctx.named(call.ctx.lines.slice(-3)).map((l) => `${l.who}: ${l.text}`); call.logs.notes.append({ seg_id: null, rule_id: 'mark', text: lines.join(' / ') || 'Marked' }); attachOut({ type: 'ptt', state: 'heard', text: 'Marked for the notes', command: 'mark' }); return true; }
      default: return false;
    }
  };
  srv.on('msg', (p: Peer, m: Msg) => {
    if (m.type === 'page_cmd' && m.cmd === 'ptt_acknowledged') { talkKeyAcknowledged(m); return; }
    if (m.type === 'page_cmd') { act(String(m.cmd), m.hint_id ? String(m.hint_id) : null, { chip_id: m.chip_id ?? null, choice: m.choice ?? null, rating: m.rating ?? null, text: m.text ?? null, form: m.form ?? null, agenda_id: m.agenda_id ?? null, value: m.value ?? null, slug: m.slug ?? null, mode: m.mode ?? null, minutes: m.minutes ?? null, panel: m.panel ?? null, help: m.help ?? null, offset: m.offset ?? null, limit: m.limit ?? null,
      call_id: m.call_id ?? null, epoch: m.epoch ?? null, request_token: m.request_token ?? null, task_id: m.task_id ?? null, variant_id: m.variant_id ?? null,
      revision: m.revision ?? null, paths: m.paths ?? null }); return; }
    if (m.type === 'cmd') {
      const reply = (f: object) => p.send('ack', { id: m.id, ok: true, err: null, ...f });
      // will_sleep flushes the live logs and marks the gap; did_wake records it (speech channels and capture recover themselves)
      if (m.name === 'power') {
        const ev = String(m.event ?? (m.args as { event?: string } | undefined)?.event ?? '');
        if (call) { call.logs.events.append({ type: 'power', event: ev }); if (ev === 'will_sleep') for (const l of Object.values(call.logs)) l.flush();
          // A wake in a call is in the call's health log beside the speech failovers
          if (ev === 'did_wake') call.logs.health.append({ event: 'wake_recovery', t_ms: Date.now() }); }
        listenFrom = Date.now();
        if (ev === 'did_wake') void after.drain();
        console.error(JSON.stringify({ event: 'power', power_event: ev, call: !!call })); reply({}); return;
      }
      if (m.name === 'hotkey') { const ok = act(String(m.action), null, { via: 'bar' }); if (ok) reply({}); else p.send('ack', { id: m.id, ok: false, err: 'nothing_to_act_on' }); return; }
      if (m.name === 'status') reply({ call: call ? { id: call.id, dir: call.dir } : null, capture_on: captureOn, fault_matrix: fault, keys_present: Object.fromEntries(Object.entries(keys).map(([k, x]) => [k, !!x])), capabilities: capsView(),
        counters: call ? { ask: call.ask.counters, board: call.board.counters, channels: call.channels.map((c) => c.counters) } : null });
      else p.send('ack', { id: m.id, ok: false, err: 'unknown_command' });
    }
  });
  setInterval(() => { attachOut({ type: 'ping' }); call?.board.tick(); reportCardStorage(); const warn = (call?.cardCache.recentVisible(Date.now(), 20_000, 256) ?? []).filter((c) => c.class === 'must_warn' && c.state !== 'dismissed' && Date.now() - Number(c.shown_at) < 20_000).at(-1);
    srv.broadcast('status', { call_active: !!call, call_dir: call?.dir ?? null, capture_on: captureOn, fault_matrix: fault, overlay_up: [...srv.peers].some((p) => p.role === 'attach' && p.hello.client !== 'window'), window_up: [...srv.peers].some((p) => p.role === 'attach' && p.hello.client === 'window'), warn_lead: warn ? String(warn.lead ?? '') : null }, 'bar'); }, 1000);
  await srv.start(); cap.start(); ls.start(); after.requeueFailed(); void after.drain();   // jobs left by a crash or sleep resume now; notes that failed with another key get new attempts
  process.on('SIGTERM', () => { endCall('engine_stop', false); srv.stop(); process.exit(0); });
  // One bad message or timer must not end the call. An unexpected error is logged and the engine goes on; ten within a
  // minute means it is stuck in a loop, and it exits for launchd to start it clean (the call resumes in the same folder).
  const crashes: number[] = [];
  const survive = (kind: string) => (e: unknown) => {
    const now = Date.now(); crashes.push(now); while (crashes.length && now - crashes[0] > 60_000) crashes.shift();
    console.error(JSON.stringify({ event: kind, error: String((e as Error)?.stack ?? e).slice(0, 1200), in_minute: crashes.length }));
    try { call?.logs.events.append({ type: 'engine_error', kind, error: String((e as Error)?.message ?? e).slice(0, 200) }); } catch { /* logging must not throw again */ }
    if (crashes.length >= 10) process.exit(1);
  };
  process.on('uncaughtException', survive('uncaught_exception')); process.on('unhandledRejection', survive('unhandled_rejection'));
  console.error(JSON.stringify({ event: 'engine_started', mc: MC, keys_missing: missing, embedder: emb.ready }));
}
