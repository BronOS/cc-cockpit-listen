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

// ---- speakers of a transcript (design-voices.md §4): the host sends { labels, known, recognise, measured,
// modelChanged } with the text; every action is checked again by the host (owner only, not while it records) ----

const NAME_MAX = 60
const pct = (x) => (typeof x === 'number' && isFinite(x) ? x.toFixed(2) : '')
const lower = (s) => String(s).normalize('NFC').toLowerCase()

/** How a label got its name, for the row's second line: "voice 0.86", "named by you", "not recognised", ... */
function speakerSource(row, sp) {
  const splits = Object.keys(row.split || {}).map((n) => row.split[n] + (row.split[n] === 1 ? ' line' : ' lines') + ' by voice to ' + n)
  let base
  if (row.source === 'voice') base = 'recognised by voice ' + pct(row.match)
  else if (row.source === 'confirmed') base = 'named by you'
  else if (row.source === 'cleared') base = 'name forgotten'
  else base = sp && sp.recognise && sp.measured && !sp.modelChanged ? 'not recognised' : 'not named'
  // Lines whose own voice did not confirm the name stay "Speaker N" in the text: say so before the person confirms
  // (a confirmed name covers every line of the label).
  if (row.left) splits.push(row.left + (row.left === 1 ? ' line' : ' lines') + ' left as ' + row.label)
  return [base].concat(splits).join(' · ')
}

/**
 * The speaker rows: { label, title ("Speaker 4 · Lena"), meta, suggestions [{ name, quote, stamp }], confirm (a
 * voice match the person may confirm, so its voice is kept), forget }. A label's proposals are shown until the
 * person confirms a name for it.
 */
function speakerRows(sp) {
  if (!sp || !Array.isArray(sp.labels)) return []
  return sp.labels.map((r) => ({
    label: r.label,
    name: r.name || null,
    title: r.name ? r.label + ' · ' + r.name : r.label,
    meta: speakerSource(r, sp),
    suggestions: r.source === 'confirmed' ? [] : (r.suggestions || []).filter((s) => !r.name || lower(s.name) !== lower(r.name)).map((s) => ({ name: s.name, quote: s.quote, stamp: stamp(s.time) })),
    confirm: r.source === 'voice',
    forget: !!r.name,
  }))
}

/** The names a rename offers: names already in voices.json first, then this label's proposals; one per person. */
function nameChoices(sp, label) {
  const out = []
  const seen = new Set()
  const add = (n) => {
    if (typeof n === 'string' && n && !seen.has(lower(n))) seen.add(lower(n)) && out.push(n)
  }
  ;((sp && sp.known) || []).forEach(add)
  const row = sp && Array.isArray(sp.labels) ? sp.labels.find((r) => r.label === label) : null
  ;((row && row.suggestions) || []).forEach((s) => add(s.name))
  return out
}

/**
 * Where "This was…" may move one of the others' lines: the meeting's other labels (shown with their names) and the
 * known names not already on a label. [{ value, text, to }] with `to` the fix sent to the host.
 */
function moveChoices(sp, line) {
  if (!sp || !Array.isArray(sp.labels) || !line || !line.label || line.label === 'Me') return []
  const out = []
  const seen = new Set()
  for (const r of sp.labels) {
    if (r.name) seen.add(lower(r.name))
    if (r.label === line.label && !line.fix) continue
    out.push({ value: 'l:' + r.label, text: r.name ? r.name + ' (' + r.label + ')' : r.label, to: { label: r.label } })
  }
  for (const n of sp.known || []) {
    if (seen.has(lower(n))) continue
    seen.add(lower(n))
    out.push({ value: 'n:' + n, text: n, to: { name: n } })
  }
  return out
}

/** The transcript header above its lines (title, Started, Speakers, Recognised, Corrected): the text before the first stamp. */
function headerText(text) {
  const t = String(text || '')
  const i = t.search(/^\[\d/m)
  return (i === -1 ? t : t.slice(0, i)).trim()
}

/** Whether a transcript line is left out of the text: removed by the person, or by the voice check and not kept. */
function lineGone(l) {
  return !!l && (l.fix === 'echo' || (!!l.echo && l.fix !== 'me'))
}

/** The small note after a line in the viewer: what was done to it and by whom, or ''. */
function lineNote(sp, l) {
  if (!l) return ''
  if (l.fix === 'echo') return 'removed: the call\'s echo'
  if (l.fix === 'moved') return 'moved by you'
  if (l.echo) {
    const r = sp && Array.isArray(sp.labels) ? sp.labels.find((x) => x.label === l.echo.as) : null
    const who = (r && r.name) || l.echo.as
    if (l.fix === 'me') return 'kept as yours; the voice sounded like ' + who
    return 'left out: the voice of ' + who + ', ' + Number(l.echo.match).toFixed(2) + ', heard by your microphone'
  }
  return ''
}

/** base64 of 16-bit little-endian samples (the host's audio parts) -> Int16Array; empty on anything else. */
function pcm16(b64) {
  let bin
  try {
    bin = atob(b64)
  } catch {
    return new Int16Array(0)
  }
  const n = bin.length >> 1
  const out = new Int16Array(n)
  for (let i = 0; i < n; i++) {
    const v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8)
    out[i] = v >= 0x8000 ? v - 0x10000 : v
  }
  return out
}

/** A quick check of a typed name before it is sent (the host checks it again, fully): an error text or null. */
function nameError(text) {
  const t = String(text || '').trim()
  if (!t) return 'Type a name.'
  if (t.length > NAME_MAX) return 'At most ' + NAME_MAX + ' characters.'
  if (/^me$/i.test(t) || /^speaker\s*\d+$/i.test(t) || /^others$/i.test(t)) return 'That is a label, not a name.'
  return null
}

/** The line under the speakers that says what naming does here. */
function speakersNote(sp) {
  if (!sp) return ''
  if (sp.modelChanged) return 'The known voices were measured with another voice model, so no one is recognised. Forget all voices in Listen\'s settings, then confirm names again.'
  if (!sp.recognise) return 'Recognise voices is off for this project: a name applies to this meeting only.'
  if (!sp.measured) return 'This transcript has no voiceprints (made by an older recorder: Transcribe again to measure them), so a name applies to this meeting only.'
  return 'Confirming a name keeps that speaker\'s voice in this project to recognise them in later meetings.'
}

const api = { clock, meterPercent, levelText, mainView, warningTexts, recordingLine, stamp, meetingMeta, meetingActions, ACTION_LABELS, atBottom, speakerSource, speakerRows, nameChoices, nameError, speakersNote, moveChoices, headerText, lineGone, lineNote, pcm16 }
if (typeof module === 'object' && module.exports) module.exports = api
else globalThis.ListenLogic = api
