# Privacy

Mimeet is a Mac app that records your calls and writes notes.

## The short version

- Mimeet has no account, no server and no analytics. Its author receives nothing from your Mac.
- Transcripts and notes are plain files in a folder on your Mac.
- Mimeet does not keep a recording of the call.
- If you add keys for outside services, Mimeet sends them the call's audio or text, under your own account with them. Their terms decide what they keep.
- With no keys, your Mac makes the transcript itself, and no call audio leaves it.

## What stays on your Mac

- Transcripts, notes, people notes and what each call cost: your meetings folder (`~/meetings` unless you choose another).
- Your service keys: the macOS Keychain.
- Settings, speech models and logs: `~/Library/Application Support/MeetingCopilot` and `~/Library/Logs/MeetingCopilot`.
- While a call is recorded, up to the last 15 minutes of raw audio sit in a buffer file so the speech can be transcribed. Mimeet clears it 2 seconds after recording stops, and again at start if it stopped in a crash.
- To tell voices apart, Mimeet computes voice prints on your Mac. They never leave it and are dropped when the call ends.
- A search index for Ask, with copies of the text of your meetings and files: `~/Library/Application Support/MeetingCopilot/library.sqlite`.

## What is sent, to whom, and when

Only to the services whose keys you add, and only while they are needed:

| Service | What it receives | When |
|---|---|---|
| [ElevenLabs](https://elevenlabs.io) | The sound of both sides (the other side and your microphone), and the meeting's key terms (names, organizations) so they are spelled right | The whole call while recording, with an ElevenLabs key |
| [ElevenLabs](https://elevenlabs.io) | With voice translation: the translated text, to speak it | While translation is on |
| [ElevenLabs](https://elevenlabs.io) | Your voice recording, to make your translation voice | Once, when you press Make My Voice; the recording is then deleted from your Mac, and ElevenLabs keeps the voice in your account and may use it to improve its models unless you opt out (opting out does not undo earlier use; see the ElevenLabs terms for your region) |
| [Deepgram](https://deepgram.com) | Only when your settings name it for your microphone: the sound of your microphone, and the meeting's key terms | The whole call while recording, with a Deepgram key and that setting |
| [Soniox](https://soniox.com) | The sound of a side while it transcribes that side: when ElevenLabs stops or does not list a language the call uses, or when Soniox is your only speech key; the meeting's key terms, its goal and the names of the people in it | While it transcribes, with a Soniox key. Without a Soniox key nothing goes to Soniox |
| [Anthropic (Claude)](https://www.anthropic.com) | The transcript: a summary every 10 minutes during the call and the whole call for the notes afterwards, with the meeting's brief (its goal and people). Ask: your question with the call so far word for word, the meeting's files (whole when they fit) and what Mimeet found for it in your earlier meetings; on Home, the passages of your meetings and files that match it. Catch Me Up: the last three minutes. The first lines of a new voice, to read whether they say their name. The sentence you type to plan a meeting. With voice translation: what is said, phrase by phrase with the phrases just before it, to translate it | With an Anthropic key. Calls recorded before you added the key get their notes, and are sent, once you add it |
| [Pokee (Isaac)](https://pokee.ai) | Every Ask question: during a call, your question with the call so far word for word, the meeting's files and what Mimeet found in your earlier meetings (an earlier meeting whole when an answer needs it); on Home, the meetings that match your question, read whole (their notes, what was said and their files) | With a Pokee key, when you ask |

With no speech keys, your Mac transcribes the call itself and no audio leaves it. With no Anthropic key, nothing goes to Claude; with no Pokee key, nothing goes to Pokee.

Good to know:

- Muting yourself in the call app does not mute Mimeet: it still hears your microphone. Pause recording in Mimeet when you do not want to be transcribed.
- If Mimeet cannot find the call app's sound, it records all of your Mac's sound as the other side, including other apps and music.
- The microphone buttons in Mimeet's text fields use macOS dictation, which follows your macOS settings.

Each service acts under its own terms and privacy policy, with you as its customer. Mimeet's author is not a party to that. What they say today (check the links, they change):

- Anthropic does not train on API data by default. It deletes inputs and outputs within 30 days, longer if flagged for misuse. [Policy](https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data)
- Pokee does not use prompts for training; keeps the raw request encrypted for up to 7 days and a short preview of each message in its logs for 1 day, then deletes them (its API documentation, read 16 Dec 2026). [Privacy policy](https://pokee.ai/legal/privacy-policy)
- ElevenLabs keeps audio and text by default and may use them to improve its models. You can turn that off in your ElevenLabs account under Data use. Zero retention is a separate arrangement with ElevenLabs. [Terms](https://elevenlabs.io/terms-of-use) · [Zero retention](https://elevenlabs.io/docs/developers/resources/zero-retention-mode)
- Deepgram keeps request audio and transcripts by default to improve its models, unless a request opts out. Mimeet opts out on every request (`mip_opt_out`), unless you allow it in Settings › Keys. [Your data](https://developers.deepgram.com/trust-security/your-data)
- Soniox does not store real-time audio and does not train on it. [Privacy policy](https://soniox.com/company/policies/privacy-policy/)

## Other times Mimeet goes online

- During setup: it downloads speech and search models from Hugging Face (huggingface.co).
- When you press Check Keys, Save and Use, or Bring In (keys from another Mac): it makes one test request to each service.
- When you install BlackHole 2ch (voice translation only): it downloads its maker's package from existential.audio.
- Links you click (GitHub, the services' pages) open in your browser.

Nothing else. Mimeet has no update check, crash reporter or analytics.

## Your calendar and Reminders

Mimeet reads your calendar only after you choose Use My Calendar. It adds to Reminders only when you press Add to Reminders.

## Recording other people

Mimeet does not join the call and does not tell the others that you record. You are responsible for telling them and for following the law where you and they are. Some places require everyone's consent.

## Deleting your data

Delete a meeting from the Mimeet window, or delete its folder. To remove everything, see [Uninstall](docs/guide/uninstall.md). Data that a service already received is governed by that service's terms; ask them to delete it.

## Donations

If you buy me a coffee on Ko-fi, Ko-fi handles the payment under its own terms. A coffee is a thank-you: it does not buy support, features or a warranty.

## Changes and contact

Changes to this page are in the git history. Questions: open an issue at github.com/mondegreens/mimeet.
