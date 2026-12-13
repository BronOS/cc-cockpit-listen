'use strict'
// Known voices (design-voices.md §3): the pure part. Parsing the recorder's and the host's files, cosine similarity,
// matching a meeting's speaker labels and lines to known people, the relabelled transcript lines and the
// transcript.md text. No file access here (lib/naming.js reads and writes); nothing here throws on bad input: a file
// that does not parse is "absent", an entry that does not check out is dropped.
//
// Every file read here is untrusted: transcript.json and speakers.json are the recorder's output (and the
// transcript is other people's speech), names.json and voices.json are ours but live in a folder the person (or a
// sync tool) can edit. Names end up in transcript.md, which Claude reads, and in the panel (textContent only), so a
// name is checked hard: one short line, no control, bidi or invisible characters.

// The thresholds come from one meeting (2026-12-04, design-voices.md "What the experiment showed"): a speaker's
// own voice matched itself at 0.86-0.97 and anyone else at 0.41 or less; the split lines of Speaker 7 matched the
// right person at 0.49-0.69 against 0.16-0.32 for the wrong one. 0.55 with a 0.15 margin is deliberately
// conservative: an unnamed speaker is a nuisance, a wrong name is what D5 says must not happen. Move them only on
// new evidence, with the numbers written in the design.
const crypto = require('node:crypto')

