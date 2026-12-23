# Troubleshooting

Start with Mimi in the menu bar. The first line of its menu says what Mimeet is doing, or what is wrong.

## macOS says Mimeet can't be opened

Mimeet is signed and notarized by Apple, so this means the file you have is incomplete or was changed on the way. Download the
dmg again from [GitHub Releases](https://github.com/mondegreens/mimeet/releases) and compare its SHA-256 with the one in the release
notes (`shasum -a 256 Mimeet-<version>.dmg` in Terminal).

## Nothing happens when I open Mimeet

Open it from an Applications folder (the Mac's or your own). If it cannot set itself up, a window says what failed.

If it still doesn't start, open System Settings › **General** › **Login Items & Extensions** and check that Mimeet is allowed to run
in the background, then open Mimeet again.

## "Record this call?" never appears

Open Mimi's menu. If it offers **Turn Recording On**, recording is off: choose it.

Mimeet treats it as a call when one app uses both the microphone and the speakers for about a second. To record without waiting, click **Start Now** on Home.

## The other side is missing from the transcript

Mimeet needs the system audio permission to hear the call. Check it in System Settings › Privacy & Security › Screen & System Audio Recording ([Permissions](permissions.md)). If it was turned off, turn it on there.

## My side is missing from the transcript

Check System Settings › Privacy & Security › Microphone, and that the right microphone is chosen in System Settings › Sound › Input.

## Their words show up in my lines

Their voice reaches your microphone. Wear headphones.

## Everyone in the room shows as "You"

People who share one microphone in a room are all heard as you.

## A speech service stopped working

The meeting window names the service and says why, for example a rejected key. Mimeet tries it again on its own. Meanwhile Soniox takes over if you have its key; otherwise your Mac transcribes.

To test your keys, click **Check Keys** in Settings › Keys.

## No notes after the call

The notes need an Anthropic key. Add it in Settings › Keys and click **Check Keys**. Notes for calls recorded without the key are written once you add it.

## My Mac is managed by my company

A Mac managed by an organization may not let you allow the microphone or system audio, or install the virtual microphone for
Speak as. If Allow does nothing or the switch stays off in System Settings, ask your IT team: Mimeet needs Microphone and System
Audio Recording access, and BlackHole 2ch for Speak as.

## Report a problem

Settings › General › **Open Logs** opens the logs. Open an issue at [github.com/mondegreens/mimeet/issues](https://github.com/mondegreens/mimeet/issues). Read a log before you attach it, and never attach transcripts or notes of other people's calls.
