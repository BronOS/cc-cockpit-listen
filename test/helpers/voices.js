'use strict'
// Synthetic voiceprints for the known-voices tests: no real meeting data. An orthonormal set of 256-d "voices"
// (Gram-Schmidt over seeded random vectors), and prints with a chosen cosine to each of them:
// print({ A: 0.7, B: 0.2 }) has cosine 0.7 with voice A and 0.2 with voice B, the rest in a direction orthogonal to
// every voice.

const fs = require('node:fs')
const path = require('node:path')

const DIM = 256

function rng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0)
const norm = (a) => {
  const n = Math.sqrt(dot(a, a))
  return a.map((x) => x / n)
}

/** `n` orthonormal vectors from a seed. */
function basis(n, seed = 7) {
  const r = rng(seed)
  const out = []
  while (out.length < n) {
    let v = Array.from({ length: DIM }, () => r() * 2 - 1)
    for (const b of out) {
      const d = dot(v, b)
      v = v.map((x, i) => x - d * b[i])
    }
    out.push(norm(v))
  }
  return out
}

/**
 * Voices named by letters, and `print(cos)` for a vector with those cosines. The last basis vector is the
 * "nobody" direction that takes up the rest of the length.
 */
function voices(names, seed) {
  const b = basis(names.length + 1, seed)
  const rest = b[names.length]
  const of = Object.fromEntries(names.map((n, i) => [n, b[i]]))
  function print(cos = {}) {
    let left = 1
    const v = new Array(DIM).fill(0)
    for (const [n, c] of Object.entries(cos)) {
      left -= c * c
      for (let i = 0; i < DIM; i++) v[i] += c * of[n][i]
    }
    if (left < -1e-9) throw new Error('cosines too large')
    const r = Math.sqrt(Math.max(0, left))
    return v.map((x, i) => x + r * rest[i])
  }
  return { of, print }
}

/** A meeting folder with the recorder's files: transcript.json, speakers.json (when prints), session.json, state, audio. */
function writeMeeting(dir, { lines, prints, me, model = 'wespeaker_v2', session = { startedAt: '2026-12-04T09:30:15Z', seconds: 600 } }) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'transcript.json'), JSON.stringify(lines, null, 2))
  fs.writeFileSync(path.join(dir, 'transcript.md'), '# Meeting transcript\n')
  if (prints) fs.writeFileSync(path.join(dir, 'speakers.json'), JSON.stringify({ model, lines: prints, ...(me ? { me } : {}) }))
  if (session) fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify(session))
  fs.writeFileSync(path.join(dir, 'them.wav'), 'RIFF')
}

module.exports = { DIM, voices, basis, dot, writeMeeting }
