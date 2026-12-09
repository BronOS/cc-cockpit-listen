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
const V = require('./voices')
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

/**
 * Everything about a meeting's speakers: { lines, labels, prints ({ model, prints } or null), names, voices,
 * people (to match against), modelChanged } or { error }.
 */
function load(dir, { voicesFile } = {}) {
  const lines = V.parseTranscript(readCapped(file(dir, 'transcript.json'), CAP.transcript))
  if (!lines) return { error: 'This meeting has no transcript.json to name speakers in: Transcribe it first.' }
  const labels = V.labelsOf(lines)
  const prints = V.parseSpeakers(readCapped(file(dir, 'speakers.json'), CAP.speakers), lines)
  const names = V.parseNames(readCapped(file(dir, 'names.json'), CAP.names), labels)
  const voices = readVoices(voicesFile)
  // Voiceprints of another model are not comparable: no matching until the person confirms the voices again.
  const modelChanged = !!(voicesFile && prints && voices.model && voices.people.length && voices.model !== prints.model)
  const people = prints && !modelChanged ? voices.people : []
  return { lines, labels, prints, names, voices, people, modelChanged }
}

function namesText(names) {
  const lines = names.lines && Object.keys(names.lines).length ? { lines: names.lines } : {}
  return JSON.stringify({ suggested: names.suggested, confirmed: names.confirmed, ...lines, ...(names.applied ? { applied: names.applied } : {}) }, null, 2) + '\n'
}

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
  put(file(dir, 'names.json'), namesText({ ...m.names, applied }))
  return { ok: true, changed, result, applied }
}

/** Relabels a meeting from its files (no recorder, no audio). { ok, changed } or { ok: false, message }. */
function relabel(dir, { voicesFile } = {}) {
  const m = load(dir, { voicesFile })
  if (m.error) return { ok: false, message: m.error }
  return write(dir, m)
}

/**
 * After a successful final pass. The recorder wrote transcript.json afresh, so the labels in names.json belonged to
 * the previous pass: a new pass may number the speakers differently, and a name kept on the wrong number is the one
 * failure that matters (D5). So the proposals and confirmations of the meeting start again (voices.json is kept:
 * its samples were the right voices). A speakers.json older than the pass is the previous pass's (the recorder's
 * voiceprint step failed and left it): removed, so it is never matched against the new lines.
 */
function afterPass(dir, { voicesFile, startedAt } = {}) {
  const sp = file(dir, 'speakers.json')
  try {
    const st = fs.lstatSync(sp)
    if (typeof startedAt === 'number' && st.mtimeMs < startedAt - 1000) fs.rmSync(sp, { force: true })
  } catch {}
  const m = load(dir, { voicesFile })
  if (m.error) return { ok: false, message: m.error }
  m.names = { suggested: [], confirmed: {}, applied: null, lines: {} }
  return write(dir, m)
}

function checkLabel(m, label) {
  if (typeof label !== 'string' || !m.labels.includes(label)) return `${String(label).slice(0, 20)} is not a speaker of this meeting.`
  return null
}

/**
 * The person names a label (Confirm a proposal, Rename): names.json › confirmed, and with Recognise voices on the
 * label's voiceprint becomes a sample of that person (any earlier sample of this meeting's label is taken back
 * first, from whoever had it). o: { label, name, voicesFile, meeting, now }. { ok, sample, modelChanged } or
 * { ok: false, message }.
 */
