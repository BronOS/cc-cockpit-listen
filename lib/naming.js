'use strict'
// Known voices (design-voices.md §2-5): the files. A meeting's transcript.json / transcript.md rewritten with names,
// its names.json (Claude's proposals, the person's confirmations, and what the last relabel applied), and the
// project's voices.json. The host is the only writer of names.json and voices.json, and the caller (host.js) has
// already checked that the meeting is not being recorded or transcribed. The matching itself is lib/voices.js.
//
// voices.json holds voiceprints of the person's colleagues (biometric data): it is read and written only when the
// caller passes `voicesFile` (Recognise voices on), and a sample is added only from the person's own confirmation.

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const V = require('./voices')
const K = require('./lock')
const { hasAudio } = require('./audio')
const { readCapped, writeAtomic } = require('./files')

const CAP = {
  transcript: 16 * 1024 * 1024,
  speakers: 64 * 1024 * 1024, // ~2.5 KB a line: a few hours of meeting
  names: 1024 * 1024,
  voices: 32 * 1024 * 1024,
  session: 64 * 1024,
}
const file = (dir, name) => path.join(dir, name)
const MAX_VIEW_LINES = 5000 // lines sent to the panel (a few hours of meeting)
const voicesPath = (folder) => path.join(folder, 'voices.json')

function isFile(p) {
  try {
    return fs.lstatSync(p).isFile()
  } catch {
    return false
  }
}

/** Writes `text` to `p` (atomically) unless it already holds exactly that: a relabel that changes nothing touches nothing. */
function put(p, text) {
  if (readCapped(p, Math.max(CAP.transcript, Buffer.byteLength(text) + 1)) === text) return false
  writeAtomic(p, text)
  return true
}

function readSession(dir) {
  const t = readCapped(file(dir, 'session.json'), CAP.session)
  try {
    const v = t === null ? null : JSON.parse(t)
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null
  } catch {
    return null
  }
}

function readVoices(voicesFile) {
  return voicesFile ? V.parseVoices(readCapped(voicesFile, CAP.voices)) : { model: null, people: [] }
}

const NOT_A_LINE = 'That line is not in this transcript any more: open the meeting again.'
const STALE_TEXT = 'The transcript changed (it was transcribed again): open the meeting again.'
const refuse = (reason, message) => ({ ok: false, reason, message })

/**
 * The meeting's state as Undo sees it, an op's `rev`: names.json and voices.json's identity (a tick changes only
 * voices.json, and another window's tick or Forget must make an Undo stale too). Any later change ends an Undo.
 */
function rev(dir, { voicesFile } = {}) {
  const t = readCapped(file(dir, 'names.json'), CAP.names)
  return crypto
    .createHash('sha256')
    .update((t === null ? '' : t) + '\n' + (voicesFile ? identity(voicesFile) : ''))
    .digest('hex')
    .slice(0, 16)
}

/**
 * voices.json's identity: absent, or its device, inode, mtime and size. Every write of it is a new file (writeAtomic
 * renames over it), so any change anywhere, Forget person and Forget all included, ends an Undo: comparing only this
 * meeting's samples missed a Forget person after this window's Forget, and the Undo wrote the forgotten voice back.
 */
function identity(f) {
  try {
    const st = fs.lstatSync(f)
    return [st.dev, st.ino, st.mtimeMs, st.size].join(':')
  } catch {
    return 'absent'
  }
}

/**
 * Everything about a meeting's speakers: { lines, labels, prints ({ model, prints, me } or null), names, voices,
 * people (to match against), modelChanged, pass, meeting } or { error }. The pass id is recomputed from
 * transcript.json every time, never read from a file.
 */
function load(dir, { voicesFile, meeting } = {}) {
  const lines = V.parseTranscript(readCapped(file(dir, 'transcript.json'), CAP.transcript))
  if (!lines) return { error: 'This meeting has no transcript.json to name speakers in: Transcribe it first.' }
  const labels = V.labelsOf(lines)
  const prints = V.parseSpeakers(readCapped(file(dir, 'speakers.json'), CAP.speakers), lines)
  const pass = V.passId(lines)
  const namesRaw = readCapped(file(dir, 'names.json'), CAP.names)
  const stamped = passOfNames(namesRaw)
  // Written for another pass (a Transcribe again whose reset could not run): the labels it names are not this
  // transcript's (a new pass may give 'Speaker 1' to another person). A hand edit of the words keeps the pass (passId
  // leaves the words out), so it keeps every name.
  const names = stamped && stamped !== pass ? EMPTY_NAMES() : V.parseNames(namesRaw, labels)
  const voices = readVoices(voicesFile)
  // Voiceprints of another model are not comparable: no matching until the person confirms the voices again.
  const modelChanged = !!(voicesFile && prints && voices.model && voices.people.length && voices.model !== prints.model)
  const people = prints && !modelChanged ? voices.people : []
  return { lines, labels, prints, names, voices, people, modelChanged, pass, meeting: typeof meeting === 'string' ? meeting : path.basename(dir) }
}

