# Privacy: what is stored and what is sent

Mimeet keeps transcripts and notes on your Mac, but it is not an offline app. The call's audio goes to the speech services you set up, the transcript goes to Claude if you add an Anthropic key (for Ask, to Pokee instead if you add a Pokee key), and with voice translation the translated text goes to ElevenLabs (your voice recording too, once, if you make your own voice).

## What stays on your Mac

| What | Where |
|---|---|
| Transcripts, notes and everything else about each call, one folder per call | Your meetings folder: `~/meetings` unless you choose another in Settings › Meetings › Meetings folder |
| People notes and the record of what each call cost. The file with changes to people notes is named by a short code made from this Mac's hardware number; Mimeet sends it nowhere | The same meetings folder |
| Your service keys | The login Keychain, as items named "Mimeet: anthropic", "Mimeet: elevenlabs" and so on |
| Settings and the speech models | `~/Library/Application Support/MeetingCopilot` |
| Your voice recording, until your translation voice is made (then it is deleted) | `~/Library/Application Support/MeetingCopilot/voice` |
| Logs | `~/Library/Logs/MeetingCopilot` (Settings › About › Open Logs) |
| A search index for Ask, with copies of the text of your meetings and files | `~/Library/Application Support/MeetingCopilot/library.sqlite` |
| Voice prints that tell voices apart, for the call only (dropped within about a minute after it ends) | In memory only |

Everything is plain files you can open, copy or delete. Mimeet's meetings folder and its data folder are closed to other accounts on the same Mac.

Mimeet keeps no recording of the call. While it records, the last 15 minutes or less of raw audio sit in buffer files in `~/Library/Application Support/MeetingCopilot`, so the speech can be transcribed and translated. Mimeet clears them within seconds after recording stops, and at the next start if it was stopped by a crash.

Voice translation keeps a working copy of what is said during the call in the same folder. Mimeet deletes it about a minute after the call, or at the next start if it was stopped by a crash. The transcript in your meetings folder stays until you delete the meeting.

## What is sent, and to whom