function confirm(dir, o) {
  const n = V.checkName(o.name)
  if (n.error) return { ok: false, message: n.error }
  // parseVoices drops a sample whose meeting is not a meeting folder's name, so one saved under another name would be
  // reported as kept and lost at the next read.
  if (typeof o.meeting !== 'string' || !V.MEETING_RE.test(o.meeting)) return { ok: false, message: 'That is not a meeting.' }
  const m = load(dir, o)
  if (m.error) return { ok: false, message: m.error }
  const bad = checkLabel(m, o.label)
  if (bad) return { ok: false, message: bad }
  m.names.confirmed = { ...m.names.confirmed, [o.label]: n.name }
  put(file(dir, 'names.json'), namesText(m.names))
  let sample = false
  if (o.voicesFile && m.prints && !m.modelChanged) {
    const base = V.withoutSample(m.voices, o.meeting, o.label)
    const result = V.match({ lines: m.lines, prints: m.prints.prints, people: base.people, confirmed: m.names.confirmed, fixes: m.names.lines, me: m.prints.me })
    const s = V.labelSample(m.lines, m.prints.prints, result, o.label, base.people, n.name)
    const next = s ? V.withSample(base, n.name, s, { meeting: o.meeting, label: o.label, at: o.now, model: m.prints.model }) : base
    if (s || isFile(o.voicesFile)) put(o.voicesFile, V.voicesText(next))
    sample = !!s
    m.voices = next
    m.people = next.people
  }
  const w = write(dir, m)
  return { ok: true, sample, modelChanged: m.modelChanged, changed: w.changed }
}

/** Forget this name: the label is a label again (no voice may name it), and its sample is taken back. */
function forget(dir, o) {
  const m = load(dir, o)
  if (m.error) return { ok: false, message: m.error }
  const bad = checkLabel(m, o.label)
  if (bad) return { ok: false, message: bad }
  m.names.confirmed = { ...m.names.confirmed, [o.label]: null }
  put(file(dir, 'names.json'), namesText(m.names))
  if (o.voicesFile && isFile(o.voicesFile)) {
    const next = V.withoutSample(m.voices, o.meeting, o.label)
    put(o.voicesFile, V.voicesText(next))
    m.voices = next
    if (m.people.length) m.people = next.people
  }
  write(dir, m)
  return { ok: true }
}

/**
 * Claude's proposals (`ccc listen names`): replace names.json › suggested. Never touches `confirmed`, the transcript
 * or voices.json. `input` is the parsed stdin; every entry is checked, and any bad one refuses the whole call (Claude
 * gets the reason and sends it again). { ok, count } or { ok: false, message }.
 */
function suggest(dir, input) {
  const m = load(dir)
  if (m.error) return { ok: false, message: m.error }
  if (!Array.isArray(input)) return { ok: false, message: 'stdin must be a JSON array of {label, name, quote, time}.' }
  if (input.length > V.MAX_SUGGESTED) return { ok: false, message: `At most ${V.MAX_SUGGESTED} proposals.` }
  const out = []
  const seen = new Set()
  for (let i = 0; i < input.length; i++) {
    const c = V.checkSuggestion(input[i])
    if (c.error) return { ok: false, message: `entry ${i + 1}: ${c.error}` }
    if (!m.labels.includes(c.value.label)) return { ok: false, message: `entry ${i + 1}: ${c.value.label} is not a speaker of this meeting (its speakers: ${m.labels.join(', ') || 'none'})` }
    const key = c.value.label + '\n' + V.nameKey(c.value.name)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(c.value)
  }
  m.names.suggested = out
  put(file(dir, 'names.json'), namesText(m.names))
  return { ok: true, count: out.length }
}

/**
 * What the panel shows about a meeting's speakers: { labels: [{ label, name, source, match?, split, suggestions }],
 * known (names in voices.json, Recognise voices on), recognise, measured (speakers.json usable), modelChanged }
 * or null (no transcript.json). From names.json's `applied` (what the transcript says), never a fresh match: the
 * panel must show what the text shows.
 */