/**
 * names.json's text, stamped with the pass it was written for: a names.json of another pass is read as empty (load), so
 * the old pass's names never land on the new pass's labels even when the reset after a pass (afterPass) could not run.
 */
function namesText(names, pass) {
  const lines = names.lines && Object.keys(names.lines).length ? { lines: names.lines } : {}
  const rejected = names.rejected && names.rejected.length ? { rejected: names.rejected } : {}
  const stamp = typeof pass === 'string' && V.PASS_RE.test(pass) ? { pass } : {}
  return JSON.stringify({ ...stamp, suggested: names.suggested, confirmed: names.confirmed, ...lines, ...rejected, ...(names.applied ? { applied: names.applied } : {}) }, null, 2) + '\n'
}

/** The pass a names.json text was written for, or null (none: written before the stamp, or not ours). */
function passOfNames(text) {
  try {
    const v = JSON.parse(text)
    return v && typeof v.pass === 'string' && V.PASS_RE.test(v.pass) ? v.pass : null
  } catch {
    return null
  }
}

const EMPTY_NAMES = () => ({ suggested: [], confirmed: {}, applied: null, lines: {}, rejected: [] })

/** Matches, then rewrites transcript.json, transcript.md and names.json's `applied`. Throws on a write failure. */
function write(dir, m) {
  const result = V.match({ lines: m.lines, prints: m.prints && m.prints.prints, people: m.people, confirmed: m.names.confirmed, fixes: m.names.lines, me: m.prints && m.prints.me })
  const lines = V.relabel(m.lines, result)
  const md = V.renderMarkdown({ lines, result, session: readSession(dir) })
  const applied = {
    labels: result.labels.map((r) => ({ label: r.label, name: r.name, source: r.source, ...(typeof r.match === 'number' ? { match: r.match } : {}), ...(r.left ? { left: r.left } : {}), split: r.split })),
    matched: result.matched,
    modelChanged: m.modelChanged,
  }
  // transcript.json first: it carries the recorder's labels (`label`), so if anything after it fails, the next
  // relabel still starts from them.
  let changed = put(file(dir, 'transcript.json'), JSON.stringify(lines, null, 2) + '\n')
  changed = put(file(dir, 'transcript.md'), md) || changed
  put(file(dir, 'names.json'), namesText({ ...m.names, applied }, m.pass))
  return { ok: true, changed, result, applied }
}

/**
 * Runs one naming op: the meeting's edit lock, and the folder's voices.json lock inside it when Recognise voices is on
 * (both read and written under it, so two hosts never lose each other's samples), then the files read, then the
 * pass checked: the page names the pass it showed, and an op on another pass (Transcribe again meanwhile) is
 * refused before anything is written. `pass` absent (a caller from before passes) is not checked. A success gains
 * `rev`, names.json's hash after it, for Undo.
 */
function op(dir, o, fn) {
  const run = () => {
    const m = load(dir, o)
    if (m.error) return refuse('gone', m.error)
    if (o.pass !== undefined && o.pass !== m.pass) return { ok: false, stale: true, reason: 'stale', message: STALE_TEXT }
    // Undo's snapshot, taken under the op's own locks: one taken before the call could miss another window's write
    // that lands between the two, and the Undo (whose rev is the op's) would wipe that write.
    const snap = o.snap === true ? snapshot(dir, o.voicesFile) : null
    // The rev before the op, read under the same locks: the caller can tell whether its own last write is still the
    // newest (another window wrote in between when it differs from the rev it holds).
    const before = o.snap === true ? rev(dir, o) : null
    const r = fn(m)
    if (r && r.ok) {
      r.rev = rev(dir, o)
      if (snap) r.snap = snap
      if (before) r.revBefore = before
    }
    return r
  }
  const res = K.withEdit(o.home, dir, () => (o.voicesFile ? K.withVoices(o.home, path.dirname(o.voicesFile), run) : run()))
  if (res && res.busy) res.reason = 'busy'
  return res
}

