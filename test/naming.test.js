'use strict'
// lib/naming.js for the meeting window: the pass id on every op, ticked clips, re-assign, Me in every re-assign
// menu, rejected proposals, Undo, the clips and the host's "?" in the view, and the locks. Synthetic voiceprints and
// invented stand-ins only (Sam, Lena, Ruth, Tomas).

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const N = require('../lib/naming')
const V = require('../lib/voices')
const K = require('../lib/lock')
const { voices, writeMeeting } = require('./helpers/voices')

const { of, print } = voices(['sam', 'tomas', 'lena', 'ruth'])
const M = '2026-12-04_093015'
const OTHER = '2026-11-20_100000'

// [label, start, end, print | null, text]
const ROWS = [
  ['Me', 0, 3, null, 'Morning all'],
  ['Speaker 1', 3, 11, of.ruth, 'Ruth here, the quote is late'],
  ['Speaker 2', 11, 15, of.lena, 'Short one'],
  ['Speaker 1', 15, 21, of.ruth, 'We sent it on Monday'],
  ['Speaker 2', 21, 30, of.lena, 'The budget review moved'],
  ['Speaker 1', 30, 35, of.ruth, 'Exactly five seconds'],
  ['Speaker 3', 35, 41, of.tomas, 'I can take the office move'],
  ['Speaker 1', 41, 48, null, 'No voiceprint on this one'],
  ['Speaker 2', 48, 55, of.lena, 'Thanks, that works'],
  ['Speaker 1', 55, 61, of.ruth, 'One more thing'],
  ['Speaker 1', 61, 67, print({ lena: 0.6, ruth: 0.3 }), 'Sounds like someone else'],
]

function setup({ rows = ROWS, recognise = true, people = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'listen-naming-'))
  const home = path.join(root, 'home')
  const folder = path.join(root, 'meetings')
  const dir = path.join(folder, M)
  const lines = rows.map(([label, start, end, , text]) => ({ speaker: label, start, end, text }))
  const prints = rows.map((r, index) => (r[3] && r[0] !== 'Me' ? { index, seconds: r[2] - r[1], voiceprint: r[3] } : null)).filter(Boolean)
  writeMeeting(dir, { lines, prints })
  const voicesFile = recognise ? path.join(folder, 'voices.json') : undefined
  if (recognise && people.length) fs.writeFileSync(voicesFile, JSON.stringify({ model: 'wespeaker_v2', people }))
  // As after the recorder's pass: the host matched the voices once (names.json's applied).
  N.afterPass(dir, { voicesFile })
  const pass = N.view(dir, { voicesFile }).pass
  let clock = 1000
  const o = (extra = {}) => ({ pass, voicesFile, meeting: M, home, now: clock++, ...extra })
  const vjson = () => (fs.existsSync(path.join(folder, 'voices.json')) ? JSON.parse(fs.readFileSync(path.join(folder, 'voices.json'), 'utf8')) : { people: [] })
  const samplesOf = (name) => (vjson().people.find((p) => p.name === name) || { samples: [] }).samples
  const names = () => fs.readFileSync(path.join(dir, 'names.json'), 'utf8')
  return { root, home, folder, dir, voicesFile, pass, o, vjson, samplesOf, names }
}
const pick = (r) => ({ ok: r.ok, count: r.count })
const otherSample = (name, vp, label = 'Speaker 9') => ({ name, samples: [{ meeting: OTHER, label, seconds: 10, at: 1, voiceprint: vp }] })

test('naming: pass id: the view carries it, a naming op keeps it, a stale pass refuses every op and writes nothing', { timeout: 5000 }, () => {
  const f = setup()
  const lines = V.parseTranscript(fs.readFileSync(path.join(f.dir, 'transcript.json'), 'utf8'))
  assert.equal(f.pass, V.passId(lines))
  const r = N.confirm(f.dir, { ...f.o(), label: 'Speaker 1', name: 'Ruth' })
  assert.equal(r.ok, true)
  assert.match(r.rev, /^[0-9a-f]{16}$/)
  assert.equal(N.view(f.dir, { voicesFile: f.voicesFile }).pass, f.pass, 'the relabel rewrote transcript.json; the pass is the same')
  const before = f.names()
  const vBefore = JSON.stringify(f.vjson())
  const stale = f.o({ pass: '0123456789abcdef' })
  for (const res of [
    N.confirm(f.dir, { ...stale, label: 'Speaker 2', name: 'Lena' }),
    N.forget(f.dir, { ...stale, label: 'Speaker 1' }),
    N.fixLine(f.dir, { ...stale, index: 3, to: { label: 'Speaker 2' } }),
    N.tick(f.dir, { ...stale, index: 1, on: true }),
    N.reject(f.dir, { ...stale, label: 'Speaker 3', name: 'Tomas' }),
  ]) {
    assert.equal(res.ok, false)
    assert.equal(res.stale, true)
    assert.equal(res.reason, 'stale')
  }
  assert.equal(f.names(), before)
  assert.equal(JSON.stringify(f.vjson()), vBefore)
  // A caller from before passes (no pass) is not checked.
  assert.equal(N.confirm(f.dir, { voicesFile: f.voicesFile, meeting: M, label: 'Speaker 2', name: 'Lena', now: 5 }).ok, true)
  // A new final pass (other words) is another pass.
  fs.writeFileSync(path.join(f.dir, 'transcript.json'), JSON.stringify([{ speaker: 'Speaker 1', start: 0, end: 9, text: 'other words' }]))
  assert.notEqual(N.view(f.dir, { voicesFile: f.voicesFile }).pass, f.pass)
})

