# Listen 0.3: known voices (design draft)

Status: agreed 2026-12-08 (Oleg: "yes, then … let's implement"; the open questions kept the draft's answers: off by
default per project, voices in the project's meetings folder, Claude proposes and the person confirms). Built for 0.3.0;
§6 "As built" overrides the sections before it. It extends `design.md` (D5: the final pass is
where accuracy matters) and keeps the live draft as it is (Me / Others).

## The problem

Names and quotes from the meeting in this document are invented stand-ins (the meeting was a work call); the numbers
are the measured ones.

The final transcript labels the others `Speaker 1..8` with Nemotron 3 Diarization. On Oleg's first real meeting
(2026-12-04, Teams, about 7 people besides him) it found 8 labels and made the classic mistakes: numbers instead of
names, and one label (`Speaker 7`) covering two people. Telling strangers apart in one mixed call stream is an unsolved
problem; no model fixes it alone. Two things the model does not know make it tractable:

- **Names are said in the meeting.** "Lena, anything from you?" "Nothing from me, Sam."
- **A daily meeting has the same people every day.** Recognising a known voice is a far easier problem than sorting
  strangers.

## What the experiment showed (2026-12-08, the 2026-12-04 meeting)

A voiceprint is FluidAudio's WeSpeaker v2 embedding (`DiarizerManager.extractSpeakerEmbedding`, 256 numbers, the
pyannote segmentation model plus `wespeaker_v2`, 13 MB together), one per transcript line of 1.5 s or more (the middle
10 s at most), compared by cosine similarity. 122 lines, about 10 s for the 25-minute meeting.

- **Same voice across the meeting.** Voiceprints learned from the first 12.5 minutes matched 43 of 45 second-half lines to
  their own speaker. The three main voices matched themselves at 0.86-0.97, anyone else at 0.41 or less. A speaker who
  joined only in the second half matched nobody (0.26), as a newcomer should.
- **Names from the text.** Every clue agreed: Speaker 1 is Sam (asks "Lena, anything from you?", is answered "…, Sam",
  "Okay, Sam, back to you"), Speaker 4 is Lena (answers to "Lena" four times), Speaker 3 is Ruth ("Ruth, what about you?"),
  Speaker 2 probably Tomas ("Tomas, a reminder for you…" "I'll send it tomorrow").
- **A Nemotron mistake caught.** Speaker 7's voice was close to both Sam (0.63) and Tomas (0.59). Line by line it split
  cleanly: the lines answering to Tomas ("I'll send it tomorrow", "it works without a change on our side")
  matched Tomas's voice at 0.65-0.69 against 0.21-0.32 for Sam's; the host's lines ("Anybody have anything else?",
  "Thanks, everybody", the reply to "a question to you, Sam") matched Sam's at 0.49-0.56 against 0.16-0.32. One
  line was ambiguous (0.38 / 0.48).

Limits of that evidence: one meeting, compared with itself (same day, same headsets); the answer key came from text clues,
not from someone listening. Across days (another headset, a cold, a bad connection) is untested: the first real check is
the next daily meeting matched against this one's confirmed names.

## How it works

### 1. Voiceprints: the recorder

The recorder only measures. After the final pass writes `transcript.json` (unchanged: `[{speaker, start, end, text}]`,
`speaker` is `Me` or `Speaker N`), `transcribe` computes a voiceprint for each of the others' lines of 1.5 s or more (the
middle 10 s at most) and writes `speakers.json` in the meeting folder:

```json
{ "model": "wespeaker_v2", "lines": [ { "index": 12, "seconds": 3.7, "voiceprint": [256 numbers, L2-normalised] } ] }
```

`index` is the line's position in `transcript.json`. The voiceprints of a meeting stay in its folder like its audio;
deleting the meeting deletes them. `prepare` adds the two diarizer models (13 MB) to `<home>/models`.

### 2. Known voices: one file per project

`voices.json` in the project's meetings folder (D2: the work project keeps its meetings, and so its colleagues, in its own
folder): `{ model, people: [{ name, samples: [{ meeting, seconds, voiceprint, at }] }] }`, the newest 10 samples per
person (a new headset is learned in a few meetings). Written only by the host, only from the person's confirmation
(below). A `model` other than the meeting's means no comparison: the plugin says the voices must be confirmed again.

### 3. Matching: the plugin, after every final pass and every confirmation

