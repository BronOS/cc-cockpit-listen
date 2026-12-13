'use strict'
// The meeting window (design-window.md §1-§4, §7): one html overlay per meeting (`ctx.overlay.start`, size full,
// `notes: { key }`, manifest `overlays.perView`), drawn by overlay/meeting.html with the vendored kit. This file is
// its host side: opening and focusing, the kit's state per copy, the page's `listen.*` messages routed to the naming,
// audio and pass functions, Undo, deltas to every copy, Ask, Discuss, and the notes' clean-up on Trash.
//
// Rules this file keeps:
//  - Owner only. A guest's copy is hidden the moment it connects and the kit never hears it (so it is never greeted
//    and never sent the meeting); a message whose `from` is not the owner's, or has no copy, does nothing at all. A
//    missing `from` is not read as the owner (an older app without guests would send none; Listen needs perView,
//    which such an app lacks, so failing closed costs nothing). Every naming and playing action is the owner's.
//  - The page names nothing: the meeting is the one this handle was opened for. A message carries the pass id, line
//    indexes and the text the page showed, each checked here and again by the naming functions; never a path, a
//    meeting name, a model or a time to play.
//  - Every action of an owner copy is answered: `listen.done` with its `req`, ok or a refusal with a `reason` from
//    a fixed list (busy, stale, rate, limit, invalid, gone, desktop), never silence. The host writes every text.
//  - Answers go to the asking copy; naming changes go to every copy as a small delta (no transcript text), and the
//    kit state is kept current so a copy that comes later misses nothing.
//  - Naming is refused while the meeting is recorded or transcribed (the recorder writes its files then).
//  - Undo is one level per meeting, in memory: any later change, here or in another window (the names file's
//    `rev`), makes it stale; nothing survives a window close.

const fs = require('node:fs')
const path = require('node:path')
const V = require('./voices')
const P = require('./prompt')
const F = require('./fold')
const { makePage } = require('../kit/host/shared-page.js')

const OVERLAY_FILE = 'overlay/meeting.html'
/** main's own cap is 3 open per plugin; counting ours first gives the person a reason instead of the app's error. */
const MAX_WINDOWS = 3
const PLAY_MAX = 30 // part requests per copy per PLAY_WINDOW_MS (the page debounces seeks 150 ms)
const CLIP_MAX = 10 // a speaker box's ▶ clips per copy per PLAY_WINDOW_MS
const PLAY_WINDOW_MS = 10000
const TEXT_MAX = 4000
const PASS_RE = /^[0-9a-f]{16}$/
const REQ_MAX = 2 ** 31
const MAX_INT = 1e7 // an index or epoch past this is a bad message, not a long meeting
const DRAWER = { ids: ['notes', 'ask'], first: 'notes' }
const PREPARE_BUTTON = { id: 'prepare', label: 'Prepare with Claude', slot: 'start' }
const KINDS = ['play', 'clip', 'name', 'forget', 'fix', 'tick', 'reject', 'undo', 'prepare', 'cancel', 'transcribe', 'reveal', 'trash']
/** The types that act on the pass the page shows: they carry its id, and a stale one is refused. */
const NAMING = new Set(['name', 'forget', 'fix', 'tick', 'reject', 'clip'])
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

const isOwner = (from) => !!from && typeof from === 'object' && from.access === 'owner' && typeof from.view === 'string'
const isInt = (v, max = MAX_INT) => Number.isInteger(v) && v >= 0 && v <= max
const why = (e) => String((e && e.message) || e).slice(0, 300)

/** "Fri 4 Dec 09:16" from a meeting folder's name (2026-12-04_091636), local time as the recorder named it. */
function prettyDate(name) {
  const [y, mo, d, h, mi] = [name.slice(0, 4), name.slice(5, 7), name.slice(8, 10), name.slice(11, 13), name.slice(13, 15)].map(Number)
  const t = new Date(y, mo - 1, d, h, mi)
  if (Number.isNaN(t.getTime())) return name
  return `${DAYS[t.getDay()]} ${t.getDate()} ${MONTHS[t.getMonth()]} ${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`
}

/** The notes key of a meeting: per project (the app keys notes per project and plugin), by its folder name. */
const notesKey = (name) => 'listen:' + name

/**
 * The overlay handle as the kit's page helper sees it: the owner's copies only. A guest's copy is hidden from it the
 * moment it connects (`handle.hide`, for the overlay's life) and the kit never hears it, so it is never greeted or
 * sent the meeting; a non-owner's message is dropped. Own properties over the real handle, the rest delegated.
 */
