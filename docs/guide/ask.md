# Ask and Catch Me Up

Ask answers questions about your meetings: during a call about that call and your earlier meetings, and on the Home page about all of them. A written answer needs an Anthropic key or a Pokee key ([Models](models.md)); with neither, Ask shows what it found.

With a Pokee key, Isaac answers every question, in a call and on Home, and reads your meetings whole. Without one, Claude answers. Mimeet never switches between them on its own: if the service does not answer, Mimeet says why and shows what it found on your Mac.

## Ask during a call

1. Click the **Ask about this meeting…** field at the bottom of the meeting window.
2. Type your question and press Return. Shift-Return starts a new line.

The answer opens above the field. Close it with its ×.

Mimeet answers from the call first, then from the meeting's files, then from your earlier meetings. A line under the answer names the file it comes from, or says that the answer does not use the meeting's files.

<p align="center"><img src="img/after-ask-light.png" width="520" alt="An answer in the meeting window"></p>

**Quick Ask**, next to the field, asks a ready question in one click: *What are they asking me?*, *What did I promise?* or *What's still open?*

## Give Ask a file during the call

Click the paperclip next to the Ask field, or drop a file on the field. While Mimeet reads the file, a line above the field says so; then the line names the files Ask reads, for as long as the call lasts. Mimeet reads PDF, Word, Excel (.xlsx), PowerPoint (.pptx), text and Markdown files. Folders are not accepted here: add them on the meeting page before the call ([Meetings and notes](meetings.md)).

## Mark a moment

Click the bookmark next to the Ask field. The notes after the call include the marked moment.

## Catch Me Up

Click the clock next to the Ask field. Mimeet summarizes the last three minutes: what was said, what is still open and what was promised. The summary stays on screen for two minutes.

## Talk to Mimeet

Turn on Settings › General › **Keyboard shortcuts from any app**. Then, during a call:

1. Mute yourself in the call app.
2. Hold ⌃⌥⌘Space and speak.
3. Release the keys.

A question goes to Ask. Your Mac reads what you say by itself, in the 25 European languages listed in [Models](models.md). These short phrases, in English, are commands:

| Say | Mimeet |
|---|---|
| "Catch me up" or "What did I miss" | Summarizes the last three minutes |
| "Mark" or "Mark this" | Marks the moment for the notes |
| "Recording off" or "Stop recording" | Stops recording |
| "Recording on" or "Start recording" | Starts recording |

## Ask on Home, between calls

Type a question in the **Ask your meetings** field at the top of the Home page and press Return. Mimeet searches what was said, the notes, the promises and the files of all your meetings, and lists the sources under the answer. Click a source to open its meeting.

To narrow the search, name a time or a person: *yesterday*, *last week*, *in October*, *Anna*.
