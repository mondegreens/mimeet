<p align="right"><a href="https://ko-fi.com/vladryzhkov"><img src="https://img.shields.io/badge/Buy%20Me%20a%20Coffee-Ko--fi-FF5E5B?logo=kofi&logoColor=white" alt="Buy Me a Coffee on Ko-fi"></a></p>

<div align="center">

<p align="center"><img src="docs/guide/img/mimeet-icon.png" width="128" height="128" alt="Mimeet icon"></p>

# Mimeet

Mimeet writes the notes of any call on your Mac, and no bot joins the call. When the call is in another language, you can hear
the other side in yours, and they can hear you in theirs, in your own voice.

It works without any key: your Mac writes the transcript itself, in 25 European languages. Notes and written answers need an Anthropic key.
Voice translation needs that key and an ElevenLabs key on a paid plan, from $6 a month (December 2026).

Website, with calls you can listen to: [mimeet.io](https://mimeet.io)

[![Latest release](https://img.shields.io/github/v/release/mondegreens/mimeet?label=release&color=2563eb)](https://github.com/mondegreens/mimeet/releases/latest)
[![Notarized by Apple](https://img.shields.io/badge/notarized-by%20Apple-000000?logo=apple&logoColor=white)](docs/guide/install.md)
[![macOS 14.2+](https://img.shields.io/badge/macOS-14.2%2B-6b7280?logo=apple&logoColor=white)](#requirements)
[![Apple silicon](https://img.shields.io/badge/Apple%20silicon-M1%20or%20later-6b7280)](#requirements)
[![MIT license](https://img.shields.io/badge/license-MIT-16a34a)](LICENSE)
[![Tests](https://github.com/mondegreens/mimeet/actions/workflows/ci.yml/badge.svg)](https://github.com/mondegreens/mimeet/actions/workflows/ci.yml)

<a href="https://github.com/mondegreens/mimeet/releases/latest"><img src="https://img.shields.io/badge/Download%20for%20Mac-Mimeet.dmg-2563eb?style=for-the-badge&logo=apple&logoColor=white" alt="Download Mimeet for Mac"></a>

<p align="center">
<img src="docs/guide/img/live-note-taker-light.png" width="520" alt="The Mimeet window during a call: the live transcript of both sides, with the Ask box under it">
</p>

<b>Works with</b><br>
[![Zoom](https://img.shields.io/badge/Zoom-2D8CFF?logo=zoom&logoColor=white)](https://zoom.us)
[![Google Meet](https://img.shields.io/badge/Google%20Meet-00897B?logo=googlemeet&logoColor=white)](https://meet.google.com)
[![Microsoft Teams](https://img.shields.io/badge/Microsoft%20Teams-6264A7)](https://www.microsoft.com/microsoft-teams)
[![Slack](https://img.shields.io/badge/Slack-4A154B?logo=slack&logoColor=white)](https://slack.com)
[![FaceTime](https://img.shields.io/badge/FaceTime-34C759?logo=apple&logoColor=white)](https://support.apple.com/facetime)
and calls in your browser

<b>Your keys, your services</b><br>
[![ElevenLabs](https://img.shields.io/badge/ElevenLabs-speech%20and%20voice-111111?logo=elevenlabs&logoColor=white)](https://elevenlabs.io)
[![Anthropic](https://img.shields.io/badge/Anthropic-notes%20and%20translation-D97757?logo=anthropic&logoColor=white)](https://www.anthropic.com)
[![Pokee](https://img.shields.io/badge/Pokee%20Isaac-Ask-7C3AED)](https://pokee.ai)
[![Soniox](https://img.shields.io/badge/Soniox-sooner%20translation-1F6FEB)](https://soniox.com)
[![Deepgram](https://img.shields.io/badge/Deepgram-optional%20speech-13EF93?labelColor=101010)](https://deepgram.com)

</div>

## What you get

- Mimeet asks before it records. When an app has used your microphone and speakers for about a second, a small window asks
  "Record this call?": choose Record, or Not Now to record nothing. To skip the question, turn on Record calls automatically in
  Settings › Meetings.
- The transcript of both sides appears live. "You" and each person on the other side get their own lines; a name appears when
  someone introduces themselves (Mimeet reads this with your Anthropic key) or is addressed by name, or when you pick it
  yourself.
- People around one table work too: click Start Now, and with an ElevenLabs or Soniox key Mimeet tells their voices apart and asks
  which one is you. Voices that sound alike can be mixed up.
- When you hang up, you get notes: a summary, the decisions, who promised what and by when (with tick boxes), and what is still
  open. Your own promises go to Reminders with one click.
- People notes are saved for your next meeting with the same person, and Undo takes any of them back.
- You can ask during a call and between calls. In a call, Ask answers from the call itself, then the files you added to the
  meeting (you can add more while you talk), then your earlier meetings. On Home it answers from all your meetings and their
  files ("What did Anna send me about pricing?") and shows where each answer came from.

<table align="center">
<tr>
<td width="50%"><img src="docs/guide/img/notes-light.png" alt="Notes after a call: summary, decisions, who promised what, what is still open, and people notes"></td>
<td width="50%"><img src="docs/guide/img/home-ask-light.png" alt="Ask on Home: a question answered from an earlier meeting, with its source"></td>
</tr>
<tr><td align="center">Notes after the call</td><td align="center">Ask across your meetings</td></tr>
</table>

### Voice translation, in your own voice

When you turn it on, **Listen as** lets you hear the other side in your language, and **Speak as** lets them hear you in theirs
in more than 100 languages and in your own voice: read a short text aloud once and Mimeet makes the voice with your ElevenLabs
key. Until then a stock voice speaks for you, lower or higher to match yours. Headphones work best; Speak as needs a free virtual microphone,
which Mimeet downloads from its maker and installs for you (your Mac password once, no restart). With Speak as the other side
hears an AI voice, and Mimeet tells them so first, in their language. See [Voice translation](docs/guide/translation.md).

<p align="center">
<img src="docs/guide/img/translation-controls-light.png" width="520" alt="Speak as and Listen as in the meeting window header">
</p>

## What runs where

| | On your Mac | With your keys | Never |
|---|---|---|---|
| Call audio | recorded from the call app and your mic, never kept | sent to the speech service you chose | stored as a recording |
| Transcript | written by the Mac's own model when you add no keys (25 European languages) | ElevenLabs for both sides; Soniox as a backup, and for a side while it is translated | sent to Mimeet's author |
| Notes, Ask, translation | the files stay in your meetings folder | Anthropic (Claude); with a Pokee key, Isaac answers Ask | used for analytics |

Mimeet has no account, no server and no analytics. Transcripts and notes are plain files on your Mac. If you add keys, each
service receives what it needs under your own account and its own terms. [PRIVACY.md](PRIVACY.md) lists exactly what goes where,
and [the privacy guide](docs/guide/privacy.md) what each service keeps.

When you turn on Speak as, the other side first hears in their language that the call is recorded and translated by an AI voice.
If you only record, Mimeet cannot speak in the call: it shows you a sentence to say or to send in the chat. Both are on until you
turn them off in Settings › Translation. Telling people is not the same as their consent. Recording laws differ from place to place, and some require everyone's consent before you record.

## Free, with your own keys

Mimeet is free and open source (MIT). It has no account and no subscription: you bring your own keys from the services it uses.
You pay those services directly, and nothing to Mimeet. At their list prices in December 2026, an hour of call costs:

- **Without translation:** about $0.50 for the transcript and notes, paid to ElevenLabs and Anthropic.
- **With voice translation both ways:** about $2, paid to ElevenLabs, Anthropic and, if you add its key, Soniox. The more is said, the more it costs.

[Models](docs/guide/models.md#what-it-costs) has the details.
Notes use your Anthropic key, and so does Ask, unless you add a Pokee key: then Isaac answers every question.

Voice translation also needs a paid ElevenLabs plan, from $6 a month in December 2026: the translated voices are not open to other apps
on its free plan. The transcript works on the free plan too.

With no keys at all you still get the transcript: your Mac makes it with its own speech model, in 25 European languages. You can add
keys later in Settings › Keys.
[Models](docs/guide/models.md) says which key does what and where to get it.

## Requirements

- A Mac with Apple silicon (M1 or later). Intel Macs are not supported.
- macOS 14.2 or later.

## Install

1. Download `Mimeet-<version>.dmg` from [the latest release](https://github.com/mondegreens/mimeet/releases/latest).
2. Open the download and drag Mimeet to Applications.
3. Open it. Mimeet is signed and notarized by Apple: macOS asks once whether to open an app downloaded from the internet; click Open.
4. A setup window walks you through your name, the keys, the two macOS permissions and a quick check.

New versions appear on [the Releases page](https://github.com/mondegreens/mimeet/releases); Settings › General › Check for Updates says whether
there is one. To update, quit Mimeet, download the new dmg and replace the app. Your meetings, keys and settings stay. [The install guide](docs/guide/install.md) describes each step.

## Guides

Get started: [Install](docs/guide/install.md) · [Your first call](docs/guide/first-call.md)

How to: [Ask and Catch Me Up](docs/guide/ask.md) · [Meetings and notes](docs/guide/meetings.md) ·
[Models and their keys](docs/guide/models.md), including moving the keys to another Mac · [Voice translation](docs/guide/translation.md) ·
[Uninstall](docs/guide/uninstall.md)

Reference: [Privacy](docs/guide/privacy.md) · [Permissions](docs/guide/permissions.md) ·
[Keyboard shortcuts](docs/guide/shortcuts.md) · [Troubleshooting](docs/guide/troubleshooting.md)

## Build from source

You need a Mac with Apple silicon, the command line tools of Xcode 26.6 or later, and Node 22. The app you build runs on macOS 14.2 or later.

```bash
cd engine && npm ci && cd ..
install/build-app.sh              # the Swift binaries, the engine bundle and its Node runtime → build/Mimeet.app
install/install.sh --no-build     # copies it to /Applications and starts its background helpers
```

How the parts fit together: [ARCHITECTURE.md](ARCHITECTURE.md). The tests run on mocks, with no paid calls:
`node tests/run.mjs`.
Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md), and [SECURITY.md](SECURITY.md) to report a vulnerability.

## Why "Mimeet"

Mimi (耳) is Japanese for "ear", and a meet is a meeting: Mimeet is an ear in your meetings. Say it "mee-meet". The drop on the
icon is Mimi.

The GitHub organization is called mondegreens. A mondegreen is a misheard phrase, named after a line of an old Scottish ballad,
"laid him on the green", heard as "Lady Mondegreen". Mimeet is built to hear better than that: with
keys for two speech services it moves to the second one when the first stops returning words, and if both are down, your Mac's own
speech model keeps the transcript going.

## No warranty, and your responsibility

Mimeet is free software under the MIT license, provided as is, with no warranty of any kind. Transcripts, notes, translations and
answers are made by software and AI models and can be wrong. Check anything that matters before you rely on it.

Record only calls you take part in, and tell the others that you record. You decide what to record and which services to send it
to. Following the recording and privacy laws that apply to you and to the people on your calls is your responsibility. Mimeet is
not legal advice.

## License

MIT. See [LICENSE](LICENSE). Third-party software and models: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md). Product and
company names are trademarks of their owners; their badges link to their sites and imply no endorsement.

The MIT license covers the code. The name Mimeet and the Mimi icon are not part of it: if you publish your own version, give it a
different name and icon.
