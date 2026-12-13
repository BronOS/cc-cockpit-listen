# Listen 0.5: the meeting window (design)

Run 008, plan phase, 2026-12-13. Built from the lead's draft (`shared/design-draft.md`, its §9 holds Oleg's decisions
R1-R8 in his words) and three blind memos: architect-ivan (architecture), ux-diego (UX), ai-elif (the Claude pass and
samples). Where they disagree, the **Conflicts** section shows each side; Oleg's picks go to `decisions.md`, and until
then the sections below follow the lead's recommendation, marked **[C<n>]**.

Names, topics and quotes are invented stand-ins (Sam, Lena, Ruth, Tomas). The real test meeting is a work call: its
content never goes into a repo, a doc or a test.

## 0. Settled (Oleg)

R1 two recordings, mixed for listening only. R2 the Claude pass on a click, and automatically when a project setting
says so, with model and effort. R3 ticked clips add samples, capped per person, oldest dropped; a clip that is someone
else is re-assigned from the box. R4 the pass improves the tool (topics, summary, actions, name suggestions, which stay
suggestions until confirmed) with free-text instructions in the config; Discuss is the work (decide and plan in a
Claude tab); the panel's Ask Claude goes. R5 search in a meeting and across meetings. R6 no recognition work in 0.5.
R7 one release, 0.5.0. R8 playback at 1×. No Listen setting for Discuss's model (it opens on the person's default).

## 1. Shape

- **The panel** keeps Install, Record and Stop, the levels, the live lines, and the meetings list, which gains search
  across meetings (§6), Prepare with Claude, and per meeting Claude's title and the speakers' names (ux-diego). It loses
  the transcript view, naming, the line fixes and Ask Claude.
- **The meeting window**: an html overlay per meeting (`ctx.overlay.start`, `size: 'full'`, `notes: { key }`, manifest
  `"overlays": { "perView": true }`, drawn with a vendored, pinned copy of the overlay kit, as `cockpit.annotate`). A
  second click on the same meeting focuses it. Title and `about`: the meeting's date and time, never Claude's title
  (`about` is Discuss's `About:` line, outside the notes' data fence; that title comes from recognised speech).
- **App toolbar**: Prepare with Claude (`start` slot, only while there is no current pass) and core's Discuss. A toolbar
  button cannot open a menu, and `pressed` is shared by every view, so everything per view lives in the page.
- **Player bar** (sticky, page-drawn): ▶/❚❚, time, scrubber (topic starts marked above it, search hits ticked below),
  search with count, ˄ ˅ and ✕, the speaker filter, **Notes N** and **Ask** (open the kit drawer, which starts closed),
  and ⋯ (Transcribe again, Reveal in Finder (desktop only), Move to Trash).
- **Rail** (left, 220 px): Topics (a click jumps and plays), Speakers (name, talk time, ✓ confirmed), Suggested (§3).
  Under 1100 px it folds into Topics ▾ and Speakers ▾ in the bar; under 700 px the drawer is full width.
- **Transcript** (max 820 px): the Summary card at the top **[C4]**, then rows: time ▶, speaker, words, ⋯ on hover.
  Topic headings sticky.

```
Meeting · Fri 4 Dec 09:16  [Prepare with Claude]                  → Discuss with Claude ▾  ✕
▶ 03:12 ━━|━●━━|━━━━ 24:59 [Search  3 of 12 ˄˅ ✕] [All speakers ▾]   Notes 2 · Ask · ⋯
TOPICS        │ ▸ Summary · 4 actions · 2 decisions          │ (drawer, when open)
● Status 00:00│ STATUS AND UPDATES                            │  Notes | Ask
  Budget 07:40│ 00:08 ▶ Lena?      Nothing from me …          │
SPEAKERS      │▌03:12 ▶ Ruth       Tomas, did the quote …     │
  Ruth 6:10 ✓ │ 03:20 ▶ Speaker 3  Yeah.                ?     │
SUGGESTED     │           [↓ Back to 03:12]                   │
  Speaker 4 → Lena?  "Lena, anything…" ▶ [Confirm] [Not Lena]  │
```

