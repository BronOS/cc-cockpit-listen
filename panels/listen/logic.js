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
 * The actions a meeting row offers: view (a transcript or the draft), ask (a transcript), reveal (on the desktop
 * only: Finder is the host's), transcribe (audio, no transcript, not being recorded or transcribed, none running in
 * this window), retranscribe (the same with a transcript: a newer recorder's final pass over an older meeting; posts
 * `transcribe`, which writes the transcript again), trash (not while it is recorded or transcribed; the host checks again).
 */
function meetingActions(m, { remote = false, busy = false } = {}) {
  const a = []
  if (m.transcript || m.draft) a.push('view')
  if (m.transcript) a.push('ask')
  if (m.audio && !m.live && !m.transcribing && !busy) a.push(m.transcript ? 'retranscribe' : 'transcribe')
  if (!remote) a.push('reveal')
  if (!m.live && !m.transcribing) a.push('trash')
  return a
}

const ACTION_LABELS = { view: 'View transcript', ask: 'Ask Claude', transcribe: 'Transcribe', retranscribe: 'Transcribe again', reveal: 'Reveal in Finder', trash: 'Move to Trash' }

/** True when a scroller is at (or within a few px of) its end: new lines then keep it there. */
function atBottom(scrollTop, clientHeight, scrollHeight) {
  return scrollHeight - (scrollTop + clientHeight) <= 24
}

const api = { clock, meterPercent, levelText, mainView, warningTexts, recordingLine, stamp, meetingMeta, meetingActions, ACTION_LABELS, atBottom }
if (typeof module === 'object' && module.exports) module.exports = api
else globalThis.ListenLogic = api
