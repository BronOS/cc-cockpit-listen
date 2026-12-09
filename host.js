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
//  - Speaker names (design-voices.md): Claude only proposes (`ccc listen names`, stored as proposals); a name is
//    applied, and a voiceprint kept in voices.json, only from the owner's click in the panel. voices.json is read or
//    written only while the project's Recognise voices is on. A meeting is never renamed while it is recorded or
//    transcribed (the recorder writes its files then).

const fs = require('node:fs')
const path = require('node:path')
const pins = require('./lib/pins')
const I = require('./lib/install')
const R = require('./lib/recorder')
const M = require('./lib/meetings')
const N = require('./lib/naming')
const V = require('./lib/voices')
const A = require('./lib/audio')
const CLI = require('./lib/cli')
const { LiveTail, LevelWatch } = require('./lib/live')
const { askPrompt } = require('./lib/prompt')
const { lastLines, lockHolder, oneLine } = require('./lib/files')

const PANEL = 'listen'
const TICK_MS = 1000
const IDLE_EVERY = 5 // ticks: with no panel open and nothing of ours running, look every 5 s (the badge)
const LIST_EVERY = 5 // ticks: the meetings list again (another window's transcription, a new transcript)
const CLI_START_WAIT_MS = 25000 // a `ccc` call has 30 s; the recorder may wait longer for permission prompts
const PANEL_ACTIONS = new Set(['install', 'hello', 'record', 'stop', 'meetings', 'view', 'ask', 'reveal', 'trash', 'transcribe', 'diagnostics', 'confirm', 'forget', 'fixLine', 'play'])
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
  const pin = deps.pin || pins.RECORDER
  const home = ctx.appDataDir
  const L = I.layout(home, pin)
  const serverMode = ctx.serverMode === true
  const unsupported = I.unsupported(deps.env || {})
  const log = ctx.log || { info() {}, warn() {}, error() {} }
  const disposers = []
  const keep = (d) => typeof d === 'function' && disposers.push(d)

  const views = new Set() // the owner's views with the panel open (they said hello)
  const viewing = new Map() // owner view -> the meeting name its transcript viewer shows (sent fresh after a rename)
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
      if (typeof ctx.views === 'object' && ctx.views && typeof ctx.views.access === 'function' && ctx.views.access(view) !== undefined) log.warn('post: ' + why(e))
      else views.delete(view)
    }
  }
  const toViews = (m) => [...views].forEach((v) => postTo(v, m))
  const notice = (view, text, error = false) => postTo(view, { type: 'notice', text: oneLine(text, 400), error })

  if (typeof ctx.views === 'object' && ctx.views && typeof ctx.views.onChange === 'function') {
    keep(ctx.views.onChange(({ view, access }) => access === undefined && (views.delete(view), viewing.delete(view))))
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
    return f.dir ? N.voicesPath(f.dir) : null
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

  function meetingsMessage() {
    const f = folder()
    return { type: 'meetings', list: f.dir ? M.list(f.dir, { home, now: now() }) : [] }
  }

  // ---------- the tick: the current recording, its live lines, this window's meetings ----------

  async function tick() {
    if (disposed) return
    ticks++
    if (!views.size && !mine.size && ticks % IDLE_EVERY !== 0) return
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
    decorate(msg.rec)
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
      .catch((e) => log.warn('tick: ' + why(e)))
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
      log.info(`start: ${res.ok ? (res.pending ? 'pending' : 'recording') : 'refused'}${res.out ? ' ' + res.out : ''}`)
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
    log.info('stop asked: ' + cur.out)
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
        log.info('transcribed: ' + dir)
        // Names: the new pass's labels, matched against the known voices. A failure here leaves the recorder's own
        // transcript, which is good: it is logged, never a failed transcription.
        try {
          const r = N.afterPass(dir, { voicesFile: voicesFile(), startedAt })
          if (!r.ok) log.info('names: ' + r.message)
        } catch (e) {
          log.warn('names after the pass: ' + why(e))
        }
        if (typeof ctx.notify === 'function') ctx.notify(`The transcript of ${M.dateText(name)} is ready.`, { title: 'Listen' }).catch(() => {})
      } else if (!res.busy) {
        lastError = `${M.dateText(name)}: ${res.message}`
        log.warn('transcribe: ' + lastError)
      }
      return res
    } catch (e) {
      lastError = `${M.dateText(name)}: ${why(e)}`
      return { ok: false, message: lastError }
    } finally {
      running.delete(dir)
      toViews(stateMessage(currentRec()))
      toViews(meetingsMessage())
    }
  }

  // ---------- the panel ----------

  /** The viewer's message for a meeting: its text, and for a final transcript what is known about its speakers. */
  function textMessage(name, dir) {
    const text = M.readText(dir)
    if (!text) return null
    let speakers = null
    if (text.kind === 'transcript') {
      try {
        speakers = N.view(dir, { voicesFile: voicesFile() })
      } catch (e) {
        log.warn('speakers: ' + why(e))
      }
    }
    return { type: 'text', name, date: M.dateText(name), ...text, speakers }
  }

  /** Sends a meeting's text again to every owner view showing it (after a rename or new proposals). */
  function refreshViewers(name, dir) {
    const msg = textMessage(name, dir)
    if (!msg) return
    for (const [v, n] of viewing) if (n === name && views.has(v)) postTo(v, msg)
  }

  function meetingOf(m) {
    const f = folder()
    if (f.error) return { error: f.error }
    const dir = R.meetingDir(f.dir, m.name)
    return dir ? { dir } : { error: 'That meeting is not in this project\'s meetings folder.' }
  }

  async function onPanel(m, from) {
    if (!m || typeof m !== 'object' || Array.isArray(m) || !PANEL_ACTIONS.has(m.type)) return
    if (m.name !== undefined && (typeof m.name !== 'string' || m.name.length > 32)) return
    if (m.label !== undefined && (typeof m.label !== 'string' || !V.LABEL_RE.test(m.label))) return
    if (m.person !== undefined && (typeof m.person !== 'string' || m.person.length > 200)) return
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
      case 'view': {
        const t = meetingOf(m)
        if (t.error) return notice(view, t.error, true)
        const msg = textMessage(m.name, t.dir)
        if (!msg) return notice(view, 'This meeting has no transcript or live draft yet.', true)
        viewing.set(view, m.name)
        return postTo(view, msg)
      }
      case 'confirm':
      case 'forget': {
        // Naming a speaker (Confirm a proposal, Rename) or Forget this name: the owner's click only (a guest never gets
        // here, and `ccc` has no way to do it), never while the recorder may write the meeting's files.
        const t = meetingOf(m)
        if (t.error) return notice(view, t.error, true)
        if (typeof m.label !== 'string') return notice(view, 'Which speaker?', true)
        const busy = meetingBusy(t.dir)
        if (busy) return notice(view, busy, true)
        const vf = voicesFile()
        let res
        if (m.type === 'forget') res = N.forget(t.dir, { label: m.label, voicesFile: vf, meeting: m.name })
        else {
          if (typeof m.person !== 'string') return notice(view, 'Which name?', true)
          res = N.confirm(t.dir, { label: m.label, name: m.person, voicesFile: vf, meeting: m.name, now: now() })
        }
        if (!res.ok) return notice(view, res.message, true)
        viewing.set(view, m.name)
        refreshViewers(m.name, t.dir)
        if (m.type === 'forget') {
          pushVoices()
          return notice(view, `${m.label} is a label again.`, false)
        }
        const named = V.checkName(m.person).name
        if (res.modelChanged) return notice(view, `${m.label} is ${named} in this meeting. Its voice was not kept: the known voices were measured with another voice model. Forget all voices in Listen's settings, then confirm the names again.`, true)
        pushVoices()
        return notice(view, `${m.label} is ${named}${res.sample ? '; their voice is kept to recognise them in later meetings.' : '.'}`, false)
      }
      case 'fixLine': {
        // One line fixed by the person (Not me: the call's echo; This was…; Undo): owner only like every panel action
        // (checked above), never while the recorder may write the meeting's files. No voice sample is ever kept.
        const t = meetingOf(m)
        if (t.error) return notice(view, t.error, true)
        const busy = meetingBusy(t.dir)
        if (busy) return notice(view, busy, true)
        const to = m.to === null || m.to === 'echo' || m.to === 'me' ? m.to : m.to && typeof m.to === 'object' && !Array.isArray(m.to) ? { label: m.to.label, name: m.to.name } : undefined
        if (to === undefined || !Number.isInteger(m.index)) return notice(view, 'Which line?', true)
        const res = N.fixLine(t.dir, { index: m.index, to, text: typeof m.text === 'string' ? m.text : undefined, voicesFile: voicesFile() })
        if (!res.ok) return notice(view, res.message, true)
        viewing.set(view, m.name)
        refreshViewers(m.name, t.dir)
        return notice(view, to === null ? 'Line put back.' : to === 'echo' ? 'Removed from the transcript as the call\'s echo.' : to === 'me' ? 'Kept as yours.' : 'Line moved.', false)
      }
      case 'play': {
        // A stretch of the recording around a transcript line, both sides mixed (lib/audio.js): owner only like every
        // panel action (checked above). Sent in parts of 10 s, each under the 1 MiB panel message; `id` is the page's,
        // so it can drop the parts of a clip it no longer wants.
        const t = meetingOf(m)
        if (t.error) return notice(view, t.error, true)
        if (!Number.isInteger(m.id) || m.id < 0 || m.id > 1e9) return
        const c = A.clip(t.dir, m.start, m.end)
        if (!c.ok) {
          postTo(view, { type: 'audio', id: m.id, error: c.message })
          return notice(view, c.message, true)
        }
        c.parts.forEach((data, part) => postTo(view, { type: 'audio', id: m.id, part, parts: c.parts.length, rate: c.rate, data }))
        return
      }
      case 'ask': {
        const t = meetingOf(m)
        if (t.error) return notice(view, t.error, true)
        const transcript = path.join(t.dir, 'transcript.md')
        // A regular file, not a link: Claude is pointed at this path, so a link swapped in would aim it elsewhere.
        let isFile = false
        try {
          isFile = fs.lstatSync(transcript).isFile()
        } catch {}
        if (!isFile) return notice(view, 'No transcript yet: Transcribe it first.', true)
        try {
          await ctx.sessions.open({ cwd: ctx.projectDir, prompt: askPrompt(transcript), focus: true })
        } catch (e) {
          notice(view, 'Could not open a Claude tab: ' + why(e), true)
        }
        return
      }
      case 'reveal': {
        if (serverMode || view !== 'desktop') return notice(view, 'Reveal in Finder works in the desktop window only.', true)
        const t = meetingOf(m)
        if (t.error) return notice(view, t.error, true)
        // The meetings folder may be outside the project, where ctx.files.reveal cannot go: `open -R`, argv only.
        const r = await ctx.exec(['/usr/bin/open', '-R', t.dir], { timeoutMs: 10000 }).catch((e) => ({ code: 1, stderr: why(e) }))
        if (r.code !== 0) notice(view, 'Finder did not open: ' + oneLine(r.stderr || '', 200), true)
        return
      }
      case 'trash': {
        // The meeting's folder to the Trash (Oleg 2026-12-04), never deleted outright: the Trash is the undo. Only a
        // folder the list shows (a meeting name, a real folder in this project's meetings folder, no link), and not
        // while it is recorded or transcribed.
        const t = meetingOf(m)
        if (t.error) return notice(view, t.error, true)
        const cur = currentRec()
        if (cur && cur.live && path.resolve(cur.out) === path.resolve(t.dir)) return notice(view, 'It is being recorded: stop it first.', true)
        if (running.has(t.dir) || R.transcribing(home, t.dir, now())) return notice(view, 'It is being transcribed: wait for it to end.', true)
        const res = await M.trash(t.dir, { exec: ctx.exec })
        if (!res.ok) return notice(view, res.message, true)
        if (live && live.out === t.dir) live = null
        toViews(meetingsMessage())
        return notice(view, 'Moved to the Trash.', false)
      }
      case 'transcribe': {
        const t = meetingOf(m)
        if (t.error) return notice(view, t.error, true)
        if (running.size) return notice(view, 'One transcription at a time: wait for the one running.', true)
        const blocked = R.transcribeBlocker(home, t.dir, now())
        if (blocked) return notice(view, blocked, true)
        const res = await runTranscribe(t.dir)
        return notice(view, res.ok ? 'Transcript ready.' : res.message, !res.ok)
      }
    }
  }

  if (ctx.panels && typeof ctx.panels.onMessage === 'function') {
    keep(
      ctx.panels.onMessage(PANEL, (m, from) =>
        onPanel(m, from).catch((e) => {
          log.warn('panel: ' + why(e))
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
      log.warn('install: ' + installError)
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
    const p = N.voicesPath(f.dir)
    if (m.type === 'forgetVoices') {
      N.forgetAll(p)
      log.info('forgot all voices: ' + p)
      return { ok: true }
    }
    if (!voicesFile()) return { ok: false, message: 'Recognise voices is off for this project.' }
    if (typeof m.person !== 'string' || m.person.length > 200) return { ok: false, message: 'Which person?' }
    return N.forgetPerson(p, m.person)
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
    const p = N.voicesPath(f.dir)
    return { type: 'voices', on, file: p, exists: N.isFile(p), people: on ? N.people(p) : [] }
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
            log.warn('settings page: ' + why(e))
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
    const res = N.suggest(t.dir, input)
    if (!res.ok) return { stderr: `ccc listen names: ${oneLine(res.message, 400)}\n`, code: 1 }
    refreshViewers(meeting, t.dir)
    return { stdout: `Stored ${res.count} proposal${res.count === 1 ? '' : 's'} for ${M.dateText(meeting)}. The person confirms them in the Listen panel (the meeting's transcript); nothing is renamed until then.\n` }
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