const MATCH_MIN = 0.55
const MATCH_MARGIN = 0.15
// The recorder measures only the others' lines of 1.5 s or more (shorter ones have too little voice to tell).
const MIN_LINE_SECONDS = 1.5
const DIM = 256 // WeSpeaker v2's embedding size
// A line named only through its label (too short for a voiceprint, or its own voice not clearly that person) keeps the
// name only within this many seconds (gap between the lines) of a line of the same label whose own voice confirmed it.
// On the first real meeting (voices learned from its first half, matched on the second) 27 of 79 voice-named lines had
// no check of their own, among them another person's short fragments that Nemotron had filed under the label: a wrong
// number had become a wrong name. With this rule and LINE_CONFIRM_MIN, 62 of the half's 95 lines were named and a read
// of all of them against the text's clues found no wrong name; those fragments stayed "Speaker N" (D5: an unnamed line
// is a nuisance, a wrong name is not acceptable). Tuned on that same half: one meeting's evidence, not a measurement.
const NEAR_CHECKED_SECONDS = 10
// A line's own voice confirms its label's person when it ranks that person first at this or more. Lower than
// MATCH_MIN: one line against the person's samples scores below a whole label's mean (on that meeting the host's
// lines scored 0.47-0.52 for a label matched at 0.65), and ranking first is the evidence that matters here. A line
// whose own voice ranks someone else first loses the name.
const LINE_CONFIRM_MIN = 0.4
// "Me" lines by voice (design-voices.md §7): the person's voice is learned in each meeting from the "Me" lines EchoGate
// found clearly theirs (CLEAR_MINE of the line's speech survived taking the call out), and a "Me" line is left out as
// the call's echo when its voice is not theirs (under ME_SELF_MAX) and is someone on the call (ECHO_MIN or more, by
// ECHO_MARGIN over the person's own voice). On the 2026-12-04 meeting (laptop speakers): the others' 107 lines measured
// on the mic matched the person at 0.28 at most and the right call speaker first in 105, at 0.48 or more in 9 of 10;
// the person's 19 lines matched their own voice at 0.52 to 0.93 and anyone on the call at 0.27 at most.
const CLEAR_MINE = 0.7
const ME_SELF_MAX = 0.4
const ECHO_MIN = 0.4
const ECHO_MARGIN = 0.15
const ME_PROFILE_SECONDS = 5 // less of the person's voice than this is too little to judge by
const MAX_SAMPLES = 30 // per person, the newest meetings kept (by the meeting's date, not the click): a new headset is learned in a few meetings
const MAX_TICKS = 3 // ticked clips per meeting and person, in one pass
const TICK_MIN_SECONDS = 5 // a clip shorter than this is too little voice to be a sample (shorter clips named half as many lines later)
const SOUNDS_LIKE = 0.4 // a ticked clip that ranks another known person first at this or more: "sounds like Ruth", a warning only
const PASS_RE = /^[0-9a-f]{16}$/
const MAX_PEOPLE = 200
const MAX_LINES = 20000
const NAME_MAX = 60
const QUOTE_MAX = 300
const MAX_SUGGESTED = 64
const MAX_FIXES = 5000 // per-line fixes in one meeting's names.json
const MAX_TIME = 24 * 3600
const LABEL_RE = /^Speaker \d{1,3}$/
const MODEL_RE = /^[A-Za-z0-9_.-]{1,40}$/
const MEETING_RE = /^\d{4}-\d{2}-\d{2}_\d{6}$/
// Control characters, bidi overrides and isolates, zero-width and other invisible format characters (as
// files.plain drops them). A name containing one is refused, never cleaned: what the person sees must be what is
// stored.
const BAD_CHARS = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/
const BAD_CHARS_G = new RegExp(BAD_CHARS.source, 'g')

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v)
const num = (v) => typeof v === 'number' && Number.isFinite(v)
const parse = (text) => {
  if (typeof text !== 'string') return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
const labelNumber = (l) => Number(l.slice(8))
const byLabel = (a, b) => labelNumber(a) - labelNumber(b)
const round2 = (x) => Math.round(x * 100) / 100

// ---------- names ----------

/** A person's name as typed: { name } (trimmed, NFC) or { error }. Refused, never cleaned. */
function checkName(v) {
  if (typeof v !== 'string') return { error: 'A name must be text.' }
  const name = v.normalize('NFC').trim()
  if (!name) return { error: 'The name is empty.' }
  if (name.length > NAME_MAX) return { error: `A name is at most ${NAME_MAX} characters.` }
  if (BAD_CHARS.test(name)) return { error: 'A name must be one line of plain text (no control or invisible characters).' }
  // "Me" is the microphone's speaker and "Speaker N" a recorder label: a person named either would be confused with them.
  if (/^me$/i.test(name) || /^speaker\s*\d+$/i.test(name) || /^others$/i.test(name)) return { error: `"${name}" is a label, not a name.` }
  return { name }
}

/** The identity of a name: two spellings that differ only in case are one person. */
const nameKey = (name) => name.normalize('NFC').toLowerCase()

// ---------- the recorder's files ----------

/**
 * transcript.json: [{ speaker, start, end, text, label?, match? }] -> lines { speaker, start, end, text, label }
 * where `label` is the recorder's own label ('Me', 'Speaker N', or null for a line we cannot place), read from
 * `label` once we wrote one, else from `speaker`. So relabelling always starts from the recorder's labels and can
 * be repeated. null when the file is not a transcript: a line dropped would shift speakers.json's indexes, so one
 * malformed line makes the whole file unusable here.
 */
function parseTranscript(text) {
  const v = parse(text)
  if (!Array.isArray(v) || v.length > MAX_LINES) return null
  const out = []
  for (const l of v) {
    if (!isObj(l) || typeof l.speaker !== 'string' || !num(l.start) || !num(l.end) || typeof l.text !== 'string') return null
    let label = null
    if (typeof l.label === 'string' && LABEL_RE.test(l.label)) label = l.label
    else if (l.speaker === 'Me') label = 'Me'
    else if (LABEL_RE.test(l.speaker)) label = l.speaker
    out.push({ speaker: l.speaker, start: l.start, end: l.end, text: l.text, label })
  }
  return out
}

/** The others' labels of a meeting, in the recorder's order (Speaker 1, Speaker 2, ..., Speaker 10). */
function labelsOf(lines) {
  return [...new Set(lines.map((l) => l.label).filter((l) => l && l !== 'Me'))].sort(byLabel)
}

/** A voiceprint: DIM finite numbers with some length; returned normalised (the recorder's are, but we do not rely on it). */
function checkPrint(v) {
  if (!Array.isArray(v) || v.length !== DIM) return null
  let n = 0
  for (const x of v) {
    if (!num(x)) return null
    n += x * x
  }
  if (!(n > 1e-12)) return null
  const s = 1 / Math.sqrt(n)
  return v.map((x) => x * s)
}

/**
 * speakers.json against the transcript it should belong to: { model, prints: Map(index -> { seconds, voiceprint }) }
 * or null. An entry pointing at a line that cannot have a voiceprint (out of range, "Me", under 1.5 s) means the
 * file belongs to another pass (a transcription whose voiceprint step failed leaves the previous file behind), so
 * the whole file is ignored: matching voices against the wrong lines would put names on the wrong people. An entry
 * that is merely malformed (a short voiceprint) is dropped alone.
 */
function parseSpeakers(text, lines) {
  const v = parse(text)
  if (!isObj(v) || typeof v.model !== 'string' || !MODEL_RE.test(v.model) || !Array.isArray(v.lines) || v.lines.length > MAX_LINES || !Array.isArray(lines)) return null
  const prints = new Map()
  for (const e of v.lines) {
    if (!isObj(e) || !Number.isInteger(e.index)) continue
    const line = lines[e.index]
    if (!line || !line.label || line.label === 'Me' || line.end - line.start < MIN_LINE_SECONDS - 0.05 || prints.has(e.index)) return null
    const vp = checkPrint(e.voiceprint)
    if (!vp || !num(e.seconds) || e.seconds <= 0) continue
    prints.set(e.index, { seconds: Math.min(e.seconds, 3600), voiceprint: vp })
  }
  // `me`: the "Me" lines measured on the mic, each with EchoGate's `mine` (null: nothing to judge). Absent from a
  // recorder before 0.4.0. The same rule as `lines`: an entry naming a line that is not "Me" means another pass.
  const me = new Map()
  if (Array.isArray(v.me)) {
    if (v.me.length > MAX_LINES) return null
    for (const e of v.me) {
      if (!isObj(e) || !Number.isInteger(e.index)) continue
      const line = lines[e.index]
      if (!line || line.label !== 'Me' || line.end - line.start < MIN_LINE_SECONDS - 0.05 || me.has(e.index)) return null
      const vp = checkPrint(e.voiceprint)
      if (!vp || !num(e.seconds) || e.seconds <= 0) continue
      me.set(e.index, { seconds: Math.min(e.seconds, 3600), voiceprint: vp, mine: num(e.mine) ? Math.min(1, Math.max(0, e.mine)) : null })
    }
  }
  return { model: v.model, prints, me }
}

// ---------- our files ----------

/**
 * voices.json: { model, people: [{ name, samples: [{ meeting, label, seconds, voiceprint, at }] }] }. Bad people and
 * samples are dropped; two spellings of one name are joined; the newest MAX_SAMPLES per person kept; people with no
 * sample dropped. Never null: a missing or broken file is no known voices.
 */
function parseVoices(text) {
  const v = parse(text)
  const out = { model: null, people: [] }
  if (!isObj(v)) return out
  out.model = typeof v.model === 'string' && MODEL_RE.test(v.model) ? v.model : null
  if (!out.model || !Array.isArray(v.people)) return out
  const byKey = new Map()
  for (const p of v.people.slice(0, MAX_PEOPLE * 2)) {
    if (!isObj(p)) continue
    const n = checkName(p.name)
    if (n.error || !Array.isArray(p.samples)) continue
    const samples = []
    for (const s of p.samples.slice(0, MAX_SAMPLES * 4)) {
      if (!isObj(s) || typeof s.meeting !== 'string' || !MEETING_RE.test(s.meeting)) continue
      const vp = checkPrint(s.voiceprint)
      if (!vp || !num(s.seconds) || s.seconds <= 0 || !num(s.at)) continue
      const out = { meeting: s.meeting, label: typeof s.label === 'string' && LABEL_RE.test(s.label) ? s.label : null, seconds: s.seconds, voiceprint: vp, at: s.at }
      // The pass a sample was taken in (none: a sample from before passes). A ticked clip also has its times; times
      // that do not check out make it a plain sample of the label (never a tick that cannot be found again).
      if (typeof s.pass === 'string' && PASS_RE.test(s.pass)) {
        out.pass = s.pass
        if (num(s.start) && num(s.end) && s.start >= 0 && s.end > s.start && s.end <= MAX_TIME) Object.assign(out, { start: s.start, end: s.end })
      }
      samples.push(out)
    }
    const key = nameKey(n.name)
    const had = byKey.get(key)
    if (had) had.samples.push(...samples)
    else byKey.set(key, { name: n.name, samples })
  }
  for (const p of byKey.values()) {
    p.samples = newest(p.samples)
    if (p.samples.length && out.people.length < MAX_PEOPLE) out.people.push(p)
  }
  return out
}

/**
 * The samples a person keeps: the newest MAX_SAMPLES by the meeting's date (its folder name), then by the click.
 * Ordered by the meeting, not the click: ticking clips of an old meeting today must not push out last week's voice.
 */
const newest = (samples) =>
  samples
    .slice()
    .sort((a, b) => (a.meeting < b.meeting ? 1 : a.meeting > b.meeting ? -1 : b.at - a.at))
    .slice(0, MAX_SAMPLES)

/**
 * The pass id of a transcript: what only a new transcription changes (the recorder's lines, their times and labels),
 * never names and never the words. A hand fix of a misheard word in transcript.json keeps the pass, so it keeps the
 * person's names; a new transcription moves the times, and its labels may name other people.
 */
function passId(lines) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(lines.map((l) => [l.start, l.end, l.label])))
    .digest('hex')
    .slice(0, 16)
}

