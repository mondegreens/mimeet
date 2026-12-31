# Voice translation

Mimeet translates a call both ways while it happens:

- **Listen as**: you hear the other side in your language, with their own voice quietly underneath.
- **Speak as**: the other side hears you in their language, a few seconds after you speak.

Use either one or both. Every call starts untranslated; you switch each one in the meeting window at any moment.

<p align="center"><img src="img/translation-controls-light.png" width="520" alt="The Speak as and Listen as menus in the meeting window"></p>

## What you need

- Headphones, if you can. On your Mac's speakers Mimeet cancels the echo of the call and of the translation, so your microphone does not pick them up.
- Two keys: Anthropic translates and ElevenLabs speaks. The ElevenLabs account needs a paid plan: the stock voices come from its voice library, which other apps cannot use on its free plan. Paid plans start at $6 a month (December 2026). With a Soniox key as well, the translation comes sooner. See [Models](models.md).
- For Speak as, a virtual microphone, so your call app hears the translation instead of your real microphone. Mimeet uses BlackHole 2ch, a free virtual audio device by Existential Audio. Listen as works without it.

## Set it up

Voice translation is ready once both keys are in Settings › Keys. Open Settings › **Translation** for the rest:

1. For Speak as, install BlackHole 2ch with **Install BlackHole 2ch…**. It downloads the package from its maker, verifies it and installs it: you type your Mac password once, and no restart is needed. Don't do it during a call, because the Mac's sound stops for a second while it installs. A green check beside **Virtual microphone** says it is there.
2. In your call app, choose **BlackHole 2ch** as the microphone: in Zoom under Settings › Audio › Microphone, in Google Meet under Settings › Audio › Microphone. This changes nothing for other apps, and Mimeet keeps hearing your real microphone. In Google Meet, turn off Studio sound in the same place, and ask the other side to do the same: it can cut out quiet words. Leave the call app's own echo cancellation as it is.
3. Under **Devices**, **Headphones** and **Microphone** stay on **System Default** unless you want other ones. The microphone is then the one your Mac uses when the call starts, for the whole call; Mimeet plays where your call app plays, also when you put headphones on or take them off during a call. **Call app** stays on **Automatic** unless more than one app uses your microphone and speakers.

To hear how it sounds before a call, click **Try the Translation…** in Settings › Translation or on the last page of setup. Say a sentence, press **Stop**, and Mimeet shows what it heard, shows the translation and says it aloud. The recording goes to your services like the words of a call, costs as much as a few seconds of a translated call, and is deleted from your Mac right after. It shows that your keys and the voice work; the microphone of your call app is still yours to choose.

<p align="center"><img src="img/translation-settings-light.png" width="520" alt="Settings › Translation"></p>

## Translate a call

When the other side speaks another language than yours, the meeting window says so and asks one question. It offers **Listen as** your language or, if you chose **Be understood** in setup and your call app uses BlackHole 2ch, **Speak as** theirs. One click turns it on. Nothing starts by itself. **Not Now** puts the offer away for this call; after two for the same language it does not come back. Mimeet offers the languages of your last translated call; before that, the one you chose in setup.

The toolbar in the meeting window has the same two as menus, for any language:

- **Speak as**: the language the other side hears you in. **Off (Your Voice)** sends your own voice.
- **Listen as**: the language you hear them in. **Off (Original Audio)** plays them as they are.

Both menus list the most used languages first; the others the voice can speak are under **More Languages**. A menu names a language only once you can hear it; until then it shows the language with "…". If a switch does not work, the window says why. When Speak as says that your call app uses another microphone, choose **BlackHole 2ch** as the microphone in the call's audio settings; you can do it during the call.

You and the other side can speak any language your speech service recognizes.

When the translation falls behind the speaker, the window shows by how much, and the voice goes a little faster until it has caught up.

When someone speaks over a translated voice, it gets quieter at once. If they go on, it stops between two words, waits for up to six seconds, and goes on from the same place, quietly for as long as they speak. This works both ways: for the other side over your translation, and for you over theirs. A short "yes" does not stop it.

While anything of your translation is left to say, the **Speak as** menu shows **Still playing**: a missing answer may only mean that they are still listening.

