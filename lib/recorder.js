'use strict'
// Recording control: where meetings go, starting the recorder, finding the current recording, stopping it, and
// the final transcription. The contract with the recorder is design.md's "The recorder" section.
//
// Rules this file keeps:
//  - The recorder is never our child: it is launched through LaunchServices (`open -n -g <app> --args record ...`),
//    so macOS asks for the microphone and system audio for "Listen Recorder", not for the cockpit, and a plugin
//    reload or a closed window does not stop a meeting.
//  - Stop is a file (<out>/stop). Nothing here signals a pid: the pid in recording.json may be stale and belong to
//    another process by now. (test/recorder.test.js greps this folder for process.kill.)
//  - recording.json is trusted only while <out>/state.json's heartbeat is under 10 s old: a crashed recorder leaves
//    both behind, and its heartbeat is what says it is gone.
//  - The final transcription runs once per meeting across every window: a lock file per meeting under
//    <home>/locks, made with O_EXCL and kept fresh by its mtime (lib/files.js).

const crypto = require('node:crypto')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { readJson, oneLine, takeLock, touchLock, releaseLock, lockHolder } = require('./files')
const { runLines, failure } = require('./proc')

const FRESH_MS = 10 * 1000 // design.md: a window trusts recording.json only while the heartbeat is under 10 s old
const START_WAIT_MS = 60 * 1000 // the first run waits for macOS's permission prompts
const START_POLL_MS = 500
const TRANSCRIBE_IDLE_MS = 60 * 60 * 1000
const LOCK_STALE_MS = 60 * 1000
const LOCK_TOUCH_MS = 10 * 1000
const MEETING_RE = /^\d{4}-\d{2}-\d{2}_\d{6}$/
const STATES = new Set(['starting', 'recording', 'stopping', 'stopped', 'failed', 'refused'])
const RUNNING = new Set(['starting', 'recording', 'stopping'])
const MAX_FOLDER = 1024

// ---------- the meetings folder ----------

/**
 * The meetings folder from the project setting (design.md D2): an absolute path, `~` or `~/...` (the home folder),
 * or a path relative to the project folder. Resolves { dir } or { error } (a plain sentence for the panel).
 */
function resolveFolder(value, projectDir, home = os.homedir()) {
  if (typeof value !== 'string') return { error: 'The meetings folder setting is not text.' }
  const v = value.trim()
  if (!v) return { error: 'The meetings folder setting is empty (Settings › This Project › Listen).' }
  if (v.length > MAX_FOLDER || v.includes('\0')) return { error: 'The meetings folder setting is not a usable path.' }
  if (v === '~') return { dir: path.resolve(home) }
  if (v.startsWith('~/')) return { dir: path.resolve(home, v.slice(2)) }
  if (v.startsWith('~')) return { error: 'The meetings folder may start with ~/ (your home folder), not ~name.' }
  if (path.isAbsolute(v)) return { dir: path.resolve(v) }
  if (typeof projectDir !== 'string' || !path.isAbsolute(projectDir)) return { error: 'No project folder to resolve the meetings folder against.' }
  return { dir: path.resolve(projectDir, v) }
}

/** The git work tree the folder lies in (the folder holding .git), or null: its audio could get committed. */
function gitRootOf(dir) {
  let d = path.resolve(dir)
  for (let i = 0; i < 64; i++) {
    if (fs.existsSync(path.join(d, '.git'))) return d
    const up = path.dirname(d)
    if (up === d) return null
    d = up
  }
  return null
}