/**
 * names.json: { suggested: [{ label, name, quote, time }], confirmed: { label: name | null }, applied? }.
 * `confirmed[label] === null` is the person's "Forget this name": the label stays a label even when a voice
 * matches. `applied` is what the last relabel wrote (for the panel): checked like the rest. `labels`, when given,
 * drops entries for labels the meeting does not have.
 */
function parseNames(text, labels) {
  const v = parse(text)
  const out = { suggested: [], confirmed: {}, applied: null, lines: {}, rejected: [] }
  if (!isObj(v)) return out
  // Declared before the fixes use it (0.3.1 read it there first: a { label } fix threw on every later read).
  const known = labels ? new Set(labels) : null
  // Per-line fixes, the person's (design-voices.md §6): index -> 'echo' (a Me line that was the call heard through
  // the speakers), 'me' (a Me line the voice check left out that was the person's), { label } or { name } (another
  // speaker's line). Only the shape is checked here; which line may take which fix is checked against the transcript
  // when it is applied (fixOf).
  if (isObj(v.lines)) {
    for (const [k, f] of Object.entries(v.lines).slice(0, MAX_FIXES)) {
      if (!/^(0|[1-9]\d{0,5})$/.test(k)) continue
      if (f === 'echo' || f === 'me') out.lines[k] = f
      else if (isObj(f) && typeof f.label === 'string' && LABEL_RE.test(f.label) && (!known || known.has(f.label))) out.lines[k] = { label: f.label }
      else if (isObj(f) && typeof f.name === 'string' && !checkName(f.name).error) out.lines[k] = { name: checkName(f.name).name }
    }
  }
  const okLabel = (l) => typeof l === 'string' && LABEL_RE.test(l) && (!known || known.has(l))
  if (Array.isArray(v.suggested)) {
    for (const s of v.suggested.slice(0, MAX_SUGGESTED)) {
      const c = checkSuggestion(s)
      if (!c.error && okLabel(c.value.label)) out.suggested.push(c.value)
    }
  }
  // The person's "Not Lena" on a proposal: kept until a new final pass resets names.json.
  if (Array.isArray(v.rejected)) {
    for (const r of v.rejected.slice(0, MAX_SUGGESTED)) {
      if (!isObj(r) || !okLabel(r.label)) continue
      const n = checkName(r.name)
      if (!n.error && !out.rejected.some((x) => x.label === r.label && nameKey(x.name) === nameKey(n.name))) out.rejected.push({ label: r.label, name: n.name })
    }
  }
  if (isObj(v.confirmed)) {
    for (const [l, n] of Object.entries(v.confirmed)) {
      if (!okLabel(l)) continue
      if (n === null) out.confirmed[l] = null
      else {
        const c = checkName(n)
        if (!c.error) out.confirmed[l] = c.name
      }
    }
  }
  if (isObj(v.applied) && Array.isArray(v.applied.labels)) {
    const rows = []
    for (const r of v.applied.labels.slice(0, 1000)) {
      if (!isObj(r) || !okLabel(r.label)) continue
      const name = r.name === null ? null : checkName(r.name).name
      if (name === undefined) continue
      const source = ['voice', 'confirmed', 'cleared'].includes(r.source) ? r.source : null
      const split = {}
      if (isObj(r.split)) for (const [k, c] of Object.entries(r.split).slice(0, 50)) if (!checkName(k).error && Number.isInteger(c) && c > 0) split[k] = c
      rows.push({ label: r.label, name, source, ...(num(r.match) ? { match: round2(r.match) } : {}), ...(Number.isInteger(r.left) && r.left > 0 ? { left: r.left } : {}), split })
    }
    out.applied = { labels: rows, matched: v.applied.matched === true, modelChanged: v.applied.modelChanged === true }
  }
  return out
}