test('naming: tick: refused when voices are off, the label is unnamed or only voice-named, under 5 s, no voiceprint, a 4th, a Me line', { timeout: 5000 }, () => {
  const off = setup({ recognise: false })
  N.confirm(off.dir, { ...off.o(), label: 'Speaker 1', name: 'Ruth' })
  let r = N.tick(off.dir, { ...off.o(), index: 1, on: true })
  assert.deepEqual([r.ok, r.reason], [false, 'invalid'])

  // Speaker 1 is named by voice only (Ruth known from another meeting): the person has not named it.
  const f = setup({ people: [otherSample('Ruth', of.ruth)] })
  assert.equal(N.view(f.dir, { voicesFile: f.voicesFile }).labels.find((l) => l.label === 'Speaker 1').source, 'voice')
  r = N.tick(f.dir, { ...f.o(), index: 1, on: true })
  assert.deepEqual([r.ok, r.reason], [false, 'invalid'])
  // Unnamed.
  r = N.tick(f.dir, { ...f.o(), index: 6, on: true })
  assert.deepEqual([r.ok, r.reason], [false, 'invalid'])

  N.confirm(f.dir, { ...f.o(), label: 'Speaker 1', name: 'Ruth' })
  N.confirm(f.dir, { ...f.o(), label: 'Speaker 2', name: 'Lena' })
  assert.equal(f.samplesOf('Ruth').filter((s) => s.meeting === M).length, 1, 'Confirm keeps the automatic sample')
  r = N.tick(f.dir, { ...f.o(), index: 1, on: true })
  assert.deepEqual([r.ok, r.count, r.warn], [true, 1, undefined])
  const mine = f.samplesOf('Ruth').filter((s) => s.meeting === M)
  assert.deepEqual(mine.map((s) => [s.pass, s.start, s.end]), [[f.pass, 3, 11]], 'the tick replaced the automatic sample')
  // Under 5 s; exactly 5 s is fine.
  r = N.tick(f.dir, { ...f.o(), index: 2, on: true })
  assert.deepEqual([r.ok, r.reason], [false, 'invalid'])
  assert.equal(N.tick(f.dir, { ...f.o(), index: 5, on: true }).count, 2)
  // No voiceprint.
  r = N.tick(f.dir, { ...f.o(), index: 7, on: true })
  assert.deepEqual([r.ok, r.reason], [false, 'invalid'])
  // A Me line is never a sample.
  r = N.tick(f.dir, { ...f.o(), index: 0, on: true })
  assert.deepEqual([r.ok, r.reason], [false, 'invalid'])
  assert.equal(N.tick(f.dir, { ...f.o(), index: 3, on: true }).count, 3)
  // A fourth.
  r = N.tick(f.dir, { ...f.o(), index: 9, on: true })
  assert.deepEqual([r.ok, r.reason], [false, 'limit'])
  // Ticking a ticked clip again changes nothing.
  assert.deepEqual([N.tick(f.dir, { ...f.o(), index: 3, on: true }).count], [3])
  // Bad indexes.
  for (const index of [-1, 99, 1.5, '3', null]) assert.equal(N.tick(f.dir, { ...f.o(), index, on: true }).reason, 'invalid')
})

test('naming: tick: a clip that sounds like another known person warns and still counts', { timeout: 5000 }, () => {
  const f = setup()
  N.confirm(f.dir, { ...f.o(), label: 'Speaker 2', name: 'Lena' })
  N.confirm(f.dir, { ...f.o(), label: 'Speaker 1', name: 'Ruth' })
  const r = N.tick(f.dir, { ...f.o(), index: 10, on: true })
  assert.equal(r.ok, true)
  assert.equal(r.count, 1)
  assert.deepEqual(r.warn, { name: 'Lena', score: 0.6 })
  // A clip that is the person's own voice does not warn.
  assert.equal(N.tick(f.dir, { ...f.o(), index: 1, on: true }).warn, undefined)
})

