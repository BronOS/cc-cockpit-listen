'use strict'
// Listen's host: the panel, the settings page and `ccc listen`, over the recorder's files (design.md).
//
// Rules this file keeps:
//  - Recording is the person's act. Record is accepted only from the owner's desktop view of the panel (never a
//    browser view, never a guest) and never in server mode; `ccc listen start` is refused when the call comes from
//    a Claude tab (CliCall.tabId, set by the app from the caller's session token), so a prompt injected into
//    Claude cannot turn the microphone on through this plugin. Stop is allowed from anywhere: the panel's owner
//    views and every `ccc listen stop`.
//  - The recording is app-wide (one per Mac), so what this window learns about it may belong to another project:
//    every post goes to the owner's views by name ({ view }), never as a broadcast that a guest's page would get.
//    Every panel action is the owner's only.
//  - The page names a meeting by its folder name only; the host joins it to the folder it resolved itself, so a
//    page can never point the host at another path.
//  - The final transcription runs in the window that started the recording, once it reads `stopped`; any window
//    may run it from the list's Transcribe, and a lock per meeting keeps it from running twice (lib/recorder.js).
//  - Nothing here throws into the app: every listener catches and turns a failure into a notice.
//  - Speaker names (design-voices.md): Claude only proposes (`ccc listen names`, the Claude pass), stored as
//    suggestions; a name is applied, and a voiceprint kept in voices.json, only from the owner's click in the meeting
//    window (lib/window.js). voices.json is read or written only while the project's Recognise voices is on. A meeting
//    is never renamed while it is recorded or transcribed (the recorder writes its files then).
//  - A meeting opens in its own window (an overlay, lib/window.js); the panel keeps Record, Stop, the live lines and
//    the meetings list, with search across meetings and Prepare with Claude.
//  - The Claude pass (lib/analysis.js) runs on the person's click, or after a final pass this host ran when the
//    project's setting says so (never on load, so it cannot loop); one per meeting, killed when the plugin stops.

const fs = require('node:fs')
const path = require('node:path')
const pins = require('./lib/pins')
const I = require('./lib/install')
const R = require('./lib/recorder')
const CLI = require('./lib/cli')
const { LiveTail, LevelWatch } = require('./lib/live')
const { hidden } = require('./lib/prompt')
const { createWindows, errCode } = require('./lib/window')
const K = require('./lib/lock')
const { lastLines, lockHolder, oneLine } = require('./lib/files')

/**
 * The data functions, read lazily so a test can give its own (`deps.N`, `deps.AN`, ...) and a module only some paths
 * need is loaded only on them.
 */
const MODULES = { N: './lib/naming', A: './lib/audio', M: './lib/meetings', AN: './lib/analysis', S: './lib/search' }

const PANEL = 'listen'
const TICK_MS = 1000
const IDLE_EVERY = 5 // ticks: with no panel open and nothing of ours running, look every 5 s (the badge)
const LIST_EVERY = 5 // ticks: the meetings list again (another window's transcription, a new transcript)
const CLI_START_WAIT_MS = 25000 // a `ccc` call has 30 s; the recorder may wait longer for permission prompts
// The panel's transcript view, naming, line fixes, play and Ask Claude moved to the meeting window (or went): their
// messages are no longer answered.
const PANEL_ACTIONS = new Set(['install', 'hello', 'record', 'stop', 'meetings', 'open', 'prepare', 'search', 'reveal', 'trash', 'transcribe', 'diagnostics'])
const QUERY_MAX = 200
const SEARCH_LIMIT = 50
const KEY_NOTES_SENT = 'notesSent' // ctx.storage (this project): meeting name -> { count, at } of the last Discuss
const NOTES_SENT_MAX = 500
// The automatic pass skips short recordings: fewer shown lines than this, or a last shown line ending before.
const AUTO_MIN_LINES = 10
const AUTO_MIN_SECONDS = 120
const NO_CLAUDE = 'Claude Code was not found on your login PATH.'
const NOT_SAVED = "Claude's answer was not saved: another window kept this meeting busy. Prepare again."
const PAGE_ACTIONS = new Set(['ready', 'install', 'remove', 'forgetPerson', 'forgetVoices'])
const KEY_INSTALL = 'install' // appStorage: the running install's progress, for the other windows' pages
const KEY_INSTALL_ERROR = 'installError'
const KEY_LAST_OUT = 'lastOut' // appStorage: the last meeting started, for `ccc listen status`'s log lines

const why = (e) => oneLine((e && e.message) || String(e), 300)
const VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'plugin.json'), 'utf8')).version
  } catch {
    return '?'
  }
})()

/**
 * createListen(ctx, deps): deps for tests: now(), fetchFn, env ({ platform, arch, release }), pin, tickMs, home
 * (os.homedir for the folder setting), startWaitMs, cliStartWaitMs, startPollMs, sleep.
 */