/** One proposal from Claude: { value: { label, name, quote, time } } or { error }. The label is checked by the caller against the meeting. */
function checkSuggestion(s) {
  if (!isObj(s)) return { error: 'each entry must be an object {label, name, quote, time}' }
  if (typeof s.label !== 'string' || !LABEL_RE.test(s.label)) return { error: 'label must be a "Speaker N" label' }
  const n = checkName(s.name)
  if (n.error) return { error: 'name: ' + n.error }
  if (s.quote !== undefined && typeof s.quote !== 'string') return { error: 'quote must be text' }
  // A quote is the transcript's own words, shown as evidence: made one plain line and cut, not refused.
  let quote = String(s.quote || '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
    .replace(BAD_CHARS_G, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (quote.length > QUOTE_MAX) quote = quote.slice(0, QUOTE_MAX - 1) + '…'
  if (!num(s.time) || s.time < 0 || s.time > MAX_TIME) return { error: 'time must be the seconds from the start, a number' }
  // `line`: the clue line's index the host checked (the Claude pass), null for proposals without one.
  const line = Number.isInteger(s.line) && s.line >= 0 && s.line < MAX_LINES ? s.line : null
  return { value: { label: s.label, name: n.name, quote, time: Math.round(s.time * 10) / 10, line } }
}

// ---------- matching ----------

function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.length) return 0
  let d = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    d += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  return na > 0 && nb > 0 ? d / Math.sqrt(na * nb) : 0
}

/** The seconds-weighted mean of voiceprints, normalised: { seconds, voiceprint } or null. */
function meanPrint(items) {
  let total = 0
  let acc = null
  for (const it of items) {
    if (!it || !Array.isArray(it.voiceprint) || !num(it.seconds) || it.seconds <= 0) continue
    if (!acc) acc = new Array(it.voiceprint.length).fill(0)
    if (it.voiceprint.length !== acc.length) continue
    for (let i = 0; i < acc.length; i++) acc[i] += it.voiceprint[i] * it.seconds
    total += it.seconds
  }
  if (!acc || !total) return null
  const vp = checkPrint(acc)
  return vp ? { seconds: Math.round(total * 100) / 100, voiceprint: vp } : null
}

/** Each person's score for a voiceprint (the best of their samples), strongest first. */
function scores(vp, people) {
  return people.map((p, i) => ({ i, score: Math.max(...p.samples.map((s) => cosine(vp, s.voiceprint))) })).sort((a, b) => b.score - a.score)
}

/** Seconds between two lines (0 when they overlap): a long checked line counts from its end, not its start. */
const gap = (a, b) => Math.max(0, a.start - b.end, b.start - a.end)

/** The rule: the best person at MATCH_MIN or more, MATCH_MARGIN over the next best (none known: no margin to keep). */
function pick(ranked) {
  const [best, next] = ranked
  if (!best || best.score < MATCH_MIN) return null
  if (next && best.score - next.score < MATCH_MARGIN) return null
  return best
}

/**
 * Line i's fix from names.json's `lines`, if it fits the line: 'echo' only on a Me line (the recorder took the call's
 * words, heard through the speakers, for the person's; those words are also in the call's own track, so the line is a
 * copy and is hidden, never moved), { label } / { name } only on another speaker's line, a label only of this meeting
 * other than its own (moving a line to its own label is no fix). Anything else is ignored.
 */
function fixOf(fixes, lines, i) {
  const f = fixes && Object.prototype.hasOwnProperty.call(fixes, String(i)) ? fixes[String(i)] : null
  const x = lines[i]
  if (!f || !x || !x.label) return null
  if (x.label === 'Me') return f === 'echo' || f === 'me' ? f : null
  // The person's correction "this was me" on someone else's line (Me is in every re-assign menu): the line is theirs
  // by hand, the same value as "It was me" on a Me line. 'echo' is only ever a Me line's.
  if (f === 'me') return 'me'
  if (f === 'echo') return null
  if (f.label) return f.label !== x.label && f.label !== 'Me' && lines.some((y) => y.label === f.label) ? f : null
  return f.name ? f : null
}

/**
 * The "Me" lines whose voice is someone on the call (CLEAR_MINE .. ECHO_MARGIN above): Map(index -> { as (the call
 * speaker's label), match, self }). Needs no known voices: the person's voice and the call's voices both come from
 * this meeting. Empty when the meeting has too little of the person's voice to judge by: then nothing is left out.
 * o: { lines, prints (the others' lines, Map), me (the "Me" lines, Map) }.
 */
