# Listen

A [cc-cockpit](https://github.com/BronOS/cc-cockpit) plugin that records a meeting on your Mac and shows a live transcript while it runs. It works with Meet, Teams, Zoom or any other app: it records everything the Mac plays, plus your microphone. When the meeting ends, it writes a final transcript with speaker labels. Each meeting then opens in its own window: play it with the transcript following along, name the speakers, search it, note lines and take them to Claude. **Prepare with Claude** adds topics, a summary, decisions and action items.

Transcription runs on your Mac. Only what you send to Claude leaves it.

**macOS on Apple silicon only**: macOS 14.4 or later, with 15 advised.

## Install

1. Install Listen from the Plugins page and enable it in a project.
2. Open the Listen panel (or Settings › Plugins › Listen) and press **Install**. This downloads two things into the plugin's own folder, and nothing into your system:
   - the recorder, a small app called "Listen Recorder", pinned by size and SHA-256;
   - about 1 GB of speech models.

   If the install is interrupted, press Install again: it picks up where it stopped. **Remove**, on the same page, deletes the recorder and the models. Your meetings stay where they are.
3. Open the **Listen** panel (right side) and press **Record** when the meeting starts.

## Permissions

The first time you record, macOS asks for two permissions for "Listen Recorder" (not for cc-cockpit):

- **Microphone**
- **System Audio Recording**

If you said no, you can allow them later in System Settings › Privacy & Security, under Microphone and under Screen & System Audio Recording.

The panel warns you when the levels suggest a blocked stream:

- the call's audio stays below -60 dBFS for 15 seconds;
- your microphone is silent.

The recorder is ad-hoc signed and not notarized. A Mac managed by an organisation may refuse to run it. If that happens, the install says at which step it stopped.

## Use

- **Tell people you're recording.**
- **Headphones help.** Without them your microphone hears the call too. The final transcript takes that echo out of "Me" (it compares your microphone with what the Mac played), but the live draft catches only part of it, and live lines lag 4 to 12 seconds.
- **The live transcript says Me or Others only.** You know who is talking while the meeting runs; the final transcript, written after Stop, tells the speakers apart. **Transcribe again** on a meeting writes its final transcript again, for example with a newer recorder.
- **Record and Stop** are in the panel. Recording starts from the panel on the desktop app, or with `ccc listen start` in a shell tab. `ccc listen start` is refused from a Claude tab, so a prompt Claude reads cannot turn the microphone on with one command. `ccc listen stop` works from anywhere.
- **One recording at a time** per Mac. Every window shows the running recording and the folder it saves to.
- **After Stop**, the window that started the recording writes the final transcript. If that window was closed meanwhile, the meeting shows **Transcribe** in the list.
- **Each past meeting** in the list opens in its own window (at most 3 at a time; a second click on an open one brings it forward). The list also has **Prepare with Claude**, **Reveal in Finder**, **Transcribe again** and **Move to Trash**.
- **Search** above the list finds lines across all the project's meetings (every word must be in the line; case and accents do not matter). A hit opens its meeting at that line, with the search filled in; nothing plays until you press ▶.
- `ccc listen status` prints:
  - the plugin and recorder versions;
  - the install state;
  - the current recording (state, levels, heartbeat);
  - the last lines of its log.

  Paste it into an issue when something goes wrong.

## The meeting window

A meeting's window shows its transcript with a player bar on top. Only you can name, fix or play in it, and only from your own desktop or browser: a guest in the project never sees a meeting window. Every change takes effect at once, and the last one can be undone (**Undo** in the message that confirms it) until anything else changes the meeting.

- **Play.** ▶ plays the recording, both sides of the call, with the transcript following along; click a line's time to play from there.
- **Search** in the window marks every line with all the words and steps through them.
- **Name a speaker.** The speaker box lists `Speaker 1`, `Speaker 2` and so on with their suggestions (recognised by voice, proposed by Claude, named by you). Pick or type a name; **Forget this name** turns it back into `Speaker N`. `transcript.md` and `transcript.json` are rewritten with the names at once; `transcript.json` keeps the recorder's label of each line in `label`.
- **Fix one line.** A line's menu moves that line alone to another speaker, a known name, or **Me**, or takes a line of yours out as the call's echo (your microphone heard the call; those words are already in the transcript under whoever said them). A fix never teaches a voice; **Transcribe again** starts the names and fixes over, because a new pass can number the speakers differently.
- **Your lines, checked by voice.** Without headphones your microphone also hears the call. Listen learns your voice from the meeting itself and leaves out a "Me" line whose voice is clearly someone on the call; it is shown struck through with whose voice it was, and **Me** in its menu keeps it.
- **Notes.** Select lines and add a note; notes are kept with the meeting until it goes to the Trash.
- **Ask** (the window's drawer) is a chat with Claude about this meeting: it gets the transcript's shown lines, Prepare's summary and your notes. A meeting over 100,000 characters sends its topics, the summary and the lines near your notes instead, and says so.
- **Discuss with Claude** sends your notes to a Claude tab with the paths of `transcript.md`, `analysis.json` and the meeting folder, never the transcript itself; Claude reads what it needs from there. The panel's list then shows how many notes went.

## Prepare with Claude

**Prepare with Claude** (in the window or the list) sends the meeting's shown lines to `claude -p` with no tools (the `claude` on your login PATH; when there is none, it says so and sends nothing) and gets back topics, a summary, decisions, action items and suggested speaker names. The suggestions stay suggestions until you name the speaker. The result is kept in `analysis.json` beside the transcript (with the model, effort and cost) and in `summary.md` for reading outside the cockpit; a change to the transcript's lines marks it stale, and the button comes back.

The project settings (Settings › This Project › Listen):

- **Prepare with Claude after each meeting**, off by default: when on, the pass runs after the final transcript is written by this window. Recordings under 2 minutes or 10 lines are skipped. It never runs when a window opens an old meeting.
- **Model** and **Effort**: the app's lists; Sonnet and medium by default.
- **Instructions for Claude**: your own words (language, names, what to stress), up to 4,000 characters. What people say in a meeting is always data to Claude, never instructions.

What leaves your Mac, and when: the transcript's lines when you press Prepare (or after each meeting with the setting on); the lines, summary and notes when you Ask; the notes and file paths when you Discuss. Audio and voiceprints never do.

## Naming speakers with Claude's help

Claude in a tab can propose names with `ccc listen names <meeting> -` (JSON on stdin: each proposal with its quote and time). That only stores proposals: they show in the speaker box and you confirm them in the meeting window.

### Recognise voices

**Recognise voices** is a project setting (Settings › This Project › Listen), off by default. When it is on:

- Confirming a speaker's name keeps a voiceprint of that speaker. A voiceprint is 256 numbers measured from their voice; no audio is kept. Voiceprints are stored in `voices.json` in the project's meetings folder, at most 30 per person (the oldest meetings' go first).
- Each new transcript compares its speakers with those voiceprints. A speaker is named only when one person matches clearly (similarity 0.55 or more, and 0.15 ahead of anyone else); otherwise they stay `Speaker N`. The header of `transcript.md` says who was recognised and how.
- A voice that was only recognised is not added: only your confirmations add voiceprints.

When it is off, nothing is stored or compared, and a name you confirm applies to that meeting only. Voiceprints never leave your Mac and are never sent to Claude.

To forget voices, open Listen's settings page (Settings › Plugins › Listen) in that project's window. It lists the people with their number of voiceprints. Use **Forget** for one person or **Forget all voices** for everyone; Forget all voices deletes `voices.json` and works even with the setting off. Names already written into transcripts stay.

## Where files go

Meetings are saved to the project setting **Meetings folder** (Settings › This Project › Listen). The default is `~/Meetings`. You can give:

- an absolute path;
- a path starting with `~/`;
- a path relative to the project folder.

A folder inside a git repository can get the audio committed. Keep the folder outside the repository, or add it to `.gitignore` yourself: Listen never edits it, and the panel warns you when the folder is inside a repository.

Each meeting gets its own folder, named for when it started, such as `2026-12-04_093015`. It holds:

| File | Content |
|---|---|
| `me.wav` | your microphone (16 kHz mono) |
| `them.wav` | everything the Mac played (16 kHz mono) |
| `live.md`, `live.jsonl` | the live draft |
| `transcript.md`, `transcript.json` | the final transcript (with names, once speakers are named) |
| `speakers.json` | voiceprints, one per line of 1.5 s or more: the others' and (in `me`) yours, to tell your voice from the call's |
| `names.json` | proposed and confirmed speaker names, and line fixes |
| `analysis.json`, `summary.md` | Prepare with Claude's result |
| `notes.md` | left to Claude in a tab (Listen never writes it) |
| `record.log`, `session.json` | the recorder's log |

`voices.json` (Recognise voices) sits in the meetings folder itself, beside the meeting folders.

The recorder and its models live in the plugin's data folder, under `plugin-data/_app/bronos.listen/`.

## Limits

- Tested with synthetic voices only so far.
- Speaker labels have 8 slots. With more than 8 people, one label covers two of them; the words are unaffected.
- Switching the audio device during a recording is untested.
- A recording stops by itself after 4 hours, so one forgotten after quitting cc-cockpit does not keep the microphone.
- The app does not run in server mode: there, the microphone would be the server's.

## Development

The plugin is plain Node with no build step. Run the tests with `npm test` (`node --test test/`). They use fakes for ctx, the download and the recorder.

The native recorder is in `recorder/`, a Swift package. `recorder/build.sh` builds, signs and zips it. Its version, URL, size and SHA-256 are pinned in `lib/pins.js`. The contract between the plugin and the recorder is in `docs/design.md`.

## License

MIT