test('naming: tick: unticking the last clip brings the automatic sample back', { timeout: 5000 }, () => {
  const f = setup()
  N.confirm(f.dir, { ...f.o(), label: 'Speaker 1', name: 'Ruth' })
  N.tick(f.dir, { ...f.o(), index: 1, on: true })
  N.tick(f.dir, { ...f.o(), index: 3, on: true })
  let r = N.tick(f.dir, { ...f.o(), index: 1, on: false })
  assert.deepEqual([r.ok, r.count], [true, 1])
  assert.deepEqual(f.samplesOf('Ruth').map((s) => s.start), [15])
  r = N.tick(f.dir, { ...f.o(), index: 3, on: false })
  assert.deepEqual([r.ok, r.count], [true, 0])
  const back = f.samplesOf('Ruth')
  assert.equal(back.length, 1)
  assert.deepEqual([back[0].label, back[0].pass, back[0].start], ['Speaker 1', f.pass, undefined])
})

test('naming: reassign: a ticked clip moved takes its sample back and never adds one; Me in every re-assign menu', { timeout: 5000 }, () => {
  const f = setup()
  N.confirm(f.dir, { ...f.o(), label: 'Speaker 1', name: 'Ruth' })
  N.confirm(f.dir, { ...f.o(), label: 'Speaker 2', name: 'Lena' })
  const lenaBefore = JSON.stringify(f.samplesOf('Lena'))
  N.tick(f.dir, { ...f.o(), index: 3, on: true })
  let r = N.fixLine(f.dir, { ...f.o(), index: 3, to: { label: 'Speaker 2' } })
  assert.deepEqual([r.ok, r.line, r.tookBack], [true, 3, true])
  assert.ok(!f.samplesOf('Ruth').some((s) => s.start === 15), 'the tick is gone')
  assert.equal(f.samplesOf('Ruth').length, 1, 'and Ruth\'s automatic sample is back')
  assert.equal(JSON.stringify(f.samplesOf('Lena')), lenaBefore, 'Lena gets nothing from it')
  let v = N.view(f.dir, { voicesFile: f.voicesFile })
  assert.ok(v.clips['Speaker 2'].some((c) => c.i === 3), 'the moved line is a clip of its new speaker')
  assert.ok(!v.clips['Speaker 1'].some((c) => c.i === 3))
  // There it can be ticked for its new speaker (and it sounds like Ruth).
  r = N.tick(f.dir, { ...f.o(), index: 3, on: true })
  assert.deepEqual([r.ok, r.warn && r.warn.name], [true, 'Ruth'])
  assert.ok(f.samplesOf('Lena').some((s) => s.start === 15))

  // Me: a ticked line of Speaker 1 moved to Me takes the sample back; the line reads Me; never a sample of anyone.
  N.tick(f.dir, { ...f.o(), index: 1, on: true })
  r = N.fixLine(f.dir, { ...f.o(), index: 1, to: 'me' })
  assert.deepEqual([r.ok, r.tookBack], [true, true])
  v = N.view(f.dir, { voicesFile: f.voicesFile })
  assert.equal(v.lines[1].fix, 'me')
  assert.equal(v.lines[1].speaker, 'Me')
  assert.ok(!Object.values(v.clips).some((cs) => cs.some((c) => c.i === 1)))
  assert.equal(N.tick(f.dir, { ...f.o(), index: 1, on: true }).reason, 'invalid')
  assert.ok(!f.vjson().people.some((p) => p.name === 'Me'))
  assert.ok(!f.samplesOf('Ruth').some((s) => s.start === 3))
  // 'echo' stays a Me line's only.
  assert.equal(N.fixLine(f.dir, { ...f.o(), index: 4, to: 'echo' }).ok, false)
  // Undo of the move.
  assert.equal(N.fixLine(f.dir, { ...f.o(), index: 1, to: null }).ok, true)
  assert.equal(N.view(f.dir, { voicesFile: f.voicesFile }).lines[1].fix, null)
})

test('naming: rename and Forget take back the label\'s ticks; a tick on a line moved in by name stays', { timeout: 5000 }, () => {
  const f = setup()
  N.confirm(f.dir, { ...f.o(), label: 'Speaker 1', name: 'Ruth' })
  N.tick(f.dir, { ...f.o(), index: 1, on: true })
  N.tick(f.dir, { ...f.o(), index: 3, on: true })
  // Line 6 (Speaker 3) moved to Ruth by name and ticked there.
  N.fixLine(f.dir, { ...f.o(), index: 6, to: { name: 'Ruth' } })
  N.tick(f.dir, { ...f.o(), index: 6, on: true })
  assert.deepEqual(f.samplesOf('Ruth').map((s) => s.start).sort((a, b) => a - b), [3, 15, 35])
  // Renamed to Sam: Speaker 1's ticks were Ruth's under the old name and go; the by-name line stays Ruth's.
  const r = N.confirm(f.dir, { ...f.o(), label: 'Speaker 1', name: 'Sam' })
  assert.equal(r.ok, true)
  assert.deepEqual(f.samplesOf('Ruth').map((s) => s.start), [35])
  assert.deepEqual(f.samplesOf('Sam').map((s) => [s.label, s.start]), [['Speaker 1', undefined]])
  N.tick(f.dir, { ...f.o(), index: 9, on: true })
  // Forget: Speaker 1's samples (ticks and the automatic one) go.
  N.forget(f.dir, { ...f.o(), label: 'Speaker 1' })
  assert.deepEqual(f.samplesOf('Sam'), [])
  assert.deepEqual(f.samplesOf('Ruth').map((s) => s.start), [35])
})