/** A meeting folder's name for a moment, in local time: 2026-12-04_093015. */
function stamp(date) {
  const p = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}_${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`
}

/** The meeting folder `name` inside `folder`, or null when the name is not a meeting's or it is no real folder. */
function meetingDir(folder, name) {
  if (typeof name !== 'string' || !MEETING_RE.test(name)) return null
  const dir = path.join(folder, name)
  try {
    return fs.lstatSync(dir).isDirectory() ? dir : null
  } catch {
    return null
  }
}

// ---------- the recorder's files ----------

/** A time from the recorder: epoch ms or s as a number, or an ISO string; ms or null. */
function timeOf(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v > 1e12 ? v : v * 1000
  if (typeof v === 'string' && v.length <= 64) {
    const t = Date.parse(v)
    return Number.isFinite(t) ? t : null
  }
  return null
}

const level = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(-200, Math.min(10, v)) : null)

/**
 * <dir>/state.json, checked and cut to what the host uses: { state, seconds, levels: { them, me }, live: { ready,
 * labels }, heartbeatMs, startedAtMs, reason, error, version }, or null. Unknown fields are dropped.
 */
function readState(dir) {
  const s = readJson(path.join(dir, 'state.json'), 64 * 1024)
  if (!s || !STATES.has(s.state)) return null
  const lv = s.levels && typeof s.levels === 'object' ? s.levels : {}
  const live = s.live && typeof s.live === 'object' ? s.live : {}
  // heartbeatMs (epoch ms) when the recorder writes it; else heartbeat (ISO, or a number).
  const hb = timeOf(s.heartbeatMs) ?? timeOf(s.heartbeat)
  const secs = typeof s.seconds === 'number' && Number.isFinite(s.seconds) && s.seconds >= 0 ? Math.min(s.seconds, 1e7) : 0
  return {
    state: s.state,
    seconds: secs,
    levels: { them: level(lv.them), me: level(lv.me) },
    live: { ready: live.ready === true, labels: live.labels === true },
    heartbeatMs: hb,
    startedAtMs: timeOf(s.startedAt),
    reason: typeof s.reason === 'string' ? oneLine(s.reason, 300) : null,
    error: typeof s.error === 'string' ? oneLine(s.error, 300) : null,
    version: typeof s.version === 'string' ? oneLine(s.version, 40) : null,
  }
}

/** How old the heartbeat is (ms), or null when there is none. */
const heartbeatAge = (st, now) => (st && st.heartbeatMs !== null ? now - st.heartbeatMs : null)

/** A heartbeat under 10 s old (and not from the future: the same Mac's clock wrote it). */
function fresh(st, now) {
  const age = heartbeatAge(st, now)
  return age !== null && age < FRESH_MS && age > -FRESH_MS
}

/**
 * The recording any window may see (app-wide): from <home>/recording.json, trusted only while its state.json is
 * fresh. { live: true, out, pid, state } or { live: false, out?, state?, ageMs? } (stale, for diagnostics), or null
 * when there is no recording.json.
 */
function current(home, now = Date.now()) {
  const r = readJson(path.join(home, 'recording.json'), 4096)
  if (!r) return null
  const out = typeof r.out === 'string' && r.out.length <= 4096 && path.isAbsolute(r.out) && !r.out.includes('\0') ? path.resolve(r.out) : null
  if (!out) return { live: false }
  const st = readState(out)
  const ageMs = heartbeatAge(st, now)
  // A final state (stopped, failed, refused) gets no heartbeat after it, so only a running one counts as live, even
  // in the seconds its last heartbeat is still fresh.
  if (!st || !fresh(st, now) || !RUNNING.has(st.state)) return { live: false, out, state: st, ageMs }
  return { live: true, out, state: st, ageMs, pid: Number.isSafeInteger(r.pid) ? r.pid : null }
}

/**
 * Asks the recorder in `out` to stop: creates <out>/stop, which it polls every 0.5 s. Never a signal. O_EXCL, so a
 * name planted there is never followed; one already there means a stop was asked already.
 */
function requestStop(out) {
  try {
    fs.writeFileSync(path.join(out, 'stop'), '', { flag: 'wx', mode: 0o600 })
  } catch (e) {
    if (e.code !== 'EEXIST') throw e
  }
}

// ---------- start ----------

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * Launches the recorder into a new meeting folder under `folder` and waits for its state.json to say how it went.
 * o: { home, app (the .app path), folder, exec (ctx.exec), now(), sleep(ms), waitMs, pollMs }. Resolves
 * { ok: true, out, state } (recording), { ok: true, pending: true, out, message } (still starting when the wait
 * ended: a permission prompt is up), or { ok: false, out?, message }. The caller decides who may start.
 */
async function start(o) {
  const now = o.now || Date.now
  const sleep = o.sleep || sleepMs
  const waitMs = o.waitMs ?? START_WAIT_MS
  const pollMs = o.pollMs ?? START_POLL_MS
  const cur = current(o.home, now())
  if (cur && cur.live) return { ok: false, out: cur.out, message: `A recording is already running in ${cur.out}.` }

  // The meetings folder is private (audio of other people); the meeting's own folder is made exclusively, so two
  // starts in the same second do not share one.
  try {
    await fsp.mkdir(o.folder, { recursive: true, mode: 0o700 })
  } catch (e) {
    return { ok: false, message: `Cannot create the meetings folder ${o.folder} (${e.code || e.message}).` }
  }
  const out = path.join(o.folder, stamp(new Date(now())))
  try {
    await fsp.mkdir(out, { mode: 0o700 })
  } catch (e) {
    return { ok: false, message: e.code === 'EEXIST' ? 'A meeting started this very second already; try again.' : `Cannot create ${out} (${e.code || e.message}).` }
  }

  let r
  try {
    r = await o.exec(['/usr/bin/open', '-n', '-g', o.app, '--args', 'record', '--home', o.home, '--out', out], { timeoutMs: 30000 })
  } catch (e) {
    r = { code: -1, stderr: (e && e.message) || String(e) }
  }
  if (!r || r.code !== 0) {
    await fsp.rmdir(out).catch(() => {})
    return { ok: false, message: `macOS did not open the recorder (${oneLine((r && (r.stderr || r.stdout)) || 'no answer', 200)}).` }
  }

  const end = now() + waitMs
  let st = null
  for (;;) {
    st = readState(out)
    if (st && st.state === 'recording') return { ok: true, out, state: st }
    if (st && st.state === 'refused') {
      await discardRefused(out)
      return { ok: false, message: `The recorder refused: ${st.reason || st.error || 'another recording is running'}.` }
    }
    if (st && (st.state === 'failed' || st.state === 'stopped')) {
      return { ok: false, out, message: `The recorder ${st.state === 'failed' ? 'failed' : 'stopped at once'}: ${st.error || st.reason || 'no reason given'} (its log: ${path.join(out, 'record.log')}).` }
    }
    if (now() >= end) break
    await sleep(pollMs)
  }
  if (st) return { ok: true, pending: true, out, message: 'The recorder is starting. If macOS asks for the microphone or for system audio recording for Listen Recorder, allow it.' }
  return {
    ok: true,
    pending: true,
    out,
    message: `The recorder has not answered after ${Math.round(waitMs / 1000)} s. If macOS showed a prompt, answer it; if it refused to open the app, see \`ccc listen status\`.`,
  }
}