const now = (o) => (typeof o.now === 'number' ? o.now : Date.now())
// Whether this op may learn voices: Recognise voices on, the meeting measured, the same voice model.
const learns = (m, o) => !!(o.voicesFile && m.prints && !m.modelChanged)

function saveVoices(m, o, next) {
  put(o.voicesFile, V.voicesText(next))
  m.voices = next
  m.people = m.prints && !m.modelChanged ? next.people : []
}

/**
 * The label a line is under now: its own, or the label the person moved it to; 'Me' for a Me line or one moved to Me;
 * null for a line moved to a name with no label, or one the recorder could not place.
 */
function currentLabel(m, i) {
  const x = m.lines[i]
  if (!x || !x.label) return null
  const f = V.fixOf(m.names.lines, m.lines, i)
  if (x.label === 'Me' || f === 'me') return 'Me'
  if (f && f.label) return f.label
  if (f && f.name) return null
  return x.label
}

/** The name the person gave a line (a confirmed label, or a line moved to a name), or null. Never a voice's name. */
function personOf(m, i) {
  const f = V.fixOf(m.names.lines, m.lines, i)
  if (f && f.name) return f.name
  const l = currentLabel(m, i)
  if (!l || l === 'Me') return null
  const n = m.names.confirmed[l]
  return typeof n === 'string' ? n : null
}

/** The index of the line a ticked clip was, by its times, or -1. */
const lineOfClip = (m, t) => m.lines.findIndex((x) => x.start === t.start && x.end === t.end)

/** { voices, added }: voices with the automatic sample of `label` as `name` (the label's mean voice, as 0.4's Confirm). */
function withMean(m, o, voices, label, name) {
  const base = V.withoutSample(voices, m.meeting, label, m.pass)
  const result = V.match({ lines: m.lines, prints: m.prints.prints, people: base.people, confirmed: m.names.confirmed, fixes: m.names.lines, me: m.prints.me })
  const s = V.labelSample(m.lines, m.prints.prints, result, label, base.people, name)
  if (!s) return { voices: base, added: false }
  const v = V.withSample(base, name, s, { meeting: m.meeting, pass: m.pass, label, at: now(o), model: m.prints.model })
  // Over the cap the newest samples by meeting date are kept, so a sample of an older meeting may go at once: say so.
  const kept = samplesOfName(v, name).some((x) => x.start === undefined && x.meeting === m.meeting && x.label === label && x.pass === m.pass)
  return { voices: v, added: kept, full: !kept }
}

const samplesOfName = (v, name) => (v.people.find((p) => V.nameKey(p.name) === V.nameKey(name)) || { samples: [] }).samples

/** Whether `name` has ticked clips under `label` now (where the person sees them) in this pass. */
function ticksUnder(m, v, name, label) {
  return V.ticksOf(v, m.meeting, m.pass).some((t) => V.nameKey(t.name) === V.nameKey(name) && currentLabel(m, lineOfClip(m, t)) === label)
}

/**
 * After ticks were taken back: each label confirmed as one of `names` with no tick of that person under it gets back
 * its automatic sample (nothing ticked keeps the automatic mean: naming without listening still teaches the voice).
 */
function restoreMeans(m, o, voices, names) {
  let v = voices
  for (const name of names) {
    if (!name) continue
    for (const [label, n] of Object.entries(m.names.confirmed)) {
      if (typeof n === 'string' && V.nameKey(n) === V.nameKey(name) && !ticksUnder(m, v, n, label)) v = withMean(m, o, v, label, n).voices
    }
  }
  return v
}

/** Relabels a meeting from its files (no recorder, no audio). { ok, changed } or { ok: false, message }. */
function relabel(dir, { voicesFile } = {}) {
  const m = load(dir, { voicesFile })
  if (m.error) return { ok: false, message: m.error }
  return write(dir, m)
}

/** Runs fn (sync, under a lock) again while it answers busy, for up to about 2 s: for a write that must not be lost. */
function untilFree(fn) {
  let r = fn()
  const pause = new Int32Array(new SharedArrayBuffer(4))
  for (let k = 0; k < 40 && r && r.busy; k++) {
    Atomics.wait(pause, 0, 0, 50)
    r = fn()
  }
  return r
}

/**
 * After a successful final pass. The recorder wrote transcript.json afresh, so the labels in names.json belonged to
 * the previous pass: a new pass may number the speakers differently, and a name kept on the wrong number is the one
 * failure that matters (D5). So the proposals, confirmations and rejections of the meeting start again (voices.json
 * is kept: its samples were the right voices, and they carry their pass). A speakers.json older than the pass is the
 * previous pass's (the recorder's voiceprint step failed and left it): removed, so it is never matched against the
 * new lines. Waits out another window's edit (a moment) rather than lose the reset.
 */