test('naming: rejected until a new pass, in suggest and in the view; a reject drops the proposal', { timeout: 5000 }, () => {
  const f = setup()
  assert.deepEqual(pick(N.suggest(f.dir, [{ label: 'Speaker 3', name: 'Tomas', quote: 'Tomas, can you?', time: 30, line: 4 }])), { ok: true, count: 1 })
  let v = N.view(f.dir, { voicesFile: f.voicesFile })
  assert.deepEqual(v.suggested, [{ label: 'Speaker 3', name: 'Tomas', quote: 'Tomas, can you?', time: 30, line: null }], 'a proposal from the command has no checked clue')
  const r = N.reject(f.dir, { ...f.o(), label: 'Speaker 3', name: 'tomas' })
  assert.equal(r.ok, true)
  v = N.view(f.dir, { voicesFile: f.voicesFile })
  assert.deepEqual(v.suggested, [])
  assert.deepEqual(v.rejected, [{ label: 'Speaker 3', name: 'tomas' }])
  assert.deepEqual(pick(N.suggest(f.dir, [{ label: 'Speaker 3', name: 'Tomas', time: 30 }, { label: 'Speaker 2', name: 'Lena', time: 12 }])), { ok: true, count: 1 })
  assert.deepEqual(N.view(f.dir, { voicesFile: f.voicesFile }).suggested.map((s) => s.name), ['Lena'])
  // A reject twice is one entry; a bad label or name is refused.
  N.reject(f.dir, { ...f.o(), label: 'Speaker 3', name: 'Tomas' })
  assert.equal(N.view(f.dir, {}).rejected.length, 1)
  assert.equal(N.reject(f.dir, { ...f.o(), label: 'Speaker 9', name: 'Tomas' }).reason, 'invalid')
  assert.equal(N.reject(f.dir, { ...f.o(), label: 'Speaker 3', name: 'Speaker 2' }).reason, 'invalid')
  // A new final pass resets it.
  N.afterPass(f.dir, { voicesFile: f.voicesFile, home: f.home })
  assert.deepEqual(N.view(f.dir, {}).rejected, [])
})

test('naming: undo restores names.json and this meeting\'s samples only; any later change makes it stale', { timeout: 5000 }, () => {
  const f = setup()
  N.confirm(f.dir, { ...f.o(), label: 'Speaker 2', name: 'Lena' })
  // Another meeting's sample, there before the op.
  const v = f.vjson()
  v.people.push(otherSample('Sam', of.sam))
  fs.writeFileSync(f.voicesFile, JSON.stringify(v))
  const namesBefore = f.names()
  const snap = N.snapshot(f.dir, f.voicesFile)
  const r = N.confirm(f.dir, { ...f.o(), label: 'Speaker 1', name: 'Ruth' })
  const u = N.restore(f.dir, snap, { ...f.o(), rev: r.rev })
  assert.equal(u.ok, true)
  assert.equal(f.names(), namesBefore)
  assert.deepEqual(f.samplesOf('Ruth'), [], 'this meeting\'s sample of the undone op is gone')
  assert.equal(f.samplesOf('Lena').length, 1)
  assert.equal(f.samplesOf('Sam').length, 1, 'the other meeting\'s sample stays')
  assert.equal(N.view(f.dir, { voicesFile: f.voicesFile }).labels.find((l) => l.label === 'Speaker 1').name, null, 'the transcript is relabelled')
  // Stale: another change after the op.
  const snap2 = N.snapshot(f.dir, f.voicesFile)
  const r2 = N.confirm(f.dir, { ...f.o(), label: 'Speaker 3', name: 'Tomas' })
  N.reject(f.dir, { ...f.o(), label: 'Speaker 1', name: 'Sam' })
  const s = N.restore(f.dir, snap2, { ...f.o(), rev: r2.rev })
  assert.deepEqual([s.ok, s.stale, s.reason], [false, true, 'stale'])
  assert.equal(N.view(f.dir, { voicesFile: f.voicesFile }).labels.find((l) => l.label === 'Speaker 3').name, 'Tomas')
  // Stale too: another meeting (another window) writes the folder's voices.json after the op.
  const snap3 = N.snapshot(f.dir, f.voicesFile)
  const r3 = N.confirm(f.dir, { ...f.o(), label: 'Speaker 2', name: 'Lena' })
  const w = f.vjson()
  w.people.push(otherSample('Tomas', of.tomas))
  fs.writeFileSync(f.voicesFile + '.tmp', JSON.stringify(w))
  fs.renameSync(f.voicesFile + '.tmp', f.voicesFile)
  assert.equal(N.restore(f.dir, snap3, { ...f.o(), rev: r3.rev }).reason, 'stale')
})

