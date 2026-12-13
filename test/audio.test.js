'use strict'
// lib/audio.js: a stretch of a meeting's recording for the panel's ▶ (design-voices.md §8). WAV files built here the
// way the recorder's AVAudioFile writes them (JUNK and FLLR chunks before `data`), synthetic tones only.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const A = require('../lib/audio')
const { tmp, cleanup } = require('./helpers/fake')

test.afterEach(() => cleanup())

function chunk(id, body) {
  const h = Buffer.alloc(8)
  h.write(id, 0, 'latin1')
  h.writeUInt32LE(body.length, 4)
  return Buffer.concat([h, body, body.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)])
}
/** A 16-bit mono WAV of `samples` at `rate`, with the recorder's filler chunks; `dataSize` overrides the header's. */
function wav(samples, { rate = 16000, bits = 16, channels = 1, dataSize } = {}) {
  const fmt = Buffer.alloc(16)
  fmt.writeUInt16LE(1, 0)
  fmt.writeUInt16LE(channels, 2)
  fmt.writeUInt32LE(rate, 4)
  fmt.writeUInt32LE(rate * 2, 8)
  fmt.writeUInt16LE(2, 12)
  fmt.writeUInt16LE(bits, 14)
  const data = Buffer.alloc(samples.length * 2)
  samples.forEach((v, i) => data.writeInt16LE(v, i * 2))
  const d = chunk('data', data)
  if (dataSize !== undefined) d.writeUInt32LE(dataSize, 4)
  const body = Buffer.concat([Buffer.from('WAVE'), chunk('JUNK', Buffer.alloc(28)), chunk('fmt ', fmt), chunk('FLLR', Buffer.alloc(4008)), d])
  const riff = Buffer.alloc(8)
  riff.write('RIFF', 0, 'latin1')
  riff.writeUInt32LE(body.length, 4)
  return Buffer.concat([riff, body])
}
const decode = (parts) => {
  const b = Buffer.concat(parts.map((p) => Buffer.from(p, 'base64')))
  return Array.from({ length: b.length / 2 }, (_, i) => b.readInt16LE(i * 2))
}

test('a clip: both sides mixed, padded by 0.3 s, raised to be heard, in parts of 10 s', () => {
  const dir = tmp()
  const n = 16000 * 40
  fs.writeFileSync(path.join(dir, 'me.wav'), wav(Array.from({ length: n }, (_, i) => (i % 2 ? 100 : -100))))
  fs.writeFileSync(path.join(dir, 'them.wav'), wav(Array.from({ length: n }, () => 1000)))
  assert.equal(A.hasAudio(dir), true)
  const c = A.clip(dir, 2, 3)
  assert.equal(c.ok, true)
  assert.equal(c.rate, 16000)
  assert.equal(c.seconds, 1.6)
  assert.equal(c.parts.length, 1)
  const s = decode(c.parts)
  assert.equal(s.length, 25600)
  // 1000 + -100 and 1000 + 100 mixed; quiet, so raised by the most allowed (4x, short of 0.9 of full scale).
  assert.deepEqual([s[0], s[1]], [Math.round(900 * 4), Math.round(1100 * 4)])
  // A line longer than 30 s is cut to 30 s, in three parts; one past the end of the file stops at the end.
  const long = A.clip(dir, 1, 39)
  assert.equal(long.seconds, 30)
  assert.equal(long.parts.length, 3)
  assert.equal(A.clip(dir, 39.5, 45).seconds, 0.8)
})

test('a clip from one side when the other is gone; a cut-short recording reads what is there', () => {
  const dir = tmp()
  fs.writeFileSync(path.join(dir, 'them.wav'), wav(Array.from({ length: 16000 * 2 }, () => 20000), { dataSize: 0 }))
  const c = A.clip(dir, 0.5, 1)
  assert.equal(c.ok, true)
  assert.equal(decode(c.parts)[0], Math.round(20000 * (0.9 * 32767 / 20000)))
})

test('no clip: no files, a link, not the recorder\'s format, a bad span', () => {
  const dir = tmp()
  assert.equal(A.hasAudio(dir), false)
  assert.match(A.clip(dir, 0, 1).message, /No recording to play/)
  const other = path.join(tmp(), 'x.wav')
  fs.writeFileSync(other, wav([1, 2, 3]))
  fs.symlinkSync(other, path.join(dir, 'me.wav'))
  assert.equal(A.hasAudio(dir), false, 'a link is not the meeting\'s file')
  assert.equal(A.clip(dir, 0, 1).ok, false)
  fs.writeFileSync(path.join(dir, 'them.wav'), wav([1, 2, 3], { channels: 2 }))
  assert.equal(A.clip(dir, 0, 1).ok, false)
  fs.writeFileSync(path.join(dir, 'them.wav'), 'RIFF')
  assert.equal(A.clip(dir, 0, 1).ok, false)
  for (const [s, e] of [[1, 1], [-1, 2], [NaN, 2], [0, Infinity], ['0', 1]]) assert.match(A.clip(dir, s, e).message, /Which part/)
})