function ownerOnly(handle, log) {
  handle.onConnect((from) => {
    if (isOwner(from)) return
    try {
      handle.hide({ copy: from && from.copy })
      log('guest copy hidden')
    } catch (e) {
      log('a guest copy was not hidden: ' + errCode(e))
    }
  })
  const view = Object.create(handle)
  const only = (method, at) => (fn) => handle[method]((...args) => (isOwner(args[at]) && typeof args[at].copy === 'string' ? fn(...args) : undefined))
  for (const [method, at] of [['onConnect', 0], ['onDisconnect', 0], ['onMessage', 1]]) Object.defineProperty(view, method, { value: only(method, at) })
  return view
}

/**
 * createWindows({ ctx, mods, facts, now, log }). `mods()` gives { N, A, AN, M } (the data functions, read at each
 * call so tests and the merge can swap them). `facts` are the host's: dirOf(name), voicesFile(), home, serverMode,
 * busy(dir) (why naming may not happen now, or null), passState(dir) ('running' | 'elsewhere' | { failed: message } | null),
 * passSettings() ({ model, effort, instructions } the project's pass would use),
 * prepare(dir) and cancel(dir) ({ ok, reason?, message? }), transcribe(dir), trash(dir), reveal(dir) (promises of
 * { ok, message?, reason? }), notesSent(name), discussed(name, count), changed(dir) (a naming change made here),
 * notice(view, text, error).
 */
/**
 * What a log line says of an error: a system error's code and call (EACCES open), never its message, which names the
 * file (and a path with a space in it gets past any filter); any other error by its name only (a JSON parse error's
 * message quotes the text it read).
 */
function errCode(e) {
  if (e && typeof e.code === 'string' && e.code) return e.code + (e && typeof e.syscall === 'string' ? ' ' + e.syscall : '')
  return (e && typeof e.name === 'string' && e.name) || 'Error'
}