test('naming: view: clips longest first, at most 8 plus every ticked one, with measured and ticked', { timeout: 5000 }, () => {
  const rows = [['Me', 0, 2, null, 'Hi']]
  let t = 2
  // Ten lines of Speaker 1, 5..14 s long, the shortest first.
  for (let k = 0; k < 10; k++) {
    rows.push(['Speaker 1', t, t + 5 + k, k === 9 ? null : of.ruth, 'line ' + k])
    t += 5 + k
  }
  const f = setup({ rows })
  N.confirm(f.dir, { ...f.o(), label: 'Speaker 1', name: 'Ruth' })
  N.tick(f.dir, { ...f.o(), index: 1, on: true }) // the shortest: not in the top 8
  const v = N.view(f.dir, { voicesFile: f.voicesFile })
  const cs = v.clips['Speaker 1']
  assert.deepEqual(cs.map((c) => c.i), [10, 9, 8, 7, 6, 5, 4, 3, 1])
  assert.deepEqual(cs[0], { i: 10, start: rows[10][1], end: rows[10][2], seconds: 14, measured: false, ticked: false })
  assert.deepEqual([cs[8].ticked, cs[1].ticked, cs[1].measured], [true, false, true])
  assert.equal(v.clips.Me, undefined, 'Me lines are never clips')
})

test('naming: view: the host\'s "?": a voice-named label\'s line left as the label, a line whose voice ranks someone else first', { timeout: 5000 }, () => {
  const rows = [
    ['Speaker 3', 0, 6, of.tomas, 'one'],
    ['Speaker 3', 40, 46, print({ sam: 0.5 }), 'two'],
    ['Speaker 1', 50, 56, of.ruth, 'three'],
    ['Speaker 1', 60, 66, print({ lena: 0.6, ruth: 0.3 }), 'four'],
    ['Me', 70, 72, null, 'five'],
  ]
  const f = setup({ rows, people: [otherSample('Tomas', of.tomas), otherSample('Sam', of.sam), otherSample('Lena', of.lena)] })
  N.confirm(f.dir, { ...f.o(), label: 'Speaker 1', name: 'Ruth' })
  const v = N.view(f.dir, { voicesFile: f.voicesFile })
  assert.equal(v.labels.find((l) => l.label === 'Speaker 3').source, 'voice')
  assert.deepEqual(v.lines.map((l) => l.doubt || null), [null, { why: 'left' }, null, { why: 'other', name: 'Lena', score: 0.6 }, null])
  // Voices off: never.
  const w = N.view(f.dir, {})
  assert.ok(w.lines.every((l) => !l.doubt))
})

test('naming: busy while another window holds the meeting\'s edit lock', { timeout: 5000 }, () => {
  const f = setup()
  const p = K.lockPath(f.home, 'edit', f.dir)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, JSON.stringify({ id: 'other', pid: 999999, at: Date.now() }))
  const before = f.names()
  const r = N.confirm(f.dir, { ...f.o(), label: 'Speaker 1', name: 'Ruth' })
  assert.deepEqual([r.ok, r.busy, r.reason], [false, true, 'busy'])
  assert.equal(f.names(), before)
  // The folder's voices lock too.
  fs.rmSync(p)
  const q = K.lockPath(f.home, 'voices', f.folder)
  fs.writeFileSync(q, JSON.stringify({ id: 'other', pid: 999999, at: Date.now() }))
  assert.equal(N.confirm(f.dir, { ...f.o(), label: 'Speaker 1', name: 'Ruth' }).reason, 'busy')
})