function afterPass(dir, { voicesFile, startedAt, home } = {}) {
  return untilFree(() =>
    K.withEdit(home, dir, () => {
      const sp = file(dir, 'speakers.json')
      try {
        const st = fs.lstatSync(sp)
        if (typeof startedAt === 'number' && st.mtimeMs < startedAt - 1000) fs.rmSync(sp, { force: true })
      } catch {}
      const m = load(dir, { voicesFile })
      if (m.error) return { ok: false, message: m.error }
      m.names = EMPTY_NAMES()
      return write(dir, m)
    })
  )
}

function checkLabel(m, label) {
  if (typeof label !== 'string' || !m.labels.includes(label)) return `${String(label).slice(0, 20)} is not a speaker of this meeting.`
  return null
}

/**
 * The person names a label (Confirm a proposal, Rename): names.json › confirmed, and with Recognise voices on the
 * label's voice becomes a sample of that person, unless the person has ticked clips in this pass (ticks replace the
 * automatic sample). A rename takes back the label's ticks made under the old name (they were that name's voice by
 * the label). o: { label, name, voicesFile, meeting, pass, home, now }. { ok, sample, modelChanged, changed, rev } or
 * { ok: false, reason, message }.
 */
function confirm(dir, o) {
  const n = V.checkName(o.name)
  if (n.error) return refuse('invalid', n.error)
  // parseVoices drops a sample whose meeting is not a meeting folder's name, so one saved under another name would be
  // reported as kept and lost at the next read.
  if (typeof o.meeting !== 'string' || !V.MEETING_RE.test(o.meeting)) return refuse('invalid', 'That is not a meeting.')
  return op(dir, o, (m) => {
    const bad = checkLabel(m, o.label)
    if (bad) return refuse('invalid', bad)
    m.names.confirmed = { ...m.names.confirmed, [o.label]: n.name }
    put(file(dir, 'names.json'), namesText(m.names, m.pass))
    let sample = false
    let full = false
    if (learns(m, o)) {
      const lost = new Set()
      let v = V.withoutTicksOf(m.voices, m.meeting, m.pass, (t) => {
        const hit = V.nameKey(t.name) !== V.nameKey(n.name) && currentLabel(m, lineOfClip(m, t)) === o.label
        if (hit) lost.add(t.name)
        return hit
      })
      if (ticksUnder(m, v, n.name, o.label)) {
        v = V.withoutSample(v, m.meeting, o.label, m.pass)
        sample = true
      } else {
        const r = withMean(m, o, v, o.label, n.name)
        v = r.voices
        sample = r.added
        full = !!r.full
      }
      v = restoreMeans(m, o, v, [...lost])
      if (sample || isFile(o.voicesFile)) saveVoices(m, o, v)
    }
    const w = write(dir, m)
    return { ok: true, sample, ...(full ? { full: true } : {}), modelChanged: m.modelChanged, changed: w.changed }
  })
}

/** Forget this name: the label is a label again (no voice may name it), and its samples (ticks too) are taken back. */
function forget(dir, o) {
  return op(dir, o, (m) => {
    const bad = checkLabel(m, o.label)
    if (bad) return refuse('invalid', bad)
    m.names.confirmed = { ...m.names.confirmed, [o.label]: null }
    put(file(dir, 'names.json'), namesText(m.names, m.pass))
    if (o.voicesFile && isFile(o.voicesFile)) {
      const lost = new Set()
      let v = V.withoutSample(m.voices, m.meeting, o.label, m.pass)
      v = V.withoutTicksOf(v, m.meeting, m.pass, (t) => {
        const hit = currentLabel(m, lineOfClip(m, t)) === o.label
        if (hit) lost.add(t.name)
        return hit
      })
      if (m.prints && !m.modelChanged) v = restoreMeans(m, o, v, [...lost])
      saveVoices(m, o, v)
    }
    write(dir, m)
    return { ok: true }
  })
}

/**
 * Claude's proposals (`ccc listen names`): replace names.json › suggested. Never touches `confirmed`, the transcript
 * or voices.json. `input` is the parsed stdin; every entry is checked, and any bad one refuses the whole call (Claude
 * gets the reason and sends it again). A pair the person turned down ("Not Lena") is dropped. A proposal from here has
 * no checked clue line (`line` null). o (optional): { home } for the meeting's lock. { ok, count } or { ok: false, message }.
 */
