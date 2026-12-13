'use strict'
// A stretch of a meeting's recording, for playing a transcript line in the panel (design-voices.md §8): me.wav and
// them.wav (the recorder's StreamWriter: 16-bit PCM, mono, 16 kHz (other rates up to 48 kHz are taken), with JUNK and FLLR chunks before `data`, so the
// chunks are walked, never a 44-byte header assumed) mixed into one track, read by byte range (a meeting is about
// 115 MB an hour per file), sent as 16-bit samples in base64 parts small enough for one panel message each (a
// message is capped at 1,040,384 characters of JSON, so a part goes out at 24 kHz at most). The panel cannot load media (its CSP has no media-src), so it plays the samples
// through Web Audio.

const fs = require('node:fs')
const path = require('node:path')

const FILES = ['me.wav', 'them.wav']
const MAX_CLIP_SECONDS = 30 // a line is 30 s at most (the recorder's grouping); a longer ask is cut to this
const PAD_SECONDS = 0.3 // a little before and after: the recogniser's word times are not exact
const PART_SECONDS = 10 // 320 KB of samples, 427 KB of base64: well under a panel message
const MAX_CHUNKS = 64 // chunks walked before `data`: StreamWriter's file has three
const MAX_GAIN = 4 // a quiet stretch is raised to be heard, never more than this
// The highest rate parts and clips go out at. A page message is capped at 1,040,384 characters of JSON: a 10 s part at
// 48 kHz is 960 KB of samples, 1.28 M characters of base64, so a 44.1 or 48 kHz recording never played. At 24 kHz a
// part is 480 KB, 640 K characters. Speech loses nothing a person needs above 12 kHz.
const OUT_MAX_RATE = 24000

/** Every how many samples of a recording at `rate` one goes out: 1 up to 24 kHz, 2 above (wavInfo takes 48 kHz at most). */
const stepOf = (rate) => Math.ceil(rate / OUT_MAX_RATE)
/**
 * The rate a recording at `rate` goes out at. Exact for every rate a recorder writes (8, 11.025, 16, 22.05, 24, 32,
 * 44.1, 48 kHz); an odd rate above 24 kHz rounds, and plays at most 0.003% fast (better than not at all).
 */
const outRate = (rate) => Math.round(rate / stepOf(rate))

/**
 * Every `k` samples as their average: the low-pass before keeping one in `k`, so a sound above the lower rate's
 * limit is damped instead of folding back as a false tone. A last group short of `k` is the average of what is there.
 * `k` = 1 returns `mix` itself (a 16 kHz meeting goes out exactly as before).
 */
function decimate(mix, k) {
  if (k === 1) return mix
  const out = new Float32Array(Math.ceil(mix.length / k))
  for (let j = 0; j < out.length; j++) {
    const a = j * k
    const b = Math.min(a + k, mix.length)
    let sum = 0
    for (let i = a; i < b; i++) sum += mix[i]
    out[j] = sum / (b - a)
  }
  return out
}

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
  const longest = Math.max(...tracks.map((t) => t.length))
  if (!longest) return { ok: false, message: 'The recording has nothing at that time.' }
  const both = new Float32Array(longest)
  for (const t of tracks) for (let i = 0; i < t.length; i++) both[i] += t[i]
  // Lowered to at most 24 kHz before the peak is taken: the raise is for what is sent.
  const mix = decimate(both, stepOf(rate))
  const sent = outRate(rate)
  const n = mix.length
  let peak = 0
  for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(mix[i]))
  const gain = peak > 0 ? Math.min(MAX_GAIN, (0.9 * 32767) / peak) : 1
  const out = Buffer.alloc(n * 2)
  for (let i = 0; i < n; i++) out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(mix[i] * gain))), i * 2)
  const per = PART_SECONDS * sent * 2 // one page message each (lib/window.js sends a clip part by part)
  const parts = []
  for (let p = 0; p < out.length; p += per) parts.push(out.subarray(p, Math.min(out.length, p + per)).toString('base64'))
  return { ok: true, rate: sent, seconds: Math.round((n / sent) * 100) / 100, parts }
}

// ---------- the meeting window's player (design-window.md §2) ----------
//
// The whole meeting plays through Web Audio in parts the page pulls by index on a fixed 10 s grid (never float
// seconds: two asks for "the same" time must give the same samples, or the joins click). One gain for the whole
// meeting, from a sparse peak scan: the per-clip raise above pumps between parts. Both tracks mixed; a track that is
// a link, missing or not the recorder's format is left out and the other plays alone.

const SCAN_WINDOW_SECONDS = 1 // each scan reads this much of every track
const SCAN_MAX_WINDOWS = 240 // windows per scan: 4 h at one a minute, 480 reads of 1 s for both tracks
const SCAN_MIN_SPACING = 10 // seconds between windows in a short meeting (it can afford more of them)
const INFO_CACHE = 32 // meetings whose info is kept (one per open window, a few)
const infoCache = new Map()
const SOURCE_RATE = new WeakMap() // an info -> the tracks' own rate (its `rate` is the one parts go out at)

