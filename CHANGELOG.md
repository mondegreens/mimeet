# Changelog

All notable changes to Mimeet are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
versions follow [Semantic Versioning](https://semver.org/).

## [0.1.2] - 2026-12-30

**If you use voice translation, update before 31 December 2026.** On that day ElevenLabs withdraws the stock voices the earlier versions use.

The translated voice now keeps up with the speaker and gives way when somebody talks. Mimeet also has a new look and a shorter setup, can
check for updates, and goes on with a call after a restart.

### Added

**Voice translation**
- With a Soniox key, the translation starts while the person is still speaking. Without one, or in a language Soniox does not list, only
  long phrases start early.
- The translated voice gets quieter when its listener makes a sound. If they keep talking, it stops between two words and later goes on
  from the same place. A short "yes" does not stop it.
- You hear the other side's own voice quietly under the translation, and with Speak as they hear yours. Each has its own volume in the
  meeting window, down to off.
- People who already speak your language are played as they are.
- With Speak as on, the others first hear in their language that the call is recorded and translated by an AI voice. When you only record,
  Mimeet gives you a sentence to say or paste into the chat. Both can be turned off in Settings › Translation.
- **Try the Translation…** in setup and in Settings: say a sentence and hear it in another language before your first call.
- When the other side speaks another language, the call's window offers the translation. It starts only when you click.
- **Speak as** shows **Still playing** until the others have heard your translation to the end.

**Recording and setup**
- Several people in one room: in a recording you begin with **Start Now**, Mimeet tells the voices at your microphone apart. You say which one
  is you and name the others. This needs an ElevenLabs or Soniox key.
- Setup asks what you want first (to understand the others, to be understood, or notes only) and shows what that needs.
- A key takes one click: **Paste** checks it with its service and saves it. Text that cannot be a key is not sent anywhere.
- Settings › General › **Check for Updates**. A daily check is there too, off until you turn it on.
- The window says when the others cannot hear you through BlackHole, and when the speech models are not on this Mac yet.

### Changed
- Mimeet has the colours of its site, and every speaker has their own. Settings › General › **Look** › **Classic** brings the earlier look back.
- Settings is a window you can resize, with its pages in a list. Your names and the meetings folder are under **Meetings**; the logs, setup
  and the removal of Mimeet are under **About**.
- Listen as and Speak as have new stock voices. They come from ElevenLabs' voice library, which needs a paid ElevenLabs plan. **Check Keys**
  says when a key is on the free plan.
- The translated voice keeps the speaker's pace, up to 1.2 times its usual speed.
- Voice translation costs less: what was said earlier in the call is read from Claude's cache.
- When ElevenLabs refuses to speak, Mimeet says why: the voice is gone, the credit is used up, or your plan does not allow it.

### Fixed

**Voice translation**
- The voice says the numbers that are written. In many languages it could say another number while the text on screen was right.
- When both people speak at once, the other side's words and numbers are no longer cut out.
- Phrases are no longer held back because of a number written in words, or a word such as "plan" in the meeting's title.
- The last phrase of a turn is no longer said twice when both sides use Mimeet.
- A word with two meanings is translated by what both people have said.
- When a speech service repeats one word over and over, Mimeet drops the repeats and hears that part again.
- The red warning beside **Speak as** and **Listen as** goes away once its reason is over, and a phrase that was spoken whole is no longer
  marked "translation cut short".

**Sound and recording**
- Bluetooth headphones: calls are recorded without a break, putting them on or taking them off does not stop the recording, and changing the
  microphone during a call no longer silences you.
- The other side is heard when two copies of the browser are open. A microphone or a call that gives no sound is tried again.
- The microphone you choose in Settings › Translation is the one that is transcribed and translated.
- When the call listens to BlackHole, your voice goes there, whichever virtual microphone is in Settings.
- **Start Now** records a call that is already going on, also after you answered Not Now.
- When Mimeet restarts during a call, the transcript goes on and the names you gave stay.

**Transcript, notes and Ask**
- One person stays one speaker when you turn a translation on or off, and every voice has its own row and name again.
- The notes are written from the whole transcript. Before, most of a long call reached them as short summaries.
- Without an Anthropic key, Home says that the notes wait for the key.
- Ask no longer drops correct numbers, dates and file names from its answers
  ([#3](https://github.com/mondegreens/mimeet/pull/3), thanks to [Pedro E. Rodriguez](https://github.com/perodriguezl)), and gives the time
  of a line in your local time.
- "By Friday" in a reminder is counted from the day of the call.
- With an ElevenLabs or Soniox key, dictation on Home writes in the language you speak.

**Cost and privacy**
- The price of a call includes voice translation and all speech recognition. Calls you already have show the right price too.
- What voice translation keeps while it works is deleted after the call, or at the next start after a crash, and Time Machine does not copy
  it. Before, the words stayed on your Mac.
- A recording of your own voice that you did not finish is deleted.

### Security
- ws, the library behind the connections to the speech and voice services, is updated to 8.23.4. It closes two weaknesses that let a server
  crash Mimeet or fill its memory ([GHSA-w7p6-25gg-jppr](https://github.com/advisories/GHSA-w7p6-25gg-jppr),
  [GHSA-rx28-c24h-x234](https://github.com/advisories/GHSA-rx28-c24h-x234)).

## [0.1.1] - 2026-12-23

### Added
- The full license texts of the third-party software inside the app, in `Mimeet.app/Contents/Resources/licenses/`.

## [0.1.0] - 2026-12-23

The first public release.

### Added
- Asks "Record this call?" when an app uses your microphone and speakers; records both sides with no bot in the call.
- A live transcript of both sides: on your Mac in 25 European languages with no keys, or with your ElevenLabs key (Soniox as a
  backup) in many more.
- Notes after the call: a summary, decisions, who promised what and by when, what is still open, and people notes.
- Ask, during a call and on Home, over the call, its files and your earlier meetings, with Claude or Pokee.
- Voice translation both ways, Listen as and Speak as, in more than 100 languages; Speak as in your own voice, made with
  ElevenLabs.
- Keys and settings carried to another Mac in one file locked with a passphrase.
- Signed with an Apple Developer ID and notarized by Apple.

[0.1.2]: https://github.com/mondegreens/mimeet/releases/tag/v0.1.2
[0.1.1]: https://github.com/mondegreens/mimeet/releases/tag/v0.1.1
[0.1.0]: https://github.com/mondegreens/mimeet/releases/tag/v0.1.0