The host owns the names (pure functions in `lib/voices.js`, unit-tested). Inputs: `transcript.json`, `speakers.json`,
`voices.json` (when Recognise voices is on) and the meeting's `names.json` (below). Each of the others' lines has its
recorder label (`Speaker N`, kept as `label` once a name is written).

1. **Labels to people.** A label's voiceprint is the mean of its lines' voiceprints (by seconds). Each is compared with
   each person (the best of their samples). A pair counts at **0.55 or more** with a **margin of 0.15** over the label's
   next-best person; strongest pairs first. Otherwise the label stays `Speaker N`: a newcomer is never given a known
   name.
2. **Splits.** A line whose own voiceprint matches another known person by the same rule, and its label's person by less,
   moves to that person (the Speaker 7 case). Lines under 1.5 s (no voiceprint) keep their label.
3. **Merges.** Two labels matched to the same person both show that name.
4. Names the person confirmed for this meeting (`names.json` › `confirmed`, label to name) win over matching.

Unknown labels keep their recorder number (`Speaker 7`), so a label the person sees is the one they confirm.

The thresholds come from one meeting (own speaker 0.85-0.97, others under 0.45, split lines 0.49-0.69 against
0.16-0.32) and are deliberately conservative: an unnamed speaker is a nuisance, a wrong name is what D5 says must not
happen.

The host then rewrites `transcript.md` and `transcript.json` (names in `speaker`, the recorder's label in `label`, and
per named line `match`, the similarity). The header lists who was recognised: "Lena (voice 0.86), Sam (named here),
Speaker 5 (not recognised)". No audio or model is needed to do it again.

### 4. Naming: Claude proposes, the person confirms

Voiceprints of colleagues are biometric data, so only the person's click ever adds to `voices.json`.

- **Proposals.** Ask Claude's prompt gains a first step: name the speakers from the transcript's clues, each with its
  quote and time. Claude hands them to the plugin with `ccc listen names <meeting>` (JSON on stdin:
  `[{label, name, quote, time}]`). The command only stores them in the meeting's `names.json` › `suggested`; it never
  touches `voices.json` or `confirmed`. Refused for a meeting being recorded or transcribed.
- **Confirmation in the panel.** The transcript view shows each unnamed or suggested label with its proposals: "Speaker
  4: Lena? ("Lena, anything from you?" 01:16) [Confirm] [Other name…]". A click on a label in the transcript renames it
  too (names already in `voices.json` offered first). Confirm and rename are panel actions from the owner's view only
  (`from.access === 'owner'`), never from a guest, never from `ccc`.
- **What a confirmation does.** `names.json` › `confirmed` gets the label's name and the transcript is relabelled
  (no recorder run). With Recognise voices on, the label's voiceprint (its lines' mean) becomes a sample of the person
  in `voices.json`. A label matched by voice and left alone is not a confirmation: only clicks add samples.

### 5. The person's control

- A project setting **Recognise voices** (`recogniseVoices`, default off). Off: no `voices.json` is read or written,
  matching does not run, the naming UI only renames this meeting (names without voiceprints). Turning it on says what
  is stored and where.
- Settings page: the known people with their sample counts, **Forget** per person and **Forget all voices** (deletes
  `voices.json`).
- Nothing about voices leaves the Mac. Ask Claude sends the transcript (names included) as it does today, never
  voiceprints.

## Parts that change

- Recorder 0.3.0 (new pin, macOS asks for permissions once more): `prepare` adds the diarizer models; `transcribe`
  writes `speakers.json`. Nothing else.
- Host: `lib/voices.js` (matching, relabelling, `transcript.md` rendering), `voices.json` and `names.json` (one writer:
  the host; a confirmation is refused while the meeting is being transcribed), the `names` command, the panel's confirm
  and rename messages, the settings page's people list and Forget buttons, the `recogniseVoices` project setting.
- Panel: speaker chips and the proposal row in the transcript view.
- Ask Claude's prompt: the naming step.

## Test plan

1. The 2026-12-04 meeting: Oleg confirms Sam, Lena, Ruth, Tomas (and whoever else he knows) from the proposals.
2. His next daily meeting, transcribed with that `voices.json`: how many labels get the right name, how many stay
   unnamed, any wrong name (the number that matters). He checks by reading; a wrong name is reported with its line.
3. Thresholds move only on that evidence, with the numbers written here.

## 6. As built (0.3.0)