/** Each track's format and length, null for one left out: [{ file, rate, frames } | null]. */
function tracks(dir) {
  return FILES.map((f) => {
    const p = path.join(dir, f)
    if (!regular(p)) return null
    let fd
    try {
      fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
      const st = fs.fstatSync(fd)
      if (!st.isFile()) return null
      const w = wavInfo(fd, st.size)
      return w.error ? null : { file: p, rate: w.rate, frames: w.frames, size: st.size }
    } catch {
      return null
    } finally {
      if (fd !== undefined) fs.closeSync(fd)
    }
  })
}

/** Both tracks' samples [from, from + count) frames mixed, as floats (a track shorter there adds nothing). */
function mixed(ts, rate, from, count) {
  const mix = new Float32Array(count)
  let n = 0
  for (const t of ts) {
    const r = readSamples(
      t.file,
      () => from,
      () => count,
      rate
    )
    if (!r) continue
    for (let i = 0; i < r.samples.length; i++) mix[i] += r.samples[i]
    n = Math.max(n, r.samples.length)
  }
  return mix.subarray(0, n)
}

/**
 * The meeting's recording for the player: { ok, rate, seconds, parts, gain } or { ok: false, message }. `rate` is the
 * one the parts go out at (at most 24 kHz, see OUT_MAX_RATE): the page makes its AudioContext at it and refuses a
 * part at another. Cached by the tracks' sizes, so a recording that grows (or is replaced) is read again.
 */
function info(dir) {
  const found = tracks(dir)
  const key = found.map((t) => (t ? t.size : -1)).join('|')
  const had = infoCache.get(dir)
  if (had && had.key === key) return had.info
  const value = computeInfo(found)
  infoCache.delete(dir)
  infoCache.set(dir, { key, info: value })
  while (infoCache.size > INFO_CACHE) infoCache.delete(infoCache.keys().next().value)
  return value
}

function computeInfo(found) {
  let ts = found.filter(Boolean)
  if (!ts.length) return { ok: false, message: 'No recording to play: the meeting\'s audio files are gone or cannot be read.' }
  const rate = ts[0].rate
  ts = ts.filter((t) => t.rate === rate) // two rates cannot be mixed sample by sample: the first track plays
  const frames = Math.max(...ts.map((t) => t.frames))
  const seconds = frames / rate
  if (!frames) return { ok: false, message: 'The recording is empty.' }
  const spacing = Math.max(SCAN_MIN_SPACING, seconds / SCAN_MAX_WINDOWS)
  let peak = 0
  for (let t = 0; t < seconds; t += spacing) {
    const mix = mixed(ts, rate, Math.floor(t * rate), SCAN_WINDOW_SECONDS * rate)
    for (let i = 0; i < mix.length; i++) peak = Math.max(peak, Math.abs(mix[i]))
  }
  const gain = peak > 0 ? Math.min(MAX_GAIN, (0.9 * 32767) / peak) : 1
  // The scan reads the tracks at their own rate: averaging only lowers a peak, so the gain is never too high for a part.
  const value = { ok: true, rate: outRate(rate), seconds: Math.round(seconds * 100) / 100, parts: Math.ceil(frames / (PART_SECONDS * rate)), gain }
  SOURCE_RATE.set(value, rate)
  return value
}

/**
 * Part `index` of the meeting (PART_SECONDS each, the last one shorter): { ok, index, rate, data (base64 of 16-bit LE
 * samples), last } or { ok: false, error: 'range' | 'gone', message }. `gain` is the meeting's (from info); one out
 * of range is not trusted and the meeting's own is used. A sample over full scale is clamped, never wrapped.
 */
function part(dir, index, gain) {
  const inf = info(dir)
  if (!inf.ok) return { ok: false, error: 'gone', message: inf.message }
  if (!Number.isInteger(index) || index < 0 || index >= inf.parts) return { ok: false, error: 'range', message: 'That part of the recording is not there.' }
  const g = typeof gain === 'number' && Number.isFinite(gain) && gain > 0 && gain <= MAX_GAIN ? gain : inf.gain
  const rate = SOURCE_RATE.get(inf)
  const ts = tracks(dir).filter((t) => t && t.rate === rate)
  if (!ts.length) return { ok: false, error: 'gone', message: 'No recording to play: the meeting\'s audio files are gone or cannot be read.' }
  // PART_SECONDS * rate is even for any rate, so every part starts on an averaging group's edge: parts join cleanly.
  const per = PART_SECONDS * rate
  const mix = decimate(mixed(ts, rate, index * per, per), stepOf(rate))
  const out = Buffer.alloc(mix.length * 2)
  for (let i = 0; i < mix.length; i++) out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(mix[i] * g))), i * 2)
  return { ok: true, index, rate: inf.rate, data: out.toString('base64'), last: index === inf.parts - 1 }
}

module.exports = { hasAudio, clip, wavInfo, info, part, MAX_CLIP_SECONDS, PAD_SECONDS, PART_SECONDS, MAX_GAIN }
