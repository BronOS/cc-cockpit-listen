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