function echoLines({ lines, prints, me }) {
  const out = new Map()
  if (!(me instanceof Map) || !me.size || !(prints instanceof Map) || !prints.size) return out
  // The call's voices: each label's mean over its lines (the recorder's labels; names do not matter here).
  const calls = []
  for (const l of labelsOf(lines)) {
    const m = meanPrint(lines.map((x, i) => (x.label === l ? prints.get(i) : null)))
    if (m) calls.push({ label: l, voiceprint: m.voiceprint })
  }
  const bestCall = (vp) => {
    let best = null
    for (const c of calls) {
      const score = cosine(vp, c.voiceprint)
      if (!best || score > best.score) best = { label: c.label, score }
    }
    return best
  }
  // The person's voice: the lines EchoGate found clearly theirs. With too few of those (a loud call where little of
  // the person's speech came through the filter whole), every "Me" line, near their mean. Either way never a line that
  // sounds like someone on the call (ECHO_MIN): the echo EchoGate kept can score high too, and enough of it in the
  // mean made the profile the call's (40 of 120 planted echo lines scored as clear: none was found, until this).
  // The fallback needs three lines: with two, one may still be the echo, and each would be judged by the other.
  const secs = (xs) => xs.reduce((t, [, p]) => t + p.seconds, 0)
  const entries = [...me.entries()]
  const voiced = entries.map(([i, p]) => [i, p, bestCall(p.voiceprint)])
  const candidates = voiced.filter(([, , c]) => !c || c.score < ECHO_MIN).map(([i, p]) => [i, p])
  let base = candidates.filter(([, p]) => p.mine !== null && p.mine >= CLEAR_MINE)
  let least = 2
  if (base.length < least || secs(base) < ME_PROFILE_SECONDS) {
    const all = meanPrint(candidates.map(([, p]) => p))
    base = all ? candidates.filter(([, p]) => cosine(p.voiceprint, all.voiceprint) >= 0.5) : []
    least = 3
  }
  if (base.length < least || secs(base) < ME_PROFILE_SECONDS) return out
  const inBase = new Set(base.map(([i]) => i))
  const profile = meanPrint(base.map(([, p]) => p))
  for (const [i, p, best] of voiced) {
    // A line of the profile is judged against the profile without it, or it would vouch for itself.
    const own = inBase.has(i) ? meanPrint(base.filter(([j]) => j !== i).map(([, q]) => q)) : profile
    if (!own) continue
    const self = cosine(p.voiceprint, own.voiceprint)
    if (best && self < ME_SELF_MAX && best.score >= ECHO_MIN && best.score - self >= ECHO_MARGIN) out.set(i, { as: best.label, match: round2(best.score), self: round2(self) })
  }
  return out
}

/**
 * Who said what, by voice. o: { lines (parseTranscript), prints (Map, or null: no matching), people (parseVoices's,
 * [] when Recognise voices is off or the models differ), confirmed (names.json's) }. Returns
 * { labels: [{ label, name, source: 'confirmed'|'voice'|'cleared'|null, match?, person (index or -1), split: {name: n} }],
 *   lines: [{ name, match?, split? } | null] (one per transcript line; null keeps the line's label), matched (voices
 *   were compared) }.
 *
 *  1. Labels to people: a label's mean voiceprint against each person; a pair counts at MATCH_MIN with MATCH_MARGIN
 *     over that label's next best; strongest pairs first. Two labels may take one person (a merge: Nemotron gave one
 *     voice two labels).
 *  2. Splits: a line whose own voiceprint picks another person by the same rule, and its label's person by less,
 *     goes to that person (one label covering two people). We also apply this to labels no one matched (our
 *     reading of §3.2: Speaker 7 of the 2026-12-04 meeting matched Sam 0.63 and Tomas 0.59 as a whole, so the label
 *     fails the margin, yet line by line it split cleanly). Not on a label the person named or cleared.
 *  3. The person's confirmed names win over voices for their label.
 */
