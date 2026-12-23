# Voice translation

Mimeet translates a call both ways while it happens:

- **Listen as**: you hear the other side in your language.
- **Speak as**: the other side hears you in their language, a second or two after you speak.

Use either one or both. Every call starts untranslated; you switch each one in the meeting window at any moment.

<p align="center"><img src="img/translation-controls-light.png" width="520" alt="The Speak as and Listen as menus in the meeting window"></p>

## What you need

- Headphones, if you can. On your Mac's speakers Mimeet cancels the echo of the call and of the translation, so your microphone does not pick them up.
- Two keys: Anthropic translates and ElevenLabs speaks. See [Models](models.md).
- For Speak as, a virtual microphone, so your call app hears the translation instead of your real microphone. Mimeet uses BlackHole 2ch, a free virtual audio device by Existential Audio. Listen as works without it.

## Set it up

Voice translation is ready once both keys are in Settings › Keys. Open Settings › **Translation** for the rest:

1. For Speak as, install BlackHole 2ch with **Install BlackHole 2ch…**. It downloads the package from its maker, verifies it and installs it: you type your Mac password once, and no restart is needed. Don't do it during a call, because the Mac's sound stops for a second while it installs. The page shows **Installed** when it is done.
2. In your call app, choose **BlackHole 2ch** as the microphone: in Zoom under Settings › Audio › Microphone, in Google Meet under Settings › Audio › Microphone. This changes nothing for other apps, and Mimeet keeps hearing your real microphone. Leave the call app's own echo cancellation and noise suppression as they are.
3. Under **Devices**, **Headphones** and **Microphone** stay on **System Default** unless you want other ones; Mimeet then plays where your call app plays, also when you put headphones on or take them off during a call. **Call app** stays on **Automatic** unless more than one app uses your microphone and speakers.

<p align="center"><img src="img/translation-settings-light.png" width="520" alt="Settings › Translation"></p>

## Translate a call

The toolbar in the meeting window has two menus:

- **Speak as**: the language the other side hears you in. **Off (Your Voice)** sends your own voice.
- **Listen as**: the language you hear them in. **Off (Original Audio)** plays them as they are.

Both menus list the most used languages first; the others the voice can speak are under **More Languages**. A menu names a language only once you can hear it; until then it shows the language with "…". If a switch does not work, the window says why. When Speak as says that your call app uses another microphone, choose **BlackHole 2ch** as the microphone in the call's audio settings; you can do it during the call.

You and the other side can speak any language your speech service recognizes.

When the translation falls behind the speaker, the window shows by how much. It never speeds the voice up to catch up.

If your headphones disconnect, the call and the translation go on through the output your call app moves to.

Translate each direction once. If the other side also translates (with Mimeet or another tool), agree who translates which direction: a translation of a translation loses meaning.

When your call app uses BlackHole, the other side hears you only while Mimeet records. If you pause recording, they hear silence from you, and the meeting window says so: switch the call app back to your real microphone, or resume recording. Between calls, switch the call app back to your real microphone.

While you hold the talk key, your words stay out of the voice that goes through BlackHole. If your call app uses your real microphone, the other side still hears you: mute yourself in the call app.

## Sound like yourself

By default the translation speaks in a stock voice. To be heard in your own voice in every language, record it once:

1. Open Settings › Translation and click **Record Your Voice…**.
2. In a quiet room, click the red button and read the text aloud as you would in a meeting. Mimeet stops by itself when it has enough, in about two minutes.
3. Select **This is my own voice** and click **Make My Voice**.

ElevenLabs makes the voice and keeps it in your ElevenLabs account; the recording is then deleted from your Mac. Your ElevenLabs plan has to include voice cloning.

Use your Mac's microphone or a USB microphone: a Bluetooth headset makes the voice sound muffled, and the window warns you if it is one.

**Use a Stock Voice Instead** goes back to the stock voice. It does not delete your voice from ElevenLabs: to delete it, remove it from the voices in your ElevenLabs account. **Stock voice** chooses the stock voice: **Automatic** matches the pitch of the voice it replaces, or pick **Lower voice** or **Higher voice**. Listen as always speaks in the stock voice; Speak as uses it until you record your own.

## Good to know

- The translation carries your words, not your tone.
- Names, numbers and rare terms are only as good as the speech recognition. Say them clearly.
- The translation comes phrase by phrase: each phrase is translated once its speaker finishes it, so a long phrase starts later
  than a short one. Nothing a speaker has not finished is ever spoken.

## Turn it off

Choose **Off (Your Voice)** and **Off (Original Audio)** in the meeting window; every new call starts untranslated anyway. To remove BlackHole, follow the steps on the [BlackHole site](https://existential.audio/blackhole/).
