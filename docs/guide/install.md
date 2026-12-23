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

Mimeet sets up four background helpers (the recorder, the Mac's own speech, the part that talks to your services, and the menu bar item; macOS may show a "Background Items Added" notice) and opens the setup window. Its speech and search models (about 1.5 GB) download in the background while you go through the pages; the line at the bottom of the window shows the progress. Nothing else is installed unless you turn on Speak as, which installs a virtual microphone with your Mac password ([Voice translation](translation.md)).

1. On the welcome page, click **Get Started**.
2. On *What do people call you?*, type every name people use for you, separated by commas, for example *Alexander, Alex, Sasha*. Mimeet labels your lines with them and knows when a question is meant for you. Click **Continue**.
3. On *Connect your services*, paste the keys you have, or click **Skip for Now**: Mimeet transcribes on your Mac without them, in 25 European languages. **Get Key** opens each service's key page, and **Check Keys** tests what you pasted. See [Models](models.md).
4. On *Let Mimeet hear your calls*, click **Allow…** next to Microphone and choose **Allow** when macOS asks. Then click **Check** next to System audio: Mimeet plays a tone you cannot hear and listens for it. If macOS asks for system audio recording, allow it. When both say Allowed and Working, click **Continue**.
5. On *You're all set*, click **Open Mimeet**.

<p align="center"><img src="img/setup-keys-light.png" width="480" alt="The setup window on the keys page"></p>

Mimeet now lives in the menu bar as Mimi, a small face: an outline while recording is off. When a call starts, it asks "Record this call?" first.

If a check fails, the page says what to fix and offers **Open System Settings**. To go through setup again later, choose Settings › General › **Run Setup Again**.

Next: [Your first call](first-call.md).

## Update

1. Click Mimi in the menu bar and choose **Quit Mimeet**.
2. Download the new version and drag it onto Applications. Choose **Replace**.
3. Open Mimeet once. It sets itself up again from the new copy. During a recorded call it waits: open it again after the call.