function match({ lines, prints, people, confirmed, fixes, me }) {
  const ppl = Array.isArray(people) ? people.filter((p) => p.samples && p.samples.length) : []
  const conf = confirmed || {}
  const usable = prints instanceof Map && ppl.length > 0
  const labels = labelsOf(lines)
  const rows = new Map(labels.map((l) => [l, { label: l, name: null, source: null, person: -1, split: {} }]))

  // 1. labels to people, strongest pairs first (with merges allowed, each label simply takes its own best pick;
  // the order keeps the result independent of label order).
  if (usable) {
    const pairs = []
    for (const l of labels) {
      const m = meanPrint(lines.map((x, i) => (x.label === l ? prints.get(i) : null)))
      const best = m && pick(scores(m.voiceprint, ppl))
      if (best) pairs.push({ l, best })
    }
    pairs.sort((a, b) => b.best.score - a.best.score)
    for (const { l, best } of pairs) {
      const r = rows.get(l)
      if (r.person !== -1) continue
      Object.assign(r, { name: ppl[best.i].name, source: 'voice', match: round2(best.score), person: best.i })
    }
  }
  // 3. confirmed names win (before splits: a split is measured against the label's final person).
  for (const l of labels) {
    if (!(l in conf)) continue
    const r = rows.get(l)
    if (conf[l] === null) Object.assign(r, { name: null, source: 'cleared', person: -1 })
    else Object.assign(r, { name: conf[l], source: 'confirmed', person: ppl.findIndex((p) => nameKey(p.name) === nameKey(conf[l])) })
    delete r.match
  }
  // 2. splits, line by line. `checked[i]`: line i's own voice confirmed the name it gets.
  const checked = lines.map(() => false)
  const out = lines.map((x, i) => {
    if (!x.label || x.label === 'Me') return null
    const r = rows.get(x.label)
    const own = r.name ? { name: r.name, ...(r.source === 'voice' ? { match: r.match } : {}) } : null
    // Not on a label the person named or cleared: their word wins over every voice, line by line too (a name
    // corrected after a wrong voice match must reach every line, and its sample must be the whole label).
    const p = usable && r.source !== 'cleared' && r.source !== 'confirmed' ? prints.get(i) : null
    if (!p) return own
    const ranked = scores(p.voiceprint, ppl)
    const best = pick(ranked)
    const mine = r.person === -1 ? -Infinity : ranked.find((s) => s.i === r.person).score
    if (!best || best.i === r.person || mine >= best.score) {
      if (r.source === 'voice') {
        if (ranked[0].i !== r.person) return null // its own voice says someone else first: not this name
        checked[i] = mine >= LINE_CONFIRM_MIN
      }
      return own
    }
    const name = ppl[best.i].name
    r.split[name] = (r.split[name] || 0) + 1
    checked[i] = true
    return { name, match: round2(best.score), split: true }
  })
  // A voice-named line its own voice did not confirm keeps the name only near one that did (NEAR_CHECKED_SECONDS).
  for (let i = 0; i < lines.length; i++) {
    const o = out[i]
    if (!o || checked[i] || o.split || rows.get(lines[i].label).source !== 'voice') continue
    const near = lines.some(
      (y, j) => checked[j] && y.label === lines[i].label && out[j] && out[j].name === o.name && gap(y, lines[i]) <= NEAR_CHECKED_SECONDS
    )
    if (!near) out[i] = null
  }
  // `left`: a voice-named label's lines that kept the label, so the header and the panel never present the whole
  // label as that person (the Recognised line said "Sam (Speaker 7, voice 0.65)" over lines still reading Speaker 7).
  lines.forEach((x, i) => {
    const r = x.label && x.label !== 'Me' ? rows.get(x.label) : null
    if (r && r.source === 'voice' && out[i] === null && !fixOf(fixes, lines, i)) r.left = (r.left || 0) + 1
  })
  // 0. "Me" lines whose voice is someone on the call: left out (design-voices.md §7), unless the person said otherwise.
  for (const [i, e] of echoLines({ lines, prints, me })) out[i] = { hidden: true, voice: true, as: e.as, match: e.match }
  // 4. The person's per-line fixes win over everything: theirs is the last word on a line.
  lines.forEach((x, i) => {
    const f = fixOf(fixes, lines, i)
    if (!f) return
    if (f === 'me') out[i] = x.label === 'Me' ? null : { name: 'Me', fixed: true }
    else if (f === 'echo') out[i] = { hidden: true, fixed: true }
    else if (f.name) out[i] = { name: f.name, fixed: true }
    else out[i] = { name: rows.get(f.label).name || f.label, fixed: true }
  })
  return { labels: [...rows.values()], lines: out, matched: usable }
}

/**
 * The voiceprint of a label as a sample for the person it is confirmed as: the seconds-weighted mean of its lines
 * that kept the label's name (lines split off to someone else are another voice). null when it has none.
 */
function labelSample(lines, prints, result, label, people = [], name = null) {
  if (!(prints instanceof Map)) return null
  // A label can cover two voices (Nemotron's mistake). A line whose own voice ranks another known person first at
  // LINE_CONFIRM_MIN, while other lines of the label do not, is left out, so a confirmation does not teach that person's voice under this name: matching takes
  // a person's best sample, so one mixed sample would put this name on the other person's lines in later meetings.
  const ppl = Array.isArray(people) ? people.filter((p) => p.samples && p.samples.length) : []
  const other = (p) => {
    if (!ppl.length || !p) return false
    const [best] = scores(p.voiceprint, ppl)
    return !!best && best.score >= LINE_CONFIRM_MIN && (!name || nameKey(ppl[best.i].name) !== nameKey(name))
  }
  // A line the person moved elsewhere is not this label's voice either.
  const mine = lines.map((x, i) => (x.label === label && !(result.lines[i] && (result.lines[i].split || result.lines[i].fixed)) ? prints.get(i) || null : null))
  const out = mine.map((p) => (other(p) ? null : p))
  // Every line ranking someone else first is not a mixed label but the person correcting a wrong voice match (their
  // word, design §4): the whole label is the sample, or the correction would never be learned.
  return meanPrint(out.some(Boolean) ? out : mine)
}

const isTick = (s) => s.start !== undefined
// A label's automatic sample of a pass: a sample from before passes (no pass) belongs to every pass of its meeting.
const meanOf = (s, meeting, label, pass) => !isTick(s) && s.meeting === meeting && s.label === label && (!s.pass || !pass || s.pass === pass)

/** When a person's samples were last added: their newest `at`; a sample with none (written before times were kept) is the oldest. */
const lastUsed = (p) => p.samples.reduce((m, s) => (typeof s.at === 'number' && Number.isFinite(s.at) && s.at > m ? s.at : m), -Infinity)

/**
 * `people` cut to MAX_PEOPLE: the person whose newest sample is oldest goes first (the least lately used, never the
 * first named: that one may have been used today), the earlier in the list on a tie; `keep` (the name just given a
 * sample) never goes. Everyone else keeps their place.
 */
function capPeople(people, keep) {
  const out = people.slice()
  const k = nameKey(keep)
  while (out.length > MAX_PEOPLE) {
    let drop = -1
    for (let i = 0; i < out.length; i++) {
      if (nameKey(out[i].name) === k) continue
      if (drop < 0 || lastUsed(out[i]) < lastUsed(out[drop])) drop = i
    }
    out.splice(drop, 1)
  }
  return out
}

/**
 * voices.json with `sample` as the automatic sample of a meeting's label (the label's mean voice, at Confirm): any
 * earlier automatic sample of the same meeting, label and pass is removed first, from whoever had it. Ticked clips
 * are not touched: the caller adds a label's mean only when the person has no ticks under that label in the pass.
 */
