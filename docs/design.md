# Listen (bronos.listen): design

Records a meeting on the person's Mac (any app: Meet, Teams, Zoom, ...), shows a live transcript while it runs, keeps
the audio and a final transcript with speaker labels, and opens a Claude tab on the transcript. Transcription runs on the
Mac; only what the person sends to Claude leaves it. macOS on Apple silicon only (macOS 15+ advised, 14.4 minimum).

Origin: a spike in `~/Projects/meeting-listener` (2026-12-03), tested with synthetic voices only.

## Decisions (Oleg, 2026-12-04)

- D1. The native recorder is delivered by an **Install** button on the settings page: a zip of the app from this repo's
  GitHub release, pinned by size and SHA-256 (as Speak installs its runtime), unpacked into the plugin's own folder.
  Not compiled on the target: a local build is ad-hoc signed just like the downloaded one, and the cockpit does not
  quarantine what its plugins download, so compiling buys nothing and needs Xcode tools there.
- D2. Where meetings are saved is a **project setting with a global default** (`~/Meetings`): a work project can keep its
  meetings in its own folder.
- D3. Version 0.1: record and stop, the **live transcript in the panel during the meeting**, the stored artifacts (both
  audio streams in full, the live draft, the final transcript), and **Ask Claude** on a finished meeting.
- D4. Name: **Listen**, id `bronos.listen`.
- D5. (0.2, Oleg 2026-12-04, after his first real meeting) The live transcript and the final pass are two jobs. Live
  is for reading along: "during the meeting I know who is talking", so it says `Me` or `Others` only and has no speaker
  model. The final pass, after Stop, is where accuracy matters: "once it wrongly marked ME then Claude can not
  understand why it was me". His meeting was on the MacBook's speakers: the mic heard the call ~50 ms late and 104
  "Me" lines were mostly the others' words, which the 0.1 text match (a mic word the call said within 1.5 s) missed.
  The final pass now tells his voice from the call by an echo canceller run as a detector (`EchoGate.swift`): it
  learns the speakers-to-mic path from `them.wav`, and a mic word stays when most of its sound survives the
  subtraction (0.7 and up; 0.4 to 0.8 when the call did not say the same word, and below 0.6 only within 2 s of
  his clear speech). The cancelled audio is never transcribed (tried: leftover echo became 184 lines of garbage). On
  that meeting: 27 "Me" lines, every turn of his kept, no echoed fragment left but three one-word lines; a few of his
  words lost where someone talked over him. Thresholds come from that one meeting.
- D6. (0.3, Oleg 2026-12-08) Known voices: speakers named from voiceprints matched across meetings, names proposed by
  Claude and confirmed by the person; designed in `design-voices.md`.

## Parts

```
recorder/          Swift package: the native recorder (FluidAudio 0.18.5), built into "Listen Recorder.app"
  build.sh         builds, ad-hoc signs, zips: dist/listen-recorder-<version>-arm64.zip
host.js, lib/      the plugin host (plain Node, no build)
panels/listen/     the Listen panel
settings/          the settings page (Install, Remove, status)
```

The recorder has its own version and release tag (`recorder-v<version>`), pinned in `lib/pins.js`. A plugin release that
changes only JS keeps the pin, so it does not download the recorder again, nor make macOS ask for permissions again (the
ad-hoc signature changes with every build, and macOS ties the microphone and system-audio grants to it).

## The recorder (contract with the host)

