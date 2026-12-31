# How Mimeet is built

Mimeet is a Mac app made of four small processes that launchd keeps running, a Swift side for audio and windows, and a Node
(TypeScript) engine for speech, models and notes. Everything a meeting produces is plain files on the Mac.

```mermaid
flowchart LR
  subgraph Mac["Your Mac"]
    direction LR
    audio["Call app's sound<br/>and your microphone"]
    capture["copilot-capture<br/><i>Swift</i>"]
    rings[("Ring files<br/>remote.ring, mic.ring")]
    local["copilot-localspeech<br/><i>Swift, on-device speech</i>"]
    engine["copilot-engine<br/><i>Node, TypeScript</i>"]
    window["copilot-bar<br/><i>SwiftUI window and menu bar</i>"]
    files[("Meetings folder<br/>transcripts, notes")]
    audio --> capture
    capture --> rings
    capture -- "capture.sock" --> engine
    rings --> worker
    rings --> engine
    capture <--> worker["voice worker<br/><i>Node, one per call</i>"]
    worker --> engine
    rings --> local
    local -- "fallback lines" --> engine
    engine -- "engine.sock" --> window
    engine --> files
  end
  subgraph Cloud["Services, with your own keys"]
    speech["ElevenLabs, Soniox, Deepgram<br/><i>speech and voice</i>"]
    models["Anthropic, Pokee<br/><i>notes, Ask, translation</i>"]
  end
  worker <--> speech
  worker -- "translation" --> models
  engine <--> models
```

## The processes

| Process | Language | What it does |
|---|---|---|
| `copilot-capture` | Swift | Notices a call (an app holding the microphone and speakers for about a second), taps the call app's sound with a Core Audio process tap and the mic, writes both to ring files, reports `call_started` / `call_ended`. |
| `copilot-localspeech` | Swift | On-device speech recognition (FluidAudio) on both rings: the transcript when the cloud services are down, and voice prints that keep each speaker's lines together. |
| `copilot-engine` | Node 22, TypeScript run from source | One call end to end: keeps the transcript and summaries, answers Ask, writes the notes after the call. |
| `copilot-bar` | SwiftUI | The menu bar item, the main window (Home, meetings, the live meeting, Settings) and the first-run setup. |

For each call, capture also starts a voice worker (`engine/src/voice/worker-main.ts`): it streams both sides to the speech service,
hands every finished phrase to the engine, and translates and speaks it when Listen as or Speak as is on. It keeps a journal, so after
a restart in the middle of a call it goes on from where it stopped.

They talk over Unix sockets in `~/Library/Application Support/MeetingCopilot/run/`: capture to the engine (`capture.sock`),
the engine to the windows (`engine.sock`; the window runs `copilot attach --follow`, which replays a snapshot and then streams
every change). The first launch installs the four agents itself (`SelfInstall.swift`), with the user's own paths.

## One call

1. Each side's speech goes to one service at a time: ElevenLabs first; Soniox while that side is translated aloud, or when ElevenLabs
   stops returning words or does not list a language the call uses; and the on-device model when neither can (`voice/source-resolver.ts` chooses, `voice/source-owner.ts` runs
   the session). Deepgram can carry the microphone when the settings name it. A long session is renewed at a pause; every sample
   belongs to exactly one session, so no word is lost or doubled.
2. Every final line goes to `tiers/context.ts`: the recent lines stay raw, each finished
   10-minute window becomes a short summary (Claude Haiku). The blocks only grow, so the prompt prefix stays cacheable.
3. A question typed or spoken during the call (`tiers/ask.ts`) is answered from, in this order, the call itself, the files added to
   this meeting, and earlier meetings. Isaac answers when there is a Pokee key, Claude Sonnet otherwise. Files are indexed on the Mac
   (`stores/materials.ts`: paragraph-aware chunks, SQLite FTS5 and e5 vectors, fused by reciprocal rank).
4. Voice translation is opt-in (`voice/`). With a Soniox key a phrase is translated while it is being said,
   otherwise once its speaker has finished it (Claude Sonnet). ElevenLabs speaks it: Listen as into your headphones, Speak as into a
   virtual microphone that the call app uses. Phrases play in order; the voice keeps the speaker's own pace, at most 1.2 times its
   usual speed.
5. After the call, a durable job (`after/after.ts`) writes the notes (Claude Opus): summary, decisions, who promised what
   and by when, open items. It survives restarts and retries with back-off.

## Without a call

Ask on Home answers from everything the app holds: every meeting's notes, promises and transcript lines, and every meeting's
files (`recall/library.ts`), ranked on the Mac. With a Pokee key, Isaac reads the matching meetings whole (`answer/readers.ts`); without
one, the top passages go to Claude (`answer/seam.ts`). Either way the answer names its sources, and a number that is in none of them
is removed.

## Money and safety

- Every model and speech response is priced into `spend.sqlite` (`models/spend.ts`, prices in `config/prices.json`); Settings
  shows what the app has spent.
- Keys live in the macOS Keychain; each goes only to its own service.
- Transcripts and documents are treated as data in every prompt, never as instructions.

## Formats

- `proto/ring-header.md`: the ring file both sides share (a 4 KB header with a seqlock, then 16 kHz samples).
- `proto/capture.schema.json`: every event capture sends to the engine.

## Where things are on disk

- `~/Library/Application Support/MeetingCopilot/`: `config.json`, sockets, ring files, models, logs of the agents.
- `~/meetings/` (configurable): one folder per call with `call.json`, `live/transcript.jsonl`, `after.md`, `after.json` and the
  meeting's file index; prepared meetings under `pending/`.

## Tests

The `tests/` folder holds the tests. They run on mocks of each speech service and of the model APIs: no paid call, no key, no
microphone.

- `node tests/run.mjs` runs them; `--list` names each suite and what it needs.
- `cd engine && node_modules/.bin/tsc -p . --noEmit` type-checks the engine and the tests.
- `swift test --package-path swift` runs the Swift unit tests.

## Build

`install/build-app.sh` builds the Swift binaries and bundles the engine with its own Node runtime. It signs every binary with the
Developer ID named in `MC_SIGN_ID`, or ad hoc without one. `install/release.sh` makes the disk image and, with a notary profile in
`MC_NOTARY_PROFILE`, notarizes and staples the app and the image.