function withSample(voices, name, sample, { meeting, label, at, model, pass }) {
  const people = withoutSample(voices, meeting, label, pass).people.map((p) => ({ ...p, samples: p.samples.slice() }))
  const s = { meeting, ...(pass ? { pass } : {}), label, seconds: sample.seconds, voiceprint: sample.voiceprint, at }
  const p = people.find((x) => nameKey(x.name) === nameKey(name))
  if (p) {
    p.name = name
    p.samples = newest([s, ...p.samples])
  } else people.push({ name, samples: [s] })
  return { model, people: capPeople(people, name) }
}

/** voices.json without the automatic sample a meeting's label gave in a pass (a rename or Forget this name takes it back). */
function withoutSample(voices, meeting, label, pass) {
  const people = voices.people.map((p) => ({ ...p, samples: p.samples.filter((s) => !meanOf(s, meeting, label, pass)) })).filter((p) => p.samples.length)
  return { model: voices.model, people }
}

/**
 * voices.json with a ticked clip as a sample of `name`: keyed by (meeting, pass, start, end), so the same clip is
 * one sample whoever had it; the person's automatic sample of the label the clip is under (`replaces`, else
 * `label`) in that meeting and pass goes (ticks replace that label's mean, not the means of the person's other
 * labels: the recorder may have split one person into two labels, both named).
 */
function withTick(voices, name, sample, { meeting, pass, label, start, end, at, model, replaces = label }) {
  const key = nameKey(name)
  const people = withoutTick(voices, meeting, pass, start, end).voices.people.map((p) => ({
    ...p,
    samples: nameKey(p.name) === key ? p.samples.filter((s) => !meanOf(s, meeting, replaces, pass)) : p.samples.slice(),
  }))
  const s = { meeting, pass, label, start, end, seconds: sample.seconds, voiceprint: sample.voiceprint, at }
  const p = people.find((x) => nameKey(x.name) === key)
  if (p) {
    p.name = name
    p.samples = newest([s, ...p.samples])
  } else people.push({ name, samples: [s] })
  return { model, people: capPeople(people.filter((x) => x.samples.length), name) }
}

/** voices.json without one ticked clip: { voices, name (whose it was, or null) }. */
function withoutTick(voices, meeting, pass, start, end) {
  let name = null
  const people = voices.people
    .map((p) => {
      const samples = p.samples.filter((s) => {
        const hit = isTick(s) && s.meeting === meeting && s.pass === pass && s.start === start && s.end === end
        if (hit) name = p.name
        return !hit
      })
      return { ...p, samples }
    })
    .filter((p) => p.samples.length)
  return { voices: { model: voices.model, people }, name }
}

/** voices.json without the ticks of a meeting's pass that `pred({ name, label, start, end })` picks. */
function withoutTicksOf(voices, meeting, pass, pred) {
  const people = voices.people
    .map((p) => ({ ...p, samples: p.samples.filter((s) => !(isTick(s) && s.meeting === meeting && s.pass === pass && pred({ name: p.name, label: s.label, start: s.start, end: s.end }))) }))
    .filter((p) => p.samples.length)
  return { model: voices.model, people }
}

/** The ticked clips of a meeting's pass: [{ name, label, start, end }]. */
function ticksOf(voices, meeting, pass) {
  const out = []
  for (const p of voices.people) for (const s of p.samples) if (isTick(s) && s.meeting === meeting && s.pass === pass) out.push({ name: p.name, label: s.label, start: s.start, end: s.end })
  return out
}

/** Whether `name` has ticked clips in a meeting's pass. */
function hasTicks(voices, name, meeting, pass) {
  return ticksOf(voices, meeting, pass).some((t) => nameKey(t.name) === nameKey(name))
}

/** voices.json without a person. */
function withoutPerson(voices, name) {
  return { model: voices.model, people: voices.people.filter((p) => nameKey(p.name) !== nameKey(String(name))) }
}

/** voices.json's text: voiceprints at the recorder's precision. */
function voicesText(voices) {
  const r5 = (x) => Math.round(x * 1e5) / 1e5
  return JSON.stringify({
    model: voices.model,
    people: voices.people.map((p) => ({
      name: p.name,
      samples: p.samples.map((s) => ({ meeting: s.meeting, ...(s.pass ? { pass: s.pass } : {}), label: s.label, ...(isTick(s) ? { start: s.start, end: s.end } : {}), seconds: s.seconds, at: s.at, voiceprint: s.voiceprint.map(r5) })),
    })),
  })
}

// ---------- the rewritten transcript ----------

/**
 * The transcript lines with names: `speaker` is the name (or the recorder's label), `label` the recorder's label on
 * every line of the others, `match` the similarity on lines named by voice. "Me" lines stay as the recorder wrote
 * them; a line we could not place keeps what it had. Keys sorted, as the recorder writes them.
 */
function relabel(lines, result) {
  return lines.map((x, i) => {
    if (!x.label) return { end: x.end, speaker: x.speaker, start: x.start, text: x.text }
    const n = result.lines[i]
    // `hidden` and `fixed` tell a reader of transcript.json what the person corrected; transcript.md leaves hidden
    // lines out. The line stays in the file (speakers.json's indexes point into it, and the fix can be undone).
    // A voice-hidden line says whose voice it was (`echoOf`, the call speaker's label, and `match`).
    if (x.label === 'Me')
      return { ...(n && n.voice ? { echoOf: n.as } : {}), end: x.end, ...(n && n.hidden ? { hidden: 'echo' } : {}), ...(n && n.voice ? { match: n.match } : {}), speaker: 'Me', start: x.start, text: x.text }
    return { end: x.end, ...(n && n.fixed ? { fixed: true } : {}), label: x.label, ...(n && num(n.match) ? { match: n.match } : {}), speaker: n ? n.name : x.label, start: x.start, text: x.text }
  })
}

