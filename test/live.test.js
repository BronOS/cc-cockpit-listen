'use strict'
// Tailing live.jsonl (partial lines, a UTF-8 character cut between reads, junk, a replaced file, an over-long line)
// and the level warnings.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { parseLine, LiveTail, LevelWatch, BACKLOG } = require('../lib/live')
const { tmp, cleanup } = require('./helpers/fake')

test.afterEach(cleanup)

const line = (o) => JSON.stringify(o) + '\n'

test('a partial last line waits for its end; complete lines come once each', () => {
  const f = path.join(tmp(), 'live.jsonl')
  const t = new LiveTail(f)
  assert.deepEqual(t.poll(), { reset: false, lines: [] }, 'no file yet')
  const a = line({ start: 1, end: 2.5, speaker: 'Me', text: 'hello' })
  const b = line({ start: 3, end: 4, speaker: 'Speaker 1', text: 'hi there' })
  fs.writeFileSync(f, a + b.slice(0, 20))
  assert.deepEqual(t.poll().lines, [{ start: 1, end: 2.5, speaker: 'Me', text: 'hello' }])
  assert.deepEqual(t.poll().lines, [])
  fs.appendFileSync(f, b.slice(20))
  assert.deepEqual(t.poll().lines, [{ start: 3, end: 4, speaker: 'Speaker 1', text: 'hi there' }])
  assert.equal(t.backlog().length, 2)
})

test('a multi-byte character cut between two reads is joined, not garbled', () => {
  const f = path.join(tmp(), 'live.jsonl')
  const t = new LiveTail(f)
  const bytes = Buffer.from(line({ start: 0, speaker: 'Others', text: 'Привет, мир' }))
  const cut = bytes.indexOf(Buffer.from('и')) + 1 // inside the two bytes of и
  fs.writeFileSync(f, bytes.subarray(0, cut))
  assert.deepEqual(t.poll().lines, [])
  fs.appendFileSync(f, bytes.subarray(cut))
  assert.equal(t.poll().lines[0].text, 'Привет, мир')
})

test('junk lines are skipped and fields are checked and cut', () => {
  const f = path.join(tmp(), 'live.jsonl')
  const t = new LiveTail(f)
  fs.writeFileSync(
    f,
    'not json\n' +
      line([1, 2]) +
      line({ start: -1, text: 'negative' }) +
      line({ start: 1, text: '' }) +
      line({ start: 2, speaker: 5, text: 'no speaker\u001b[2J' }) +
      line({ start: 3, speaker: 'S'.repeat(200), text: 'x'.repeat(5000) })
  )
  const got = t.poll().lines
  assert.equal(got.length, 2)
  assert.deepEqual(got[0], { start: 2, end: 2, speaker: 'Others', text: 'no speaker[2J' })
  assert.ok(got[1].speaker.length <= 40 && got[1].text.length <= 2000)
})

test('a shorter file (replaced) starts over and says reset', () => {
  const f = path.join(tmp(), 'live.jsonl')
  const t = new LiveTail(f)
  fs.writeFileSync(f, line({ start: 1, text: 'one' }) + line({ start: 2, text: 'two' }))
  assert.equal(t.poll().lines.length, 2)
  fs.writeFileSync(f, line({ start: 0, text: 'new' }))
  const r = t.poll()
  assert.equal(r.reset, true)
  assert.deepEqual(r.lines.map((l) => l.text), ['new'])
  assert.equal(t.backlog().length, 1)
})

test('an over-long line is dropped up to its newline; the next one is read', () => {
  const f = path.join(tmp(), 'live.jsonl')
  const t = new LiveTail(f)
  fs.writeFileSync(f, '{"start":1,"text":"' + 'x'.repeat(20000))
  assert.deepEqual(t.poll().lines, [])
  fs.appendFileSync(f, 'y"}\n' + line({ start: 2, text: 'after' }))
  assert.deepEqual(t.poll().lines.map((l) => l.text), ['after'])
})

test('the backlog keeps the last lines only', () => {
  const f = path.join(tmp(), 'live.jsonl')
  const t = new LiveTail(f)
  let s = ''
  for (let i = 0; i < BACKLOG + 50; i++) s += line({ start: i, text: 'l' + i })
  fs.writeFileSync(f, s)
  while (t.poll().lines.length) {}
  const b = t.backlog()
  assert.equal(b.length, BACKLOG)
  assert.equal(b[b.length - 1].text, 'l' + (BACKLOG + 49))
})

test('parseLine takes a start and text, end defaults to start', () => {
  assert.deepEqual(parseLine('{"start":1.5,"text":"ok"}'), { start: 1.5, end: 1.5, speaker: 'Others', text: 'ok' })
  assert.equal(parseLine('{"text":"no start"}'), null)
})

test('level warnings: system audio below -60 dBFS after 15 s, a silent microphone; not before 15 s', () => {
  const w = new LevelWatch()
  const st = (seconds, them, me) => ({ state: 'recording', seconds, levels: { them, me } })
  w.update(st(4, -80, -180))
  assert.deepEqual(w.warnings(st(4, -80, -180)), { them: false, me: false }, 'too early')
  w.update(st(16, -75, -170))
  assert.deepEqual(w.warnings(st(16, -75, -170)), { them: true, me: true })
  w.update(st(18, -30, -45))
  assert.deepEqual(w.warnings(st(18, -70, -120)), { them: false, me: false }, 'once heard, no warning')
  const n = new LevelWatch()
  assert.deepEqual(n.warnings(st(20, null, null)), { them: true, me: true }, 'no level at all after 15 s')
  assert.deepEqual(n.warnings({ state: 'stopping', seconds: 30, levels: {} }), { them: false, me: false })
})