/** A refused start leaves only the recorder's state.json (and maybe its log): not a meeting, so the folder goes. */
async function discardRefused(out) {
  for (const f of ['state.json', 'record.log']) await fsp.rm(path.join(out, f), { force: true }).catch(() => {})
  await fsp.rmdir(out).catch(() => {}) // only when empty: never deletes anything else
}

// ---------- transcribe ----------

function transcribeLockPath(home, dir) {
  const h = crypto.createHash('sha256').update(path.resolve(dir)).digest('hex').slice(0, 16)
  return path.join(home, 'locks', `transcribe-${h}.lock`)
}

/** True while some window runs the final transcription of `dir`. */
function transcribing(home, dir, now = Date.now()) {
  return !!lockHolder(transcribeLockPath(home, dir), LOCK_STALE_MS, now)
}

/** Why `dir` cannot be transcribed now, or null: it is being recorded, or has no audio. */
function transcribeBlocker(home, dir, now = Date.now()) {
  const st = readState(dir)
  if (st && fresh(st, now) && RUNNING.has(st.state)) return 'It is still being recorded.'
  const has = (f) => {
    try {
      return fs.lstatSync(path.join(dir, f)).isFile()
    } catch {
      return false
    }
  }
  if (!has('me.wav') && !has('them.wav')) return 'It has no audio.'
  return null
}

/**
 * Runs `transcribe --home <home> <dir>` once across windows. o: { home, binary, dir, processes, onProgress(text),
 * idleMs }. Resolves { ok: true, transcript } or { ok: false, busy?, message }.
 */
async function transcribe(o) {
  const why = transcribeBlocker(o.home, o.dir)
  if (why) return { ok: false, message: why }
  const lock = transcribeLockPath(o.home, o.dir)
  const id = takeLock(lock, LOCK_STALE_MS, 'transcribe')
  if (!id) return { ok: false, busy: true, message: 'It is being transcribed already (maybe in another window).' }
  const t = setInterval(() => touchLock(lock, id), o.touchMs || LOCK_TOUCH_MS)
  if (t.unref) t.unref()
  try {
    const idleMs = o.idleMs || TRANSCRIBE_IDLE_MS
    let r
    try {
      r = await runLines(o.processes, [o.binary, 'transcribe', '--home', o.home, o.dir], {
        cwd: o.dir,
        signal: o.signal,
        idleMs,
        onLine: (line) => {
          const m = /^progress:\s*(.*)$/.exec(line)
          if (m && o.onProgress) o.onProgress(m[1].slice(0, 120))
        },
      })
    } catch (e) {
      return { ok: false, message: `Transcribe could not start: ${e.message}` }
    }
    const transcript = path.join(o.dir, 'transcript.md')
    if (r.code !== 0) return { ok: false, message: `Transcribe failed: ${failure(r, idleMs)}` }
    if (!fs.existsSync(transcript)) return { ok: false, message: 'Transcribe ended but wrote no transcript.md.' }
    return { ok: true, transcript }
  } finally {
    clearInterval(t)
    releaseLock(lock, id)
  }
}

module.exports = {
  FRESH_MS,
  RUNNING,
  MEETING_RE,
  resolveFolder,
  gitRootOf,
  stamp,
  meetingDir,
  timeOf,
  readState,
  heartbeatAge,
  fresh,
  current,
  requestStop,
  start,
  transcribe,
  transcribing,
  transcribeBlocker,
  transcribeLockPath,
}