- **A label's name reaches a line only where a voice checked it.** Run on the 2026-12-04 meeting (names confirmed for
  five labels on its first half, the second half matched by the plugin): Speaker 7 took Sam as a label (0.65), and 27
  of the 79 lines named that way had no check of their own, among them short fragments of one sentence that, by the
  text around them, were most likely Lena's (inferred, not heard). So a voice-named label names a line only when the
  line's own voiceprint ranks that person first at 0.40 or more (one line scores below a label's mean: the host's lines
  0.47-0.52), or the line is within 10 s of such a line (gap between the lines). A line whose own voice ranks someone
  else first, or a short line far from a checked one, keeps `Speaker N`. After it: 62 of the half's 95 lines named; all
  95 read against the text's clues, no wrong name found; those fragments stayed `Speaker 7`. 0.40 and 10 s were tuned
  on that same half, so they carry the same limits as the rest of this evidence.
- **The header and the panel say what is left.** A voice-named label's lines left as `Speaker N` are counted (`left`):
  "Sam (Speaker 7, voice 0.65; 10 lines left as Speaker 7)", and the Speakers line lists both. The panel shows the
  count beside Confirm.
- **A sample leaves out other voices.** A confirmation's sample leaves out the label's lines whose own voice ranks
  another known person first at 0.40, unless every line does (then it is the person correcting a wrong match, and the
  whole label is the sample).
- **Per-line fixes (0.3.1, Oleg 2026-12-08: "sometimes it detects somebody as Me and i don't have any tool to re-pin
  it").** Each line of the transcript in the panel has a ⋯ menu. On a Me line: **Not me: the call's echo**. A wrong
  Me line is the call heard through the speakers, and its words are also in the call's own track under whoever said
  them, so the line is hidden (left out of `transcript.md`, and so of Ask Claude; kept in `transcript.json` as
  `hidden: "echo"`), never moved. On another speaker's line: **This was…** (the meeting's other labels and the known
  names), which moves that line only (`fixed: true` in `transcript.json`). **Undo** puts a line back. Fixes live in
  `names.json` › `lines` (index to `"echo"`, `{ label }` or `{ name }`), win over voices and confirmed names, are
  counted in the header ("Corrected by hand: …"), are refused when the line's text is not the one the panel showed,
  and start again with a new final pass, like the names. A fix never adds a voice sample, and a moved line leaves
  its label's sample. Owner only, like every naming action. The reverse mistake (the person's own words dropped as
  echo) has no fix: the words are not in the transcript.
- `ccc listen names <meeting> -` (the `-` reads stdin; a plain `stdin` would make `status` and `stop` wait on it).
- A sample carries its `label`: (meeting, label) is one sample, which a rename or Forget this name takes back. A
  confirmation needs a real meeting folder name (a sample under another name would be dropped at the next read).
- `names.json` is `{ suggested, confirmed, applied }`: `confirmed[label] = null` is Forget this name (no voice may name
  that label); `applied` is what the last relabel wrote, so the panel shows what the text shows.
- A new final pass of a meeting starts its proposals and confirmations again (the labels may be renumbered);
  `voices.json` is kept. The recorder removes an old `speakers.json` before measuring, and the host removes one older
  than the pass.
- Splits also apply to a label that matched no one as a whole (the Speaker 7 case), never to a confirmed or cleared one.
- With one known person the 0.55 bar alone decides (no next best for the margin).
- A `voices.json` of another model keeps no sample on a confirmation and says so.
- Known gaps: a confirmed name covers every line of its label, so confirming Speaker 7 as Sam names the fragments
  above Sam too (the person's word wins, design §3.4; the panel shows the left count before the click). Voices learned later reach an already transcribed meeting only at a confirmation there or Transcribe
  again; projects sharing one meetings folder share `voices.json` with no lock between their hosts.

## 7. "Me" lines by voice (0.4.0)

Oleg, 2026-12-09: "it still detecting "Me" mistacly in many times, that's brings me back to point 1, if the sample
works very good, it might be make sense to detect me by the same algo?". A "Me" line is the microphone; without headphones the mic also hears the call.
EchoGate (design.md D5) takes most of that out word by word, and what it keeps shows up as "Me" lines in other
people's words.

- **The recorder measures the "Me" lines too.** `speakers.json` gains `me`: a voiceprint per "Me" line of 1.5 s or
  more, taken from `me.wav` as recorded (echo included), with `mine`, EchoGate's share of that line's speech that
  survived taking the call out (null: no speech frame to judge). A key of its own, because an older plugin refuses a
  whole file whose `lines` name a "Me" line. The recorder only measures; the plugin decides.
- **The person's voice comes from the same meeting.** It is the mean of the "Me" lines with `mine` 0.7 or more (two
  lines and 5 s at least), leaving out every line that sounds like a call label (0.4 or more): the echo EchoGate kept
  can score as clear too, and enough of it made the mean the call's. With fewer, it is the mean of every such "Me"
  line, then only the lines within 0.5 of it, and then three lines are needed: with two, one may be the echo and each
  would vouch for the other. A line of the profile is judged against the profile without it. No `voices.json`, so it
  works with Recognise voices off.