/** "[mm:ss]" or "[h:mm:ss]", truncated as the recorder's stamp(). */
function stamp(seconds) {
  const s = Math.max(0, Math.trunc(Number(seconds) || 0))
  const p = (n) => String(n).padStart(2, '0')
  return s >= 3600 ? `${Math.floor(s / 3600)}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}` : `${p(Math.floor(s / 60))}:${p(s % 60)}`
}

/** The header's recognition line: "Sam (Speaker 1, voice 0.86), Lena (Speaker 4, named here), Speaker 5 (not recognised)". */
function recognisedText(result, matched) {
  return result.labels
    .map((r) => {
      const splits = Object.entries(r.split).map(([n, c]) => `${c} ${c === 1 ? 'line' : 'lines'} by voice to ${n}`)
      if (r.left) splits.push(`${r.left} ${r.left === 1 ? 'line' : 'lines'} left as ${r.label}`)
      const extra = splits.length ? '; ' + splits.join(', ') : ''
      if (r.source === 'voice') return `${r.name} (${r.label}, voice ${r.match.toFixed(2)}${extra})`
      if (r.source === 'confirmed') return `${r.name} (${r.label}, named here${extra})`
      if (r.source === 'cleared') return `${r.label} (not named${extra})`
      return `${r.label} (${matched ? 'not recognised' : 'not named'}${extra})`
    })
    .join(', ')
}

/**
 * transcript.md in the recorder's format (Transcriber.swift write(...)): the title, "Started: <startedAt> · <N> min"
 * from session.json, the Speakers line, then "[mm:ss] **Speaker:** text" lines. With no name anywhere it is the
 * recorder's text byte for byte; with names the Speakers line lists them and a Recognised line says who was named
 * how. o: { lines (relabelled), result (match's), session (session.json's object or null) }.
 */
function renderMarkdown({ lines, result, session }) {
  const matched = !!result.matched
  const s = isObj(session) ? session : {}
  const started = typeof s.startedAt === 'string' ? s.startedAt.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, 64) : 'unknown'
  const last = lines.length ? lines[lines.length - 1].end : 0
  const minutes = Math.ceil((num(s.seconds) ? s.seconds : last) / 60)
  const movedTo = (l) => l && l.fixed && !l.hidden
  const named = result.labels.some((r) => r.name) || result.lines.some((l) => l && (l.split || (movedTo(l) && !LABEL_RE.test(l.name))))
  // The person's per-line fixes, counted in the header so a reader knows the text was corrected by hand.
  const moved = result.lines.filter(movedTo).length
  const echoes = result.lines.filter((l) => l && l.hidden && l.fixed).length
  const byVoice = result.lines.filter((l) => l && l.hidden && l.voice).length
  const left = byVoice ? `Left out: ${byVoice} "Me" ${byVoice === 1 ? 'line' : 'lines'} in the voice of someone on the call (the call heard by your microphone)\n` : ''

  const fixes = [moved ? `${moved} ${moved === 1 ? 'line' : 'lines'} moved to another speaker` : '', echoes ? `${echoes} "Me" ${echoes === 1 ? 'line' : 'lines'} removed as the call's echo` : '']
    .filter(Boolean)
    .join(', ')
  const corrected = left + (fixes ? `Corrected by hand: ${fixes}\n` : '')
  let md = '# Meeting transcript\n\n'
  md += `Started: ${started} · ${minutes} min\n`
  if (!named) md += `Speakers: ${['Me', ...result.labels.map((r) => r.label)].join(', ')} (names other than Me are not known)\n${corrected}\n`
  else {
    const shown = []
    for (const r of result.labels) {
      shown.push(r.name || r.label)
      if (r.name && r.left) shown.push(r.label)
    }
    for (const l of result.lines) if (l && (l.split || movedTo(l))) shown.push(l.name)
    const seen = new Set()
    const uniq = ['Me', ...shown].filter((n) => !seen.has(nameKey(n)) && seen.add(nameKey(n)))
    md += `Speakers: ${uniq.join(', ')}\n`
    md += `Recognised: ${recognisedText(result, matched)}\n${corrected}\n`
  }
  for (const l of lines) if (!l.hidden) md += `[${stamp(l.start)}] **${l.speaker}:** ${l.text}\n\n`
  return md
}

module.exports = {
  MEETING_RE,
  MATCH_MIN,
  MATCH_MARGIN,
  MIN_LINE_SECONDS,
  CLEAR_MINE,
  ME_SELF_MAX,
  ECHO_MIN,
  ECHO_MARGIN,
  DIM,
  MAX_SAMPLES,
  MAX_TICKS,
  TICK_MIN_SECONDS,
  SOUNDS_LIKE,
  LINE_CONFIRM_MIN,
  PASS_RE,
  MAX_TIME,
  BAD_CHARS,
  BAD_CHARS_G,
  NAME_MAX,
  QUOTE_MAX,
  MAX_SUGGESTED,
  LABEL_RE,
  checkName,
  nameKey,
  checkSuggestion,
  parseTranscript,
  parseSpeakers,
  parseVoices,
  parseNames,
  labelsOf,
  cosine,
  meanPrint,
  match,
  echoLines,
  labelSample,
  withSample,
  withoutSample,
  withTick,
  withoutTick,
  withoutTicksOf,
  ticksOf,
  hasTicks,
  passId,
  scores,
  fixOf,
  withoutPerson,
  voicesText,
  relabel,
  renderMarkdown,
  recognisedText,
  stamp,
}