function createListen(ctx, deps = {}) {
  const now = deps.now || Date.now
  const loaded = {}
  const mod = (k) => deps[k] || loaded[k] || (loaded[k] = require(MODULES[k]))
  const mods = () => ({
    get N() {
      return mod('N')
    },
    get A() {
      return mod('A')
    },
    get M() {
      return mod('M')
    },
    get AN() {
      return mod('AN')
    },
    get S() {
      return mod('S')
    },
  })
  const D = mods()
  const pin = deps.pin || pins.RECORDER
  const home = ctx.appDataDir
  const L = I.layout(home, pin)
  const serverMode = ctx.serverMode === true
  const unsupported = I.unsupported(deps.env || {})
  const rawLog = ctx.log || { info() {}, warn() {}, error() {} }
  /**
   * Log lines are text-free and name no path (a meetings folder or a home says whose Mac and which meeting): every
   * line, the window's and the pass's included, goes through here, which also cuts any path an error's own text
   * carries (ENOENT names the file).
   */
  const noPaths = (s) => String(s).replace(/(^|[\s'"(=:,])(?:~\/|\/)[^\s'"),]*/g, '$1<path>')
  const log = {
    info: (s) => rawLog.info(noPaths(s)),
    warn: (s) => rawLog.warn(noPaths(s)),
    error: (s) => (rawLog.error || rawLog.warn)(noPaths(s)),
  }
  const disposers = []
  const keep = (d) => typeof d === 'function' && disposers.push(d)

  const views = new Set() // the owner's views with the panel open (they said hello)
  const searching = new Map() // owner view -> the seq of its latest search (an older answer is dropped)
  const passes = new Map() // meeting dir -> { ac, auto, done }: Claude passes this window runs
  const passFailed = new Map() // meeting dir -> why this window's last pass failed (until the next one)
  const namesSeen = new Map() // meeting dir of an open window -> its names.json and voices.json mtimes when last drawn
  const prepSeen = new Map() // meeting dir of an open window -> its pass state and analysis.json when last drawn
  const autoWaiting = new Set() // meeting dirs whose automatic run waits for an older pass to end
  let notesSent = {} // meeting name -> { count, at }, from ctx.storage
  let searcher = null
  const mine = new Set() // meetings this window started, waiting for `stopped` to be transcribed here
  const running = new Map() // meeting dir -> { name, step }: transcriptions this window runs
  const queue = [] // meeting dirs waiting for this window's one transcription at a time
  let live = null // { out, tail: LiveTail, watch: LevelWatch } of the recording being shown
  let starting = false
  let lastError = null
  let installing = null // this window's install: { step, done, total, detail }
  let lastPosted = ''
  let lastBadge
  let lastHeader
  let ticks = 0
  let disposed = false
  // Aborted when the plugin stops: a running install or transcription ends at once and lets go of its lock.
  const stopping = new AbortController()

  // ---------- posting, to the owner's views only ----------

  function postTo(view, m) {
    try {
      ctx.panels.post(PANEL, m, { view })
    } catch (e) {
      // A view that is gone throws: forget it. Anything else (a message over 1 MiB) is a bug of ours: logged, and
      // the view stays.
      if (typeof ctx.views === 'object' && ctx.views && typeof ctx.views.access === 'function' && ctx.views.access(view) !== undefined) log.warn('post: ' + errCode(e))
      else views.delete(view)
    }
  }
  const toViews = (m) => [...views].forEach((v) => postTo(v, m))
  const notice = (view, text, error = false) => postTo(view, { type: 'notice', text: oneLine(text, 400), error })

  if (typeof ctx.views === 'object' && ctx.views && typeof ctx.views.onChange === 'function') {
    keep(ctx.views.onChange(({ view, access }) => access === undefined && (views.delete(view), searching.delete(view))))
  }

  // ---------- facts ----------

  const isInstalled = () => !unsupported && !!I.installed(L, pin)

  /**
   * The current recording: recording.json's when fresh; else, in the window that started it, a meeting still
   * "starting" (the recorder writes recording.json only once both streams run, and while macOS's permission
   * prompts are up its state.json is "starting" with a fresh heartbeat). Without this the panel would offer Record
   * again during the prompts.
   */
  function currentRec() {
    const cur = R.current(home, now())
    if (cur && cur.live) return cur
    for (const out of mine) {
      const st = R.readState(out)
      if (st && R.fresh(st, now()) && R.RUNNING.has(st.state)) return { live: true, out, state: st, ageMs: R.heartbeatAge(st, now()) }
    }
    return cur
  }
  const folder = () => {
    const s = ctx.settings && ctx.settings.project ? ctx.settings.project.meetingsFolder : undefined
    const r = R.resolveFolder(s === undefined ? '~/Meetings' : s, ctx.projectDir, deps.home)
    if (r.error) return r
    return { dir: r.dir, git: R.gitRootOf(r.dir) }
  }

  /** voices.json's path while the project's Recognise voices is on, else null: then nothing reads or writes it. */
  function voicesFile() {
    const on = ctx.settings && ctx.settings.project ? ctx.settings.project.recogniseVoices === true : false
    if (!on) return null
    const f = folder()
    return f.dir ? D.N.voicesPath(f.dir) : null
  }

  /** Why a meeting's files may not be changed now (it is recorded or transcribed: the recorder writes them), or null. */
  function meetingBusy(dir) {
    const cur = currentRec()
    if (cur && cur.live && path.resolve(cur.out) === path.resolve(dir)) return 'It is being recorded: stop it first.'
    const st = R.readState(dir)
    if (st && R.fresh(st, now()) && R.RUNNING.has(st.state)) return 'It is being recorded: stop it first.'
    if (running.has(dir) || R.transcribing(home, dir, now())) return 'It is being transcribed: wait for it to end.'
    return null
  }

  function recView(cur) {
    if (!cur || !cur.live) return null
    const st = cur.state
    const f = folder()
    return {
      out: cur.out,
      name: path.basename(cur.out),
      here: !!f.dir && path.dirname(cur.out) === f.dir,
      state: st.state,
      seconds: Math.floor(st.seconds),
      levels: st.levels,
      liveReady: st.live.ready,
      warnings: live && live.out === cur.out ? live.watch.warnings(st) : { them: false, me: false },
    }
  }

  function stateMessage(cur) {
    const f = folder()
    return {
      type: 'state',
      serverMode,
      unsupported,
      installed: isInstalled(),
      // The panel installs too (Oleg 2026-12-04: the panel pointed at a gear that does not exist, so it had no way to
      // install): this window's progress, or another window's from appStorage via the settings page's view.
      installing: installing ? { step: installing.step, done: installing.done, total: installing.total, detail: installing.detail } : null,
      installError: installing ? null : installError,
      folder: f.error ? { error: f.error } : { dir: f.dir, git: f.git },
      rec: recView(cur),
      starting,
      transcribing: [...running.values()],
      lastError,
    }
  }

  /** The search across meetings, one per window host (its cache by path, mtime and size is the list's too). */
  const search = () => searcher || (searcher = D.S.create())

  /**
   * The meetings list: the data's fields (title, names, prepared from the analysis files) plus what only this host
   * knows: a pass running or failed here, and the notes the last Discuss sent.
   */
  function meetingsMessage() {
    const f = folder()
    const list = f.dir ? D.M.list(f.dir, { home, now: now(), cache: search() }) : []
    for (const m of list) {
      const dir = path.join(f.dir, m.name)
      const p = passState(dir)
      if (p === 'running' || p === 'elsewhere') m.prepared = 'running'
      else if (p && p.failed) m.prepared = 'failed'
      if (notesSent[m.name]) m.notesSent = notesSent[m.name]
    }
    return { type: 'meetings', list }
  }

  // ---------- the tick: the current recording, its live lines, this window's meetings ----------

  async function tick() {
    if (disposed) return
    ticks++
    if (!views.size && !mine.size && !windows.count() && ticks % IDLE_EVERY !== 0) return
    const cur = currentRec()
    if (cur && cur.live) {
      if (!live || live.out !== cur.out) {
        live = { out: cur.out, tail: new LiveTail(path.join(cur.out, 'live.jsonl')), watch: new LevelWatch() }
        toViews({ type: 'lines', reset: true, lines: [] })
      }
      live.watch.update(cur.state)
      const got = live.tail.poll()
      if (got.reset || got.lines.length) toViews({ type: 'lines', reset: got.reset, lines: got.lines })
    }
    for (const out of [...mine]) {
      if (cur && cur.live && cur.out === out) continue
      const st = R.readState(out)
      if (st && st.state === 'stopped') {
        mine.delete(out)
        enqueue(out)
      } else if (st && st.state === 'failed') {
        mine.delete(out)
        lastError = `The recording in ${out} failed: ${st.error || st.reason || 'no reason given'}`
      } else if (!st || !R.fresh(st, now())) {
        mine.delete(out) // the recorder is gone without a final state: the list offers Transcribe
      }
    }
    const msg = stateMessage(cur)
    const json = JSON.stringify(msg)
    if (json !== lastPosted) {
      const wasLive = lastPosted && JSON.parse(lastPosted).rec
      lastPosted = json
      toViews(msg)
      if (!!wasLive !== !!msg.rec) toViews(meetingsMessage())
    }
    if (views.size && ticks % LIST_EVERY === 0) toViews(meetingsMessage())
    windows.busy()
    // Every tick while a window is open (three at most, a few stats each): a pass ending elsewhere shows at once.
    if (windows.count() || autoWaiting.size) watchNames()
    decorate(msg.rec)
  }

  const mtimeOf = (p) => {
    try {
      return p ? fs.statSync(p).mtimeMs : 0
    } catch {
      return 0
    }
  }
  /** What an open window's naming is drawn from: names.json and voices.json (a tick changes only voices.json). */
  const namesMtime = (dir) => `${mtimeOf(path.join(dir, 'names.json'))}/${mtimeOf(voicesFile())}`
  /** What its Summary card is drawn from: the pass state (this window's or another's) and analysis.json. */
  const prepSig = (dir) => `${JSON.stringify(passState(dir))}/${mtimeOf(path.join(dir, 'analysis.json'))}`
  /**
   * An open window's files changed outside it (another window of a project on the same meetings folder: a name, a
   * tick, a pass started or ended): every copy gets the change. The starting point is taken when the window opens, and
   * our own changes record theirs first, so they are not sent twice.
   */
  function watchNames() {
    for (const dir of windows.dirs()) {
      const t = namesMtime(dir)
      if (!namesSeen.has(dir)) namesSeen.set(dir, t)
      else if (namesSeen.get(dir) !== t) {
        namesSeen.set(dir, t)
        windows.refresh(dir)
      }
      const p = prepSig(dir)
      if (!prepSeen.has(dir)) prepSeen.set(dir, p)
      else if (prepSeen.get(dir) !== p) {
        prepSeen.set(dir, p)
        windows.prep(dir)
      }
    }
    // An automatic run that waited for an older pass: now, when none runs.
    for (const dir of [...autoWaiting]) if (!passes.has(dir) && !K.passRunning(home, dir, now())) autoPrepare(dir)
  }
  /**
   * The pass state shown for a meeting: this window's run ('running'), another window's ('elsewhere', from its lock:
   * only that window can cancel it), or this window's failure.
   */
  function passState(dir) {
    if (passes.has(dir)) return 'running'
    if (K.passRunning(home, dir, now())) return 'elsewhere'
    return passFailed.has(dir) ? { failed: passFailed.get(dir) } : null
  }

  /** The panel icon's dot and the header's elapsed time while a recording runs. */
  function decorate(rec) {
    const badge = rec ? 'dot' : null
    if (badge !== lastBadge && typeof ctx.badge === 'function') {
      lastBadge = badge
      try {
        ctx.badge(PANEL, badge)
      } catch {}
    }
    const header = rec ? `Recording ${CLI.mmss(rec.seconds)}` : null
    if (header !== lastHeader && ctx.panels && typeof ctx.panels.header === 'function') {
      lastHeader = header
      try {
        ctx.panels.header(PANEL, header ? { meta: header } : null)
      } catch {}
    }
  }

  let ticking = false
  const timer = setInterval(() => {
    if (ticking) return
    ticking = true
    tick()
      .catch((e) => log.warn('tick: ' + errCode(e)))
      .finally(() => (ticking = false))
  }, deps.tickMs || TICK_MS)
  if (timer.unref) timer.unref()
  keep(() => clearInterval(timer))

  // ---------- start and stop ----------

  /** Why a start may not happen now (installed, platform, mode), or null. The caller checked who asked. */
  function startBlocker() {
    if (serverMode) return 'Listen records on the desktop app only: in server mode the microphone would be the server\'s.'
    if (unsupported) return unsupported
    if (!isInstalled()) return 'Install the recorder first: the Install button in this panel (or Settings › Plugins › Listen › Install).'
    if (starting) return 'A recording is starting already.'
    const cur = currentRec()
    if (cur && cur.live) return `A recording is running already, into ${cur.out}.`
    return null
  }

  async function startRecording(waitMs) {
    const blocked = startBlocker()
    if (blocked) return { ok: false, message: blocked }
    const f = folder()
    if (f.error) return { ok: false, message: f.error }
    starting = true
    try {
      await tick().catch(() => {})
      const res = await R.start({ home, app: L.app, folder: f.dir, exec: ctx.exec, now, waitMs, pollMs: deps.startPollMs, sleep: deps.sleep })
      if (res.out && res.ok) {
        mine.add(res.out)
        await ctx.appStorage.set(KEY_LAST_OUT, res.out).catch(() => {})
      }
      if (!res.ok) lastError = res.message
      else lastError = null
      log.info(`start: ${res.ok ? (res.pending ? 'pending' : 'recording') : 'refused'}`)
      return res
    } finally {
      starting = false
      await tick().catch(() => {})
    }
  }

  function stopRecording() {
    const cur = currentRec()
    if (!cur || !cur.live) return { ok: false, message: 'No recording is running.' }
    R.requestStop(cur.out)
    log.info('stop asked')
    return { ok: true, out: cur.out, message: `Stopping the recording in ${cur.out}.` }
  }

  // ---------- transcribe ----------

  function enqueue(dir) {
    if (running.has(dir) || queue.includes(dir)) return
    queue.push(dir)
    pump()
  }

  function pump() {
    if (running.size || !queue.length || disposed) return
    const dir = queue.shift()
    runTranscribe(dir).finally(pump)
  }

  async function runTranscribe(dir) {
    const name = path.basename(dir)
    if (!isInstalled()) {
      lastError = 'Install the recorder to transcribe.'
      return { ok: false, message: lastError }
    }
    running.set(dir, { name, step: 'starting' })
    toViews(stateMessage(currentRec()))
    windows.busy()
    const startedAt = now()
    try {
      const res = await R.transcribe({
        signal: stopping.signal,
        home,
        binary: L.binary,
        dir,
        processes: ctx.processes,
        onProgress: (step) => {
          running.set(dir, { name, step })
          toViews(stateMessage(currentRec()))
        },
      })
      if (res.ok) {
        lastError = null
        log.info('transcribed')
        // Names: the new pass's labels, matched against the known voices. A failure here leaves the recorder's own
        // transcript, which is good: it is logged, never a failed transcription.
        try {
          const r = D.N.afterPass(dir, { voicesFile: voicesFile(), startedAt, home })
          if (!r.ok) log.info('names: ' + r.message)
        } catch (e) {
          log.warn('names after the pass: ' + errCode(e))
        }
        running.delete(dir)
        // A failed pass was about the transcript that is gone.
        passFailed.delete(dir)
        windows.busy()
        windows.reload(dir)
        autoPrepare(dir)
        if (typeof ctx.notify === 'function') ctx.notify(`The transcript of ${D.M.dateText(name)} is ready.`, { title: 'Listen' }).catch(() => {})
      } else if (!res.busy) {
        lastError = `${D.M.dateText(name)}: ${res.message}`
        log.warn('transcribe failed') // its text (the recorder's words, file names) is the panel's, never the log's
      }
      return res
    } catch (e) {
      lastError = `${D.M.dateText(name)}: ${why(e)}`
      return { ok: false, message: lastError }
    } finally {
      running.delete(dir)
      windows.busy()
      toViews(stateMessage(currentRec()))
      toViews(meetingsMessage())
    }
  }

  // ---------- the Claude pass ----------

  /**
   * The `claude` the pass runs: the first one on an absolute entry of the login PATH, as the editor's quick chat finds
   * it; null when none has it. Never a bare `claude` for the system to find: a relative entry (`.`, `node_modules/.bin`)
   * would resolve against the folder the host runs in, the project's, where a file could be put to be run.
   */
  function claudeBin() {
    if (typeof deps.claudeBin === 'string') return deps.claudeBin
    // Absolute entries only: a relative one would resolve against whatever folder the host runs in.
    const dirs = String((typeof deps.pathEnv === 'string' ? deps.pathEnv : process.env.PATH) || '')
      .split(path.delimiter)
      .filter((d) => d && path.isAbsolute(d))
    for (const d of dirs) {
      const p = path.join(d, 'claude')
      try {
        fs.accessSync(p, fs.constants.X_OK)
        if (fs.statSync(p).isFile()) return p
      } catch {}
    }
    return null
  }

  /** The project's model, effort and instructions for the pass; the app's defaults for what is unset. */
  function passSettings() {
    const s = (ctx.settings && ctx.settings.project) || {}
    const d = D.AN.DEFAULTS
    return {
      model: typeof s.prepareModel === 'string' ? s.prepareModel : d.model,
      effort: typeof s.prepareEffort === 'string' ? s.prepareEffort : d.effort,
      instructions: typeof s.prepareInstructions === 'string' ? s.prepareInstructions.slice(0, D.AN.INSTRUCTIONS_MAX) : d.instructions,
    }
  }

  /**
   * Starts the Claude pass on a meeting (a click, or the automatic run). Answers at once ({ ok } or a refusal with
   * a reason); the run goes on, and its end reaches the window and the panel. One per meeting here; AN.run's lock
   * keeps it one across windows.
   */
  function startPrepare(dir, { auto = false } = {}) {
    if (passes.has(dir)) return { ok: false, reason: 'busy', message: 'Claude is preparing this meeting already.' }
    if (K.passRunning(home, dir, now())) return { ok: false, reason: 'busy', message: 'Claude is preparing this meeting in another window.' }
    const busy = meetingBusy(dir)
    if (busy) return { ok: false, reason: 'busy', message: busy }
    const bin = claudeBin()
    if (!bin) {
      // An automatic run has nobody to answer: the card says why.
      if (auto) passFailed.set(dir, NO_CLAUDE)
      return { ok: false, reason: 'gone', message: NO_CLAUDE }
    }
    const p = { ac: new AbortController(), auto, bin }
    passes.set(dir, p)
    passFailed.delete(dir)
    p.done = runPass(dir, p)
    windows.prep(dir)
    toViews(meetingsMessage())
    return { ok: true }
  }

  async function runPass(dir, p) {
    const stop = () => p.ac.abort()
    stopping.signal.addEventListener('abort', stop)
    let r
    try {
      // The pass logs its own outcome lines (busy, stale, canceled, done), text-free.
      const args = { home, dir, processes: ctx.processes, exec: ctx.exec, bin: p.bin, settings: passSettings(), signal: p.ac.signal, log: (s) => log.info(s) }
      r = await D.AN.run(args)
      // The automatic run tries once more only when Claude exited with no result at all (a crash, a network cut);
      // a bad answer is not retried, and a click never is.
      if (r && !r.ok && r.noResult && p.auto && !p.ac.signal.aborted) {
        log.info('pass retried (no result)')
        r = await D.AN.run(args)
      }
      if (!r || !r.ok) {
        const res = r || {}
        // Not a failure: a Cancel, a stale answer (Transcribe again meanwhile), another window's pass at the start. An
        // answer that could not be written because another window held the meeting past the wait is one, said so.
        if (res.busy && res.message === K.BUSY_TEXT) passFailed.set(dir, NOT_SAVED)
        else if (!res.canceled && !res.busy && !res.stale) passFailed.set(dir, oneLine(res.message || 'Claude gave no result.', 400))
      }
      return r
    } catch (e) {
      passFailed.set(dir, why(e))
      log.warn('pass: ' + errCode(e))
      return { ok: false, message: why(e) }
    } finally {
      stopping.signal.removeEventListener('abort', stop)
      if (passes.get(dir) === p) passes.delete(dir)
      // An automatic run that waited for this one starts now (on the transcript as it is).
      if (autoWaiting.has(dir)) setImmediate(() => !disposed && autoPrepare(dir))
      if (!disposed) {
        windows.prep(dir)
        windows.refresh(dir) // the pass replaced the suggested names
        toViews(meetingsMessage())
      }
    }
  }

  /**
   * After a final pass this host ran (a recording's, the list's Transcribe, the window's Transcribe again), when the
   * project's setting says so: skipped for a short recording (fewer than 10 shown lines, or the last ending before
   * 2:00; echo-hidden lines do not count).
   */
  function autoPrepare(dir) {
    autoWaiting.delete(dir)
    const s = (ctx.settings && ctx.settings.project) || {}
    if (s.autoPrepare !== true) return
    if (passes.has(dir) || K.passRunning(home, dir, now())) {
      // An older pass still runs (a click before Transcribe again, another window's): its answer will be stale, so
      // this run waits for it and starts once it ends.
      autoWaiting.add(dir)
      log.info('auto prepare waits')
      return
    }
    let v = null
    try {
      v = D.N.view(dir, { voicesFile: voicesFile() })
    } catch (e) {
      log.warn('auto prepare: ' + errCode(e))
    }
    const shown = v ? v.lines.filter((l) => !hidden(l)) : []
    const end = shown.length ? shown[shown.length - 1].end : 0
    if (shown.length < AUTO_MIN_LINES || end < AUTO_MIN_SECONDS) {
      log.info(`auto prepare skipped: ${shown.length} lines, ${Math.round(end)} s`)
      return
    }
    const r = startPrepare(dir, { auto: true })
    if (!r.ok) log.info('auto prepare: ' + r.message)
  }

  // ---------- the meeting window ----------

  /** Transcribe (again): one at a time in this window, never while the meeting is recorded or transcribed elsewhere. */
  async function transcribeNow(dir) {
    if (running.size) return { ok: false, reason: 'busy', message: 'One transcription at a time: wait for the one running.' }
    const blocked = R.transcribeBlocker(home, dir, now())
    if (blocked) return { ok: false, reason: 'busy', message: blocked }
    const res = await runTranscribe(dir)
    return res.ok ? { ok: true, message: 'Transcript ready.' } : { ok: false, reason: res.busy ? 'busy' : 'gone', message: res.message }
  }

  /**
   * The meeting's folder to the Trash (Oleg 2026-12-04), never deleted outright: the Trash is the undo. Only a folder
   * the list shows, not while it is recorded or transcribed. Its notes go too, and its window closes.
   */
  async function trashNow(dir) {
    const cur = currentRec()
    if (cur && cur.live && path.resolve(cur.out) === path.resolve(dir)) return { ok: false, reason: 'busy', message: 'It is being recorded: stop it first.' }
    if (running.has(dir) || R.transcribing(home, dir, now())) return { ok: false, reason: 'busy', message: 'It is being transcribed: wait for it to end.' }
    if (passes.has(dir)) passes.get(dir).ac.abort()
    const res = await D.M.trash(dir, { exec: ctx.exec })
    if (!res.ok) return { ok: false, reason: 'gone', message: res.message }
    if (live && live.out === dir) live = null
    toViews(meetingsMessage())
    return { ok: true, message: 'Moved to the Trash.' }
  }

  async function revealNow(dir) {
    // The meetings folder may be outside the project, where ctx.files.reveal cannot go: `open -R`, argv only.
    const r = await ctx.exec(['/usr/bin/open', '-R', dir], { timeoutMs: 10000 }).catch((e) => ({ code: 1, stderr: why(e) }))
    return r.code === 0 ? { ok: true, message: 'Shown in Finder.' } : { ok: false, reason: 'gone', message: 'Finder did not open: ' + oneLine(r.stderr || '', 200) }
  }

  async function keepNotesSent(name, count) {
    notesSent[name] = { count, at: now() }
    const names = Object.keys(notesSent).sort((a, b) => notesSent[b].at - notesSent[a].at)
    for (const n of names.slice(NOTES_SENT_MAX)) delete notesSent[n]
    if (ctx.storage) await ctx.storage.set(KEY_NOTES_SENT, notesSent).catch((e) => log.warn('notes sent not kept: ' + errCode(e)))
    toViews(meetingsMessage())
  }
  if (ctx.storage && typeof ctx.storage.get === 'function') {
    ctx.storage
      .get(KEY_NOTES_SENT)
      .then((v) => {
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          for (const [k, x] of Object.entries(v)) if (R.MEETING_RE.test(k) && x && Number.isInteger(x.count) && typeof x.at === 'number') notesSent[k] = { count: x.count, at: x.at }
        }
      })
      .catch(() => {})
  }

  const windows = createWindows({
    ctx,
    mods,
    now,
    log: (t) => log.info(t),
    facts: {
      home,
      serverMode,
      dirOf: (name) => {
        const t = meetingOf({ name })
        return t.dir || null
      },
      voicesFile,
      busy: meetingBusy,
      passState,
      passSettings,
      prepare: (dir) => startPrepare(dir),
      cancel: (dir) => {
        const p = passes.get(dir)
        if (!p) {
          if (K.passRunning(home, dir, now())) {
            // That pass is the other window's to cancel; the automatic run waiting here for it is this one's, and goes.
            const waited = autoWaiting.delete(dir)
            const also = waited ? ' The automatic run that waited for it here will not start.' : ''
            return { ok: false, reason: 'invalid', message: 'Claude is preparing this meeting in another window: cancel it there.' + also }
          }
          return { ok: false, reason: 'invalid', message: 'Claude is not preparing this meeting.' }
        }
        // Cancel stops what Claude would do for this meeting now: the automatic run waiting for this pass goes too
        // (it would otherwise start the moment this one ends).
        autoWaiting.delete(dir)
        p.ac.abort()
        return { ok: true }
      },
      transcribe: transcribeNow,
      trash: trashNow,
      reveal: revealNow,
      notesSent: (name) => notesSent[name] || null,
      discussed: (name, count) => keepNotesSent(name, count),
      changed: (dir) => {
        namesSeen.set(dir, namesMtime(dir))
        toViews(meetingsMessage())
      },
      notice: (view, text, error) => notice(view, text, error),
    },
  })
  keep(() => windows.dispose())
  // A new meetings folder: the open windows show meetings of the old one (their files, notes and actions), so they
  // close; the panel's list follows from the new folder.
  let folderNow = folder().dir
  if (typeof ctx.onSettingsChange === 'function') {
    keep(
      ctx.onSettingsChange(() => {
        const next = folder().dir
        // The same folder: the windows show the new settings (the pass's model and effort, Recognise voices).
        if (next === folderNow) return windows.settingsChanged()
        folderNow = next
        windows.closeAll()
        toViews(meetingsMessage())
      }),
    )
  }

  // ---------- the panel ----------

  function meetingOf(m) {
    const f = folder()
    if (f.error) return { error: f.error }
    const dir = R.meetingDir(f.dir, m.name)
    return dir ? { dir } : { error: 'That meeting is not in this project\'s meetings folder.' }
  }

  async function onPanel(m, from) {
    if (!m || typeof m !== 'object' || Array.isArray(m) || !PANEL_ACTIONS.has(m.type)) return
    if (m.name !== undefined && (typeof m.name !== 'string' || m.name.length > 32)) return
    if (m.index !== undefined && (!Number.isInteger(m.index) || m.index < 0 || m.index > 1e7)) return
    if (m.query !== undefined && (typeof m.query !== 'string' || m.query.length > QUERY_MAX)) return
    const view = from && typeof from.view === 'string' ? from.view : null
    if (!view) return
    if (!from || from.access !== 'owner') {
      // A guest's page (shown only when the owner shows Listen to guests) gets nothing of the recording.
      postTo(view, { type: 'guest' })
      return
    }
    views.add(view)
    switch (m.type) {
      case 'hello': {
        postTo(view, stateMessage(currentRec()))
        postTo(view, { type: 'lines', reset: true, lines: live ? live.tail.backlog() : [] })
        postTo(view, meetingsMessage())
        return
      }
      case 'meetings':
        postTo(view, meetingsMessage())
        return
      case 'install': {
        // Downloads and runs a program: the person's click in the desktop window only, like Record.
        if (serverMode || view !== 'desktop') return notice(view, 'Install works in the desktop window only.', true)
        const res = await startInstall()
        return notice(view, res.ok ? 'Installed. Press Record to start.' : res.message, !res.ok)
      }
      case 'diagnostics':
        // The same text as `ccc listen status`, for the person to copy (design.md "Diagnostics").
        postTo(view, { type: 'diagnostics', text: await status() })
        return
      case 'record': {
        if (view !== 'desktop') return notice(view, 'Record works in the desktop window only: the microphone is that Mac\'s.', true)
        const res = await startRecording(deps.startWaitMs)
        return notice(view, res.ok ? res.message || 'Recording.' : res.message, !res.ok)
      }
      case 'stop': {
        const res = stopRecording()
        return notice(view, res.message, !res.ok)
      }
      case 'open': {
        // The meeting's window, at a line when a search result was clicked (flashed with the query, never played).
        const r = windows.open(String(m.name || ''), { view, index: m.index, query: m.query })
        if (!r.ok) notice(view, r.message, true)
        else if (!r.focused) {
          // What the new window drew from: a change from here on (another window's) is sent to it.
          const t = meetingOf({ name: m.name })
          if (!t.error) {
            namesSeen.set(t.dir, namesMtime(t.dir))
            prepSeen.set(t.dir, prepSig(t.dir))
          }
        }
        return
      }
      case 'prepare': {
        const t = meetingOf(m)
        if (t.error) return notice(view, t.error, true)
        const r = startPrepare(t.dir)
        return r.ok ? notice(view, 'Preparing with Claude…', false) : notice(view, r.message, true)
      }
      case 'search': {
        // Across this project's meetings. The answer carries the page's seq; one overtaken by a newer query from the
        // same view is dropped.
        if (!Number.isInteger(m.seq) || m.seq < 0 || typeof m.q !== 'string') return
        if (m.q.length > QUERY_MAX) return postTo(view, { type: 'hits', seq: m.seq, hits: [], error: `A search is at most ${QUERY_MAX} characters.` })
        const f = folder()
        if (f.error) return postTo(view, { type: 'hits', seq: m.seq, hits: [], error: f.error })
        searching.set(view, m.seq)
        const t0 = now()
        const r = await search().query(f.dir, m.q, { limit: SEARCH_LIMIT })
        if (searching.get(view) !== m.seq) return
        const hits = r && Array.isArray(r.hits) ? r.hits : []
        log.info(`search ${now() - t0} ${r && Number.isInteger(r.files) ? r.files : hits.length}`)
        return postTo(view, { type: 'hits', seq: m.seq, hits })
      }
      case 'reveal': {
        if (serverMode || view !== 'desktop') return notice(view, 'Reveal in Finder works in the desktop window only.', true)
        const t = meetingOf(m)
        if (t.error) return notice(view, t.error, true)
        const r = await revealNow(t.dir)
        if (!r.ok) notice(view, r.message, true)
        return
      }
      case 'trash': {
        const t = meetingOf(m)
        if (t.error) return notice(view, t.error, true)
        const res = await trashNow(t.dir)
        if (!res.ok) return notice(view, res.message, true)
        windows.close(m.name)
        await windows.clearNotes(m.name)
        return notice(view, 'Moved to the Trash.', false)
      }
      case 'transcribe': {
        const t = meetingOf(m)
        if (t.error) return notice(view, t.error, true)
        const res = await transcribeNow(t.dir)
        return notice(view, res.ok ? 'Transcript ready.' : res.message, !res.ok)
      }
    }
  }

  if (ctx.panels && typeof ctx.panels.onMessage === 'function') {
    keep(
      ctx.panels.onMessage(PANEL, (m, from) =>
        onPanel(m, from).catch((e) => {
          log.warn('panel: ' + errCode(e))
          if (from && from.view && from.access === 'owner') notice(from.view, why(e), true)
        })
      )
    )
  }

  if (typeof ctx.onSettingsChange === 'function') {
    keep(
      ctx.onSettingsChange(() => {
        toViews(stateMessage(currentRec()))
        toViews(meetingsMessage())
        pushVoices()
      })
    )
  }

  // ---------- the settings page: Install, Remove, state ----------

  let installError = null
  let lastPublish = 0
  let lastPagePush = 0
  let shownStep = null

  async function installView() {
    let progress = installing ? { ...installing, here: true } : null
    if (!progress && lockHolder(L.lock, I.LOCK_STALE_MS, now())) {
      const p = await ctx.appStorage.get(KEY_INSTALL).catch(() => null)
      progress = p && typeof p === 'object' ? { step: String(p.step || ''), done: Number(p.done) || 0, total: Number(p.total) || 0, detail: oneLine(p.detail || '', 120), here: false } : { step: 'download', here: false }
    }
    const err = installError || (await ctx.appStorage.get(KEY_INSTALL_ERROR).catch(() => null))
    const cur = currentRec()
    return {
      type: 'state',
      unsupported,
      placeholder: pins.isPlaceholder(pin),
      pinned: pin.version,
      installed: unsupported ? null : I.installed(L, pin),
      installing: progress,
      error: !progress && err ? oneLine(err, 400) : null,
      recording: !!(cur && cur.live),
      serverMode,
    }
  }

  async function publish(force) {
    // Other windows' pages read the progress from appStorage; at most twice a second.
    if (!installing) return
    if (!force && now() - lastPublish < 500) return
    lastPublish = now()
    await ctx.appStorage.set(KEY_INSTALL, { ...installing, at: now() }).catch(() => {})
  }

  async function startInstall() {
    if (unsupported) return { ok: false, message: unsupported }
    if (installing) return { ok: false, message: 'Installing already.' }
    const cur = currentRec()
    if (cur && cur.live) return { ok: false, message: 'A recording is running: install after it ends.' }
    installing = { step: 'download', done: 0, total: pin.size, detail: '' }
    installError = null
    await ctx.appStorage.delete(KEY_INSTALL_ERROR).catch(() => {})
    pushPage()
    try {
      const marker = await I.installLocked({
        signal: stopping.signal,
        home,
        pin,
        processes: ctx.processes,
        fetchFn: deps.fetchFn,
        ...(deps.env || {}),
        onStep: (s) => {
          installing = { step: s.step, done: s.done ?? installing.done, total: s.total ?? installing.total, detail: s.detail ? oneLine(s.detail, 120) : s.step === installing.step ? installing.detail : '' }
          publish(false)
          // At most twice a second (a download reports every chunk); a new step or model line is shown at once.
          const shown = s.step + '\n' + installing.detail
          if (shown !== shownStep || now() - lastPagePush >= 500) {
            shownStep = shown
            lastPagePush = now()
            pushPage()
            toViews(stateMessage(currentRec()))
          }
        },
      })
      log.info('installed recorder ' + marker.recorder)
      return { ok: true }
    } catch (e) {
      installError = why(e)
      await ctx.appStorage.set(KEY_INSTALL_ERROR, installError).catch(() => {})
      log.warn('install failed: ' + errCode(e))
      return { ok: false, message: installError }
    } finally {
      installing = null
      await ctx.appStorage.delete(KEY_INSTALL).catch(() => {})
      pushPage()
      toViews(stateMessage(currentRec()))
    }
  }

  async function remove() {
    if (installing || lockHolder(L.lock, I.LOCK_STALE_MS, now())) return { ok: false, message: 'An install is running.' }
    const cur = currentRec()
    if (cur && cur.live) return { ok: false, message: 'A recording is running: stop it first.' }
    if (running.size || anyTranscribing()) return { ok: false, message: 'A transcription is running.' }
    await I.removeAll(L)
    installError = null
    await ctx.appStorage.delete(KEY_INSTALL_ERROR).catch(() => {})
    log.info('removed the recorder and its models')
    toViews(stateMessage(currentRec()))
    return { ok: true }
  }

  /** Forget a person, or all voices: voices.json is the person's to empty at any time, even with the setting off. */
  function forgetVoices(m) {
    const f = folder()
    if (f.error) return { ok: false, message: f.error }
    const p = D.N.voicesPath(f.dir)
    if (m.type === 'forgetVoices') {
      // Its own answer: refused while another window holds the voices file (nothing deleted), and then said so.
      const r = D.N.forgetAll(p, { home })
      if (!r || !r.ok) return { ok: false, message: (r && r.message) || 'The voices could not be forgotten.' }
      log.info('forgot all voices')
      return { ok: true }
    }
    if (!voicesFile()) return { ok: false, message: 'Recognise voices is off for this project.' }
    if (typeof m.person !== 'string' || m.person.length > 200) return { ok: false, message: 'Which person?' }
    return D.N.forgetPerson(p, m.person, { home })
  }

  function anyTranscribing() {
    let names = []
    try {
      names = fs.readdirSync(path.join(home, 'locks'))
    } catch {}
    return names.some((n) => n.startsWith('transcribe-') && n.endsWith('.lock') && lockHolder(path.join(home, 'locks', n), 60000, now()))
  }

  let page = null
  let pageTimer = null
  let pagePosted = ''

  /**
   * The settings page's Known voices: this window's project (the page's backend is this window's host). Names and
   * sample counts only, never a voiceprint. Off: voices.json is not read; the page only learns whether it exists,
   * so Forget all voices still works after turning the setting off.
   */
  function voicesMessage() {
    const f = folder()
    if (f.error) return { type: 'voices', on: false, error: f.error }
    const on = !!voicesFile()
    const p = D.N.voicesPath(f.dir)
    return { type: 'voices', on, file: p, exists: D.N.isFile(p), people: on ? D.N.people(p) : [] }
  }
  function pushVoices() {
    if (!page) return
    try {
      page.post(voicesMessage())
    } catch {}
  }
  async function pushPage(force) {
    if (!page) return
    const p = page
    const msg = await installView()
    const json = JSON.stringify(msg)
    if (!force && json === pagePosted) return
    pagePosted = json
    try {
      p.post(msg)
    } catch {}
  }

  if (typeof ctx.settingsPage === 'object' && ctx.settingsPage && typeof ctx.settingsPage.onOpen === 'function') {
    keep(
      ctx.settingsPage.onOpen((pg) => {
        page = pg
        pagePosted = ''
        clearInterval(pageTimer)
        // Another window's install moves on its own: the page follows it once a second while open.
        pageTimer = setInterval(() => pushPage().catch(() => {}), deps.tickMs || TICK_MS)
        if (pageTimer.unref) pageTimer.unref()
        pg.onClose(() => {
          if (page === pg) {
            page = null
            clearInterval(pageTimer)
          }
        })
        pg.onMessage(async (m) => {
          if (!m || typeof m !== 'object' || !PAGE_ACTIONS.has(m.type)) return
          try {
            if (m.type === 'ready') {
              pushVoices()
              return await pushPage(true)
            }
            if (m.type === 'forgetPerson' || m.type === 'forgetVoices') {
              const res = forgetVoices(m)
              if (!res.ok && page === pg) pg.post({ type: 'refused', reason: oneLine(res.message, 400) })
              return pushVoices()
            }
            const res = m.type === 'install' ? await startInstall() : await remove()
            if (!res.ok && page === pg) pg.post({ type: 'refused', reason: oneLine(res.message, 400) })
            await pushPage(true)
          } catch (e) {
            log.warn('settings page: ' + errCode(e))
            if (page === pg) pg.post({ type: 'refused', reason: why(e) })
          }
        })
      })
    )
    keep(() => clearInterval(pageTimer))
  }

  // ---------- ccc listen ----------

  async function status() {
    const cur = currentRec()
    const iv = await installView()
    let logDir = cur && cur.out ? cur.out : null
    if (!logDir) {
      const last = await ctx.appStorage.get(KEY_LAST_OUT).catch(() => null)
      if (typeof last === 'string' && path.isAbsolute(last)) logDir = last
    }
    const logFile = logDir ? path.join(logDir, 'record.log') : null
    return CLI.statusText({
      pluginVersion: VERSION,
      pinned: pin.version,
      unsupported,
      installed: iv.installed,
      installing: iv.installing,
      lastError: lastError || iv.error,
      cur,
      log: logFile ? lastLines(logFile, 10) : [],
      logFrom: logFile,
      serverMode,
    })
  }

  /**
   * `ccc listen names <meeting> -`: Claude's proposals for a meeting's speakers, stored as names.json › suggested
   * (replacing the last ones). Never a confirmation, never voices.json, never the transcript: a prompt injected in
   * the meeting could make Claude propose anything, so only the person's click applies a name.
   */
  function names(meeting, stdin) {
    const t = meetingOf({ name: meeting })
    if (t.error) return { stderr: `ccc listen names: ${t.error} (give the meeting folder's name, like 2026-12-04_093015)\n`, code: 1 }
    const busy = meetingBusy(t.dir)
    if (busy) return { stderr: `ccc listen names: ${busy}\n`, code: 1 }
    let input
    try {
      input = JSON.parse(stdin)
    } catch {
      return { stderr: 'ccc listen names: stdin must be JSON: [{"label": "Speaker 4", "name": "Lena", "quote": "...", "time": 76}]\n', code: 2 }
    }
    const res = D.N.suggest(t.dir, input, { home })
    if (!res.ok) return { stderr: `ccc listen names: ${oneLine(res.message, 400)}\n`, code: 1 }
    windows.refresh(t.dir)
    return { stdout: `Stored ${res.count} proposal${res.count === 1 ? '' : 's'} for ${D.M.dateText(meeting)}. The person confirms them in the meeting's window; nothing is renamed until then.\n` }
  }

  if (ctx.cli && typeof ctx.cli.register === 'function') {
    keep(
      ctx.cli.register('listen', async (argv, call) => {
        const p = CLI.parse(argv)
        if (p.error) return { stderr: p.error + '\n', code: 2 }
        if (p.cmd === 'help') return { stdout: CLI.HELP }
        if (p.cmd === 'status') return { stdout: await status() }
        if (p.cmd === 'names') return names(p.meeting, call && typeof call.stdin === 'string' ? call.stdin : '')
        if (p.cmd === 'stop') {
          const res = stopRecording()
          return res.ok ? { stdout: res.message + '\n' } : { stderr: res.message + '\n', code: 1 }
        }
        // start: never from a Claude tab (the app sets tabId from the caller's session token, not its arguments). Not a
        // wall: any shell, a write guest's included, can run the recorder app itself; it keeps a prompt-injected Claude
        // from turning the microphone on with one command (as the cockpit's own shell-only ccc web).
        if (call && call.tabId) {
          return { stderr: 'ccc listen start is refused from a Claude tab: recording is your own act. Press Record in the Listen panel, or run it in a shell tab.\n', code: 1 }
        }
        const res = await startRecording(deps.cliStartWaitMs ?? CLI_START_WAIT_MS)
        if (!res.ok) return { stderr: res.message + '\n', code: 1 }
        return { stdout: (res.pending ? res.message : `Recording into ${res.out}. Stop with ccc listen stop or the Listen panel.`) + '\nTell the people in the meeting that you are recording.\n' }
      })
    )
  }

  return {
    tick,
    startRecording,
    startPrepare,
    windows,
    get passes() {
      return passes
    },
    stopRecording,
    startInstall,
    remove,
    status,
    get mine() {
      return mine
    },
    dispose() {
      disposed = true
      stopping.abort()
      for (const d of disposers.splice(0)) {
        try {
          d()
        } catch {}
      }
    },
  }
}

let instance = null
exports.activate = (ctx) => {
  instance = createListen(ctx)
}
exports.deactivate = () => {
  if (instance) instance.dispose()
  instance = null
}
exports.createListen = createListen