test('naming: undo is stale after another window\'s tick too (a tick changes only voices.json)', { timeout: 5000 }, () => {
  const f = setup()
  N.confirm(f.dir, { ...f.o(), label: 'Speaker 1', name: 'Ruth' })
  const snap = N.snapshot(f.dir, f.voicesFile)
  const a = N.tick(f.dir, { ...f.o(), index: 1, on: true })
  const b = N.tick(f.dir, { ...f.o(), index: 3, on: true })
  assert.notEqual(a.rev, b.rev, 'the second tick changed the meeting')
  const r = N.restore(f.dir, snap, { ...f.o(), rev: a.rev })
  assert.deepEqual([r.ok, r.stale, r.reason], [false, true, 'stale'])
  assert.deepEqual(f.samplesOf('Ruth').map((s) => s.start).sort((x, y) => x - y), [3, 15], 'nothing undone')
  // The latest op's own rev still undoes it.
  const snap2 = N.snapshot(f.dir, f.voicesFile)
  const c = N.tick(f.dir, { ...f.o(), index: 5, on: true })
  assert.equal(N.restore(f.dir, snap2, { ...f.o(), rev: c.rev }).ok, true)
  assert.deepEqual(f.samplesOf('Ruth').map((s) => s.start).sort((x, y) => x - y), [3, 15])
})

test('naming: unticking a clip that is not ticked answers the person\'s count', { timeout: 5000 }, () => {
  const f = setup()
  N.confirm(f.dir, { ...f.o(), label: 'Speaker 1', name: 'Ruth' })
  N.tick(f.dir, { ...f.o(), index: 1, on: true })
  assert.deepEqual(pick(N.tick(f.dir, { ...f.o(), index: 3, on: false })), { ok: true, count: 1 })
})

test('naming: undo is stale after another window forgets the person (their voiceprint never comes back)', { timeout: 5000 }, () => {
  const f = setup()
  N.confirm(f.dir, { ...f.o(), label: 'Speaker 1', name: 'Ruth' })
  assert.ok(f.samplesOf('Ruth').length)
  // Forget this name here: the op this window could undo.
  const snap = N.snapshot(f.dir, f.voicesFile)
  const r = N.forget(f.dir, { ...f.o(), label: 'Speaker 1' })
  assert.equal(r.ok, true)
  // Another window: Forget person, then Forget all.
  N.confirm(f.dir, { ...f.o(), label: 'Speaker 2', name: 'Lena' })
  const snap2 = N.snapshot(f.dir, f.voicesFile)
  const r2 = N.forget(f.dir, { ...f.o(), label: 'Speaker 2' })
  N.forgetPerson(f.voicesFile, 'Ruth', { home: f.home })
  const u = N.restore(f.dir, snap, { ...f.o(), rev: r.rev })
  assert.deepEqual([u.ok, u.reason], [false, 'stale'])
  assert.deepEqual(f.samplesOf('Ruth'), [])
  N.forgetAll(f.voicesFile, { home: f.home })
  const u2 = N.restore(f.dir, snap2, { ...f.o(), rev: r2.rev })
  assert.deepEqual([u2.ok, u2.reason], [false, 'stale'])
  assert.equal(fs.existsSync(f.voicesFile), false, 'Forget all stays forgotten')
})

test('naming: Forget all takes the voices lock (busy while another window writes voices.json)', { timeout: 5000 }, () => {
  const f = setup()
  N.confirm(f.dir, { ...f.o(), label: 'Speaker 1', name: 'Ruth' })
  const inner = K.withVoices(f.home, f.folder, () => N.forgetAll(f.voicesFile, { home: f.home }))
  assert.deepEqual([inner.ok, inner.busy, inner.reason], [false, true, 'busy'])
  assert.ok(fs.existsSync(f.voicesFile))
  assert.equal(N.forgetAll(f.voicesFile, { home: f.home }).ok, true)
  assert.equal(fs.existsSync(f.voicesFile), false)
  // Forget person answers busy the same way.
  N.confirm(f.dir, { ...f.o(), label: 'Speaker 2', name: 'Lena' })
  const p = K.withVoices(f.home, f.folder, () => N.forgetPerson(f.voicesFile, 'Lena', { home: f.home }))
  assert.deepEqual([p.ok, p.reason], [false, 'busy'])
})

test('naming: an op asked for its snapshot takes it under its locks, so Undo keeps a write that landed just before', { timeout: 5000 }, () => {
  const f = setup()
  // A snapshot taken before the call, then another window's Confirm lands before this window's op.
  const outside = N.snapshot(f.dir, f.voicesFile)
  N.confirm(f.dir, { ...f.o(), label: 'Speaker 2', name: 'Lena' })
  const r = N.confirm(f.dir, { ...f.o(), label: 'Speaker 1', name: 'Ruth', snap: true })
  assert.equal(r.ok, true)
  assert.ok(r.snap && typeof r.rev === 'string')
  const u = N.restore(f.dir, r.snap, { ...f.o(), rev: r.rev })
  assert.equal(u.ok, true)
  const labels = N.view(f.dir, { voicesFile: f.voicesFile }).labels
  assert.equal(labels.find((l) => l.label === 'Speaker 1').name, null, 'the op is undone')
  assert.equal(labels.find((l) => l.label === 'Speaker 2').name, 'Lena', 'the other window\'s write stays')
  assert.equal(f.samplesOf('Lena').length, 1)
  assert.deepEqual(f.samplesOf('Ruth'), [])
  // The outside snapshot would have wiped it: that is why the op takes its own.
  assert.equal(JSON.parse(outside.names || '{}').confirmed?.['Speaker 2'], undefined)
  // No snapshot unless asked, and none on a refusal.
  assert.equal(N.confirm(f.dir, { ...f.o(), label: 'Speaker 3', name: 'Tomas' }).snap, undefined)
  assert.equal(N.confirm(f.dir, { ...f.o({ pass: 'ffffffffffffffff' }), label: 'Speaker 3', name: 'Sam', snap: true }).snap, undefined)
})

