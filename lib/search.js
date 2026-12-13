'use strict'
// Search across a project's meetings (design-window.md §6): every meeting folder of the meetings folder (not only the
// list's newest 200), its transcript.json or, before one exists, its live draft (live.jsonl), and Claude's title and
// topics from analysis.json. One rule with the meeting window: lib/fold.js. Each meeting is read once and kept by its
// files' (path, mtime, size), so a query over a quiet folder reads nothing; the query yields between meetings, so a
// big folder never holds the host for long. An index (SQLite FTS) only past a measured ~300 ms a query or ~2,000
// meetings.

const fs = require('node:fs')
const path = require('node:path')
const F = require('./fold')
const V = require('./voices')
const AN = require('./analysis')
const R = require('./recorder')
const { readCapped } = require('./files')
const { readDraft, dateText } = require('./meetings')

const FILES = ['transcript.json', 'live.jsonl', 'analysis.json', 'names.json', 'speakers.json']
const TRANSCRIPT_MAX = 16 * 1024 * 1024
const NAMES_MAX = 1024 * 1024
const SNIPPET = 300 // characters of a row's text around its first mark
const BEFORE = 100 // of them before the first mark
const MAX_MEETINGS = 200 // meetings in one answer (a message is at most 1 MiB)
const CACHE_MAX = 5000 // meetings kept in memory

/** A file's signature: its size and mtime, '-' when it is not there (or not a regular file). */
function sigOf(dir) {
  return FILES.map((f) => {
    try {
      const st = fs.lstatSync(path.join(dir, f))
      return st.isFile() ? st.size + ':' + st.mtimeMs : '-'
    } catch {
      return '-'
    }
  }).join('|')
}

const isLow = (s, k) => {
  const c = s.charCodeAt(k)
  return c >= 0xdc00 && c <= 0xdfff
}

/**
 * The text of a row cut to SNIPPET characters around its first mark, the marks moved with it ("…" where cut). A cut
 * never falls inside a character of two code units (an emoji): half of one is not text.
 */
function snippet(text, marks) {
  if (text.length <= SNIPPET) return { text, marks }
  const first = marks.length ? marks[0][0] : 0
  let start = Math.max(0, Math.min(first - BEFORE, text.length - SNIPPET))
  let end = Math.min(text.length, start + SNIPPET)
  if (start > 0 && isLow(text, start)) start-- // the whole character, one unit more
  if (end < text.length && isLow(text, end)) end--
  const pre = start > 0 ? '…' : ''
  const shift = pre.length - start
  return {
    text: pre + text.slice(start, end) + (end < text.length ? '…' : ''),
    marks: marks.filter(([a, b]) => a < end && b > start).map(([a, b]) => [Math.max(a, start) + shift, Math.min(b, end) + shift]),
  }
}

/** The speakers of a transcript by talk time, Me left out: [{ name, suggested }] ("Lena?" for a label with a proposal). */
function namesOf(lines, names) {
  const talk = new Map()
  for (const x of lines) {
    if (!x.label || x.label === 'Me' || x.speaker === 'Me') continue
    const s = names.suggested.find((p) => p.label === x.label)
    const key = x.speaker === x.label && s ? '?' + s.name : x.speaker
    talk.set(key, (talk.get(key) || 0) + (x.end - x.start))
  }
  return [...talk.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => (k.startsWith('?') ? { name: k.slice(1), suggested: true } : { name: k, suggested: false }))
}

function create() {
  const cache = new Map()
  let reads = 0

  /** What search and the list need of one meeting: { rows, title, topics, names, prepared } (rows null: no text). */
  function meeting(dir) {
    const sig = sigOf(dir)
    const had = cache.get(dir)
    if (had && had.sig === sig) {
      cache.delete(dir)
      cache.set(dir, had)
      return had.entry
    }
    reads++
    const entry = build(dir)
    cache.set(dir, { sig, entry })
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value)
    return entry
  }

  function build(dir) {
    // The lines as the window shows them: a line hidden as the call's echo on the microphone is not one (it would
    // be a hit under "Me" for words someone else said).
    const ctx = AN.context(dir)
    const lines = ctx && ctx.lines
    if (lines) {
      const names = V.parseNames(readCapped(path.join(dir, 'names.json'), NAMES_MAX), V.labelsOf(lines))
      const a = AN.read(dir, ctx.pass, { lines: lines.length })
      return {
        rows: lines.map((x, i) => ({ i, t: x.start, speaker: x.speaker, text: x.text })).filter((r) => ctx.shown.has(r.i)),
        title: a ? a.analysis.title || null : null,
        topics: a ? a.analysis.topics : [],
        actions: a ? a.analysis.actions : [],
        names: namesOf(lines, names),
        prepared: a ? (a.stale ? 'stale' : 'done') : 'none',
      }
    }
    const d = readDraft(dir)
    return { rows: d ? d.lines.map((x) => ({ i: x.i, t: x.start, speaker: x.speaker, text: x.text })) : null, title: null, topics: [], actions: [], names: [], prepared: 'none' }
  }

  /**
   * Meetings whose lines (or title, or topics) hold every word of `q`, newest first:
   * { hits: [{ meeting, date, title, names, count, rows: [{ i, t, speaker, text, marks }] }] }, `limit` rows in all
   * (title and topic hits are rows with i null), each row's text a snippet around its first mark.
   */
  async function query(folder, q, { limit = 50 } = {}) {
    const words = F.queryWords(q)
    if (!words.length) return { hits: [] }
    let names
    try {
      names = fs.readdirSync(folder)
    } catch {
      return { hits: [] }
    }
    names = names.filter((n) => R.MEETING_RE.test(n)).sort().reverse()
    const hits = []
    let left = limit
    for (const name of names) {
      if (hits.length >= MAX_MEETINGS) break
      await new Promise((res) => setImmediate(res))
      const dir = R.meetingDir(folder, name)
      if (!dir) continue
      const e = meeting(dir)
      if (!e.rows) continue
      const rows = []
      let count = 0
      const add = (row) => {
        count++
        if (left > 0) {
          rows.push(row)
          left--
        }
      }
      for (const r of e.rows) {
        const marks = F.matchText(r.text, r.speaker, words)
        if (marks) add({ i: r.i, t: r.t, speaker: r.speaker, ...snippet(r.text, marks) })
      }
      if (e.title) {
        const marks = F.matchText(e.title, '', words)
        if (marks) add({ i: null, t: null, speaker: '', ...snippet(e.title, marks) })
      }
      for (const tp of e.topics) {
        const marks = F.matchText(tp.title, '', words)
        if (marks) add({ i: null, t: tp.t, speaker: '', ...snippet(tp.title, marks) })
      }
      for (const ac of e.actions) {
        const marks = F.matchText(ac.text, '', words)
        if (marks) add({ i: null, t: ac.t, speaker: '', ...snippet(ac.text, marks) })
      }
      if (count) hits.push({ meeting: name, date: dateText(name), title: e.title, names: e.names, count, rows })
    }
    return { hits }
  }

  return { query, meeting, stats: () => ({ reads, cached: cache.size }) }
}

module.exports = { create, snippet, SNIPPET }
