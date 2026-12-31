# Models and their keys

Mimeet has no account and no subscription. It works with five outside services, and you pay each one directly with your own key. Every key is optional: with none, Mimeet still records and transcribes on your Mac.

The keys are of two kinds:

- Speech keys (ElevenLabs, Deepgram, Soniox) turn the call's audio into text. They decide how exact the transcript is, and everything else is built on it.
- Model keys (Anthropic, Pokee) read that text and write for you: notes, answers, summaries.

## What each key does

| Service | Kind | When it works | What it does | Without it |
|---|---|---|---|---|
| [ElevenLabs](https://elevenlabs.io) | Speech | During a call | Transcribes both sides; speaks the translation in voice translation | Soniox, or your Mac, transcribes the call; no voice translation |
| [Deepgram](https://deepgram.com) | Speech | During a call, only if you name it for your microphone in `config.json` (`speech.mic_primary`); the field for its key then appears in Settings › Keys | Transcribes your microphone instead of ElevenLabs | ElevenLabs transcribes you, as by default |
| [Soniox](https://soniox.com) | Speech | During a call | Backup for both sides: it takes over when ElevenLabs stops or does not list a language the call uses (Albanian, Basque or Sundanese, for example). With voice translation it transcribes the side being translated, which brings the translation sooner. Alone, it covers both sides | Your Mac takes over when a speech service stops; the translation comes later |
| [Anthropic (Claude)](https://www.anthropic.com) | Model | Before, during and after a call | Before: reads a meeting you plan in one sentence. During: Ask answers when you have no Pokee key, Catch Me Up, running summaries, the translation in voice translation. After: the notes, promises and Owed to You | You get the transcript and search. Ask shows what it found without a written answer; Catch Me Up and summaries are off; the notes wait and are written once you add the key |
| [Pokee (Isaac)](https://pokee.ai) | Model | Ask, in a call and on Home | Answers every Ask question, reading the call, its files and your meetings whole | Ask answers with Claude; with neither, Ask shows what it found |

## Which model does what

| When | What | Model |
|---|---|---|
| Before a call | Reads a meeting you describe in one sentence on Home | Claude Haiku |
| During a call | Sums up each finished 10 minutes of the transcript | Claude Haiku |
| During a call | Reads whether a new voice said its own name | Claude Haiku |
| During a call | Answers Ask from the whole call, the meeting's files and what it finds in earlier meetings | Isaac; Claude Sonnet without a Pokee key |
| During a call | Translates for Speak as and Listen as, while the person is still speaking | Claude Sonnet |
| After a call | Writes the notes: summary, decisions, promises, open questions, people notes | Claude Opus |
| Any time | Ask on Home: answers from your meetings | Isaac reads the matching meetings whole. Without a Pokee key, Claude Haiku reads the question and Claude Sonnet the found passages |
| Always, on your Mac | Speech without keys, voice prints, finding passages for Ask | Parakeet, e5 (no key, nothing sent) |

With both keys, Isaac answers Ask and Claude does the rest. Neither stands in for the other.

## Which keys to start with

| You want | Keys |
|---|---|
| To try Mimeet, nothing sent anywhere | None: your Mac transcribes both sides (25 European languages), Ask finds what was said |
| Cloud transcripts and notes, with one speech key | Soniox and Anthropic |
| The transcript as Mimeet is set up by default | ElevenLabs and Anthropic; add Soniox as the backup |
| Voice translation | ElevenLabs and Anthropic; add Soniox for a quicker one |
| Ask answers without Claude | Pokee |

## What runs on your Mac

During setup Mimeet downloads open speech and search models once (about 1.5 GB, from Hugging Face). They run on your Mac, need no key and send nothing anywhere.

| A cloud service does | On your Mac instead | Model |
|---|---|---|
| ElevenLabs, Deepgram, Soniox: the transcript | Your Mac transcribes when there is no speech key, and takes over if a service stops during a call; slower and less exact | NVIDIA Parakeet TDT 0.6B v3, NVIDIA Nemotron streaming |
| Anthropic, Pokee: written answers, notes, summaries | Nothing writes for you; Ask shows what it found; the notes wait for a key | none |
| ElevenLabs with Anthropic: voice translation | Off | none |

On your Mac the transcript covers Bulgarian, Croatian, Czech, Danish, Dutch, English, Estonian, Finnish, French, German, Greek, Hungarian, Italian, Latvian, Lithuanian, Maltese, Polish, Portuguese, Romanian, Russian, Slovak, Slovenian, Spanish, Swedish and Ukrainian, with no language to choose. Other languages (Chinese, Japanese, Korean, Arabic and more) need a speech key.

Your Mac also always does these, with keys or without:

| What | Model |
|---|---|
| Tells speech from silence | Silero VAD |
| Tells voices apart within a call | LS-EEND, CAM++ |
| Finds what was said and what your files say, for Ask | multilingual-e5-base |

When a key is missing, Mimeet says what is off at the top of the meeting window and on Home, with an **Add Keys** button.

## Get a key

Each service gives keys on its own site. **Get Key** in Settings › Keys opens the same pages.

- Anthropic: [platform.claude.com › API keys](https://platform.claude.com/settings/keys)
- ElevenLabs: [elevenlabs.io › Developers › API keys](https://elevenlabs.io/app/developers/api-keys)
- Deepgram: [console.deepgram.com](https://console.deepgram.com/), then your project's API keys
- Soniox: [console.soniox.com](https://console.soniox.com/)
- Pokee: [console.pokee.ai › Keys](https://console.pokee.ai/keys)

For voice translation and your own voice, the ElevenLabs account needs a paid plan, from $6 a month in December 2026, and its key needs text to speech and voices, not only speech to text.

## Add or change keys

1. Open Settings (⌘,) and click **Keys**.
2. Paste each key into its field.
3. Click **Check Keys**. Each row shows whether the service accepted its key. For ElevenLabs Mimeet also says when the account is on the free plan, which is enough for the transcript but not for voice translation, and when a limited key does not let it see the plan.
4. Click **Save and Use**.

Mimeet keeps the keys in your Mac's Keychain. It starts using them at once; during a call, from the end of the call.

If you use Deepgram, Settings › Keys also has **Let Deepgram keep my microphone audio to improve its models**. It is off: Mimeet asks Deepgram not to keep your audio. See [Privacy](privacy.md).

<p align="center"><img src="img/settings-keys-light.png" width="480" alt="Settings › Keys"></p>

## Move your keys to another Mac

Your keys and settings move in one file locked with a passphrase. Your meetings stay where they are.

1. On this Mac, open Settings › Keys and click **Copy to Another Mac…**.
2. Choose a passphrase of at least 12 characters and save the file.
3. Send the file to the other Mac, for example with **Send with AirDrop**.
4. On the other Mac, open Settings › Keys, click **Bring from Another Mac…**, choose the file and type the same passphrase. Click **Bring In**.

Mimeet does not store the passphrase. Without it the file cannot be opened.

## What it costs

You pay each service at its own prices: [Anthropic](https://www.anthropic.com/pricing), [ElevenLabs](https://elevenlabs.io/pricing), [Deepgram](https://deepgram.com/pricing), [Soniox](https://soniox.com/pricing), [Pokee](https://console.pokee.ai/). Mimeet shows what each call cost in the meeting window, translation included, and the month so far in Settings › About.

For a rough idea, at list prices in December 2026 an hour of call costs this much in speech:

| Speech keys | Per hour of call |
|---|---|
| None (your Mac transcribes, 25 European languages) | $0 |
| Soniox | about $0.24 |
| ElevenLabs | about $0.44 |
| ElevenLabs, with Soniox as the backup | about $0.44, plus Soniox while it takes over or a side is translated |

A prepared meeting costs about $0.10 an hour more with ElevenLabs: its names and terms are sent as hints.

The rest depends on what you use. From real calls in December 2026, at list prices:

| What | Cost |
|---|---|
| Notes after a call | $0.04 to $0.11 a call |
| A question to Ask in a call, answered by Isaac | about $0.01 |
| A question to Ask in a call, answered by Claude | $0.08 to $0.15 |
| An hour of call without translation, with the transcript and notes | about $0.50 |
| An hour of call with voice translation both ways, with the transcript | about $2; the more is said, the more it costs |

The figure for translation is for one person and comes from a real call on 30 December 2026, translated both ways: 34 minutes cost $1.13. On the other side of that call, 18 minutes with more talk in them cost $0.83. Speech without any pauses costs about $4 to $5.50 an hour.

A question costs more with Claude when there is more to read: a long call, or large files. In translation more than half of the price is the voice: ElevenLabs charges for every character it speaks, so the price follows how much is said, and a fast speaker costs more than a slow one. In a call with pauses, or with one side translated, an hour costs less. The meeting window shows what the call cost as it goes. Mimeet does not stop a translation by itself: turn it off when you no longer need it.
