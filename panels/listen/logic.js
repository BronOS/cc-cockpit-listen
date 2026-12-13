'use strict'
// The Listen panel's decisions, free of the DOM so node:test can check them (test/panel-logic.test.js requires this
// file; the page loads it as a classic script before index.js, where it is globalThis.ListenLogic). index.js only
// turns these into elements, every string through textContent. The host checks every action again; nothing here is
// a permission.

/** "4:05", "1:02:03" from seconds. */
function clock(seconds) {
  const t = Math.max(0, Math.floor(Number(seconds) || 0))
  const h = Math.floor(t / 3600)
  const m = Math.floor((t % 3600) / 60)
  const p = (n) => String(n).padStart(2, '0')
  return h ? h + ':' + p(m) + ':' + p(t % 60) : m + ':' + p(t % 60)
}

/** A meter's fill, 0-100, from dBFS: -60 dBFS and below is empty, 0 is full. */
function meterPercent(db) {
  if (typeof db !== 'number' || !Number.isFinite(db)) return 0
  return Math.round(Math.max(0, Math.min(100, ((db + 60) / 60) * 100)))
}

/** "-23 dBFS" or "no signal". */
function levelText(db) {
  return typeof db === 'number' && Number.isFinite(db) && db > -100 ? Math.round(db) + ' dBFS' : 'no signal'
}

/** What the panel draws as its main part, from the host's last state (null before the first) and the guest flag. */
function mainView(st, guest) {
  if (guest) return 'guest'
  if (!st) return 'loading'
  if (st.serverMode) return 'server'
  if (st.unsupported) return 'unsupported'
  if (!st.installed && !st.rec) return 'install'
  return 'ready'
}

/** The warnings under the meters while recording (the host decides when a stream looks blocked). */
function warningTexts(rec) {
  const out = []
  if (!rec || !rec.warnings) return out
  if (rec.warnings.them) out.push('No sound from the call yet. If people are talking, system audio recording may be blocked: System Settings › Privacy & Security › Screen & System Audio Recording › Listen Recorder.')
  if (rec.warnings.me) out.push('Your microphone is silent. It may be blocked: System Settings › Privacy & Security › Microphone › Listen Recorder.')
  return out
}

/** The recording's status line: "Recording · 12:04 · live transcript loading". */
function recordingLine(rec) {
  if (!rec) return ''
  const state = { starting: 'Starting', recording: 'Recording', stopping: 'Stopping' }[rec.state] || rec.state
  const parts = [state, clock(rec.seconds)]
  if (rec.state === 'recording') parts.push(rec.liveReady ? 'live transcript' : 'live transcript loading')
  return parts.join(' · ')
}

/** "[03:12]" from a live line's start, in seconds. */
function stamp(seconds) {
  return '[' + clock(seconds) + ']'
}

/** The meeting row's second line: "42:10 · transcript". */
function meetingMeta(m) {
  const parts = []
  if (m.live) parts.push('recording now')
  else if (typeof m.seconds === 'number') parts.push(clock(m.seconds))
  if (m.transcribing) parts.push('transcribing')
  else if (m.transcript) parts.push('transcript')
  else if (m.draft) parts.push('live draft only')
  else parts.push('no transcript')
  if (m.state === 'failed') parts.push('the recording failed')
  return parts.join(' · ')
}

/**
 * The actions under a meeting row (a click on the row itself opens the meeting window): prepare (a transcript with no
 * current analysis, none running), reveal (on the desktop only: Finder is the host's), transcribe (audio, no
 * transcript, not being recorded or transcribed, none running in this window), retranscribe (the same with a
 * transcript: a newer recorder's final pass over an older meeting; posts `transcribe`), trash (not while it is
 * recorded or transcribed; the host checks again).
 */
function meetingActions(m, { remote = false, busy = false } = {}) {
  const a = []
  if (m.transcript && !m.live && !m.transcribing && ['none', 'stale', 'failed'].includes(m.prepared || 'none')) a.push('prepare')
  if (m.audio && !m.live && !m.transcribing && !busy) a.push(m.transcript ? 'retranscribe' : 'transcribe')
  if (!remote) a.push('reveal')
  if (!m.live && !m.transcribing) a.push('trash')
  return a
}

const ACTION_LABELS = { prepare: 'Prepare with Claude', transcribe: 'Transcribe', retranscribe: 'Transcribe again', reveal: 'Reveal in Finder', trash: 'Move to Trash' }

