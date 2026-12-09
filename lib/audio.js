'use strict'
// A stretch of a meeting's recording, for playing a transcript line in the panel (design-voices.md §8): me.wav and
// them.wav (the recorder's StreamWriter: 16-bit PCM, mono, 16 kHz, with JUNK and FLLR chunks before `data`, so the
// chunks are walked, never a 44-byte header assumed) mixed into one track, read by byte range (a meeting is about
// 115 MB an hour per file), sent as 16-bit samples in base64 parts small enough for one panel message each (a
// message is capped at 1 MiB of JSON). The panel cannot load media (its CSP has no media-src), so it plays the samples
// through Web Audio.

const fs = require('node:fs')
const path = require('node:path')

const FILES = ['me.wav', 'them.wav']
const MAX_CLIP_SECONDS = 30 // a line is 30 s at most (the recorder's grouping); a longer ask is cut to this
const PAD_SECONDS = 0.3 // a little before and after: the recogniser's word times are not exact
const PART_SECONDS = 10 // 320 KB of samples, 427 KB of base64: well under a panel message
const MAX_CHUNKS = 64 // chunks walked before `data`: StreamWriter's file has three
const MAX_GAIN = 4 // a quiet stretch is raised to be heard, never more than this

/** A regular file (never a link: a link swapped in would read some other file). */
function regular(p) {
  try {
    return fs.lstatSync(p).isFile()
  } catch {
    return false
  }
}

/** Whether a meeting still has a recording to play. */
function hasAudio(dir) {
  return FILES.some((f) => regular(path.join(dir, f)))
}

function readAt(fd, pos, len) {
  const b = Buffer.alloc(len)
  const n = fs.readSync(fd, b, 0, len, pos)
  return b.subarray(0, n)
}

/**
 * The format and the samples' place in a WAV file: { rate, offset, frames } or { error }. Only 16-bit PCM mono
 * (format 1, or WAVE_FORMAT_EXTENSIBLE with the PCM subformat), what the recorder writes. `data`'s size is trusted only
 * as far as the file goes: a recording cut short (the Mac slept, the recorder was killed) may say 0 or more than is there.
 */
function wavInfo(fd, size) {
  const head = readAt(fd, 0, 12)
  if (head.length < 12 || head.toString('latin1', 0, 4) !== 'RIFF' || head.toString('latin1', 8, 12) !== 'WAVE') return { error: 'not a WAV file' }
  let pos = 12
  let fmt = null
  for (let n = 0; n < MAX_CHUNKS && pos + 8 <= size; n++) {
    const h = readAt(fd, pos, 8)
    if (h.length < 8) break
    const id = h.toString('latin1', 0, 4)
    const len = h.readUInt32LE(4)
    if (id === 'fmt ') {
      const f = readAt(fd, pos + 8, Math.min(len, 40))
      if (f.length < 16) return { error: 'a short fmt chunk' }
      let tag = f.readUInt16LE(0)
      if (tag === 0xfffe && f.length >= 26) tag = f.readUInt16LE(24) // the subformat GUID's first two bytes
      fmt = { tag, channels: f.readUInt16LE(2), rate: f.readUInt32LE(4), bits: f.readUInt16LE(14) }
    } else if (id === 'data') {
      if (!fmt) return { error: 'no fmt chunk before the samples' }
      if (fmt.tag !== 1 || fmt.channels !== 1 || fmt.bits !== 16 || fmt.rate < 8000 || fmt.rate > 48000) return { error: 'not 16-bit mono PCM' }
      const offset = pos + 8
      const avail = Math.max(0, size - offset)
      const bytes = len > 0 && len <= avail ? len : avail
      return { rate: fmt.rate, offset, frames: Math.floor(bytes / 2) }
    }
    pos += 8 + len + (len % 2) // chunks are padded to an even size
  }
  return { error: 'no samples' }
}

/** 16-bit samples [from, from + count) of one file, or null when the file is missing or not the recorder's. */
function readSamples(file, from, count, rate) {
  if (!regular(file)) return null
  let fd
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
    const st = fs.fstatSync(fd)
    if (!st.isFile()) return null
    const w = wavInfo(fd, st.size)
    if (w.error || (rate && w.rate !== rate)) return null
    const a = Math.min(Math.max(0, from(w.rate)), w.frames)
    const b = Math.min(a + count(w.rate), w.frames)
    const buf = readAt(fd, w.offset + a * 2, (b - a) * 2)
    const out = new Int16Array(Math.floor(buf.length / 2))
    for (let i = 0; i < out.length; i++) out[i] = buf.readInt16LE(i * 2)
    return { rate: w.rate, samples: out }
  } catch {
    return null
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

/**
 * The stretch [start, end] seconds of a meeting, both sides mixed: { ok, rate, seconds, parts: [base64 of 16-bit LE
 * samples] } or { ok: false, message }. Padded by PAD_SECONDS and cut to MAX_CLIP_SECONDS.
 */
function clip(dir, start, end) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || start > 24 * 3600) return { ok: false, message: 'Which part of the recording?' }
  const s = Math.max(0, start - PAD_SECONDS)
  const len = Math.min(end + PAD_SECONDS - s, MAX_CLIP_SECONDS)
  const from = (rate) => Math.floor(s * rate)
  const count = (rate) => Math.ceil(len * rate)
  let rate = null
  const tracks = []
  for (const f of FILES) {
    const t = readSamples(path.join(dir, f), from, count, rate)
    if (!t) continue
    rate = t.rate
    tracks.push(t.samples)
  }
  if (!tracks.length) return { ok: false, message: 'No recording to play: the meeting\'s audio files are gone or cannot be read.' }
  const n = Math.max(...tracks.map((t) => t.length))
  if (!n) return { ok: false, message: 'The recording has nothing at that time.' }
  const mix = new Float32Array(n)
  let peak = 0
  for (const t of tracks) for (let i = 0; i < t.length; i++) mix[i] += t[i]
  for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(mix[i]))
  const gain = peak > 0 ? Math.min(MAX_GAIN, (0.9 * 32767) / peak) : 1
  const out = Buffer.alloc(n * 2)
  for (let i = 0; i < n; i++) out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(mix[i] * gain))), i * 2)
  const per = PART_SECONDS * rate * 2
  const parts = []
  for (let p = 0; p < out.length; p += per) parts.push(out.subarray(p, Math.min(out.length, p + per)).toString('base64'))
  return { ok: true, rate, seconds: Math.round((n / rate) * 100) / 100, parts }
}

module.exports = { hasAudio, clip, wavInfo, MAX_CLIP_SECONDS, PAD_SECONDS, PART_SECONDS }