| Service | What it receives | When |
|---|---|---|
| [ElevenLabs](https://elevenlabs.io) | The sound of both sides (the other side and your microphone), and the meeting's key terms (names, organizations) so they are spelled right | The whole call while recording, with an ElevenLabs key |
| [ElevenLabs](https://elevenlabs.io) | With voice translation: the translated text, to speak it | While translation is on |
| [ElevenLabs](https://elevenlabs.io), [Anthropic](https://www.anthropic.com) | The sentence you record in Try the Translation: its sound to ElevenLabs, its words to Anthropic, the translated text to ElevenLabs | Once per recording, when you press Stop or after 12 seconds; the recording is then deleted from your Mac |
| [ElevenLabs](https://elevenlabs.io) or [Soniox](https://soniox.com) | What you say after you click the microphone in a text field on Home. ElevenLabs hears it when you have its key; Soniox when it is your only speech key, or when ElevenLabs does not answer | From that click until you click again, or for 60 seconds; the recording is then deleted from your Mac |
| [ElevenLabs](https://elevenlabs.io) | Your voice recording, to make your translation voice | Once, when you click Make My Voice; the recording is then deleted from your Mac, and ElevenLabs keeps the voice in your account and may use it to improve its models unless you opt out (opting out does not undo earlier use; see the ElevenLabs terms for your region) |
| [Deepgram](https://deepgram.com) | Only if you name it for your microphone in Mimeet's `config.json` (`speech.mic_primary`): the sound of your microphone, and the meeting's key terms | The whole call while recording, with a Deepgram key and that setting |
| [Soniox](https://soniox.com) | The sound of a side while it transcribes that side: when ElevenLabs stops or does not list a language the call uses, while that side is translated aloud, or when Soniox is your only speech key; the meeting's key terms, its goal and the names of the people in it | While it transcribes, with a Soniox key. Without a Soniox key nothing goes to Soniox |
| [Anthropic (Claude)](https://www.anthropic.com) | The transcript: a summary every 10 minutes during the call and the whole call for the notes afterwards, with the meeting's brief (its goal and people). Ask: your question with the call so far word for word, the meeting's files (whole when they fit) and what Mimeet found for it in your earlier meetings; on Home, the passages of your meetings and files that match it. Catch Me Up: the last three minutes. The first lines of a new voice, to read whether they say their name. The sentence you type to plan a meeting. With voice translation: what is said, phrase by phrase with the phrases just before it, to translate it | With an Anthropic key. Calls recorded before you added the key get their notes, and are sent, once you add it |
| [Pokee (Isaac)](https://pokee.ai) | Every Ask question: during a call, your question with the call so far word for word, the meeting's files and what Mimeet found in your earlier meetings (an earlier meeting whole when an answer needs it); on Home, the meetings that match your question, read whole (their notes, what was said and their files) | With a Pokee key, when you ask |

With no speech keys, your Mac transcribes the call itself (25 European languages, listed in [Models](models.md)), and no audio leaves it. With no Anthropic key, nothing goes to Claude; with no Pokee key, nothing goes to Pokee.

Good to know:

- Muting yourself in the call app does not mute Mimeet: it still hears your microphone. Pause recording in Mimeet when you do not want to be transcribed.
- If Mimeet cannot find the call app's sound, it records all of your Mac's sound as the other side, including other apps and music.
- Without a speech key, the microphone buttons in Mimeet's text fields use macOS dictation, which knows the languages chosen in System Settings › Keyboard.

Each service handles your data under its own terms, with you as its customer. Read them before you add its key. What they say today (the links can change):

- Anthropic does not train on API data by default and deletes it within 30 days, longer if it is flagged for misuse. [How long Anthropic keeps data](https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data)
- ElevenLabs keeps audio and text by default and may train on them unless you turn that off in your account under Data use. [Terms](https://elevenlabs.io/terms-of-use) · [Zero retention](https://elevenlabs.io/docs/developers/resources/zero-retention-mode)
- Deepgram keeps request audio and transcripts by default to improve its models unless a request opts out; Mimeet opts out unless you allow it in Settings › Keys. [Your data at Deepgram](https://developers.deepgram.com/trust-security/your-data)
- Soniox does not store real-time audio and does not train on it. [Privacy policy](https://soniox.com/company/policies/privacy-policy/)
- Pokee does not train on prompts and deletes the requests it keeps within 7 days. [Privacy policy](https://pokee.ai/legal/privacy-policy)

What each service receives and when: [PRIVACY.md](../../PRIVACY.md).

Mimeet has no analytics and no crash reporter, and sends nothing to its author. Apart from the services above it goes online only to download its speech and search models during setup (from Hugging Face), to make one test request per service when you press Check Keys, Save and Use or Bring In, to download BlackHole's package from its maker (existential.audio) if you install it for voice translation, and to ask GitHub for the number of the newest version when you press Check for Updates or have turned on the daily check.

## Check it yourself

Mimeet's source is public, so you can read what it sends. A network monitor such as LuLu or Little Snitch shows each connection
as it happens: during a call, only the services in the table above; during setup, Hugging Face for the models; 
existential.audio if you install BlackHole; and api.github.com when Mimeet checks for updates.

## Recording other people

When you turn on Speak as, the other side first hears in their language that the call is recorded and translated by an AI voice. See [Voice translation](translation.md#what-the-other-side-hears-first).

If you only record, or only use Listen as, Mimeet cannot be heard in the call, so tell the others yourself. The **Record this call?** window shows a sentence for it: "I'd like to record this call for notes. Is that okay?"

Telling people is not the same as their consent. Recording laws differ from place to place, and some require everyone's yes: there, ask before you record, and stop the recording if someone says no.

## Calendar and Reminders

Mimeet reads your calendar only after you click **Use My Calendar**, and adds to Reminders only when you click the Reminders button next to a promise.

## Deleting your data

To delete one meeting, Control-click it in the sidebar of the Mimeet window and choose **Move to Trash**. To delete everything, see [Uninstall](uninstall.md).