- **The call's voices are this meeting's labels.** Each label's mean over its own lines (measured on `them.wav`).
- **The rule.** A "Me" line is left out when its voice is under 0.4 to the person's and 0.4 or more to a call label,
  0.15 over the person's. Otherwise it stays: a voice that is nobody on the call (a colleague in the room) is not
  echo.
- **What it rests on (the 2026-12-04 meeting, laptop speakers, on this Mac only).** The person's 19 measured "Me" lines
  scored 0.52 to 0.93 against their own voice (0.52 is one word) and 0.27 at most against any call label. The others'
  107 lines measured on the mic (what echo is), without the person talking over them: 0.28 at most against the
  person, the right call label first in 105, at 0.48 or more in 9 of 10. Planting those as extra "Me" lines (the
  call's own lines kept, as with real echo): all 120 planted, 115 left out, whether EchoGate's score was 0.3 or 0.8;
  40 planted, 38. None of the person's 19 lines was left out in any run. Before the profile left out call-like lines,
  40 planted at 0.8 found 23 and 120 found none. This is simulated echo: the meeting has no real wrong "Me" line under
  today's EchoGate, so the first real test is a meeting where the person saw them. One meeting, one room, one set of
  speakers: the thresholds carry its limits.
- **What the person sees.** `transcript.md` leaves the line out and says how many at the top ("Left out: N "Me" lines
  in the voice of someone on the call"); `transcript.json` keeps it with `hidden: "echo"`, `echoOf` (the call label)
  and `match`. The panel shows it struck through with whose voice it was, and its ⋯ menu offers **It was me**
  (`names.json` › `lines` › `"me"`, which keeps the line; Undo leaves it out again). Fixes still start again with a
  new final pass, "It was me" included (point 3 of that message, left alone on Oleg's call: "i think this problem will
  gone"). The voice check runs again on every pass, so an echo line it catches is caught again; one it got wrong (the
  person's own line left out) is left out again after Transcribe again until "It was me" is pressed again.
- **Not covered.** A "Me" line under 1.5 s has no voiceprint and stays as EchoGate left it (8 of the 27 "Me" lines of
  the 2026-12-04 meeting; EchoGate's own notes describe leftover echo as single words, so this may be a good part of
  what remains). A long line mixing the person's words and echo is judged as one voice: the person's words usually
  win it, so it stays. Meetings transcribed before 0.4.0 have no `me` voiceprints: Transcribe again measures them
  (and starts that meeting's names and fixes over).

## 8. Playing a line (0.4.0)

Oleg, same message: "it could be i already don't remember by hard who saied that. Is there any chance to find in
recorded audio file this timestamp and play it?"

- Each line of the transcript in the panel has a **▶** (while `me.wav` or `them.wav` is still there). The host reads
  the line's span (0.3 s more on each side, 30 s at most) from both files by byte range, mixes them, raises a quiet
  stretch (up to 4x) and sends 16-bit samples in parts of 10 s (`audio { id, part, parts, rate, data }`; a panel
  message is capped at 1 MiB). The page plays them through Web Audio: its CSP has no `media-src`, so an `<audio>`
  element could not load them. The WAV chunks are walked (the recorder's files carry JUNK and FLLR before `data`), and
  a `data` size the file does not have (a recording cut short) is read as far as the file goes.
- Owner only, like every panel action; a guest's page gets nothing of the recording. A link in place of a WAV file is
  not read.
- Not checked by a test: that sound comes out of the real panel (the headless browser has no audio device). The page
  starts its `AudioContext` inside the click, as browsers require.