function suggest(dir, input, o = {}) {
  return op(dir, { home: o.home }, (m) => {
    if (!Array.isArray(input)) return refuse('invalid', 'stdin must be a JSON array of {label, name, quote, time}.')
    if (input.length > V.MAX_SUGGESTED) return refuse('invalid', `At most ${V.MAX_SUGGESTED} proposals.`)
    const out = []
    const seen = new Set()
    const rejected = new Set(m.names.rejected.map((r) => r.label + '\n' + V.nameKey(r.name)))
    for (let i = 0; i < input.length; i++) {
      const c = V.checkSuggestion(input[i])
      if (c.error) return refuse('invalid', `entry ${i + 1}: ${c.error}`)
      if (!m.labels.includes(c.value.label)) return refuse('invalid', `entry ${i + 1}: ${c.value.label} is not a speaker of this meeting (its speakers: ${m.labels.join(', ') || 'none'})`)
      const key = c.value.label + '\n' + V.nameKey(c.value.name)
      if (seen.has(key) || rejected.has(key)) continue
      seen.add(key)
      out.push({ ...c.value, line: null })
    }
    m.names.suggested = out
    put(file(dir, 'names.json'), namesText(m.names, m.pass))
    return { ok: true, count: out.length }
  })
}

/**
 * The Claude pass's proposals, already checked by lib/analysis.js against the transcript (each with its clue `line`):
 * replace names.json › suggested wholly. Called inside the pass's own edit lock (no lock here). Returns the count.
 */
function setSuggested(dir, m, proposals) {
  m.names.suggested = proposals.slice(0, V.MAX_SUGGESTED)
  put(file(dir, 'names.json'), namesText(m.names, m.pass))
  return m.names.suggested.length
}

/** "Not Lena": the pair goes to names.json › rejected (until a new final pass) and its proposal leaves the list. */
function reject(dir, o) {
  return op(dir, o, (m) => {
    const bad = checkLabel(m, o.label)
    if (bad) return refuse('invalid', bad)
    const n = V.checkName(o.name)
    if (n.error) return refuse('invalid', n.error)
    const key = V.nameKey(n.name)
    if (!m.names.rejected.some((r) => r.label === o.label && V.nameKey(r.name) === key)) m.names.rejected = [...m.names.rejected, { label: o.label, name: n.name }].slice(-V.MAX_SUGGESTED)
    m.names.suggested = m.names.suggested.filter((s) => !(s.label === o.label && V.nameKey(s.name) === key))
    put(file(dir, 'names.json'), namesText(m.names, m.pass))
    return { ok: true }
  })
}

/**
 * What the window shows about a meeting's speakers (null: no transcript.json):
 * { pass, labels: [{ label, name, source, match?, split, left?, suggestions }], lines: [{ i, start, end, speaker,
 *   label, text, fix, echo?, doubt? }], clips: { [label]: [{ i, start, end, seconds, measured, ticked }] }, suggested,
 *   rejected, known, recognise, measured, modelChanged, audio }.
 * Names come from names.json's `applied` (what the transcript says), never a fresh match: the page must show what the
 * text shows. The host's "?" (`doubt`) does need one: a voice-named label's line its own voice did not confirm
 * ({ why: 'left' }), or a named line whose voice ranks another known person first at 0.40 or more ({ why: 'other',
 * name, score }); never with Recognise voices off, never on a line the person fixed.
 */
function view(dir, { voicesFile, meeting } = {}) {
  const m = load(dir, { voicesFile, meeting })
  if (m.error) return null
  const prints = m.prints && m.prints.prints
  const echo = V.echoLines({ lines: m.lines, prints, me: m.prints && m.prints.me })
  const applied = new Map(((m.names.applied && m.names.applied.labels) || []).map((r) => [r.label, r]))
  const labels = m.labels.map((l) => {
    const a = applied.get(l)
    return {
      label: l,
      name: a ? a.name : null,
      source: a ? a.source : null,
      ...(a && typeof a.match === 'number' ? { match: a.match } : {}),
      split: a ? a.split : {},
      ...(a && a.left ? { left: a.left } : {}),
      suggestions: m.names.suggested.filter((s) => s.label === l).map((s) => ({ name: s.name, quote: s.quote, time: s.time })),
    }
  })
  const doubts = doubtsOf(m)
  const lines = m.lines.slice(0, MAX_VIEW_LINES).map((x, i) => {
    const f = m.names.lines[i]
    const me = x.label === 'Me'
    // fix: 'echo' (a Me line hidden by the person), 'me' (a Me line kept by the person after the voice check left it
    // out, or another speaker's line moved to Me), 'moved' (to another speaker) or null. Lines the recorder could not
    // place (no label) take no fix.
    const fix = !x.label ? null : f === 'echo' ? (me ? 'echo' : null) : f === 'me' ? 'me' : f && !me ? 'moved' : null
    const e = echo.get(i)
    const d = doubts.get(i)
    return { i, start: x.start, end: x.end, speaker: x.speaker, label: x.label, text: x.text.slice(0, 4000), fix, ...(e ? { echo: { as: e.as, match: e.match } } : {}), ...(d ? { doubt: d } : {}) }
  })
  return {
    pass: m.pass,
    labels,
    lines,
    clips: clipsOf(m),
    suggested: m.names.suggested,
    rejected: m.names.rejected,
    known: m.voices.people.map((p) => p.name).sort((a, b) => a.localeCompare(b)),
    recognise: !!voicesFile,
    measured: !!(prints && prints.size), // speakers.json usable: names can be learned
    modelChanged: m.modelChanged,
    audio: hasAudio(dir), // me.wav or them.wav still there: lines can be played
  }
}

