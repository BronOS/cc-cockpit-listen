#!/usr/bin/env node
'use strict'
// Single-clip samples, measured on one real meeting (design-window.md §8.3), before a release. Reruns the method of
// the plan's measurement: each recorder label is a person; enrol on the first half of the meeting, match the second
// half's lines at the threshold and margin of lib/voices.js, truth being the recorder's label. Four ways to enrol:
// the label's mean (what Confirm keeps), every first-half clip, and 3 random clips of 1.5-3 s or of 5 s or more over
// 20 seeds. Prints numbers only, never the meeting's words, names or times: the meeting stays on this Mac.
//
//   node scripts/clip-measure.js <meeting folder> [--skip "Speaker 7"]...
//
// --skip leaves out a label known to hold two voices (it makes every "wrong" pick otherwise).

const fs = require('node:fs')
const path = require('node:path')
const V = require('../lib/voices')

const SEEDS = 20
const BANDS = { short: [1.5, 3], long: [5, Infinity] }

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

/** A label for a line's voiceprint: the best-of-samples score per person, at the threshold with the margin, or null. */
function pickLabel(vp, people) {
  const ranked = people.map((p) => ({ label: p.label, score: Math.max(...p.samples.map((s) => V.cosine(vp, s))) })).sort((a, b) => b.score - a.score)
  const [a, b] = ranked
  if (!a || a.score < V.MATCH_MIN || (b && a.score - b.score < V.MATCH_MARGIN)) return { label: null, ranked }
  return { label: a.label, ranked }
}

const pct = (xs, p) => {
  if (!xs.length) return null
  const s = xs.slice().sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]
}
const r2 = (x) => (x === null ? null : Math.round(x * 100) / 100)

/** { lines, enrol: [...], test: [...] } with each clip { label, seconds (line length), vp }. */
function clipsOf(dir, skip) {
  const lines = V.parseTranscript(fs.readFileSync(path.join(dir, 'transcript.json'), 'utf8'))
  if (!lines) throw new Error('transcript.json does not parse')
  const sp = V.parseSpeakers(fs.readFileSync(path.join(dir, 'speakers.json'), 'utf8'), lines)
  if (!sp) throw new Error('speakers.json does not belong to this transcript')
  const half = lines.length ? lines[lines.length - 1].end / 2 : 0
  const all = []
  for (const [i, p] of sp.prints) {
    const x = lines[i]
    if (!x.label || x.label === 'Me' || skip.includes(x.label)) continue
    all.push({ label: x.label, seconds: x.end - x.start, weight: p.seconds, vp: p.voiceprint, first: x.start < half })
  }
  return { enrol: all.filter((c) => c.first), test: all.filter((c) => !c.first) }
}

function run(test, people) {
  let right = 0
  let wrong = 0
  let none = 0
  const otherBest = []
  for (const c of test) {
    const { label, ranked } = pickLabel(c.vp, people)
    if (label === c.label) right++
    else if (label) wrong++
    else none++
    const other = ranked.filter((r) => r.label !== c.label)
    if (other.length) otherBest.push(other[0].score)
  }
  return { right, wrong, none, otherP95: r2(pct(otherBest, 95)), otherMax: r2(otherBest.length ? Math.max(...otherBest) : null) }
}

/** The measurement: { lines: n tested, labels: n, mean, every, short, long } (short and long as recall averaged over the seeds). */
function measure(dir, { skip = [], seeds = SEEDS } = {}) {
  const { enrol, test } = clipsOf(dir, skip)
  const labels = [...new Set(enrol.map((c) => c.label))].sort()
  const tested = test.filter((c) => labels.includes(c.label))
  const of = (l) => enrol.filter((c) => c.label === l)
  const mean = run(
    tested,
    labels.map((l) => ({ label: l, samples: [V.meanPrint(of(l).map((c) => ({ seconds: c.weight, voiceprint: c.vp }))).voiceprint] }))
  )
  const every = run(
    tested,
    labels.map((l) => ({ label: l, samples: of(l).map((c) => c.vp) }))
  )
  const band = ([lo, hi]) => {
    const totals = { right: 0, wrong: 0, none: 0 }
    for (let seed = 1; seed <= seeds; seed++) {
      const rand = rng(seed)
      const people = []
      for (const l of labels) {
        const pool = of(l).filter((c) => c.seconds >= lo && c.seconds < hi)
        const picked = []
        while (pool.length && picked.length < 3) picked.push(pool.splice(Math.floor(rand() * pool.length), 1)[0])
        if (picked.length) people.push({ label: l, samples: picked.map((c) => c.vp) })
      }
      const r = run(tested, people)
      totals.right += r.right
      totals.wrong += r.wrong
      totals.none += r.none
    }
    const n = tested.length * seeds || 1
    return { right: r2(totals.right / n), wrong: r2(totals.wrong / n), none: r2(totals.none / n) }
  }
  return { lines: tested.length, labels: labels.length, mean, every, short: band(BANDS.short), long: band(BANDS.long) }
}

module.exports = { measure }

if (require.main === module) {
  const args = process.argv.slice(2)
  const skip = []
  let dir = null
  for (let k = 0; k < args.length; k++) {
    if (args[k] === '--skip') skip.push(String(args[++k]))
    else dir = args[k]
  }
  if (!dir) {
    process.stderr.write('usage: node scripts/clip-measure.js <meeting folder> [--skip "Speaker N"]...\n')
    process.exit(2)
  }
  const m = measure(dir, { skip })
  const row = (name, r) => process.stdout.write(`${name.padEnd(28)} ${JSON.stringify(r)}\n`)
  process.stdout.write(`tested lines ${m.lines}, labels ${m.labels}, threshold ${V.MATCH_MIN}, margin ${V.MATCH_MARGIN}\n`)
  row('label mean', m.mean)
  row('every first-half clip', m.every)
  row('3 random clips, 1.5-3 s', m.short)
  row('3 random clips, 5 s or more', m.long)
}