// ---------- 0.5: the meeting window's player ----------

const tone = (secs, level, rate = 16000) => Array.from({ length: Math.round(secs * rate) }, () => level)

test('audio: parts: a fixed 10 s grid by index, both sides mixed, the last part short and marked', { timeout: 5000 }, () => {
  const dir = tmp()
  fs.writeFileSync(path.join(dir, 'them.wav'), wav([...tone(10, 1000), ...tone(10, 8000), ...tone(5, 1000)]))
  fs.writeFileSync(path.join(dir, 'me.wav'), wav(tone(12, 100)))
  const info = A.info(dir)
  assert.equal(info.ok, true)
  assert.deepEqual([info.rate, info.seconds, info.parts], [16000, 25, 3])
  // One gain for the whole meeting, from the loudest stretch the scan found (8000 + 100 mixed).
  assert.equal(info.gain, Math.min(4, (0.9 * 32767) / 8100))
  const p0 = A.part(dir, 0, info.gain)
  const p1 = A.part(dir, 1, info.gain)
  const p2 = A.part(dir, 2, info.gain)
  assert.deepEqual([p0.ok, p0.index, p0.rate, p0.last, p1.last, p2.last], [true, 0, 16000, false, false, true])
  const s0 = decode([p0.data])
  const s1 = decode([p1.data])
  const s2 = decode([p2.data])
  assert.deepEqual([s0.length, s1.length, s2.length], [160000, 160000, 80000])
  // The same gain in every part: a quiet part is not raised on its own (that pumped between parts).
  assert.equal(s0[0], Math.round(1100 * info.gain))
  assert.equal(s1[0], Math.round(8100 * info.gain), 'me.wav still there for the first 2 s of part 1')
  assert.equal(s1[50000], Math.round(8000 * info.gain))
  assert.equal(s2[0], Math.round(1000 * info.gain))
  // Past the end, a bad index.
  assert.equal(A.part(dir, 3, info.gain).error, 'range')
  for (const i of [-1, 1.5, '1', null]) assert.equal(A.part(dir, i, info.gain).error, 'range')
  // A gain out of range is not trusted: the meeting's own is used.
  assert.equal(decode([A.part(dir, 0, 1000).data])[0], s0[0])
})

test('audio: parts: a gain clamps instead of wrapping; a quiet meeting is raised at most 4x', { timeout: 5000 }, () => {
  const dir = tmp()
  // Loud only between the scan's windows: the fixed gain from the quiet windows would overflow there.
  fs.writeFileSync(path.join(dir, 'them.wav'), wav([...tone(1, 1000), ...tone(8, 30000), ...tone(3, 1000)]))
  const info = A.info(dir)
  assert.equal(info.gain, 4)
  const s = decode([A.part(dir, 0, info.gain).data])
  assert.equal(s[16000 * 2], 32767)
})

test('audio: parts: a linked or foreign track is skipped, the other plays; none left is gone', { timeout: 5000 }, () => {
  const dir = tmp()
  const other = path.join(tmp(), 'x.wav')
  fs.writeFileSync(other, wav(tone(3, 5000)))
  fs.symlinkSync(other, path.join(dir, 'me.wav'))
  fs.writeFileSync(path.join(dir, 'them.wav'), wav(tone(3, 1000)))
  let info = A.info(dir)
  assert.equal(info.ok, true)
  assert.equal(decode([A.part(dir, 0, 1).data])[0], 1000, 'the link is not read')
  fs.writeFileSync(path.join(dir, 'them.wav'), wav(tone(3, 1000), { channels: 2 }))
  info = A.info(dir)
  assert.equal(info.ok, false)
  assert.equal(A.part(dir, 0, 1).error, 'gone')
})

test('audio: parts: info is cached by the files\' sizes; a recording that grows is read again', { timeout: 5000 }, () => {
  const dir = tmp()
  fs.writeFileSync(path.join(dir, 'them.wav'), wav(tone(5, 1000)))
  const a = A.info(dir)
  assert.equal(A.info(dir), a)
  fs.writeFileSync(path.join(dir, 'them.wav'), wav(tone(15, 1000)))
  const b = A.info(dir)
  assert.notEqual(b, a)
  assert.equal(b.parts, 2)
})

// ---------- rates above 24 kHz (a part or a clip must fit in one page message) ----------
//
// A page message is capped at PAGE_MESSAGE_CHARS of JSON. A 10 s part at 48 kHz is 960 KB of samples, 1.28 M
// characters of base64: over it, so a 44.1 or 48 kHz recording never played. Parts and clips go out at 24 kHz at most.