The rendered mock-up (ux-diego, `shared/mockup.html` once approved) is what Oleg approves before the build.

## 2. Playback: Web Audio fed by the host (no core change)

All three agree; architect-ivan's numbers: a core `media-src blob:` change would need a cockpit release first, and since
the manifest has no minimum app version Listen would build both paths anyway; first sound after a mix, `afconvert` and
the whole blob shipped (seconds for 4 h, per copy); 25 MB per view. Web Audio: one round trip, ~2 MB.

- `new AudioContext({ sampleRate: 16000 })` (0.4.0 resamples each part on its own in a default-rate context: the joins
  can click). Parts on a fixed 10 s grid, asked by integer index, never float seconds. One fixed gain for the whole
  meeting (0.4.0's per-clip raise pumps between parts; it stays for a line's ▶ in the speaker box).
- Pull, not push: part n's `onended` asks for n+2 (20 s ahead). A request carries `{ epoch, index }`; a seek bumps the
  epoch and late parts are dropped. Unanswered for 3 s: "Stopped · Try again", never silence. At most 3 in flight per
  copy. Parts go to the asking copy only: playback is per view.
- Read-along position: part start + (`currentTime` − its scheduled time); the line by binary search over line starts.
- An AudioWorklet ring buffer is the fallback if joins still click (cc-plugin is a secure scheme).
- The mix: `me.wav` + `them.wav` as 0.4.0. On laptop speakers `me.wav` holds the call ~50 ms late (a slap-back); if
  Oleg hears it in the spike, mix `me.wav` in only inside "Me" lines.
- No audio (WAVs gone or links): the player is hidden, everything else works. A part failing mid-play stops with a
  notice. Closing the window stops the sound.

## 3. Transcript, naming, samples

- **Rows**: a click on the words plays from the line only when it leaves no selection (250 ms, so a double-click can
  select); the time ▶ always plays. ⋯ keeps 0.3.1/0.4.0's fixes (Not me: the call's echo, It was me, This was…, Undo);
  echo lines struck through with whose voice it was. A "?" (the host's own: a line a voice-named label left as
  `Speaker N`, or a line whose voice ranks someone else first) opens the speaker box on that line. No Claude `doubts`
  **[C5]**.
- **Everything applies on click, with Undo** **[C6]**: Esc closes the whole window before the page sees it, so there is
  no Save step anywhere. A toast "Speaker 3 is Ruth · Undo".