test('naming: a tick replaces the automatic sample of its own label only, not the person\'s other labels', { timeout: 5000 }, () => {
  const f = setup()
  // The recorder split one person into two labels; the person names both Ruth.
  N.confirm(f.dir, { ...f.o(), label: 'Speaker 1', name: 'Ruth' })
  N.confirm(f.dir, { ...f.o(), label: 'Speaker 3', name: 'Ruth' })
  const means = () => f.samplesOf('Ruth').filter((s) => s.start === undefined).map((s) => s.label).sort()
  assert.deepEqual(means(), ['Speaker 1', 'Speaker 3'])
  assert.equal(N.tick(f.dir, { ...f.o(), index: 1, on: true }).ok, true)
  assert.deepEqual(means(), ['Speaker 3'], 'Speaker 3\'s mean stays')
  // Confirming Speaker 3 again keeps its mean: the ticks are Speaker 1's.
  N.confirm(f.dir, { ...f.o(), label: 'Speaker 3', name: 'Ruth' })
  assert.deepEqual(means(), ['Speaker 3'])
  assert.equal(N.tick(f.dir, { ...f.o(), index: 1, on: false }).ok, true)
  assert.deepEqual(means(), ['Speaker 1', 'Speaker 3'])
})

test('naming: a clip of exactly 5 s is long enough however its times add up', { timeout: 5000 }, () => {
  const rows = [['Me', 0, 3.2, null, 'Hi'], ['Speaker 1', 3.2, 8.2, of.ruth, 'Five seconds, in floating point just under']]
  assert.ok(rows[1][2] - rows[1][1] < 5, 'the float difference is just under 5')
  const f = setup({ rows })
  N.confirm(f.dir, { ...f.o(), label: 'Speaker 1', name: 'Ruth' })
  assert.deepEqual(pick(N.tick(f.dir, { ...f.o(), index: 1, on: true })), { ok: true, count: 1 })
})

test('naming: over the 30-sample cap, Confirm and tick say a sample was not kept', { timeout: 5000 }, () => {
  // Ruth already has 30 samples from meetings newer than this one: a sample from here would be the first dropped.
  const newer = Array.from({ length: 30 }, (_, k) => ({ meeting: '2026-12-1' + (k % 10) + '_09000' + (k % 10), label: 'Speaker 1', seconds: 10, at: k, voiceprint: of.ruth }))
  const f = setup({ people: [{ name: 'Ruth', samples: newer }] })
  const before = fs.readFileSync(f.voicesFile, 'utf8')
  const c = N.confirm(f.dir, { ...f.o(), label: 'Speaker 1', name: 'Ruth' })
  assert.deepEqual([c.ok, c.sample, c.full], [true, false, true])
  assert.equal(f.samplesOf('Ruth').filter((s) => s.meeting === M).length, 0)
  const t = N.tick(f.dir, { ...f.o(), index: 1, on: true })
  assert.deepEqual([t.ok, t.reason], [false, 'limit'])
  assert.match(t.message, /30/)
  assert.equal(f.samplesOf('Ruth').length, 30)
  assert.ok(before.length > 0)
})

test('naming: Forget all waits out a voices lock for a moment instead of answering busy at once', { timeout: 8000 }, () => {
  const f = setup()
  N.confirm(f.dir, { ...f.o(), label: 'Speaker 1', name: 'Ruth' })
  // Another host's voices lock that goes stale in about 300 ms.
  const p = K.lockPath(f.home, 'voices', f.folder)
  fs.mkdirSync(p, { recursive: true })
  fs.writeFileSync(path.join(p, '0'), JSON.stringify({ id: 'other', pid: 999999, at: 0 }))
  const t = new Date(Date.now() - K.EDIT_STALE_MS + 300)
  fs.utimesSync(path.join(p, '0'), t, t)
  const r = N.forgetAll(f.voicesFile, { home: f.home })
  assert.equal(r.ok, true)
  assert.equal(fs.existsSync(f.voicesFile), false)
})

