# Install Mimeet

Setup takes about five minutes. You need:

- A Mac with Apple silicon (M1 or later). To check, choose Apple menu › **About This Mac**: the **Chip** line names an Apple M chip.
- macOS 14.2 or later.

On an Intel Mac, Mimeet opens a window that says it needs Apple silicon, and installs nothing.

There is no iPhone or iPad version: iOS does not let an app hear another app's call or speak into it.

## Download

1. Download `Mimeet-<version>.dmg` from [GitHub Releases](https://github.com/mondegreens/mimeet/releases).
2. Open it and drag **Mimeet** onto **Applications**.

   <p align="center"><img src="img/install-drag.png" width="480" alt="The Mimeet disk window: drag Mimeet onto Applications"></p>

Mimeet runs only from an Applications folder (the Mac's or your own). If you open it from anywhere else, it asks you to move it first.

## Open it the first time

Mimeet is signed and notarized by Apple. The first time you open it, macOS says it is an app downloaded from the internet and
asks whether to open it: click **Open**.

## Set it up

Mimeet sets up four background helpers (the recorder, the Mac's own speech, the part that talks to your services, and the menu bar item; macOS may show a "Background Items Added" notice) and opens the setup window. Its speech and search models (about 1.5 GB) download in the background while you go through the pages; the line at the bottom of the window shows the progress. Nothing else is installed unless you ask for Speak as, which needs a virtual microphone with your Mac password ([Voice translation](translation.md)).

1. On the welcome page, choose what you want first: **Understand the others**, **Be understood** or **Notes only**. For the first two, check **My language**. Click **Get Started**. It decides what setup shows and whether a call offers translation; every feature stays available whatever you choose.
2. On *What do people call you?*, your first name is already filled in. Add every name people use for you, separated by commas, for example *Alexander, Alex, Sasha*. Mimeet labels your lines with them and knows when a question is meant for you. Click **Continue**.
3. On *Connect your services*, add the keys you have. Voice translation needs two, ElevenLabs and Anthropic, each from a paid account; a Pokee key answers Ask; Soniox, under **More speech services (optional)**, brings the translation sooner. For each one, click **Get Key**, copy the key on the page that opens, come back and click **Paste**: Mimeet checks the key and saves it. With no key, click **Continue Without Keys**: Mimeet transcribes on your Mac, in 25 European languages, and you can add keys later in Settings › Keys. See [Models](models.md).
4. On *Let Mimeet hear your calls*, click **Allow…** next to Microphone and choose **Allow** when macOS asks. Then click **Check** next to System audio: Mimeet plays a tone you cannot hear and listens for it. If macOS asks for system audio recording, allow it. When both say Allowed and Working, click **Continue**.
5. *You're all set* says what is left before your first translated call, if anything. If you chose **Be understood**, install the virtual microphone here with **Install BlackHole 2ch…**. Click **Open Mimeet**.

<p align="center"><img src="img/setup-keys-light.png" width="480" alt="The setup window on the keys page"></p>

Mimeet now lives in the menu bar as Mimi, a small face: an outline while recording is off. When a call starts, it asks "Record this call?" first.

If a check fails, the page says what to fix and offers **Open System Settings**. To go through setup again later, choose Settings › About › **Run Setup Again**.

Next: [Your first call](first-call.md).

## Update

To see whether a newer version is out, press **Check for Updates** in Settings › General. With **Check for updates automatically** on (it is
off at first), Mimeet asks once a day, never during a call, and Home tells you of a newer version. Mimeet never downloads or installs one by itself.

1. Click Mimi in the menu bar and choose **Quit Mimeet**.
2. Download the new version and drag it onto Applications. Choose **Replace**.
3. Open Mimeet once. It sets itself up again from the new copy. During a recorded call it waits: open it again after the call.