const MAX_CLIPS = 8

/** Each label's clips for the speaker box: its lines now (moves in and out), longest first, 8, plus every ticked one. */
function clipsOf(m) {
  const prints = m.prints && m.prints.prints
  const ticked = new Set(V.ticksOf(m.voices, m.meeting, m.pass).map((t) => t.start + '|' + t.end))
  const by = {}
  m.lines.forEach((x, i) => {
    if (i >= MAX_VIEW_LINES) return
    const l = currentLabel(m, i)
    if (!l || l === 'Me') return
    ;(by[l] = by[l] || []).push({ i, start: x.start, end: x.end, seconds: Math.round((x.end - x.start) * 100) / 100, measured: !!(prints && prints.has(i)), ticked: ticked.has(x.start + '|' + x.end) })
  })
  for (const l of Object.keys(by)) {
    const all = by[l].sort((a, b) => b.end - b.start - (a.end - a.start) || a.i - b.i)
    by[l] = all.filter((c, k) => k < MAX_CLIPS || c.ticked)
  }
  return by
}

/** The host's "?" per line: Map(i -> { why: 'left' } | { why: 'other', name, score }). */
function doubtsOf(m) {
  const out = new Map()
  const prints = m.prints && m.prints.prints
  const people = m.people.filter((p) => p.samples && p.samples.length)
  if (!(prints instanceof Map) || !people.length) return out
  const result = V.match({ lines: m.lines, prints, people, confirmed: m.names.confirmed, fixes: m.names.lines, me: m.prints.me })
  const rows = new Map(result.labels.map((r) => [r.label, r]))
  m.lines.forEach((x, i) => {
    if (!x.label || x.label === 'Me' || V.fixOf(m.names.lines, m.lines, i)) return
    const r = rows.get(x.label)
    const o = result.lines[i]
    if (r && r.source === 'voice' && o === null) return out.set(i, { why: 'left' })
    const p = prints.get(i)
    const name = o ? o.name : r && r.name
    if (!p || !name) return
    const [top] = V.scores(p.voiceprint, people)
    if (top && top.score >= V.LINE_CONFIRM_MIN && V.nameKey(people[top.i].name) !== V.nameKey(name)) out.set(i, { why: 'other', name: people[top.i].name, score: Math.round(top.score * 100) / 100 })
  })
  return out
}

/**
 * The person fixes one line (design-voices.md §6): o.to is 'echo' (a Me line that was the call: hidden), 'me' (a Me
 * line the voice check left out that was the person's: kept; or another speaker's line that was the person's: moved
 * to Me), { label } or { name } (another speaker's line, moved), or null (undo). Never adds a voice sample; a ticked
 * clip moved takes its sample back (`tookBack`), and Me is never a sample (the person's voice is learned from the
 * microphone). { ok, line, tookBack, rev } or { ok: false, reason, message }.
 */