test('naming: a hand edit of the words keeps the names; a new pass whose reset could not run drops them', { timeout: 5000 }, () => {
  const f = setup()
  N.confirm(f.dir, { ...f.o(), label: 'Speaker 1', name: 'Ruth' })
  N.suggest(f.dir, [{ label: 'Speaker 3', name: 'Tomas', time: 35 }])
  assert.equal(JSON.parse(f.names()).pass, f.pass, 'names.json carries its pass')
  const tx = path.join(f.dir, 'transcript.json')
  const base = fs.readFileSync(tx, 'utf8')
  const s1 = (v) => v.labels.find((l) => l.label === 'Speaker 1')
  // A misheard word fixed by hand in transcript.json: the same pass, so every name stays and the next write keeps it.
  const t = JSON.parse(base)
  t[1].text = 'Ruth here, the quote is late, fixed by hand'
  fs.writeFileSync(tx, JSON.stringify(t))
  let v = N.view(f.dir, { voicesFile: f.voicesFile })
  assert.equal(v.pass, f.pass)
  assert.deepEqual([s1(v).name, s1(v).source], ['Ruth', 'confirmed'])
  assert.equal(v.suggested.length, 1)
  assert.equal(N.confirm(f.dir, { ...f.o(), label: 'Speaker 3', name: 'Tomas' }).ok, true)
  v = N.view(f.dir, { voicesFile: f.voicesFile })
  assert.deepEqual(v.labels.filter((l) => l.source === 'confirmed').map((l) => [l.label, l.name]), [['Speaker 1', 'Ruth'], ['Speaker 3', 'Tomas']])
  // Transcribe again, and the reset after it (afterPass) never ran: new times, another pass. 'Speaker 1' may be
  // another person now, so none of the old pass's names land on it.
  const again = JSON.parse(fs.readFileSync(tx, 'utf8')).map((x) => ({ ...x, start: x.start + 0.25, end: x.end + 0.25 }))
  fs.writeFileSync(tx, JSON.stringify(again))
  v = N.view(f.dir, { voicesFile: f.voicesFile })
  assert.notEqual(v.pass, f.pass)
  assert.ok(v.labels.every((l) => l.source !== 'confirmed'), 'the old pass\'s names are not on the new labels')
  assert.deepEqual(v.suggested, [])
  // An unmarked names.json (from before the mark) is still read.
  const g = setup()
  fs.writeFileSync(path.join(g.dir, 'names.json'), JSON.stringify({ suggested: [], confirmed: { 'Speaker 1': 'Ruth' } }))
  N.relabel(g.dir, { voicesFile: g.voicesFile })
  assert.equal(N.view(g.dir, { voicesFile: g.voicesFile }).labels.find((l) => l.label === 'Speaker 1').name, 'Ruth')
})

test('naming: a tick taken back gives back the automatic sample of its own label only, while another label keeps its tick', { timeout: 5000 }, () => {
  const f = setup()
  // One person split into two labels, both named Ruth, a clip ticked under each.
  N.confirm(f.dir, { ...f.o(), label: 'Speaker 1', name: 'Ruth' })
  N.confirm(f.dir, { ...f.o(), label: 'Speaker 3', name: 'Ruth' })
  const means = () => f.samplesOf('Ruth').filter((s) => s.start === undefined).map((s) => s.label).sort()
  assert.equal(N.tick(f.dir, { ...f.o(), index: 1, on: true }).ok, true)
  assert.equal(N.tick(f.dir, { ...f.o(), index: 6, on: true }).ok, true)
  assert.deepEqual(means(), [])
  // Speaker 1's tick taken back: Speaker 1 has no tick now and gets its mean back, though Ruth still has a tick
  // (under Speaker 3, whose mean stays out).
  assert.equal(N.tick(f.dir, { ...f.o(), index: 1, on: false }).ok, true)
  assert.deepEqual(means(), ['Speaker 1'])
})

test('naming: an op asked for its snapshot also gives the rev from before it, read under its locks', { timeout: 5000 }, () => {
  const f = setup()
  N.confirm(f.dir, { ...f.o(), label: 'Speaker 2', name: 'Lena' })
  const o = { voicesFile: f.voicesFile }
  const before = N.rev(f.dir, o)
  const r = N.confirm(f.dir, { ...f.o(), label: 'Speaker 1', name: 'Ruth', snap: true })
  assert.equal(r.ok, true)
  assert.equal(r.revBefore, before)
  assert.notEqual(r.rev, before)
  assert.equal(r.rev, N.rev(f.dir, o))
  // Only with the snapshot, and never on a refusal.
  assert.equal(N.confirm(f.dir, { ...f.o(), label: 'Speaker 3', name: 'Tomas' }).revBefore, undefined)
  assert.equal(N.confirm(f.dir, { ...f.o({ pass: 'ffffffffffffffff' }), label: 'Speaker 3', name: 'Sam', snap: true }).revBefore, undefined)
})