const { PAGE_MESSAGE_CHARS } = require('./helpers/fake')
const REQ = 'r'.repeat(64) // a long req, as a page could send
const hash = (v) => require('node:crypto').createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 16)

/** me.wav: a tone at the highest frequency the rate holds (+1000, -1000, ...); them.wav: a steady 2000. */
function nyquistMeeting(rate, seconds) {
  const dir = tmp()
  const n = rate * seconds
  fs.writeFileSync(path.join(dir, 'me.wav'), wav(Array.from({ length: n }, (_, i) => (i % 2 ? -1000 : 1000)), { rate }))
  fs.writeFileSync(path.join(dir, 'them.wav'), wav(Array.from({ length: n }, () => 2000), { rate }))
  return dir
}

test('audio: a 48 or 44.1 kHz recording goes out at half its rate, averaged, each part in one page message', { timeout: 10000 }, () => {
  for (const [rate, out] of [[48000, 24000], [44100, 22050], [24000, 24000]]) {
    const dir = nyquistMeeting(rate, 25)
    const inf = A.info(dir)
    // The rate the parts go out at: the page makes its AudioContext at it and refuses a part at another.
    assert.deepEqual(inf, { ok: true, rate: out, seconds: 25, parts: 3, gain: 4 }, rate + ' Hz')
    for (let k = 0; k < inf.parts; k++) {
      const p = A.part(dir, k, inf.gain)
      assert.equal(p.ok, true)
      assert.equal(p.rate, out)
      const s = decode([p.data])
      assert.equal(s.length, (k === 2 ? 5 : 10) * out, rate + ' Hz part ' + k + ' holds its 10 s at ' + out)
      // Averaged: the tone too high for the lower rate is gone, never folded back as a louder or quieter one.
      // (1000 + 2000 and -1000 + 2000 averaged is 2000, raised 4x; every other sample kept would alternate.)
      if (rate !== out) assert.ok(s.every((v) => v === 8000), rate + ' Hz part ' + k + ' averaged')
      const len = JSON.stringify({ type: 'listen.part', req: REQ, epoch: 2 ** 31, index: k, rate: p.rate, data: p.data, last: p.last }).length
      assert.ok(len <= PAGE_MESSAGE_CHARS, rate + ' Hz part ' + k + ' is ' + len + ' characters')
    }
  }
})

test('audio: the longest clip of a 48 or 44.1 kHz recording goes out at half its rate, each part in one page message', { timeout: 10000 }, () => {
  for (const [rate, out] of [[48000, 24000], [44100, 22050]]) {
    const dir = nyquistMeeting(rate, 45)
    // A line longer than the cap, padded at both ends: cut to MAX_CLIP_SECONDS.
    const c = A.clip(dir, 5, 5 + A.MAX_CLIP_SECONDS + 10)
    assert.equal(c.ok, true)
    assert.equal(c.rate, out)
    assert.equal(c.seconds, A.MAX_CLIP_SECONDS)
    assert.equal(c.parts.length, 3)
    const s = decode(c.parts)
    assert.equal(s.length, A.MAX_CLIP_SECONDS * out)
    // 3000 at peak raised to 0.9 of full scale is more than 4x: the clip's own raise is the most allowed.
    assert.ok(s.every((v) => v === 8000), rate + ' Hz clip averaged')
    // The host sends a clip one part per message (lib/window.js clip()).
    c.parts.forEach((data, part) => {
      const len = JSON.stringify({ type: 'listen.clipAudio', req: REQ, epoch: 2 ** 31, index: 99999, part, parts: c.parts.length, rate: c.rate, data }).length
      assert.ok(len <= PAGE_MESSAGE_CHARS, rate + ' Hz clip part ' + part + ' is ' + len + ' characters')
    })
  }
})

test('audio: a 16 kHz meeting goes out byte for byte as before', { timeout: 10000 }, () => {
  const dir = tmp()
  const n = 16000 * 25
  fs.writeFileSync(path.join(dir, 'me.wav'), wav(Array.from({ length: n }, (_, i) => Math.round(3000 * Math.sin(i * 0.05)))))
  fs.writeFileSync(path.join(dir, 'them.wav'), wav(Array.from({ length: n }, (_, i) => ((i * 37) % 2001) - 1000)))
  const inf = A.info(dir)
  assert.deepEqual(inf, { ok: true, rate: 16000, seconds: 25, parts: 3, gain: 4 })
  // Hashes of what the code sent before rates above 24 kHz were lowered.
  assert.deepEqual([0, 1, 2].map((k) => hash(A.part(dir, k, inf.gain))), ['8d96ed7abaf522a2', '616bb0c893caa6ec', 'c7f0d365e662923a'])
  assert.equal(hash(A.clip(dir, 3, 40)), 'de7fa3cc4ee1b907')
})