function fixLine(dir, o) {
  return op(dir, o, (m) => {
    const i = o.index
    if (!Number.isInteger(i) || i < 0 || i >= m.lines.length || !m.lines[i].label) return refuse('invalid', NOT_A_LINE)
    const x = m.lines[i]
    // The page names the text it showed: a transcript written again meanwhile (a new pass) must not take the fix.
    if (typeof o.text === 'string' && o.text !== x.text) return { ok: false, stale: true, reason: 'stale', message: 'The transcript changed: open the meeting again.' }
    const fixes = { ...m.names.lines }
    const to = o.to
    if (to === null) delete fixes[i]
    else if (x.label === 'Me') {
      if (to !== 'echo' && to !== 'me') return refuse('invalid', "A line of yours can only be removed as the call's echo or kept as yours.")
      fixes[i] = to
    } else if (to === 'echo') return refuse('invalid', 'Only a line of yours can be removed as echo.')
    else if (to === 'me') fixes[i] = 'me'
    else if (to && typeof to.label === 'string') {
      if (to.label === x.label) delete fixes[i]
      else if (to.label === 'Me' || !m.labels.includes(to.label)) return refuse('invalid', `${String(to.label).slice(0, 20)} is not a speaker of this meeting.`)
      else fixes[i] = { label: to.label }
    } else if (to && typeof to.name === 'string') {
      const n = V.checkName(to.name)
      if (n.error) return refuse('invalid', n.error)
      fixes[i] = { name: n.name }
    } else return refuse('invalid', 'Which speaker?')
    m.names.lines = fixes
    let tookBack = false
    if (o.voicesFile && isFile(o.voicesFile)) {
      const t = V.withoutTick(m.voices, m.meeting, m.pass, x.start, x.end)
      if (t.name) {
        tookBack = true
        const v = m.prints && !m.modelChanged ? restoreMeans(m, o, t.voices, [t.name]) : t.voices
        saveVoices(m, o, v)
      }
    }
    write(dir, m)
    return { ok: true, line: i, tookBack }
  })
}

/**
 * "Use as sample" on a clip (a line) in the speaker box: o.on true ticks it as a sample of the line's person (the
 * name the person gave it), false unticks it. Ticks need Recognise voices on, a voiceprint, a clip of 5 s or more and
 * a named speaker; at most 3 per meeting and person in this pass. A clip whose voice ranks another known person first
 * at 0.40 or more is ticked with `warn: { name, score }` (a bad tick is permanent under best-of matching, so the
 * person is told). { ok, count, warn?, rev } or { ok: false, reason, message }.
 */
function tick(dir, o) {
  return op(dir, o, (m) => {
    const i = o.index
    if (!Number.isInteger(i) || i < 0 || i >= m.lines.length || !m.lines[i].label) return refuse('invalid', NOT_A_LINE)
    if (!o.voicesFile) return refuse('invalid', "Voices aren't kept for this project (Settings › Listen).")
    if (!m.prints || !m.prints.prints.size) return refuse('invalid', 'This transcript has no voiceprints: Transcribe again to pick samples.')
    if (m.modelChanged) return refuse('invalid', 'The known voices were measured with another voice model: forget all voices in Listen\'s settings first.')
    const x = m.lines[i]
    const count = (v, name) => V.ticksOf(v, m.meeting, m.pass).filter((t) => V.nameKey(t.name) === V.nameKey(name)).length
    if (o.on === false) {
      const t = V.withoutTick(m.voices, m.meeting, m.pass, x.start, x.end)
      if (!t.name) {
        const name = personOf(m, i)
        return { ok: true, count: name ? count(m.voices, name) : 0 }
      }
      const v = restoreMeans(m, o, t.voices, [t.name])
      saveVoices(m, o, v)
      write(dir, m)
      return { ok: true, count: count(v, t.name) }
    }
    if (o.on !== true) return refuse('invalid', 'Tick or untick?')
    if (currentLabel(m, i) === 'Me') return refuse('invalid', 'Your own voice is learned from your microphone, never from a clip.')
    const name = personOf(m, i)
    if (!name) return refuse('invalid', 'Name this speaker first: a sample is a voice of someone you named.')
    if (V.ticksOf(m.voices, m.meeting, m.pass).some((t) => t.start === x.start && t.end === x.end && V.nameKey(t.name) === V.nameKey(name))) return { ok: true, count: count(m.voices, name) }
    // In milliseconds: 5.1 − 0.1 is 4.999… in floating point, and a 5 s line is long enough.
    if (Math.round((x.end - x.start) * 1000) < V.TICK_MIN_SECONDS * 1000) return refuse('invalid', 'Under 5 s: too short to be a clean sample.')
    const p = m.prints.prints.get(i)
    if (!p) return refuse('invalid', 'This line has no voiceprint (too short or too quiet to measure).')
    if (count(m.voices, name) >= V.MAX_TICKS) return refuse('limit', `${V.MAX_TICKS} clips are picked for ${name}: untick one to pick another.`)
    const people = m.people.filter((q) => q.samples && q.samples.length)
    const [top] = people.length ? V.scores(p.voiceprint, people) : []
    const warn = top && top.score >= V.SOUNDS_LIKE && V.nameKey(people[top.i].name) !== V.nameKey(name) ? { name: people[top.i].name, score: Math.round(top.score * 100) / 100 } : undefined
    const v = V.withTick(m.voices, name, p, { meeting: m.meeting, pass: m.pass, label: x.label, start: x.start, end: x.end, at: now(o), model: m.prints.model, replaces: currentLabel(m, i) })
    // Over the cap the newest samples by meeting date are kept: a clip of an older meeting would go at once.
    if (!samplesOfName(v, name).some((s) => s.start === x.start && s.end === x.end && s.meeting === m.meeting && s.pass === m.pass)) {
      return refuse('limit', `${name} has ${V.MAX_SAMPLES} samples from newer meetings: a clip from this one would not be kept.`)
    }
    saveVoices(m, o, v)
    write(dir, m)
    return { ok: true, count: count(v, name), ...(warn ? { warn } : {}) }
  })
}