/** True when a scroller is at (or within a few px of) its end: new lines then keep it there. */
function atBottom(scrollTop, clientHeight, scrollHeight) {
  return scrollHeight - (scrollTop + clientHeight) <= 24
}

// ---- speakers of a transcript (design-voices.md §4): the host sends { labels, known, recognise, measured,

/** A meeting row's title: Claude's (from its analysis, current or earlier), else the date. */
const meetingTitle = (m) => (typeof m.title === 'string' && m.title.trim() ? m.title.trim() : m.date || m.name || 'Meeting')

/** The row's chip: [text, kind] (kind 'ok' is drawn green). */
function meetingChip(m) {
  if (m.live) return ['Recording', '']
  if (m.transcribing) return ['Transcribing…', '']
  if (!m.transcript) return m.draft ? ['Draft only', ''] : ['No transcript', '']
  if (m.prepared === 'running') return ['Preparing…', '']
  if (m.prepared === 'done') return ['Prepared', 'ok']
  if (m.prepared === 'stale') return ['Prepared earlier', '']
  if (m.prepared === 'failed') return ['Preparing failed', 'err']
  return ['Not prepared', '']
}

/** "Sam, Lena?, Ruth": the speakers by talk time, a suggestion not yet confirmed with a question mark. */
function namesText(m) {
  const names = Array.isArray(m.names) ? m.names : []
  return names.filter((n) => n && typeof n.name === 'string' && n.name).map((n) => n.name + (n.suggested ? '?' : '')).join(', ')
}

/** The line a row gets after a Discuss: "2 notes sent to Claude · 10:02" (the window closed and the notes left). */
function notesSentText(m, opts) {
  const s = m && m.notesSent
  if (!s || !Number.isInteger(s.count) || s.count < 1) return ''
  const at = Number.isFinite(s.at) ? new Date(s.at) : null
  const time = at ? (opts && opts.timeText ? opts.timeText(at) : String(at.getHours()).padStart(2, '0') + ':' + String(at.getMinutes()).padStart(2, '0')) : ''
  return s.count + (s.count === 1 ? ' note' : ' notes') + ' sent to Claude' + (time ? ' · ' + time : '')
}

/**
 * A text cut into parts for drawing, each { text, mark }: marks [[from, to]] index the text (the host's, from the one
 * shared fold), clamped and sorted; overlapping marks join.
 */
function markParts(text, marks) {
  const s = String(text || '')
  const ms = (Array.isArray(marks) ? marks : [])
    .filter((x) => Array.isArray(x) && Number.isInteger(x[0]) && Number.isInteger(x[1]))
    .map(([a, b]) => [Math.max(0, Math.min(s.length, a)), Math.max(0, Math.min(s.length, b))])
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0])
  const out = []
  let at = 0
  for (const [a, b] of ms) {
    if (b <= at) continue
    const from = Math.max(a, at)
    if (from > at) out.push({ text: s.slice(at, from), mark: false })
    out.push({ text: s.slice(from, b), mark: true })
    at = b
  }
  if (at < s.length) out.push({ text: s.slice(at), mark: false })
  return out
}

/** The search results' line for a query with no hit. */
const noHitsText = (q) => 'No meeting has all of: ' + String(q || '').trim()

/** What a hit row opens: { type: 'open', name, index?, query } (index null: a title or topic hit opens at the top). */
function openMessage(hit, row, query) {
  const m = { type: 'open', name: hit.meeting, query: String(query || '').slice(0, 200) }
  if (row && Number.isInteger(row.i)) m.index = row.i
  return m
}

/**
 * The live lines worth drawing: each { start, speaker, text } with a finite start and string speaker and text. A
 * message is the host's, but one malformed line must cost only itself, never the drawing of the rest (a number or an
 * object as text would throw where the line is built).
 */
function liveLines(list) {
  if (!Array.isArray(list)) return []
  return list.filter((l) => l && typeof l === 'object' && Number.isFinite(l.start) && typeof l.speaker === 'string' && typeof l.text === 'string')
}

const api = { liveLines, clock, meterPercent, levelText, mainView, warningTexts, recordingLine, stamp, meetingMeta, meetingActions, ACTION_LABELS, atBottom, meetingTitle, meetingChip, namesText, notesSentText, markParts, noHitsText, openMessage }
if (typeof module === 'object' && module.exports) module.exports = api
else globalThis.ListenLogic = api