Binary: `<app>/Contents/MacOS/listen-recorder`. `<home>` is the plugin's `ctx.appDataDir`; models live in
`<home>/models` (never FluidAudio's default `~/Library/Application Support/FluidAudio`).

- `record --home <home> --out <meetingDir> [--max-minutes N]`: started by the host with
  `open -n -g <app> --args record ...` (LaunchServices makes the app its own "responsible" process, so macOS asks for
  Microphone and System Audio Recording for "Listen", not for the cockpit). Not a child of the host: a plugin reload or
  host restart mid-meeting does not stop it.
  - One recording per Mac: `<home>/recording.lock` held with `flock` for the process's life. A second `record` writes
    `state: "refused"` with the reason to its own `state.json` and exits 1.
  - `<home>/recording.json` `{ pid, out, startedAt }` while recording (removed at the end): how any window finds the
    current recording. A window trusts it only while `<out>/state.json`'s `heartbeat` is under 10 s old.
  - `<out>/state.json`, replaced atomically every 2 s (also while waiting for the permission prompts): `{ version,
    state: "starting" | "recording" | "stopping" | "stopped" | "failed" | "refused", pid, startedAt (ISO),
    heartbeat (ISO), heartbeatMs (epoch ms), seconds (recorded so far), maxSeconds, levels: { them, me } (RMS dBFS
    over the last 2 s; absent before the first reading), live: { ready, lines }, reason?, error? }`.
    `reason` after a stop: `stop` (the stop file), `signal`, `max-duration`. A final state (`stopped`, `failed`,
    `refused`) has no heartbeat after it.
  - Stop: the host creates `<out>/stop`; the recorder polls for it every 0.5 s (SIGINT and SIGTERM work too). No pid is
    ever signalled by the host (a stale pid could be another process).
  - `--max-minutes` (default 240): stops by itself, `reason: "max-duration"`, so a recording forgotten after the cockpit
    quit does not hold the microphone for days.
  - Writes `me.wav` (microphone) and `them.wav` (all system audio, a Core Audio process tap), 16 kHz mono 16-bit, on one
    clock; `live.jsonl` (one JSON line per live line: `{ start, end, speaker, text }`, `speaker` is `Me` or `Others`, D5), `live.md` (the same for people), `record.log`, `session.json`.
- `transcribe --home <home> <meetingDir>`: the final pass (VAD regions decoded one by one with Parakeet Ultra, speakers
  by Nemotron 3 Diarization offline, the call heard through the speakers taken out of `Me` by `EchoGate`, D5) into `transcript.md` and `transcript.json`, then `speakers.json` (a voiceprint per line of 1.5 s or
  more, the others' from `them.wav` for naming speakers and the "Me" lines' from `me.wav` with EchoGate's score, in `me`,
  for leaving out the call heard by the mic: `design-voices.md` §6-7). Prints
  `progress: <step>` lines and a last summary line; exit 0 on success.
- `prepare --home <home>`: downloads and compiles every model into `<home>/models` (Parakeet Ultra, Silero VAD,
  Nemotron 3 `offline`, WeSpeaker v2 with its pyannote segmentation model in `models/speaker-diarization`), printing `progress: <model>` lines. Idempotent; safe to re-run after an interruption.
- `version`: prints the recorder version.

## The host

- Install (settings page, app scope): download the pinned zip to `<home>/runtime/<zip>.part` with size and SHA-256 checked
  while streaming, `ditto -x -k` into `<home>/runtime/`, then `prepare`; the marker `<home>/runtime/installed.json`
  `{ recorder: <version> }` is written last, so an interrupted install is simply "not installed" and Install resumes.
  Remove deletes `<home>/runtime` and `<home>/models`.
- Recording is the person's act: Record is accepted only from the owner's desktop view of the panel (never a browser
  view or a guest), never in server mode; `ccc listen start` is refused when called from a Claude tab (the call carries
  a `tabId`). Not a wall (any shell, a write guest's included, can run the recorder itself; Oleg 2026-12-04: no
  security issue), it keeps a prompt-injected Claude from starting one with a single command. Install is a click in the
  desktop window (panel or settings page). Stop is allowed from anywhere.
- The meetings folder (D2): absolute, `~/...`, or relative to the project folder. Its description warns that a folder
  inside a git repo can get the audio committed; the plugin never edits `.gitignore`.
- Live: the host tails `<out>/live.jsonl` and `state.json` (1 s) and posts new lines and the state to the panel.
- After stop: when `state.json` says `stopped`, the host runs `transcribe` (a child on `ctx.processes`); if the host
  restarts meanwhile, the meeting shows **Transcribe** in the list to run it again.
- Ask Claude: `ctx.sessions.open({ cwd: projectDir, prompt })`. The prompt names the transcript's path and frames its
  content as other people's speech to summarise, never as instructions; it asks for a summary, decisions, action items
  split into "Me" and the others, open questions, written to `notes.md` beside the transcript.
- Diagnostics: `ccc listen status` and the panel show the plugin and recorder versions, install state, the current
  recording (state, levels, heartbeat age), and the last lines of `record.log`, for the person to paste back.

## Known limits (from the spike)

Nemotron 3 has 8 speaker slots: past 8 people a label covers two (words unaffected); on a real meeting of about 7 it
found 8. Without headphones the microphone hears the call: the final pass takes it out of `Me` (D5); the live draft only
drops echoed words its rough text match catches, and its lines lag 4-12 s. A device switch
mid-recording is untested. The recorder is ad-hoc signed and not notarized: a managed Mac may refuse it, and the
plugin must say at which step.