/**
 * What Undo needs, taken before an op: names.json's text and this meeting's samples (only this meeting's: voices.json
 * is the folder's, and other meetings or windows may write it meanwhile).
 */
function snapshot(dir, voicesFile) {
  const meeting = path.basename(dir)
  const samples = voicesFile ? readVoices(voicesFile).people.flatMap((p) => p.samples.filter((s) => s.meeting === meeting).map((s) => ({ name: p.name, sample: s }))) : null
  return { names: readCapped(file(dir, 'names.json'), CAP.names), meeting, samples }
}

/**
 * Undo: names.json back to the snapshot, this meeting's samples back to the snapshot's (other meetings' untouched),
 * and the transcript relabelled. Stale (nothing written) when names.json changed after the op (`o.rev`, which the op
 * returned): one level, and any later change ends it. { ok, rev } or { ok: false, stale, reason, message }.
 */
function restore(dir, snap, o) {
  if (!snap || typeof snap !== 'object' || snap.meeting !== path.basename(dir)) return refuse('invalid', 'Nothing to undo.')
  return op(dir, o, (m) => {
    if (typeof o.rev !== 'string' || rev(dir, o) !== o.rev) return { ok: false, stale: true, reason: 'stale', message: 'This meeting changed since: there is nothing to undo.' }
    if (snap.names === null) fs.rmSync(file(dir, 'names.json'), { force: true })
    else writeAtomic(file(dir, 'names.json'), snap.names)
    if (Array.isArray(snap.samples) && o.voicesFile && (snap.samples.length || isFile(o.voicesFile))) {
      const people = m.voices.people.map((p) => ({ ...p, samples: p.samples.filter((s) => s.meeting !== snap.meeting) }))
      for (const { name, sample } of snap.samples) {
        const p = people.find((q) => V.nameKey(q.name) === V.nameKey(name))
        if (p) p.samples.push(sample)
        else people.push({ name, samples: [sample] })
      }
      const v = V.parseVoices(V.voicesText({ model: m.voices.model || (m.prints && m.prints.model), people: people.filter((p) => p.samples.length) }))
      put(o.voicesFile, V.voicesText(v))
    }
    const again = load(dir, o)
    if (again.error) return refuse('gone', again.error)
    write(dir, again)
    return { ok: true }
  })
}

/** The settings page's list: [{ name, samples }] (never a voiceprint: a page is a web page). */
function people(voicesFile) {
  return readVoices(voicesFile).people.map((p) => ({ name: p.name, samples: p.samples.length }))
}

function forgetPerson(voicesFile, name, { home } = {}) {
  const r = K.withVoices(home, path.dirname(voicesFile), () => {
    const v = readVoices(voicesFile)
    const next = V.withoutPerson(v, name)
    if (next.people.length === v.people.length) return { ok: false, message: 'No such person in the known voices.' }
    writeAtomic(voicesFile, V.voicesText(next))
    return { ok: true }
  })
  return r
}

/** Forget all voices: voices.json deleted (the meetings' names stay: they are text, not voices). */
function forgetAll(voicesFile, { home } = {}) {
  // Waits out another window's voices write (a moment), as afterPass does: answering busy at once made the person's
  // Forget all a no-op whenever a naming click elsewhere held the lock.
  return untilFree(() =>
    K.withVoices(home, path.dirname(voicesFile), () => {
      fs.rmSync(voicesFile, { force: true })
      return { ok: true }
    })
  )
}

module.exports = { voicesPath, load, relabel, afterPass, confirm, forget, fixLine, tick, reject, suggest, setSuggested, snapshot, restore, rev, view, people, forgetPerson, forgetAll, isFile, currentLabel, write, CAP }