function createWindows({ ctx, mods, facts, now = Date.now, log = () => {} }) {
  const byName = new Map() // meeting name -> the window
  let gotoSeq = 0
  let opSeq = 0

  const info = (text) => {
    try {
      log(text)
    } catch {}
  }

  // ---------- what a window shows ----------

  /** Reads the meeting's files into w: view (transcript) or draft, the analysis, the audio. False: nothing to show. */
  function load(w) {
    const { N, A, M } = mods()
    // The voices file is the window's own from here on (the project's setting as it was at open, renewed only by a
    // settings change with the same folder): a message in flight or a reload after a folder change never reaches
    // another folder's voices.
    if (w.voicesFile === undefined) w.voicesFile = facts.voicesFile()
    w.view = N.view(w.dir, { voicesFile: w.voicesFile, meeting: w.name })
    w.draft = w.view ? null : M.readDraft(w.dir)
    if (!w.view && !w.draft) return false
    const a = A.info(w.dir)
    w.audio = a && a.ok ? a : null
    w.busy = !!facts.busy(w.dir)
    return true
  }

  /** The analysis read for the current pass: { analysis, stale } or null (a draft has none). */
  function analysisOf(w) {
    if (!w.view) return null
    try {
      return mods().AN.read(w.dir, w.view.pass)
    } catch (e) {
      info('analysis not read: ' + errCode(e))
      return null
    }
  }

  /**
   * The pass state shown in the window: none, running, failed, stale or done, with what a run would use (the
   * project's model and effort) and send (about how many characters of transcript), for the Summary card's words.
   */
  function prepOf(w, a) {
    const p = facts.passState(w.dir)
    const s = facts.passSettings()
    // Another window's pass shows as running with `elsewhere`: the page offers no Cancel (only that window can).
    const prep = p === 'running' ? { state: 'running' } : p === 'elsewhere' ? { state: 'running', elsewhere: true } : p && typeof p.failed === 'string' ? { state: 'failed', message: p.failed } : { state: a ? (a.stale ? 'stale' : 'done') : 'none' }
    if (s && typeof s.model === 'string') prep.model = s.model
    if (s && typeof s.effort === 'string') prep.effort = s.effort
    if (w.view) prep.chars = P.transcriptChars(w.view.lines)
    return prep
  }

  const linesOf = (w) => (w.view ? w.view.lines : w.draft ? w.draft.lines : [])
  const secondsOf = (w) => {
    if (w.audio && typeof w.audio.seconds === 'number') return w.audio.seconds
    const lines = linesOf(w)
    return lines.length ? lines[lines.length - 1].end : 0
  }

  /** The kit state of one copy: the window's current files, plus a goto for the view that asked to open at a line. */
  function stateFor(w, from) {
    if (!isOwner(from)) return null
    const a = analysisOf(w)
    const st = {
      v: 1,
      meeting: { date: prettyDate(w.name), seconds: secondsOf(w), kind: w.view ? 'transcript' : 'draft' },
      busy: w.busy,
      view: w.view,
      draft: w.draft,
      analysis: a, // { analysis, stale } or null
      prep: prepOf(w, a),
      audio: w.audio,
      notesSent: facts.notesSent(w.name),
    }
    const g = w.gotos.get(from.view)
    if (g) {
      // Consumed by the first copy of that view: a reload there starts where it is.
      w.gotos.delete(from.view)
      st.goto = g
    }
    return st
  }

  /** Every copy gets the current state (on open, a new pass, a pass's end, Transcribe again). */
  function setAll(w) {
    w.page.set(w.token, { document: '' })
  }

  /** The toolbar's Prepare: while there is no current analysis and no run, never on a draft. */
  function buttonsOf(w) {
    if (!w.view) return []
    const s = prepOf(w, analysisOf(w)).state
    return s === 'none' || s === 'stale' || s === 'failed' ? [PREPARE_BUTTON] : []
  }
  function syncButtons(w) {
    const next = buttonsOf(w)
    const text = JSON.stringify(next)
    if (text === w.buttons) return
    w.buttons = text
    try {
      w.handle.setButtons(next)
    } catch (e) {
      info('buttons not set: ' + errCode(e))
    }
  }

  // ---------- answers and deltas ----------

  function done(w, copy, m) {
    w.page.post(copy, { type: 'listen.done', ...m })
  }
  function refuse(w, copy, req, kind, reason, text) {
    info(`refused ${kind} ${reason}`)
    const m = { kind, ok: false, reason, text: String(text || 'That was refused.').slice(0, 400) }
    if (req !== undefined) m.req = req
    done(w, copy, m)
  }

  const sameLine = (a, b) => {
    const { text: ta, ...ra } = a
    const { text: tb, ...rb } = b
    return JSON.stringify(ra) === JSON.stringify(rb)
  }

  /** After a change: N.view again; a delta to every copy (or the whole state when the pass changed). */
  function refresh(w) {
    const prev = w.view
    let next
    try {
      next = mods().N.view(w.dir, { voicesFile: w.voicesFile, meeting: w.name })
    } catch (e) {
      info('view not read: ' + errCode(e))
      return
    }
    if (!prev || !next || prev.pass !== next.pass) {
      reload(w)
      return
    }
    w.view = next
    const lines = next.lines.filter((l, i) => !prev.lines[i] || !sameLine(prev.lines[i], l)).map(({ text, ...rest }) => rest)
    w.page.each({ type: 'listen.delta', pass: next.pass, labels: next.labels, lines, clips: next.clips, suggested: next.suggested, rejected: next.rejected, known: next.known })
  }

  /** The files changed under the window (a new pass, a draft turned transcript): the whole state again. */
  function reload(w) {
    if (w.closing) return // on its way out (a new meetings folder): nothing more is read for it
    if (!load(w)) {
      w.handle.close()
      return
    }
    w.undo = null
    setAll(w)
    syncButtons(w)
  }

  // ---------- the page's actions ----------

  function rateOk(w, key, copy, max) {
    const t = now()
    const list = (w[key].get(copy) || []).filter((at) => t - at < PLAY_WINDOW_MS)
    if (list.length >= max) {
      w[key].set(copy, list)
      return false
    }
    list.push(t)
    w[key].set(copy, list)
    return true
  }

  /** A part request's epoch: one older than the newest this copy asked with is a seek's leftover, dropped. */
  function freshEpoch(w, copy, epoch) {
    const last = w.epochs.get(copy)
    if (last !== undefined && epoch < last) {
      info('part dropped (epoch)')
      return false
    }
    w.epochs.set(copy, epoch)
    return true
  }

  function play(w, m, from, req) {
    const { epoch, index } = m
    if (!isInt(epoch) || !isInt(index)) return refuse(w, from.copy, req, 'play', 'invalid', 'Which part?')
    const part = (error, message) => w.page.post(from.copy, { type: 'listen.part', req, epoch, index, error, message })
    if (!w.audio) return part('gone', 'This meeting has no recording to play.')
    if (!rateOk(w, 'plays', from.copy, PLAY_MAX)) return part('rate', 'Too many parts asked at once.')
    if (!freshEpoch(w, from.copy, epoch)) return
    // No check against the parts the window saw when it opened: a meeting still recorded grows, and the part read
    // from the file as it is now says range, and `last`.
    const r = mods().A.part(w.dir, index, w.audio.gain)
    if (!r || !r.ok) return part(r && r.error === 'range' ? 'range' : 'gone', (r && r.message) || 'The recording could not be read.')
    info(`part ${from.view} ${epoch} ${index}`)
    w.page.post(from.copy, { type: 'listen.part', req, epoch, index, rate: r.rate, data: r.data, last: r.last })
  }

  function clip(w, m, from, req, line) {
    const { epoch } = m
    if (!isInt(epoch)) return refuse(w, from.copy, req, 'clip', 'invalid', 'Which clip?')
    const index = line.i
    const fail = (error, message) => w.page.post(from.copy, { type: 'listen.clipAudio', req, epoch, index, error, message })
    if (!w.audio) return fail('gone', 'This meeting has no recording to play.')
    if (!rateOk(w, 'clips', from.copy, CLIP_MAX)) return fail('rate', 'Too many clips asked at once.')
    const c = mods().A.clip(w.dir, line.start, line.end)
    if (!c || !c.ok) return fail('gone', (c && c.message) || 'The recording could not be read.')
    c.parts.forEach((data, part) => w.page.post(from.copy, { type: 'listen.clipAudio', req, epoch, index, part, parts: c.parts.length, rate: c.rate, data }))
  }

  const nameOfLabel = (w, label) => {
    const l = w.view && w.view.labels.find((x) => x.label === label)
    return l && l.name ? l.name : label
  }

  /** A refused naming function's answer: its own reason when it says one, else a failed check. */
  const REASONS = ['busy', 'stale', 'rate', 'limit', 'invalid', 'gone', 'desktop']
  const reasonOf = (res) => (REASONS.includes(res.reason) ? res.reason : res.stale ? 'stale' : res.busy ? 'busy' : 'invalid')

  /**
   * The `to` of a line fix, checked: null, 'echo', 'me', { label } or { name }; { error } when it is none of them
   * (a name's own reason when it is a bad name).
   */
  function toOf(to) {
    if (to === null || to === 'echo' || to === 'me') return { to }
    const bad = { error: 'Which line, and whose?' }
    if (!to || typeof to !== 'object' || Array.isArray(to) || Object.keys(to).length !== 1) return bad
    if (typeof to.label === 'string') return V.LABEL_RE.test(to.label) ? { to: { label: to.label } } : bad
    if (typeof to.name === 'string') {
      const n = V.checkName(to.name)
      return n.error ? { error: n.error } : { to: { name: n.name } }
    }
    return bad
  }

  function fixText(w, to, line) {
    if (to === null) return 'Line put back.'
    if (to === 'echo') return "Removed as the call's echo."
    // A "Me" line the voice check left out, kept by the person; any other line moved to Me (the person's correction:
    // Me is in every re-assign menu).
    if (to === 'me') return line.label === 'Me' ? 'Kept as yours.' : 'Moved to Me.'
    return `Moved to ${to.label ? nameOfLabel(w, to.label) : to.name}.`
  }

  /** The naming types: checked, refused while busy, run under the pass the page showed, answered, Undo kept. */
  function naming(w, kind, m, from, req) {
    const say = (reason, text) => refuse(w, from.copy, req, kind, reason, text)
    if (!w.view) return say('invalid', 'A live draft cannot be named: transcribe the meeting first.')
    if (typeof m.pass !== 'string' || !PASS_RE.test(m.pass)) return say('invalid', 'Which transcript?')
    if (m.pass !== w.view.pass) return say('stale', 'The transcript changed: it is shown again.')
    const lineAt = (i) => (isInt(i) && i < w.view.lines.length ? w.view.lines[i] : null)
    if (kind === 'clip') {
      const line = lineAt(m.index)
      if (!line) return say('invalid', 'That line is not in this transcript.')
      return clip(w, m, from, req, line)
    }
    const busy = facts.busy(w.dir)
    if (busy) return say('busy', busy)
    if (m.text !== undefined && (typeof m.text !== 'string' || m.text.length > TEXT_MAX)) return say('invalid', 'That line is not in this transcript.')
    const { N } = mods()
    const o = { pass: m.pass, voicesFile: w.voicesFile, meeting: w.name, home: facts.home, now: now() }
    const label = typeof m.label === 'string' && V.LABEL_RE.test(m.label) ? m.label : null
    let run
    let text
    let undoable = true
    let named = null // a label's naming: { label, name }, what its Undo was made for
    let same = false // the label already confirmed as exactly this name: nothing the person sees changes
    if (kind === 'name') {
      const n = V.checkName(m.name)
      if (n.error) return say('invalid', n.error)
      if (m.scope === 'label') {
        if (!label) return say('invalid', 'Which speaker?')
        const cur = w.view && w.view.labels.find((x) => x.label === label)
        named = { label, name: n.name }
        // Exact: a respelling ("Lena" to "LENA") is a change of its own, whose Undo brings the old spelling back.
        same = !!cur && cur.source === 'confirmed' && cur.name === n.name
        run = () => N.confirm(w.dir, { ...o, label, name: n.name })
        text = (res) =>
          res.modelChanged
            ? `${label} is ${n.name} in this meeting. Its voice was not kept: the known voices were measured with another voice model. Forget all voices in Listen's settings, then name them again.`
            : res.full
              ? `${label} is ${n.name}. Their voice from this meeting was not kept: ${n.name} has ${V.MAX_SAMPLES} samples from newer meetings.`
              : `${label} is ${n.name}.${res.sample ? ' Their voice is kept to recognise them in later meetings.' : ''}`
      } else if (m.scope === 'line') {
        if (!lineAt(m.index)) return say('invalid', 'That line is not in this transcript.')
        run = () => N.fixLine(w.dir, { ...o, index: m.index, text: m.text, to: { name: n.name } })
        text = () => `This line is ${n.name}.`
      } else return say('invalid', 'Name the speaker or this line?')
    } else if (kind === 'forget') {
      if (!label) return say('invalid', 'Which speaker?')
      const was = nameOfLabel(w, label)
      run = () => N.forget(w.dir, { ...o, label })
      text = () => `Forgot ${was}: back to ${label}.`
    } else if (kind === 'fix') {
      const t = toOf(m.to)
      if (t.error) return say('invalid', t.error)
      const line = lineAt(m.index)
      if (!line) return say('invalid', 'That line is not in this transcript.')
      const to = t.to
      run = () => N.fixLine(w.dir, { ...o, index: m.index, text: m.text, to })
      text = () => fixText(w, to, line)
    } else if (kind === 'tick') {
      if (!lineAt(m.index) || typeof m.on !== 'boolean') return say('invalid', 'Which clip?')
      run = () => N.tick(w.dir, { ...o, index: m.index, on: m.on })
      text = (res) => `${res.count} of 3 picked.`
      undoable = false // a tick is a switch: unticking is its undo
    } else if (kind === 'reject') {
      const n = V.checkName(m.name)
      if (!label || n.error) return say('invalid', 'Which suggestion?')
      run = () => N.reject(w.dir, { ...o, label, name: n.name })
      text = () => `Not ${n.name}.`
    }
    // The snapshot an Undo restores is taken by the op itself, under its lock (`snap: true`): one taken here, before the
    // op, could miss a change another window made in between, and the Undo would then wipe it.
    if (undoable) o.snap = true
    const res = run()
    if (!res || !res.ok) return say(reasonOf(res || {}), (res && res.message) || 'That was refused.')
    const answer = { req, kind, ok: true, text: text(res) }
    const snap = undoable && res.snap && typeof res.snap === 'object' ? res.snap : null
    if (kind === 'tick' && res.warn && typeof res.warn.name === 'string') answer.warn = { name: res.warn.name, score: res.warn.score }
    const forThis = (u) => !!u && !!named && u.label === named.label && u.name === named.name
    if (undoable && same) {
      // Nothing the person sees changed: the speaker confirmed again as the exact same name (with Recognise voices on
      // the sample is written again: a new voices.json, so a new rev). The Undo made for this very naming is handed
      // back, now matching the new rev, when nothing else was written since (revBefore: the rev the op read under its
      // own locks before it ran). Otherwise no Undo: there is nothing here to undo, and another speaker's Undo (or one
      // from before another window's write) would undo something else.
      if (forThis(w.undo) && typeof res.rev === 'string' && (res.rev === w.undo.rev || res.revBefore === w.undo.rev)) {
        w.undo = { ...w.undo, rev: res.rev }
        answer.undo = { op: w.undo.op }
      }
    } else if (undoable && typeof res.rev === 'string' && (res.revBefore === res.rev || (w.undo && res.rev === w.undo.rev))) {
      // Nothing changed at all (a Forget of a speaker with no name, the same fix again): no Undo of its own, and the
      // last one belongs to another action. That one still stands for its own answer.
    } else if (snap) {
      w.undo = { op: 'u' + ++opSeq, snap, rev: res.rev, ...(named || {}) }
      answer.undo = { op: w.undo.op }
    } else w.undo = null // no snapshot back (a naming file without it): no Undo rather than one that could not work
    // The delta first, then the answer: a page acting on the answer (the speaker box it reopens) sees the change.
    refresh(w)
    done(w, from.copy, answer)
    facts.changed(w.dir)
  }

  function undo(w, m, from, req) {
    const say = (reason, text) => refuse(w, from.copy, req, 'undo', reason, text)
    if (typeof m.op !== 'string' || m.op.length > 40) return say('invalid', 'Undo what?')
    const u = w.undo
    if (!u || u.op !== m.op || !w.view) return say('stale', 'That can no longer be undone: something changed since.')
    const busy = facts.busy(w.dir)
    if (busy) return say('busy', busy)
    const o = { pass: w.view.pass, voicesFile: w.voicesFile, meeting: w.name, home: facts.home, now: now(), rev: u.rev }
    const res = mods().N.restore(w.dir, u.snap, o)
    if (!res || !res.ok) {
      const reason = reasonOf(res || { stale: true })
      // Busy is for now (another window's click): the Undo stays for the next try. Anything else ends it.
      if (reason !== 'busy') w.undo = null
      return say(reason, (res && res.message) || 'That can no longer be undone: something changed since.')
    }
    w.undo = null
    refresh(w)
    done(w, from.copy, { req, kind: 'undo', ok: true, text: 'Undone.' })
    facts.changed(w.dir)
  }

  /** An action answered when its promise settles; a throw is a refusal, never silence. */
  function later(w, copy, req, kind, p, okText) {
    Promise.resolve(p)
      .then((r) => {
        if (r && r.ok) done(w, copy, { req, kind, ok: true, text: kind !== 'transcribe' && typeof r.message === 'string' && r.message ? r.message : okText })
        else refuse(w, copy, req, kind, (r && r.reason) || (r && r.busy ? 'busy' : 'invalid'), r && r.message)
      })
      .catch((e) => refuse(w, copy, req, kind, 'invalid', why(e)))
  }

  function onMessage(w, m, from) {
    if (!m || typeof m !== 'object' || Array.isArray(m)) return refuse(w, from.copy, undefined, 'unknown', 'invalid', 'Not a message.')
    const kind = typeof m.type === 'string' && m.type.startsWith('listen.') ? m.type.slice(7) : ''
    if (!KINDS.includes(kind)) return refuse(w, from.copy, undefined, 'unknown', 'invalid', 'Not a message.')
    if (!isInt(m.req, REQ_MAX)) return refuse(w, from.copy, undefined, kind, 'invalid', 'Not a message.')
    const req = m.req
    if (kind === 'play') return play(w, m, from, req)
    if (NAMING.has(kind)) return naming(w, kind, m, from, req)
    if (kind === 'undo') return undo(w, m, from, req)
    if (kind === 'prepare') {
      if (!w.view) return refuse(w, from.copy, req, kind, 'invalid', 'A live draft cannot be prepared: transcribe the meeting first.')
      const r = facts.prepare(w.dir)
      return r.ok ? done(w, from.copy, { req, kind, ok: true, text: 'Preparing with Claude…' }) : refuse(w, from.copy, req, kind, r.reason || 'invalid', r.message)
    }
    if (kind === 'cancel') {
      const r = facts.cancel(w.dir)
      return r.ok ? done(w, from.copy, { req, kind, ok: true, text: 'Canceled.' }) : refuse(w, from.copy, req, kind, r.reason || 'invalid', r.message)
    }
    if (kind === 'transcribe') return later(w, from.copy, req, kind, facts.transcribe(w.dir), 'Transcript ready.')
    if (kind === 'reveal') {
      if (facts.serverMode || from.view !== 'desktop') return refuse(w, from.copy, req, kind, 'desktop', 'Reveal in Finder works in the desktop window only.')
      return later(w, from.copy, req, kind, facts.reveal(w.dir), 'Shown in Finder.')
    }
    if (kind === 'trash') {
      return later(
        w,
        from.copy,
        req,
        kind,
        Promise.resolve(facts.trash(w.dir)).then((r) => {
          if (r && r.ok) clearNotes(w.name).finally(() => w.handle.close())
          return r
        }),
        'Moved to the Trash.'
      )
    }
  }

  // ---------- Ask and Discuss ----------

  async function onAsk(w, from) {
    if (!isOwner(from)) return null
    let notes = []
    try {
      notes = (await ctx.notes(notesKey(w.name)).list()).notes || []
    } catch {}
    const a = analysisOf(w)
    // A stale analysis still has the meeting's topics and summary; the digest says they came from an earlier transcript.
    const r = P.askText({ date: prettyDate(w.name), lines: linesOf(w), analysis: a ? a.analysis : null, analysisStale: !!(a && a.stale), notes })
    info(`ask ${r.text.length} ${r.full ? 'full' : 'digest'}`)
    return { text: r.text }
  }

  /** A regular file's path (never a link: Claude is pointed at it, and a link swapped in would aim it elsewhere). */
  const regular = (p) => {
    try {
      return fs.lstatSync(p).isFile() ? p : null
    } catch {
      return null
    }
  }

  async function onDiscuss(w, from) {
    if (!isOwner(from)) throw new Error("The meeting is the owner's: it is not shared with guests.")
    try {
      const l = await ctx.notes(notesKey(w.name)).list()
      w.sending = (l.notes || []).length + (l.global && l.global.trim() ? 1 : 0)
    } catch {
      w.sending = 0
    }
    const files = {
      folder: w.dir,
      transcript: regular(path.join(w.dir, 'transcript.md')),
      analysis: regular(path.join(w.dir, 'analysis.json')),
      draft: w.view ? null : regular(path.join(w.dir, 'live.jsonl')),
    }
    return { text: P.discussText({ date: prettyDate(w.name), files }) }
  }

  /** Trash: the meeting's notes go with it (a kept Ask chat cannot be removed by a plugin). */
  async function clearNotes(name) {
    if (typeof ctx.notes !== 'function') return
    try {
      const n = ctx.notes(notesKey(name))
      const l = await n.list()
      for (const x of l.notes || []) await n.remove(x.id)
      if (l.global) await n.setGlobal('')
    } catch (e) {
      info('notes not cleared: ' + errCode(e))
    }
  }

  // ---------- opening ----------

  /**
   * Opens a meeting's window, or focuses it when it is open. `view` is the panel view that asked; `index` (a line)
   * and `query` open it there, flashed, without playing. { ok } or { ok: false, reason, message }.
   */
  /**
   * Where a search result opens: its line with the query, or for a hit with no line (a title, a topic) the first shown
   * line that has the query (the top when none does), so the query still reaches the window's search.
   */
  function wantOf(w, index, q) {
    if (isInt(index)) return { index, ...(q ? { query: q } : {}) }
    if (!q) return null
    const lines = linesOf(w).filter((l) => !P.hidden(l))
    if (!lines.length) return null
    const words = F.queryWords(q)
    const hit = words.length ? lines.find((l) => F.matchText(String(l.text || ''), String(l.speaker || ''), words)) : null
    return { index: (hit || lines[0]).i, query: q }
  }

  function open(name, { view, index, query } = {}) {
    const dir = facts.dirOf(name)
    if (!dir) return { ok: false, reason: 'gone', message: "That meeting is not in this project's meetings folder." }
    const q = typeof query === 'string' && query && query.length <= 200 ? query : null
    const live = byName.get(name)
    if (live) {
      live.handle.focus()
      const want = wantOf(live, index, q)
      if (want && typeof view === 'string') goto(live, view, want, false)
      return { ok: true, focused: true }
    }
    if (byName.size >= MAX_WINDOWS) return { ok: false, reason: 'limit', message: `At most ${MAX_WINDOWS} meetings are open at a time: close one first.` }
    const w = { name, dir, gotos: new Map(), plays: new Map(), clips: new Map(), epochs: new Map(), undo: null, buttons: '[]', sending: 0, token: {} }
    if (!load(w)) return { ok: false, reason: 'gone', message: 'This meeting has no transcript or live draft yet.' }
    const want = wantOf(w, index, q)
    if (want && typeof view === 'string') goto(w, view, want, true)
    const handle = ctx.overlay.start({
      kind: 'html',
      file: OVERLAY_FILE,
      title: `Meeting · ${prettyDate(name)}`,
      // Discuss's `About:` line, outside the notes' data fence: the date and time only, never Claude's title of the
      // meeting (that title is made from recognised speech).
      about: `The meeting of ${prettyDate(name)}`,
      size: 'full',
      notes: { key: notesKey(name) },
      buttons: buttonsOf(w),
    })
    w.handle = handle
    w.buttons = JSON.stringify(buttonsOf(w))
    const owned = ownerOnly(handle, info)
    w.page = makePage(owned, { ctx, tabs: DRAWER, project: (_, from) => stateFor(w, from), log: info })
    w.page.onMessage((m, from) => {
      // Answered as what it was (the page clears that action's pending state), never as an unknown.
      const t = m && typeof m.type === 'string' && m.type.startsWith('listen.') ? m.type.slice(7) : ''
      const kind = KINDS.includes(t) ? t : 'unknown'
      const req = m && isInt(m.req, REQ_MAX) ? m.req : undefined
      // A window on its way out (a new meetings folder) runs nothing more: a message still in flight would act on
      // files of a folder the project no longer uses.
      if (w.closing) return isOwner(from) && refuse(w, from.copy, req, kind, 'gone', 'This window is closing.')
      try {
        onMessage(w, m, from)
      } catch (e) {
        info('message: ' + errCode(e))
        refuse(w, from.copy, req, kind, 'gone', 'That did not work: ' + why(e))
      }
    })
    owned.onDisconnect((from) => {
      for (const k of ['plays', 'clips', 'epochs']) w[k].delete(from.copy)
    })
    handle.onButton(PREPARE_BUTTON.id, (from) => {
      if (!isOwner(from) || w.closing) return
      const r = facts.prepare(dir)
      if (!r.ok) throw new Error(r.message || 'Claude could not start.')
    })
    handle.onAsk((from) => onAsk(w, from))
    handle.onDiscuss((from) => onDiscuss(w, from))
    byName.set(name, w)
    setAll(w)
    const end = () => {
      w.page.dispose()
      if (byName.get(name) === w) byName.delete(name)
    }
    handle.result.then(
      (r) => {
        end()
        if (r && r.kind === 'discussed' && w.sending > 0) facts.discussed(name, w.sending)
      },
      (e) => {
        end()
        info('the window was refused: ' + errCode(e))
        if (typeof view === 'string') facts.notice(view, `The meeting did not open: ${why(e)}`, true)
      }
    )
    return { ok: true }
  }

  /** Opens at a line: in the state for a copy still to come, else as a message to that view's copies. */
  function goto(w, view, want, fresh) {
    const lines = linesOf(w)
    if (want.index >= lines.length) return
    const g = { seq: ++gotoSeq, ...want }
    if (!fresh && w.page.toView({ view }, { type: 'listen.goto', ...g })) return
    w.gotos.set(view, g)
  }

  // ---------- the host's events ----------

  const each = (dir, fn) => {
    for (const w of byName.values()) if (path.resolve(w.dir) === path.resolve(dir)) fn(w)
  }

  return {
    open,
    isOpen: (name) => byName.has(name),
    count: () => byName.size,
    /** Names changed outside the window (`ccc listen names`, another window on the same folder). */
    refresh: (dir) => each(dir, refresh),
    /** A new pass (Transcribe again, the final pass of a draft): the whole state again. */
    reload: (dir) => each(dir, reload),
    /** The pass started, ended or failed: the card, the button. */
    prep(dir) {
      each(dir, (w) => {
        const a = analysisOf(w)
        w.page.each({ type: 'listen.prep', prep: prepOf(w, a), analysis: a })
        syncButtons(w)
      })
    },
    /** Recording or transcribing started or ended somewhere: naming opens or closes. */
    busy() {
      for (const w of byName.values()) {
        const b = !!facts.busy(w.dir)
        if (b === w.busy) continue
        w.busy = b
        // A live draft has no pass for a delta to name: its whole state again.
        if (!w.view) setAll(w)
        else w.page.each({ type: 'listen.delta', pass: w.view.pass, busy: b })
      }
    },
    /** Each open window's meeting folder (the host watches their names files). */
    dirs: () => [...byName.values()].map((w) => w.dir),
    close(name) {
      const w = byName.get(name)
      if (!w) return
      w.closing = true
      w.handle.close()
    },
    /** Every open window (the meetings folder changed under them). */
    closeAll() {
      for (const w of [...byName.values()]) {
        w.closing = true
        try {
          w.handle.close()
        } catch {}
      }
    },
    clearNotes,
    /** The project's settings changed (the pass's model and effort, Recognise voices): each window's state again. */
    settingsChanged() {
      for (const w of [...byName.values()]) {
        if (w.closing) continue
        w.voicesFile = facts.voicesFile() // the same folder (a new one closes the windows): Recognise voices on or off
        if (!load(w)) {
          w.handle.close()
          continue
        }
        setAll(w)
        syncButtons(w)
      }
    },
    dispose() {
      for (const w of [...byName.values()]) {
        try {
          w.handle.close()
        } catch {}
        w.page.dispose()
      }
      byName.clear()
    },
  }
}

module.exports = { createWindows, errCode, prettyDate, notesKey, ownerOnly, OVERLAY_FILE, MAX_WINDOWS, PLAY_MAX, CLIP_MAX, KINDS, PREPARE_BUTTON }