When the other side already speaks your language, Mimeet plays them as they are after the first phrase or two, and translates again when they change the language.

If your headphones disconnect, the call and the translation go on through the output your call app moves to.

Translate each direction once. If you both use Mimeet, each turn on **Listen as** and leave **Speak as** off: each of you hears your own language, and nothing is translated twice. If the other side translates with another tool, agree who translates which direction: a translation of a translation loses meaning, and you may hear a phrase twice.

A translation never replaces the voices: the real voice stays quietly under it, so you both know at once when somebody speaks, pauses or laughs. While a translation is on, its volume stands beside it in the meeting window. The slider sets it, and the speaker button turns it off and on. In a narrow window, click the speaker to see the slider. It works at once, and Mimeet keeps it for the next call.

- **Their own voice**, beside Listen as: how loud you hear the other side under the translation.
- **Your own voice**, beside Speak as: how loud the others hear you under the translation. You do not hear it yourself, so ask them. When they translate you on their own Mac, they set it there.

When your call app uses BlackHole, the other side hears you only while Mimeet records. If you pause recording, they hear silence from you, and the meeting window says so: switch the call app back to your real microphone, or resume recording. Between calls, switch the call app back to your real microphone.

While you hold the talk key, your words stay out of the voice that goes through BlackHole. If your call app uses your real microphone, the other side still hears you: mute yourself in the call app.

## What the other side hears first

When you choose a language in **Speak as**, the other side first hears, in that language: "This call is recorded and translated by an AI voice. Is that okay?" With a copy of your own voice they hear: "This call is recorded and translated by an AI copy of my voice. Is that okay?" Your own words come right after it.

- Mimeet does not wait for an answer. You hear or read the reply like anything else they say; if they say no, click **Stop Recording**.
- They hear it once in each language of a call, also when you turn Speak as on in the middle.
- The transcript shows it in English, with its time, and says so if it was not heard. **Play Again** on that line repeats it, for example for someone who joined later.
- With Listen as alone, or when you only take notes, Mimeet cannot be heard in the call. It shows you a sentence to say yourself.
- To turn both off, use Settings › Translation › **Tell the others about the recording**.

Telling people is not the same as their consent: where the law asks for everyone's yes, ask before you record.

## Sound like yourself

By default the translation speaks in a stock voice. To be heard in your own voice in every language, record it once:

1. Open Settings › Translation and click **Record Your Voice…**.
2. In a quiet room, click the red button and read the text aloud as you would in a meeting. Mimeet stops by itself when it has enough, in about two minutes.
3. Select **This is my own voice** and click **Make My Voice**.

ElevenLabs makes the voice and keeps it in your ElevenLabs account; the recording is then deleted from your Mac. Your ElevenLabs plan has to include voice cloning.

Use your Mac's microphone or a USB microphone: a Bluetooth headset makes the voice sound muffled, and the window warns you if it is one.

**Use a Stock Voice Instead** goes back to the stock voice. It does not delete your voice from ElevenLabs: to delete it, remove it from the voices in your ElevenLabs account. **Stock voice** chooses the stock voice: **Automatic** matches the pitch of the voice it replaces, or pick **Lower voice** or **Higher voice**. Listen as always speaks in the stock voice; Speak as uses it until you record your own. The stock voices come from the ElevenLabs voice library, so the first time one speaks, ElevenLabs adds it to the voices in your account.

## Good to know

- The translation carries your words, not your tone.
- Names, numbers and rare terms are only as good as the speech recognition. Say them clearly.
- A phrase is translated while its speaker is still talking, a few words behind, as an interpreter does: with a Soniox key each
  part of a sentence as soon as it is finished, without one only long phrases.
- Where the other language needs another word order, a part waits for the next one, at the longest until the phrase ends. German
  into English is an example.
- Words already spoken cannot be taken back. Without a Soniox key the translation may add a short correction aloud when the end of a
  phrase shows that they were wrong.

## Turn it off

Choose **Off (Your Voice)** and **Off (Original Audio)** in the meeting window; every new call starts untranslated anyway. To remove BlackHole, follow the steps on the [BlackHole site](https://existential.audio/blackhole/).