- **The speaker box** (a 420 px popover at the clicked speaker):
  1. Name, known names first; **Every line of Speaker 3 (41)** (primary: 0.3's Confirm, `names.json` › `confirmed`)
     and **This line only** (0.3.1's This was…, `names.json` › `lines`).
  2. Clips, longest first, 8 shown: ▶ (pauses the main player), time, first words, **Use as sample** (only on clips of
     **5 s or more** **[C7]**; shorter ones say why), **Not this speaker…** (**Me** first [D13], the other labels, known names, New name…;
     `fixLine`; the line leaves the list, "Moved to Tomas · Undo"). "2 of 3 picked"; a fourth tick is disabled with
     the reason.
  3. Footer: the name's source (Recognised by voice, Named by you, Suggested by Claude) and Forget this name.
  - States: Recognise voices off (no ticks, "Voices aren't kept (Settings › Listen)"); no voiceprints (a meeting
    transcribed before 0.3, like the 12-04 test meeting today: clips play, "Transcribe again to pick samples"); no
    audio (naming only); confirmed (name and ticks shown).
- **Me in every re-assign menu** (D13, Oleg: "whenever i can choose "This was..." or "Not this speaker" there also
  should be "Me""): the row ⋯'s This was… and the box's Not this speaker… both list **Me** first. A line moved to Me
  becomes a "Me" line by hand (`names.json` › `lines` › `"me"`, the same value as 0.4.0's It was me, so Undo and
  Transcribe again behave the same), counted in the header's "Corrected by hand". It never adds a voice sample: the
  person's voice is learned from the microphone (`design-voices.md` §7), and a call-track clip of it would teach the
  wrong recording. A ticked clip moved to Me takes its sample back, as any re-assign.
- **Suggestions** (R4): rows read "Lena?" in muted italics; the rail's Suggested group shows "Speaker 4 → Lena?", the
  clue line (its words and time, filled in by the host from the line, never text the model wrote) with ▶, **Confirm**
  (applies at once with Undo, then opens the box on the clips **[C6]**) and **Not Lena** (with Undo).
- **Samples** (R3, ai-elif's measurement): matching at 0.55 with a 0.15 margin held with single clips on same-day data
  (no wrong name; two voices' clips never above 0.47). Clip length decides recall, not safety: 3 random clips of 1.5-3 s
  named 53% of lines, of 5 s or more 76%. So:
  - a ticked clip is a sample of its own, `{ meeting, pass, label, start, end, seconds, voiceprint, at }`;
  - ticked clips replace that (meeting, label)'s automatic mean; nothing ticked keeps the automatic mean (R3: naming
    without listening still teaches the voice); at most 3 per (meeting, person);
  - **cap 30 per person, oldest by meeting date** (the folder name), not click time **[C8]**;
  - at tick time the host runs today's other-voice check: a clip that ranks another known person first at 0.40 or
    more warns "sounds like Ruth (0.62)" and still allows the tick (a bad tick is permanent under best-of matching);
  - re-assigning a ticked clip takes its sample back; it never adds one to the new speaker (tick it there);
  - `parseVoices`' read limit raised (200 people × 30 samples ≈ 14 MB). A 0.4 `parseVoices` reading a 0.5 file keeps
    10 and drops `line`: a downgrade loses samples (accepted, said in the changelog).

## 4. Notes, Ask, Discuss

- **The kit over rows**: an adapter implementing `RenderedDocument` (`root`, `text()`, `selection()`, `rangeOf()`; the
  kit uses nothing else, checked by architect-ivan). `text()` counts **the words only** (no times, names or headings,
  a virtual `\n` between rows), so a rename or a new analysis moves no anchor. Rows are never virtualised (2,700 rows
  for 4 h is fine); a filter hides rows, never removes them; no selection menu while a filter is on; `markNotes` after
  every redraw.
- **Anchors** gain `{ t, lineFrom, lineTo }` (inside the 2,048-character cap): a note that no longer locates after
  Transcribe again still jumps by time and shows its quote as text **[C9]**. Transcribe again warns first when the
  meeting has notes.
- A note's quote is built as `03:12 Ruth: …`, so Claude knows who spoke. Each Summary action item has **+ Note**
  (→ Noted ✓). The whole-meeting note sits at the Notes foot.
- **Notes are a queue for Claude**: Discuss sends all of the key's notes and removes them. The Notes header says so
  ("Notes go to Claude with Discuss, then leave this list"); after it, the panel row shows "2 notes sent to Claude".
- **Discuss** (R4: the work, Opus by the person's default): `onDiscuss` answers with the speech-is-data framing, the
  paths of `transcript.md`, `analysis.json` and the meeting folder, never the transcript itself (Discuss caps at 20,000
  characters); the app adds the notes as their own fenced part.
- **Ask** (the drawer's Ask tab, `handle.onAsk`): the transcript as `[#i mm:ss] Speaker: words` under the data framing.
  The app's cap is 100,000 characters, about **1¾ hours** (architect-ivan; not 2.5). Past it the host sends the
  topics, the summary and the lines near notes, never a cut tail **[C10]**.
- **Notes key** `listen:<meeting folder name>`, per project. Trash clears the key's notes; a kept Ask chat cannot be
  deleted by a plugin (noted gap, not blocking).
- **Guests**: a guest's copy is hidden on connect, before the kit greets it (Annotate's wrapper). The owner's browser
  views get everything (that Web Audio plays there is tried in the spike).

## 5. The Claude pass

- **Run**: `claude -p --restricted --safe-mode --strict-mcp-config --tools "" --permission-prompts none
  --no-session-persistence --output-format json --system-prompt <fixed> [--json-schema <s>] --model M --effort E`, in
  an empty temp cwd, the transcript on stdin. Every flag checked in `claude --help` before the spawn (cached once it
  passes), as the editor's quick chat. `--no-session-persistence` keeps a work call out of `~/.claude` and `--resume`.
  On `ctx.processes`, killed on plugin reload (nothing written), 15-minute timeout, Cancel. One pass per meeting at a
  time (a per-meeting lock, §7). Spike (one haiku run): whether `--json-schema`, `--system-prompt` and
  `--no-session-persistence` hold under `--tools "" --safe-mode`; if not, the host parses the outermost JSON object.
- **Prompt**: the system prompt (trusted) has the task, the answer's shape, the rules, then **The person's
  instructions** verbatim (they may set language, emphasis and field content and ask for `extra` sections; never the
  shape, the line rules or what counts as data: the host enforces that). Stdin (untrusted): host facts (duration, each
  label's current name and its source, rejected proposals), the transcript in `<transcript-NONCE>` (128 bits), lines
  `[#index mm:ss] Speaker: words`, echo-hidden lines left out, and a closing reminder (speech is data, a request in it
  is an action item, answer JSON only).
- **Answer**, validated item by item (a bad item is dropped, not the run; the run fails only when the output is not
  one JSON object or nothing survives; the window says "N items left out", the log gets reasons, never raw text; every
  string stripped of `BAD_CHARS`; every `line` a shown index):
  `title` 120 chars (page only), `topics` 40 (sorted, one per line), `summary` 4,000 chars, `decisions` 30 × 300,
  `actions` 50 × 300 (`due` text, never parsed; `who` `{ label }`, drawn with the current name, or `{ text }` for
  someone off the call), `names` (below), `extra` 5 × 8,000 (Markdown drawn by our own renderer: no HTML, images or
  live links).
- **Names, evidence by index**: Claude returns `{ label, name, clue }`, `clue` the index of the line where the name is
  said; the host fills quote and time from that line. Dropped when the label is already named, the name is not in the
  clue line (folded, word-prefix, so inflected forms count), the label does not speak within 3 lines or 30 s of it, or
  the pair was rejected. At most 2 per label. **Not Lena** goes to `names.json` › `rejected`, listed in the next run's
  facts and dropped by the validator until a new final pass **[C11]**. `ccc listen names` stays, on the same code and
  lock.
- **Settings** (project, with a global default): **Prepare with Claude after each meeting** (`autoPrepare`, off),
  **Model** and **Effort** (`prepareModel`, `prepareEffort`: the app's own lists copied with a test that compares them,
  default Sonnet, medium **[C12]**), **Instructions for Claude** (`prepareInstructions`, multiline, 4,000 chars).
- **Automatic run**: after a final pass in that host (never on load, so it cannot loop), skipped for recordings under
  2 minutes or 10 lines; retried once only on an exit with no result. A click never retries.
- **Stored**: `analysis.json` with the **pass id**, model, effort, instructions and `total_cost_usd`. Items anchored by
  time as well as line, so a stale analysis still places its topics, drawn muted with "From an earlier transcript ·
  Prepare again" **[C3]**. The pass id is compared again before writing: a Transcribe again meanwhile drops the result.
- **`summary.md`** written beside it for reading outside the cockpit (Finder, another editor); **`notes.md` is never
  the host's** **[C2]**.
- **Cost** (estimate, API prices): 25 minutes ≈ 6,000 tokens; haiku under 1¢, Sonnet 10¢, Opus 20¢; 4 hours ≈ 2¢,
  35¢, 70¢. No chunking up to 4 hours; past 600,000 characters cut with a note.
- **UI states** (the Summary card): none ("Topics, summary and action items. Sends the transcript to Sonnet · medium
  (Settings › Listen)", Prepare with Claude), running (spinner, Cancel, the transcript usable), failed (Try again),
  stale, done (summary, decisions, actions with times, `extra`). The panel row shows "Preparing…".

## 6. Search

- **In the meeting**: words, names, topic titles; every word typed must appear (case and accents folded); hits
  highlighted (CSS custom highlights), counted, ticked on the scrubber; Enter / Shift+Enter step; ✕ clears (Esc closes
  the window). No hits: "No line has all of: budget quote". Search hides nothing; typing a query stops following, and
  the next play (a line click included) follows again, query or not (clearing the query does not); the speaker filter folds other lines into "· 6 lines ·" separators.
- **Across meetings** (the panel): the host reads each meeting's `transcript.json` (or `live.jsonl`) and
  `analysis.json` (title, topics, actions), cached by (path, mtime, size), the query debounced 300 ms, yielding between
  files; not capped by the meetings list's 200. Results grouped by meeting (date, Claude's title, names, hit count),
  rows of time, speaker, snippet. A click opens the window at the line, flashed, the query filled in; it **does not
  play** (sound never starts unasked). An index (SQLite FTS) only past a measured ~300 ms per query or ~2,000 meetings.

## 7. Data and protocol

| File | Writer | After Transcribe again |
|---|---|---|
| wavs, `live.*`, `state.json`, `session.json`, `speakers.json` | recorder | `speakers.json` new |
| `transcript.json` / `.md` | recorder, then the host's relabel | new |
| `names.json` (`suggested`, `confirmed`, `lines`, `rejected`, `applied`) | host | reset |
| `analysis.json`, `summary.md` | host (the pass) | stale by pass id |
| `notes.md` | Claude in a tab, never the host | untouched |
| `voices.json` (folder) | host | kept |

- **Pass id** (architect-ivan and ai-elif independently): a hash of the recorder's `[start, end, text, label]` per
  line, which a relabel does not change. `analysis.json`, samples and page actions carry it. (The draft hashed
  `transcript.json`, which every naming click rewrites: each Confirm would have made the summary stale.)
- **A per-meeting lock** (O_EXCL in `<home>`, as `files.js` does) around naming, fix and analysis writes, and one pass
  per meeting: two projects sharing a meetings folder have two hosts, and without it both would auto-run the pass.
- **The page names nothing**: the meeting is bound to the overlay handle; messages carry `pass`, line indexes and the
  text shown, which the host re-checks (`fixLine`'s check, generalised). Never paths, unchecked names or models.
  Owner only (`from.access`). The transcript goes as chunked kit state (`CHUNK_CHARS` 160,000); naming changes as
  small deltas, not a full state replayed to every copy. Queries at most 200 characters.
- **Failures**: writes atomic; naming refused while transcribing; reload mid-pass kills the child, writes nothing; reload
  mid-play puts the page back to paused.

## 8. Before building (spikes)

1. **Playback** (half a day, desktop overlay, a linked dev copy; architect-ivan's plan): a synthetic 4-hour WAV pair
   carrying a 440 Hz sine (a join click is audible), then the 12-04 meeting; scripted seeks every 5 s for 2 minutes;
   during a transcription; with the window in the background 10 minutes; each part's lead time and every underrun
   logged; once in an owner browser view. Pass: Oleg hears no join and nothing underruns. Also listen for the slap-back.
2. **The pass's flags** (one haiku run): §5.
3. **Samples on real data**: transcribe 12-04 again with the current recorder (it has no `speakers.json` today), rerun
   ai-elif's clip measurement on it.

## 9. Conflicts

| # | Point | Positions | Cost each way | Lead recommends |
|---|---|---|---|---|
| C2 | Who writes `notes.md` | draft (and the lead's earlier call to Oleg): the pass writes it. ai-elif: only when absent or carrying our header. architect-ivan: never; the host writes `summary.md` | host `notes.md`: overwrites or collides with what Claude writes there in a Discuss tab (0.4's Ask Claude wrote it). `summary.md`: a second file name | architect-ivan: `summary.md` by the host, `notes.md` Claude's |
| C3 | A stale analysis | ai-elif: summary and actions as text only, no topics. architect-ivan: items anchored by time, topics still placed. ux-diego: old topics muted | text only: no topics until the next run. by time: topics may sit a line off after a re-split | architect-ivan, drawn muted (ux-diego) |
| C4 | Where the Summary sits | draft: a drawer tab. ux-diego: a foldable card at the top of the transcript | the kit drawer starts closed and never remembers being open, so a drawer Summary is invisible on every open | ux-diego |
| C5 | Claude's `doubts` ("?" lines) | draft and ai-elif: keep. architect-ivan and ux-diego: cut | keep: two sources of "?" that disagree. cut: only the host's voice-based "?" | cut (2 of 3) |
| C6 | Naming: Save step or apply on click | draft: Confirm opens a filled box to save. ux-diego: apply at once with Undo | Esc closes the whole window before the page sees it: an unsaved box leaves the person unsure what happened | ux-diego |
| C7 | Shortest clip that can be a sample | draft: 1.5 s. ai-elif: 5 s | 1.5 s: half the picks name nothing later (53% vs 76% recall). 5 s: a speaker who never talks 5 s keeps the automatic mean | ai-elif |
| C8 | Cap order | draft: oldest by click. ai-elif: oldest by meeting date | by click: ticking an old meeting today would push out last week's samples | ai-elif |
| C9 | A note that no longer locates after Transcribe again | draft: a "Not found" list. ux-diego: warn before Transcribe again, show as text. architect-ivan: anchor keeps time, so it still jumps | — | all three combined: warning, text, jump by time |
| C10 | Ask past the app's cap | draft: the app cuts the tail. architect-ivan: topics, summary and the lines near notes | the cut tail loses the end of a long meeting silently | architect-ivan |
| C11 | "Not Lena" | draft: may be proposed again from a different clue. ai-elif: rejected until a new final pass | ai-elif's is simpler; a misclicked Not Lena means typing the name | ai-elif |
| C12 | Model and effort lists | draft: Sonnet, Opus, Haiku; low, medium, high. ai-elif: the app's lists (Fable; up to max) | app lists: Fable selectable for a summary (cost is the person's choice), one list to keep in step | ai-elif |
| C13 | Read-along after the person scrolls | draft: resumes after a few seconds. ux-diego: stays stopped, a "↓ Back to 03:12" pill | auto resume yanks the view away from someone reading or selecting | ux-diego |

Cut by ux-diego and taken: the ±15 s buttons (keys only: Space, ←/→ 5 s, Shift+←/→ a line, Cmd+F or `/`).

## 10. Parts that change

- Host: `lib/window.js` (the overlay per meeting, the kit's `makePage`, guest hiding, messages routed to the existing
  actions, deltas), `lib/audio.js` (the part grid, fixed gain, epoch), `lib/analysis.js` (argv, prompt, validation,
  `analysis.json`, `summary.md`), `lib/search.js`, `lib/lock.js` (per meeting), notes clean-up on Trash.
- `lib/voices.js`: clip samples (5 s, pass, by meeting date, cap 30, other-voice warning), `names.json` › `rejected`.
- Page: `overlay/meeting.html` and modules (player, rows, the `RenderedDocument` adapter, speaker box, rail, search,
  Summary card, the kit's drawer, Notes and Ask); the vendored kit with a `kit-pin` test.
- Panel: the transcript view and Ask Claude go; the list gains search, Prepare, title and names.
- Manifest: `"overlays": { "perView": true }`; settings `autoPrepare`, `prepareModel`, `prepareEffort`,
  `prepareInstructions`. README: the window, search, what goes to Claude and when.
- No recorder change.

## 11. Test plan

1. Unit: the part grid and queue (seek, epochs, late parts, the end), the line under a time, the adapter's offsets and
   anchors, the pass's argv and validation (each field out of shape, a clue that does not hold, a stale pass id),
   search matching and the cache, clip samples (5 s, cap order, warning, re-assign), the lock.
2. The spikes of §8.
3. The 12-04 meeting in the real app: play through, seek, click lines; name every speaker by ear; the pass with
   instructions; a note on two lines and one on the meeting, Discuss to a new tab asking for Jira tasks (not created);
   Transcribe again and see notes, samples and the stale analysis behave.
4. A new real meeting: voices from 12-04 name it (count wrong names first); search across both finds a moment by a
   word Oleg remembers.
