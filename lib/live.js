'use strict'
// The live side of a recording: tailing <out>/live.jsonl and watching the levels.
//
// live.jsonl grows by whole JSON lines, but a read can land in the middle of one (the recorder is writing it right
// then): bytes after the last newline are kept as bytes (a cut UTF-8 character must not turn into U+FFFD) and
// joined with the next read. Each line is untrusted: parsed, checked and cut before it goes anywhere.

const fs = require('node:fs')
const { oneLine } = require('./files')

const MAX_TICK = 256 * 1024 // bytes read per poll: a huge file is caught up over several seconds
const MAX_PARTIAL = 16 * 1024 // a "line" longer than this is garbage: dropped up to its newline
const MAX_TEXT = 2000
const MAX_SPEAKER = 40
const BACKLOG = 1000 // lines kept for a panel that opens mid-meeting

/** One live line { start, end, speaker, text } from its JSON, or null. */
function parseLine(raw) {
  let v
  try {
    v = JSON.parse(raw)
  } catch {
    return null
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const num = (x) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? Math.min(x, 1e7) : null)
  const start = num(v.start)
  const end = num(v.end)
  const text = typeof v.text === 'string' ? oneLine(v.text, MAX_TEXT) : ''
  if (start === null || !text) return null
  const speaker = typeof v.speaker === 'string' && oneLine(v.speaker, MAX_SPEAKER) ? oneLine(v.speaker, MAX_SPEAKER) : 'Others'
  return { start, end: end === null ? start : end, speaker, text }
}

/**
 * Follows one live.jsonl. poll() resolves { reset, lines }: `reset` when the file got shorter (replaced: start over,
 * the panel clears), `lines` the new complete lines. `backlog()` is the last BACKLOG lines.
 */
class LiveTail {
  constructor(file) {
    this.file = file
    this.offset = 0
    this.partial = Buffer.alloc(0)
    this.skipping = false
    this.lines = []
  }

  backlog() {
    return this.lines.slice()
  }

  poll() {
    const out = { reset: false, lines: [] }
    let fd
    try {
      fd = fs.openSync(this.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
    } catch {
      return out // not there yet
    }
    try {
      const st = fs.fstatSync(fd)
      if (!st.isFile()) return out
      if (st.size < this.offset) {
        this.offset = 0
        this.partial = Buffer.alloc(0)
        this.skipping = false
        this.lines = []
        out.reset = true
      }
      const want = Math.min(st.size - this.offset, MAX_TICK)
      if (want <= 0) return out
      const buf = Buffer.alloc(want)
      const n = fs.readSync(fd, buf, 0, want, this.offset)
      this.offset += n
      let data = this.partial.length ? Buffer.concat([this.partial, buf.subarray(0, n)]) : buf.subarray(0, n)
      let nl
      while ((nl = data.indexOf(0x0a)) >= 0) {
        const raw = data.subarray(0, nl)
        data = data.subarray(nl + 1)
        if (this.skipping) {
          this.skipping = false // the end of an over-long line: dropped
          continue
        }
        const line = parseLine(raw.toString('utf8'))
        if (line) out.lines.push(line)
      }
      if (data.length > MAX_PARTIAL) {
        this.partial = Buffer.alloc(0)
        this.skipping = true
      } else {
        this.partial = Buffer.from(data)
      }
      if (out.lines.length) this.lines = this.lines.concat(out.lines).slice(-BACKLOG)
      return out
    } finally {
      fs.closeSync(fd)
    }
  }
}

// ---------- the level warnings ----------

const WARN_AFTER_S = 15
const THEM_FLOOR = -60 // design: system audio "stays below -60 dBFS after 15 s": the tap may be blocked
// A refused microphone delivers digital silence (the recorder floors it at about -180 dBFS); a quiet room is still
// well above -90.
const ME_FLOOR = -90

/**
 * The loudest level each stream reached during one recording, for the panel's warnings. update(state) after every
 * poll; warnings(state) says which stream looks blocked: { them, me } booleans.
 */
class LevelWatch {
  constructor() {
    this.max = { them: null, me: null }
  }

  update(st) {
    if (!st || !st.levels) return
    for (const k of ['them', 'me']) {
      const v = st.levels[k]
      if (typeof v === 'number' && (this.max[k] === null || v > this.max[k])) this.max[k] = v
    }
  }

  warnings(st) {
    const on = !!st && st.state === 'recording' && st.seconds >= WARN_AFTER_S
    const below = (k, floor) => this.max[k] === null || this.max[k] < floor
    return { them: on && below('them', THEM_FLOOR), me: on && below('me', ME_FLOOR) }
  }
}

module.exports = { parseLine, LiveTail, LevelWatch, THEM_FLOOR, ME_FLOOR, WARN_AFTER_S, BACKLOG, MAX_TICK }
