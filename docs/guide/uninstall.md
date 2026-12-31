# Uninstall

## Remove Mimeet

Open **Settings** › **About** and choose **Uninstall Mimeet…** (the same command is in the Mimeet menu). Mimeet stops its
background helpers, resets its microphone, system audio, calendar and Reminders permissions, deletes its preferences, and moves
the app to the Trash. You choose what else goes:

- **Settings, speech models (about 1.5 GB) and logs**: checked.
- **Keys in your keychain**: checked.
- **Meetings and notes**: not checked. When you check it, only what Mimeet made in your meetings folder goes; your own files
  there stay.

What you choose here goes to the Trash with the app, so you can put it back until you empty it. Keys and preferences are deleted at once.

If you installed BlackHole 2ch for Speak as, it stays: it is its maker's driver, and other apps may use it. To remove it, first
switch any call app whose microphone is BlackHole 2ch back to your real microphone, then follow the steps on the
[BlackHole site](https://existential.audio/blackhole/).

If you made your own translation voice, it stays in your ElevenLabs account until you delete it there.

## Or drag it to the Trash

You can also drag Mimeet from Applications to the Trash, as with any app. Within about 20 seconds (not during a recorded call) Mimeet
notices, stops its background helpers and quits. Your meetings, settings, speech models, keys and permissions stay; Put Back and open it, and it
works again. To remove them later, delete:

- `~/meetings` (or the folder you chose) for your meetings;
- `~/Library/Application Support/MeetingCopilot` and `~/Library/Logs/MeetingCopilot` for settings, models and logs;
- Mimeet's keys in the Keychain Access app (search for "Mimeet");
- Mimeet in **System Settings** › **Privacy & Security** › **Microphone**, **Screen & System Audio Recording**, **Calendars** and
  **Reminders**.

## If Mimeet will not open

In Terminal:

```bash
for n in bar engine localspeech capture; do launchctl bootout "gui/$(id -u)/io.meetingcopilot.$n" 2>/dev/null; rm -f ~/Library/LaunchAgents/io.meetingcopilot.$n.plist; done
```

Then drag Mimeet to the Trash. Your voice at ElevenLabs, if you recorded it, stays in your ElevenLabs account: delete it
there, under Voices.

`MeetingCopilot` and `meeting-copilot` are Mimeet's earlier name, kept inside the app so settings and keys carry over.
