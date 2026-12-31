# Meetings and notes

Every recorded call becomes a meeting in the Mimeet window. You can also prepare a meeting before the call, so Mimeet knows who will be there and which files matter.

## The Mimeet window

Open it from Mimi in the menu bar › **Open Mimeet**, or press ⌘0.

- **Home** shows **Ask your meetings**, **Start Now**, the meetings coming up, the promises others made to you (**Owed to You**) and your recent meetings.
- The sidebar lists meetings under **Now**, **Upcoming**, **Not held** (prepared, but no call came) and **Past**.

## Prepare a meeting

Either way works:

- Type a sentence in the **Plan a meeting** field on Home, for example *Thursday 3 pm with Anna from Fund, budget review*, and press Return.
- Click the pencil icon (New Meeting) at the top of the sidebar, or press ⌘N.

On the meeting page, fill in what you know. It saves as you type.

- **When**, **Length** and **Call app**: Mimeet opens this meeting when that app's call starts around that time.
- **People**: name, role and organization. **Add Person** adds a row.
- **Goal**: what you want from the meeting. It helps the speech services and Ask.
- **Files**: drop files or folders, or click **Choose Files…**. Mimeet reads them before the call, so Ask and the notes can use them.

**Start Now** starts recording this meeting at once. Under the **More** button (…), **Discard** drops a new meeting and **Move to Trash** deletes a saved one.

## Prepare meetings from your calendar

On Home, click **Use My Calendar** and allow access when macOS asks. Mimeet prepares a meeting for each upcoming event in the Calendar app that has other people or a call link, with its title, time, people and the first line of the event's notes as its goal. It never attaches files by itself: add the files you want on the meeting's page. **Refresh** reads the calendar again.

## The notes after a call

With an Anthropic key, the notes appear in the meeting window shortly after the call:

- **Summary** of the call.
- **Decisions**.
- **Who promised what**, and by when. Tick a promise when it is done. The Reminders button next to each of your own promises adds it to the Reminders app.
- **Still open**: questions and promises still waiting on someone.
- **Follow-up, ready to send**: a drafted message to the others, which you send yourself.
- **People notes**: what Mimeet learned about each person, kept for your next meeting with them. **Undo** removes a note you don't want kept.

The switch at the top shows **Transcript** instead of the notes. **Copy Notes** copies the notes (**Copy Transcript** on the Transcript view); **More** › **Open Meeting Folder** shows the files.

Without an Anthropic key, the meeting has its transcript, and the notes are written once you add the key. If Anthropic refuses to write them, for example when the account is out of credit, the meeting's page says why: add credit and click **Try Again**. A new key writes them by itself.

## Where meetings are stored

Every meeting is a folder in your meetings folder: `~/meetings` unless you chose another in Settings › Meetings › **Meetings folder** (**Change…**, **Show in Finder**). The notes are in `after.md`, the transcript in `live/transcript.jsonl`.

To delete a meeting, Control-click it in the sidebar and choose **Move to Trash**.