function view(dir, { voicesFile } = {}) {
  const m = load(dir, { voicesFile })
  if (m.error) return null
  const echo = V.echoLines({ lines: m.lines, prints: m.prints && m.prints.prints, me: m.prints && m.prints.me })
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
  return {
    labels,
    known: m.voices.people.map((p) => p.name).sort((a, b) => a.localeCompare(b)),
    recognise: !!voicesFile,
    measured: !!(m.prints && m.prints.prints.size), // speakers.json usable: names can be learned
    modelChanged: m.modelChanged,
    // The lines as transcript.json says them now, for the per-line fixes: { i, start, end, speaker, label, text, fix,
    // echo? } with fix 'echo' (hidden by the person), 'me' (kept by the person after the voice check left it out),
    // 'moved' or null, and `echo` ({ as, match }) on a "Me" line the voice check leaves out (hidden unless fix is
    // 'me'). Lines the recorder could not place (no label) take no fix. The voice check is the one write() applied:
    // it reads only this meeting's files (never voices.json), so it gives the same answer here.
    lines: m.lines.slice(0, MAX_VIEW_LINES).map((x, i) => {
      const f = m.names.lines[i]
      const me = x.label === 'Me'
      const fix = f === 'echo' || f === 'me' ? (me ? f : null) : f && x.label && !me ? 'moved' : null
      const e = echo.get(i)
      return { i, start: x.start, end: x.end, speaker: x.speaker, label: x.label, text: x.text.slice(0, 4000), fix, ...(e ? { echo: { as: e.as, match: e.match } } : {}) }
    }),
    audio: hasAudio(dir), // me.wav or them.wav still there: lines can be played
  }
}

/**
 * The person fixes one line (design-voices.md §6): o.to is 'echo' (a Me line that was the call: hidden), 'me' (a Me
 * line the voice check left out that was the person's: kept), { label } or
 * { name } (another speaker's line, moved), or null (undo). Never adds a voice sample: samples come only from a whole
 * speaker's confirmation, and a fixed line leaves its label's sample. { ok, line } or { ok: false, message }.
 */
function fixLine(dir, o) {
  const m = load(dir, o)
  if (m.error) return { ok: false, message: m.error }
  const i = o.index
  if (!Number.isInteger(i) || i < 0 || i >= m.lines.length || !m.lines[i].label) return { ok: false, message: 'That line is not in this transcript any more: open the meeting again.' }
  const x = m.lines[i]
  // The panel names the text it showed: a transcript written again meanwhile (a new pass) must not take the fix.
  if (typeof o.text === 'string' && o.text !== x.text) return { ok: false, message: 'The transcript changed: open the meeting again.' }
  const fixes = { ...m.names.lines }
  const to = o.to
  if (to === null) delete fixes[i]
  else if (x.label === 'Me') {
    if (to !== 'echo' && to !== 'me') return { ok: false, message: 'A line of yours can only be removed as the call\'s echo or kept as yours.' }
    fixes[i] = to
  } else if (to === 'echo' || to === 'me') return { ok: false, message: 'Only a line of yours can be removed as echo or kept as yours.' }
  else if (to && typeof to.label === 'string') {
    if (to.label === x.label) delete fixes[i]
    else if (to.label === 'Me' || !m.labels.includes(to.label)) return { ok: false, message: `${String(to.label).slice(0, 20)} is not a speaker of this meeting.` }
    else fixes[i] = { label: to.label }
  } else if (to && typeof to.name === 'string') {
    const n = V.checkName(to.name)
    if (n.error) return { ok: false, message: n.error }
    fixes[i] = { name: n.name }
  } else return { ok: false, message: 'Which speaker?' }
  m.names.lines = fixes
  write(dir, m)
  return { ok: true, line: i }
}

/** The settings page's list: [{ name, samples }] (never a voiceprint: a page is a web page). */
function people(voicesFile) {
  return readVoices(voicesFile).people.map((p) => ({ name: p.name, samples: p.samples.length }))
}

function forgetPerson(voicesFile, name) {
  const v = readVoices(voicesFile)
  const next = V.withoutPerson(v, name)
  if (next.people.length === v.people.length) return { ok: false, message: 'No such person in the known voices.' }
  writeAtomic(voicesFile, V.voicesText(next))
  return { ok: true }
}

/** Forget all voices: voices.json deleted (the meetings' names stay: they are text, not voices). */
function forgetAll(voicesFile) {
  fs.rmSync(voicesFile, { force: true })
  return { ok: true }
}

module.exports = { voicesPath, load, relabel, afterPass, confirm, forget, fixLine, suggest, view, people, forgetPerson, forgetAll, isFile, CAP }
