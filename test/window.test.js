'use strict'
// The meeting window's host side (lib/window.js) against fakes of the data functions shaped as the interface gives
// them, and the app's overlay handle as `ccc guide api` describes it: owner only, the page names nothing, answers to
// the asking copy, the rate cap, naming refused while busy, Undo going stale, one window per meeting and the cap of
// three, opening at a line without playing, Trash clearing the notes, Ask and Discuss.

const nodeTest = require('node:test')
/** Each test fails in seconds, never hangs (a fake that loops, a promise never settled). */
const test = (name, fn) => nodeTest(name, { timeout: 5000 }, fn)
const assert = require('node:assert/strict')
const path = require('node:path')
const { createWindows, MAX_WINDOWS } = require('../lib/window')
const { fakeOverlays, fakeNotes, settle } = require('./helpers/fake')

const PASS = 'a1b2c3d4e5f60718'
const OWNER = { view: 'desktop', access: 'owner', copy: 'c1' }
const OWNER2 = { view: 'web:1', access: 'owner', copy: 'c2' }
const WRITE = { view: 'web:2', access: 'write', copy: 'g1', person: 'Tomas' }
const READ = { view: 'web:3', access: 'read', copy: 'g2' }
const A = '2026-12-04_091636'
const B = '2026-12-05_100000'

/** A meeting the fake data functions hold in memory: Sam, a Speaker 2 and a Me, every op counted. */
function fakeData(o = {}) {
  const calls = []
  let rev = 1
  let st = {
    pass: PASS,
    labels: [
      { label: 'Speaker 1', name: 'Sam', source: 'confirmed' },
      { label: 'Speaker 2', name: null, source: null },
    ],
    lines: [
      { i: 0, start: 0, end: 6, speaker: 'Sam', label: 'Speaker 1', text: 'Morning all.', fix: null },
      { i: 1, start: 6, end: 12, speaker: 'Speaker 2', label: 'Speaker 2', text: 'Nothing from me.', fix: null },
      { i: 2, start: 12, end: 13, speaker: 'Me', label: 'Me', text: 'Okay.', fix: null, echo: { as: 'Sam', match: 0.7 } },
    ],
    clips: { 'Speaker 2': [{ i: 1, start: 6, end: 12, seconds: 6, measured: true, ticked: false }] },
    suggested: [],
    rejected: [],
    known: ['Sam'],
  }
  if (o.manyLines) st.lines = Array.from({ length: 2000 }, (_, i) => ({ i, start: i * 5, end: i * 5 + 4, speaker: 'Sam', label: 'Speaker 1', text: `Line ${i}: ${'the budget for the next quarter '.repeat(2)}`, fix: null }))
  const ok = (extra = {}) => ({ ok: true, rev: String(++rev), ...extra })
  const guard = (name, dir, op) => {
    calls.push([name, dir, op])
    if (op.pass !== st.pass) return { ok: false, stale: true, message: 'The transcript changed.' }
    return null
  }
  const N = {
    view: (dir, opts) => (o.noView ? null : structuredClone({ ...st, recognise: !!(opts && opts.voicesFile), measured: true, modelChanged: false, audio: true })),
    confirm: (dir, op) => {
      const no = guard('confirm', dir, op)
      if (no) return no
      if (o.throwConfirm) throw new Error('EIO: the names file could not be read')
      const l = st.labels.find((x) => x.label === op.label)
      if (o.full) return (l.name = op.name), ok({ sample: false, full: true, modelChanged: false })
      // Recognise voices on: the same name again writes the sample again (a new voices.json, a new rev); revBefore is
      // the rev under the op's locks before it ran (another window's write in between makes it differ).
      if (o.rewrite) {
        const revBefore = o.otherWrite ? 'another window' : String(rev)
        l.name = op.name
        l.source = 'confirmed'
        return ok({ sample: true, modelChanged: false, revBefore })
      }
      // The same name again changes nothing: the files' rev stays.
      if (l.name === op.name) return { ok: true, rev: String(rev), sample: false, modelChanged: false }
      l.name = op.name
      l.source = 'confirmed'
      return ok({ sample: false, modelChanged: false })
    },
    forget: (dir, op) => guard('forget', dir, op) || ((st.labels.find((l) => l.label === op.label).name = null), ok()),
    fixLine: (dir, op) => guard('fixLine', dir, op) || ((st.lines[op.index].fix = op.to === null ? null : 'moved'), ok({ line: op.index, tookBack: false })),
    tick: (dir, op) =>
      guard('tick', dir, op) ||
      (o.tickRefused ? { ok: false, reason: 'limit', message: 'Three clips per person at most: untick one first.' } : ((st.clips['Speaker 2'][0].ticked = op.on), ok({ count: op.on ? 1 : 0, warn: o.warn }))),
    reject: (dir, op) => guard('reject', dir, op) || (st.rejected.push({ label: op.label, name: op.name }), ok()),
    restore: (dir, snap, op) => {
      calls.push(['restore', dir, op])
      if (o.restoreBusy && !o.restoreBusyDone) {
        o.restoreBusyDone = true
        return { ok: false, busy: true, reason: 'busy', message: 'Another window is changing this meeting right now: try again.' }
      }
      if (op.rev !== String(rev)) return { ok: false, stale: true, message: 'Changed since.' }
      st = snap.st
      rev++
      return { ok: true }
    },
    bump: () => rev++, // another window's change: the names file's rev moves
    set pass(p) {
      st.pass = p
    },
  }
  // The snapshot an Undo restores is the op's own, taken under the op's lock (o.snap): there is no separate call.
  const snapshotNow = () => ({ st: structuredClone(st), rev: String(rev) })
  for (const k of ['confirm', 'forget', 'fixLine', 'reject', 'tick']) {
    const fn = N[k]
    N[k] = (dir, op) => {
      const snap = op && op.snap === true ? snapshotNow() : undefined
      const r = fn(dir, op)
      return r && r.ok && snap ? { ...r, snap } : r
    }
  }

  // The recording as the files are now: `parts` grows while a meeting is still recorded.
  const audio = { ok: true, rate: 16000, seconds: 120, parts: 12, gain: 1.5 }
  const Aud = {
    info: () => (o.noAudio ? { ok: false, message: 'no audio' } : { ...audio }),
    part: (dir, index) => (calls.push(['part', dir, index]), index >= audio.parts ? { ok: false, error: 'range', message: 'That part of the recording is not there.' } : { ok: true, index, rate: 16000, data: 'AAAA', last: index === audio.parts - 1 }),
    clip: (dir, s, e) => (calls.push(['clip', dir, s, e]), { ok: true, rate: 16000, parts: ['AAAA', 'BBBB'] }),
  }
  const AN = { read: () => o.analysis || null }
  const M = { readDraft: () => (o.draft ? { lines: [{ i: 0, start: 0, end: 4, speaker: 'Me', text: 'Hello.' }] } : null) }
  return { calls, mods: () => ({ N, A: Aud, AN, M }), N, audio, o }
}

function setup(o = {}) {
  const data = fakeData(o)
  const overlay = fakeOverlays()
  const notes = fakeNotes()
  const logs = []
  const ctx = {
    overlay,
    notes,
    appStorage: { get: async () => undefined, set: async () => {} },
    log: { warn() {}, info() {} },
  }
  // What the host's settings and state say now (a test changes them, then tells the windows).
  const live = { voicesFile: '/m/voices.json', busy: o.busy || null, settings: { model: 'sonnet', effort: 'medium', instructions: '' } }
  const said = []
  const discussed = []
  const changed = []
  const facts = {
    home: '/tmp/listen-home',
    serverMode: false,
    dirOf: (name) => (/^\d{4}-\d\d-\d\d_\d{6}$/.test(name) ? path.join('/m', name) : null),
    voicesFile: () => live.voicesFile,
    busy: () => live.busy,
    passState: () => o.passState || null,
    passSettings: () => ({ ...live.settings }),
    prepare: () => ({ ok: true }),
    cancel: () => ({ ok: true }),
    transcribe: async () => ({ ok: true }),
    trash: async () => ({ ok: true }),
    reveal: async () => ({ ok: true }),
    notesSent: () => null,
    discussed: (name, count) => discussed.push([name, count]),
    changed: (dir) => changed.push(dir),
    notice: (view, text, error) => said.push({ view, text, error }),
    ...(o.facts || {}),
  }
  let t = 1000
  const win = createWindows({ ctx, mods: data.mods, facts, now: () => t, log: (l) => logs.push(l) })
  return { win, data, overlay, notes, logs, said, discussed, changed, facts, live, tick: (ms) => (t += ms) }
}

/** Opens A with owner copies connected (greeted after the kit's async read); returns the overlay record. */
async function opened(s, name = A, froms = [OWNER], how = {}) {
  const r = s.win.open(name, { view: 'desktop', ...how })
  assert.equal(r.ok, true, JSON.stringify(r))
  const ov = s.overlay.started[s.overlay.started.length - 1]
  for (const f of froms) ov.connect(f)
  await settle()
  return ov
}
const doneOf = (ov, copy) => ov.to(copy).filter((m) => m.type === 'listen.done')
const lastDone = (ov, copy) => doneOf(ov, copy).pop()
const stateOf = (ov, copy) => ov.to(copy).filter((m) => m.type === 'cc-kit.state').pop().state

test('window: the overlay spec (full size, notes key, perView page, date title and about, Prepare)', async () => {
  const s = setup()
  const ov = await opened(s)
  assert.equal(ov.spec.kind, 'html')
  assert.equal(ov.spec.file, 'overlay/meeting.html')
  assert.equal(ov.spec.size, 'full')
  assert.deepEqual(ov.spec.notes, { key: 'listen:' + A })
  assert.match(ov.spec.title, /^Meeting · \w{3} 4 Dec 09:16$/)
  assert.match(ov.spec.about, /4 Dec 09:16/)
  assert.deepEqual(ov.spec.buttons.map((b) => [b.id, b.slot]), [['prepare', 'start']])
  const st = stateOf(ov, 'c1')
  assert.equal(st.v, 1)
  assert.deepEqual(st.meeting.kind, 'transcript')
  assert.equal(st.meeting.seconds, 120)
  assert.equal(st.view.pass, PASS)
  assert.deepEqual(st.prep, { state: 'none', model: 'sonnet', effort: 'medium', chars: '[#0 00:00] Sam: Morning all.\n[#1 00:06] Speaker 2: Nothing from me.\n'.length })
  assert.equal(st.analysis, null)
  assert.equal(st.goto, undefined)
})

test('window: non-owner messages do nothing', async () => {
  const s = setup()
  const ov = await opened(s, A, [OWNER, WRITE, READ])
  const before = ov.posts.length
  for (const from of [WRITE, READ, undefined, null, { view: 'desktop', copy: 'c1' }, { view: 'desktop', access: 'owner' }]) {
    ov.send({ type: 'listen.name', req: 1, pass: PASS, label: 'Speaker 2', name: 'Lena', scope: 'label' }, from)
    ov.send({ type: 'listen.play', req: 2, epoch: 0, index: 0 }, from)
    ov.send({ type: 'listen.trash', req: 3 }, from)
  }
  await settle()
  assert.equal(ov.posts.length, before, 'no answer to anyone')
  assert.deepEqual(s.data.calls, [], 'nothing ran')
  assert.equal(ov.closed, false)
})

test('window: guest copy hidden', async () => {
  const s = setup()
  const ov = await opened(s, A, [OWNER, WRITE, READ])
  assert.deepEqual(ov.hidden, ['g1', 'g2'])
  assert.deepEqual(ov.to('g1'), [], 'never greeted, never sent the meeting')
  assert.deepEqual(ov.to('g2'), [])
  assert.equal(s.logs.filter((l) => l === 'guest copy hidden').length, 2)
  assert.ok(ov.to('c1').some((m) => m.type === 'cc-kit.init'))
  // Ask and Discuss refuse a guest too.
  assert.equal(await ov.ask(WRITE), null)
  await assert.rejects(ov.discuss(WRITE))
})

test('window: an owner message that fails a check is answered, never silent', async () => {
  const s = setup()
  const ov = await opened(s)
  const cases = [
    [{ type: 'listen.bogus', req: 1 }, 'unknown', undefined],
    [{ type: 'listen.name', pass: PASS, label: 'Speaker 2', name: 'Lena', scope: 'label' }, 'name', undefined], // no req
    [{ type: 'listen.name', req: 2, label: 'Speaker 2', name: 'Lena', scope: 'label' }, 'name', 2], // no pass
    [{ type: 'listen.name', req: 3, pass: 'zz', label: 'Speaker 2', name: 'Lena', scope: 'label' }, 'name', 3],
    [{ type: 'listen.name', req: 4, pass: PASS, label: '../x', name: 'Lena', scope: 'label' }, 'name', 4],
    [{ type: 'listen.name', req: 5, pass: PASS, label: 'Speaker 2', name: 'Me', scope: 'label' }, 'name', 5],
    [{ type: 'listen.fix', req: 6, pass: PASS, index: 99, text: 'x', to: null }, 'fix', 6],
    [{ type: 'listen.fix', req: 7, pass: PASS, index: 1, text: 'Nothing from me.', to: { label: 'Speaker 2', path: '/etc' } }, 'fix', 7],
    [{ type: 'listen.tick', req: 8, pass: PASS, index: 1, on: 'yes' }, 'tick', 8],
    [{ type: 'listen.play', req: 9, epoch: -1, index: 0 }, 'play', 9],
    [{ type: 'listen.undo', req: 10 }, 'undo', 10],
    [{ type: 'listen.fix', req: 11, pass: PASS, index: 1, text: 'x'.repeat(4001), to: null }, 'fix', 11],
  ]
  for (const [m, kind, req] of cases) {
    ov.send(m, OWNER)
    const d = lastDone(ov, 'c1')
    assert.deepEqual([d.kind, d.ok, d.reason, d.req], [kind, false, kind === 'undo' ? 'invalid' : 'invalid', req], JSON.stringify(m))
    assert.equal(typeof d.text, 'string')
  }
  assert.deepEqual(s.data.calls.filter((c) => c[0] !== 'restore'), [], 'no naming ran')
  assert.ok(s.logs.includes('refused name invalid'))
})

test('window: page names nothing', async () => {
  const s = setup()
  const ov = await opened(s)
  ov.send({ type: 'listen.name', req: 1, pass: PASS, label: 'Speaker 2', name: 'Lena', scope: 'label', meeting: B, dir: '/etc', home: '/x', voicesFile: '/x' }, OWNER)
  const [name, dir, op] = s.data.calls[0]
  assert.equal(name, 'confirm')
  assert.equal(dir, path.join('/m', A), 'the window\'s own meeting')
  assert.equal(op.meeting, A)
  assert.equal(op.home, '/tmp/listen-home')
  assert.equal(op.voicesFile, '/m/voices.json')
  assert.equal(op.pass, PASS)
  // A clip plays the line's own times, never times from the page.
  ov.send({ type: 'listen.clip', req: 2, pass: PASS, index: 1, epoch: 3, start: 0, end: 999 }, OWNER)
  assert.deepEqual(s.data.calls.find((c) => c[0] === 'clip'), ['clip', path.join('/m', A), 6, 12])
  // The page asks by line index or part index only: a time or a path in it is never read.
  ov.send({ type: 'listen.play', req: 3, epoch: 0, index: 2, seconds: 40, dir: '/etc' }, OWNER)
  assert.deepEqual(s.data.calls.find((c) => c[0] === 'part'), ['part', path.join('/m', A), 2])
})

test('window: parts to the asker; rate', async () => {
  const s = setup()
  const ov = await opened(s, A, [OWNER, OWNER2])
  ov.send({ type: 'listen.play', req: 1, epoch: 0, index: 0 }, OWNER)
  const part = ov.to('c1').find((m) => m.type === 'listen.part')
  assert.deepEqual([part.req, part.epoch, part.index, part.rate, part.data, part.last], [1, 0, 0, 16000, 'AAAA', false])
  assert.equal(ov.to('c2').filter((m) => m.type === 'listen.part').length, 0, 'playback is per view')
  assert.ok(s.logs.includes('part desktop 0 0'))
  ov.send({ type: 'listen.play', req: 2, epoch: 0, index: 12 }, OWNER)
  assert.equal(ov.to('c1').filter((m) => m.type === 'listen.part').pop().error, 'range')
  // 30 parts per 10 s per copy (a fixed count: a loop over the module's own constant would hide a raised cap).
  for (let i = 2; i < 30; i++) ov.send({ type: 'listen.play', req: 2 + i, epoch: 1, index: i % 12 }, OWNER)
  ov.send({ type: 'listen.play', req: 99, epoch: 1, index: 3 }, OWNER)
  const refused = ov.to('c1').filter((m) => m.type === 'listen.part').pop()
  assert.deepEqual([refused.req, refused.error], [99, 'rate'])
  // The other copy's budget is its own; the first copy's comes back after 10 s.
  ov.send({ type: 'listen.play', req: 1, epoch: 0, index: 0 }, OWNER2)
  assert.equal(ov.to('c2').filter((m) => m.type === 'listen.part').pop().error, undefined)
  s.tick(10001)
  ov.send({ type: 'listen.play', req: 100, epoch: 1, index: 4 }, OWNER)
  assert.equal(ov.to('c1').filter((m) => m.type === 'listen.part').pop().error, undefined)
  // A part asked under an older epoch (a seek's leftover) is dropped.
  const n = ov.posts.length
  ov.send({ type: 'listen.play', req: 101, epoch: 0, index: 5 }, OWNER)
  assert.equal(ov.posts.length, n)
  assert.ok(s.logs.includes('part dropped (epoch)'))
})

test('window: no audio answers every part with gone', async () => {
  const s = setup({ noAudio: true })
  const ov = await opened(s)
  assert.equal(stateOf(ov, 'c1').audio, null)
  ov.send({ type: 'listen.play', req: 1, epoch: 0, index: 0 }, OWNER)
  assert.equal(ov.to('c1').find((m) => m.type === 'listen.part').error, 'gone')
})

test('window: busy refuses naming', async () => {
  const s = setup({ busy: 'It is being transcribed: wait for it to end.' })
  const ov = await opened(s)
  assert.equal(stateOf(ov, 'c1').busy, true)
  const ops = [
    { type: 'listen.name', pass: PASS, label: 'Speaker 2', name: 'Lena', scope: 'label' },
    { type: 'listen.forget', pass: PASS, label: 'Speaker 1' },
    { type: 'listen.fix', pass: PASS, index: 1, text: 'Nothing from me.', to: 'me' },
    { type: 'listen.tick', pass: PASS, index: 1, on: true },
    { type: 'listen.reject', pass: PASS, label: 'Speaker 2', name: 'Lena' },
  ]
  ops.forEach((m, i) => ov.send({ ...m, req: i }, OWNER))
  const answers = doneOf(ov, 'c1')
  assert.equal(answers.length, ops.length)
  for (const d of answers) assert.deepEqual([d.ok, d.reason, d.text], [false, 'busy', 'It is being transcribed: wait for it to end.'])
  assert.deepEqual(s.data.calls, [])
})

test('window: a naming op is answered with the host\'s text and Undo, and every copy gets a delta without text', async () => {
  const s = setup()
  const ov = await opened(s, A, [OWNER, OWNER2])
  ov.send({ type: 'listen.name', req: 7, pass: PASS, label: 'Speaker 2', name: 'Lena', scope: 'label' }, OWNER)
  const d = lastDone(ov, 'c1')
  assert.deepEqual([d.req, d.kind, d.ok, d.text], [7, 'name', true, 'Speaker 2 is Lena.'])
  assert.match(d.undo.op, /^u\d+$/)
  assert.equal(doneOf(ov, 'c2').length, 0, 'the answer goes to the asker only')
  for (const c of ['c1', 'c2']) {
    const delta = ov.to(c).filter((m) => m.type === 'listen.delta').pop()
    assert.equal(delta.pass, PASS)
    assert.equal(delta.labels.find((l) => l.label === 'Speaker 2').name, 'Lena')
    assert.ok(!JSON.stringify(delta).includes('Nothing from me'), 'no transcript text in a delta')
  }
  // A line moved to Me: the host's own words; the changed line rides the delta whole, minus its text.
  ov.send({ type: 'listen.fix', req: 8, pass: PASS, index: 1, text: 'Nothing from me.', to: 'me' }, OWNER)
  assert.equal(lastDone(ov, 'c1').text, 'Moved to Me.')
  const delta = ov.to('c2').filter((m) => m.type === 'listen.delta').pop()
  assert.deepEqual(delta.lines, [{ i: 1, start: 6, end: 12, speaker: 'Speaker 2', label: 'Speaker 2', fix: 'moved' }])
  // A late copy draws from the state alone and misses nothing.
  ov.connect({ view: 'web:4', access: 'owner', copy: 'c3' })
  await settle()
  assert.equal(stateOf(ov, 'c3').view.labels.find((l) => l.label === 'Speaker 2').name, 'Lena')
  assert.deepEqual(s.changed, [path.join('/m', A), path.join('/m', A)])
})

test('window: a tick warns "sounds like" and has no Undo', async () => {
  const s = setup({ warn: { name: 'Ruth', score: 0.62 } })
  const ov = await opened(s)
  ov.send({ type: 'listen.tick', req: 1, pass: PASS, index: 1, on: true }, OWNER)
  const d = lastDone(ov, 'c1')
  assert.deepEqual([d.ok, d.warn, d.undo], [true, { name: 'Ruth', score: 0.62 }, undefined])
})

test('window: a refusal from the naming files keeps its own reason and words', async () => {
  const s = setup({ tickRefused: true })
  const ov = await opened(s)
  ov.send({ type: 'listen.tick', req: 1, pass: PASS, index: 1, on: true }, OWNER)
  const d = lastDone(ov, 'c1')
  assert.deepEqual([d.ok, d.reason, d.text], [false, 'limit', 'Three clips per person at most: untick one first.'])
})

test('window: stale undo', async () => {
  const s = setup()
  const ov = await opened(s)
  ov.send({ type: 'listen.name', req: 1, pass: PASS, label: 'Speaker 2', name: 'Lena', scope: 'label' }, OWNER)
  const first = lastDone(ov, 'c1').undo.op
  ov.send({ type: 'listen.reject', req: 2, pass: PASS, label: 'Speaker 2', name: 'Ruth' }, OWNER)
  const second = lastDone(ov, 'c1').undo.op
  ov.send({ type: 'listen.undo', req: 3, op: first }, OWNER)
  assert.deepEqual([lastDone(ov, 'c1').ok, lastDone(ov, 'c1').reason], [false, 'stale'], 'only the latest change undoes')
  // Another window changed the names file meanwhile: its rev moved, so the snapshot is stale too.
  s.data.N.bump()
  ov.send({ type: 'listen.undo', req: 4, op: second }, OWNER)
  assert.deepEqual([lastDone(ov, 'c1').ok, lastDone(ov, 'c1').reason], [false, 'stale'])
  // A fresh change undoes once, with the rev it returned.
  ov.send({ type: 'listen.forget', req: 5, pass: PASS, label: 'Speaker 1' }, OWNER)
  const third = lastDone(ov, 'c1')
  assert.equal(third.text, 'Forgot Sam: back to Speaker 1.')
  ov.send({ type: 'listen.undo', req: 6, op: third.undo.op }, OWNER)
  assert.deepEqual([lastDone(ov, 'c1').ok, lastDone(ov, 'c1').text], [true, 'Undone.'])
  ov.send({ type: 'listen.undo', req: 7, op: third.undo.op }, OWNER)
  assert.equal(lastDone(ov, 'c1').reason, 'stale', 'one level, used once')
})

test('window: a pass that changed under the page is refused stale', async () => {
  const s = setup()
  const ov = await opened(s)
  ov.send({ type: 'listen.name', req: 1, pass: 'ffffffffffffffff', label: 'Speaker 2', name: 'Lena', scope: 'label' }, OWNER)
  assert.equal(lastDone(ov, 'c1').reason, 'stale')
  assert.deepEqual(s.data.calls, [])
})

test('window: one per meeting', async () => {
  const s = setup()
  const ov = await opened(s, A)
  assert.deepEqual(s.win.open(A, { view: 'desktop' }), { ok: true, focused: true })
  assert.equal(ov.focused, 1)
  assert.equal(s.overlay.started.length, 1)
  assert.equal(s.win.open('2026-12-06_100000', { view: 'desktop' }).ok, true)
  assert.equal(s.win.open('2026-12-07_100000', { view: 'desktop' }).ok, true)
  const fourth = s.win.open('2026-12-08_100000', { view: 'desktop' })
  assert.deepEqual([fourth.ok, fourth.reason], [false, 'limit'])
  assert.match(fourth.message, new RegExp(`At most ${MAX_WINDOWS}`))
  assert.equal(s.overlay.started.length, 3)
  // Closing one frees its place; a refusal from the app itself (its own cap) becomes a notice to the asking view.
  ov.end({ kind: 'dismissed' })
  await settle()
  assert.equal(s.win.isOpen(A), false)
  s.overlay.start({ kind: 'html', file: 'x.html' }) // another overlay of the plugin takes the app's last place
  assert.equal(s.win.open('2026-12-08_100000', { view: 'web:1' }).ok, true)
  await settle()
  assert.deepEqual(s.said.map((x) => [x.view, x.error]), [['web:1', true]])
  assert.match(s.said[0].text, /did not open/)
  assert.equal(s.win.isOpen('2026-12-08_100000'), false)
  assert.equal(s.win.open('nope', { view: 'desktop' }).reason, 'gone')
})

test('window: a plugin reload with a window open leaves nothing stuck; reopening works', async () => {
  const s = setup()
  const ov = await opened(s, A)
  s.win.dispose()
  await settle()
  assert.equal(ov.closed, true)
  assert.equal(s.win.count(), 0)
  // The new host's windows start empty and open the meeting again.
  const again = createWindows({ ctx: { overlay: s.overlay, notes: s.notes, appStorage: { get: async () => undefined, set: async () => {} }, log: { warn() {} } }, mods: s.data.mods, facts: s.facts })
  assert.equal(again.open(A, { view: 'desktop' }).ok, true)
  again.dispose()
})

test('window: open at a line: the state carries the line for that view only; never plays', async () => {
  const s = setup()
  const ov = await opened(s, A, [OWNER, OWNER2], { index: 1, query: 'nothing' })
  const g = stateOf(ov, 'c1').goto
  assert.deepEqual([g.index, g.query, typeof g.seq], [1, 'nothing', 'number'])
  assert.equal(stateOf(ov, 'c2').goto, undefined, 'another view opens where it is')
  assert.equal(ov.to('c1').filter((m) => m.type === 'listen.part').length, 0, 'sound never starts unasked')
  // Consumed: a reload of that view's copy starts plainly.
  ov.connect({ view: 'desktop', access: 'owner', copy: 'c9' })
  await settle()
  assert.equal(stateOf(ov, 'c9').goto, undefined)
  // Already open: a message to that view's copies, with a new seq.
  s.win.open(A, { view: 'desktop', index: 2, query: 'okay' })
  const m = ov.to('c1').filter((x) => x.type === 'listen.goto').pop()
  assert.deepEqual([m.index, m.query, m.seq > g.seq], [2, 'okay', true])
  assert.equal(ov.to('c2').filter((x) => x.type === 'listen.goto').length, 0)
  // A line past the end is ignored.
  s.win.open(A, { view: 'desktop', index: 50 })
  assert.equal(ov.to('c1').filter((x) => x.type === 'listen.goto').length, 1)
})

test('window: trash clears notes', async () => {
  const s = setup()
  const ov = await opened(s)
  const n = s.notes('listen:' + A)
  await n.add({ quote: '00:06 Speaker 2: Nothing from me.', anchor: { t: 6, lineFrom: 1, lineTo: 1 }, text: 'ask Lena' })
  await n.setGlobal('follow up')
  const other = s.notes('listen:' + B)
  await other.add({ quote: 'q', text: 'kept' })
  ov.send({ type: 'listen.trash', req: 1 }, OWNER)
  await settle(10)
  const l = await n.list()
  assert.deepEqual([l.notes.length, l.global], [0, ''])
  assert.equal((await other.list()).notes.length, 1, 'another meeting\'s notes stay')
  assert.equal(ov.closed, true)
  assert.deepEqual([lastDone(ov, 'c1').kind, lastDone(ov, 'c1').ok], ['trash', true])
})

test('window: a refused Trash keeps the notes and the window', async () => {
  const s = setup({ facts: { trash: async () => ({ ok: false, reason: 'busy', message: 'It is being recorded: stop it first.' }) } })
  const ov = await opened(s)
  await s.notes('listen:' + A).add({ quote: 'q', text: 'keep' })
  ov.send({ type: 'listen.trash', req: 1 }, OWNER)
  await settle(10)
  assert.deepEqual([lastDone(ov, 'c1').ok, lastDone(ov, 'c1').reason], [false, 'busy'])
  assert.equal((await s.notes('listen:' + A).list()).notes.length, 1)
  assert.equal(ov.closed, false)
})

test('window: Reveal only from the desktop view', async () => {
  const s = setup()
  const ov = await opened(s, A, [OWNER, OWNER2])
  ov.send({ type: 'listen.reveal', req: 1 }, OWNER2)
  assert.deepEqual([lastDone(ov, 'c2').ok, lastDone(ov, 'c2').reason], [false, 'desktop'])
  ov.send({ type: 'listen.reveal', req: 2 }, OWNER)
  await settle()
  assert.equal(lastDone(ov, 'c1').ok, true)
})

test('window: Prepare shows while there is no current analysis and no run, never on a draft', async () => {
  // The analysis is the read's { analysis, stale }, sent as it is.
  const withA = setup({ analysis: { analysis: { title: 't' }, stale: true } })
  assert.deepEqual(stateOf(await opened(withA), 'c1').analysis, { analysis: { title: 't' }, stale: true })
  assert.equal(stateOf(withA.overlay.started[0], 'c1').prep.state, 'stale')
  for (const [o, shown] of [
    [{}, true],
    [{ analysis: { analysis: { title: 't' }, stale: true } }, true],
    [{ passState: { failed: 'Claude\'s answer was not in the expected shape.' } }, true],
    [{ passState: 'running' }, false],
    [{ analysis: { analysis: { title: 't' }, stale: false } }, false],
    [{ noView: true, draft: true }, false],
  ]) {
    const s = setup(o)
    const ov = await opened(s)
    assert.equal(ov.spec.buttons.length > 0, shown, JSON.stringify(o))
  }
  // A draft window is read only: no naming, no Prepare.
  const s = setup({ noView: true, draft: true })
  const ov = await opened(s)
  assert.equal(stateOf(ov, 'c1').meeting.kind, 'draft')
  ov.send({ type: 'listen.prepare', req: 1 }, OWNER)
  ov.send({ type: 'listen.name', req: 2, pass: PASS, label: 'Speaker 2', name: 'Lena', scope: 'label' }, OWNER)
  assert.deepEqual(doneOf(ov, 'c1').map((d) => [d.kind, d.ok, d.reason]), [['prepare', false, 'invalid'], ['name', false, 'invalid']])
})

test('window: the pass\'s state reaches every copy and the toolbar button follows it', async () => {
  let pass = null
  const s = setup({ facts: { passState: () => pass } })
  const ov = await opened(s, A, [OWNER, OWNER2])
  pass = 'running'
  s.win.prep(path.join('/m', A))
  for (const c of ['c1', 'c2']) assert.equal(ov.to(c).filter((m) => m.type === 'listen.prep').pop().prep.state, 'running')
  assert.deepEqual(ov.buttons, [])
  pass = { failed: 'No result.' }
  s.win.prep(path.join('/m', A))
  const last = ov.to('c1').filter((m) => m.type === 'listen.prep').pop()
  assert.deepEqual([last.prep.state, last.prep.message, last.prep.model, last.analysis], ['failed', 'No result.', 'sonnet', null])
  assert.equal(ov.buttons[0].id, 'prepare')
  // The toolbar button and the page's own Prepare both start it; a guest's click does nothing.
  let started = 0
  s.facts.prepare = () => (started++, { ok: true })
  ov.button('prepare', { view: 'web:2', access: 'write' })
  ov.button('prepare', { view: 'desktop', access: 'owner' })
  ov.send({ type: 'listen.prepare', req: 1 }, OWNER)
  assert.equal(started, 2)
})

test('window: Ask gets the shown lines; Discuss the paths; a discussed window records the notes sent', async () => {
  const s = setup()
  const ov = await opened(s)
  const a = await ov.ask(OWNER)
  assert.match(a.text, /\[#0 00:00\] Sam: Morning all\./)
  assert.ok(!a.text.includes('Okay.'), 'the echo-hidden line is left out')
  assert.ok(s.logs.some((l) => /^ask \d+ full$/.test(l)))
  await s.notes('listen:' + A).add({ quote: 'q', text: 'one' })
  await s.notes('listen:' + A).add({ quote: 'q', text: 'two' })
  const d = await ov.discuss(OWNER)
  assert.ok(d.text.includes(path.join('/m', A)))
  assert.ok(!d.text.includes('Morning all'), 'never the transcript itself')
  ov.end({ kind: 'discussed', tabId: 't1', queued: false })
  await settle()
  assert.deepEqual(s.discussed, [[A, 2]])
})

test('window: busy changes ride a delta; a new pass replays the whole state', async () => {
  let busy = null
  const s = setup({ facts: { busy: () => busy } })
  const ov = await opened(s)
  busy = 'It is being transcribed.'
  s.win.busy()
  assert.deepEqual(ov.to('c1').filter((m) => m.type === 'listen.delta').pop(), { type: 'listen.delta', pass: PASS, busy: true })
  const states = ov.to('c1').filter((m) => m.type === 'cc-kit.state').length
  s.data.N.pass = 'ffffffffffffffff'
  s.win.refresh(path.join('/m', A))
  assert.equal(ov.to('c1').filter((m) => m.type === 'cc-kit.state').length, states + 1)
  assert.equal(stateOf(ov, 'c1').view.pass, 'ffffffffffffffff')
})

test('window: a naming answer comes after the delta that shows it; a tick redraws its clips', async () => {
  const s = setup()
  const ov = await opened(s)
  ov.send({ type: 'listen.name', req: 1, pass: PASS, scope: 'label', label: 'Speaker 2', name: 'Lena' }, OWNER)
  let msgs = ov.to('c1').map((m) => m.type)
  assert.ok(msgs.lastIndexOf('listen.delta') < msgs.lastIndexOf('listen.done'), 'the page sees the name before the toast: ' + msgs.join())
  ov.send({ type: 'listen.tick', req: 2, pass: PASS, index: 1, on: true }, OWNER)
  msgs = ov.to('c1')
  const delta = msgs.filter((m) => m.type === 'listen.delta').pop()
  assert.equal(delta.clips['Speaker 2'][0].ticked, true)
  assert.ok(msgs.indexOf(delta) < msgs.indexOf(lastDone(ov, 'c1')))
})

test('window: a thrown error is answered with its own kind and a reason', async () => {
  const s = setup({ throwConfirm: true })
  const ov = await opened(s)
  ov.send({ type: 'listen.name', req: 7, pass: PASS, scope: 'label', label: 'Speaker 2', name: 'Lena' }, OWNER)
  const d = lastDone(ov, 'c1')
  assert.deepEqual([d.req, d.kind, d.ok, d.reason], [7, 'name', false, 'gone'])
  assert.match(d.text, /could not be read/)
})

test('window: a meeting still being recorded plays past the parts it had when it opened', async () => {
  const s = setup()
  const ov = await opened(s)
  s.data.audio.parts = 14 // the recording went on after the window opened
  ov.send({ type: 'listen.play', req: 1, epoch: 1, index: 12 }, OWNER)
  const p = ov.to('c1').filter((m) => m.type === 'listen.part').pop()
  assert.deepEqual([p.index, p.error, p.data, p.last], [12, undefined, 'AAAA', false])
  ov.send({ type: 'listen.play', req: 2, epoch: 1, index: 13 }, OWNER)
  assert.equal(ov.to('c1').filter((m) => m.type === 'listen.part').pop().last, true, 'last as the file is now')
  ov.send({ type: 'listen.play', req: 3, epoch: 1, index: 14 }, OWNER)
  assert.equal(ov.to('c1').filter((m) => m.type === 'listen.part').pop().error, 'range')
})

test('window: Undo outlives a restore refused for now; the same name again keeps the first Undo', async () => {
  const s = setup({ restoreBusy: true })
  const ov = await opened(s)
  ov.send({ type: 'listen.name', req: 1, pass: PASS, scope: 'label', label: 'Speaker 2', name: 'Lena' }, OWNER)
  const first = lastDone(ov, 'c1').undo.op
  // A second click on the same name changes nothing: its answer offers the first Undo, which still works.
  ov.send({ type: 'listen.name', req: 2, pass: PASS, scope: 'label', label: 'Speaker 2', name: 'Lena' }, OWNER)
  assert.equal(lastDone(ov, 'c1').undo.op, first)
  ov.send({ type: 'listen.undo', req: 3, op: first }, OWNER)
  assert.deepEqual([lastDone(ov, 'c1').ok, lastDone(ov, 'c1').reason], [false, 'busy'])
  ov.send({ type: 'listen.undo', req: 4, op: first }, OWNER)
  assert.deepEqual([lastDone(ov, 'c1').kind, lastDone(ov, 'c1').ok], ['undo', true])
  assert.equal(stateOf(ov, 'c1').view.labels.find((l) => l.label === 'Speaker 2').name, null)
})

test('window: a hit with no line (a title, a topic) opens with its query, at the first line that has it', async () => {
  const s = setup()
  const ov = await opened(s, A, [OWNER], { query: 'nothing' })
  assert.deepEqual([stateOf(ov, 'c1').goto.index, stateOf(ov, 'c1').goto.query], [1, 'nothing'])
  const t = setup()
  const ov2 = await opened(t, A, [OWNER], { query: 'quarterly' })
  assert.deepEqual([stateOf(ov2, 'c1').goto.index, stateOf(ov2, 'c1').goto.query], [0, 'quarterly'], 'no line has it: the top, the query still filled in')
})

test('window: a live draft window is told when the meeting stops being busy', async () => {
  const s = setup({ noView: true, draft: true, busy: 'It is being transcribed: wait for it to end.' })
  const ov = await opened(s)
  assert.equal(stateOf(ov, 'c1').busy, true)
  s.live.busy = null // the final pass failed: the draft stays, no longer busy
  s.win.busy()
  assert.equal(stateOf(ov, 'c1').busy, false)
})

test('window: Ask past the cap keeps a stale summary, said to be from an earlier transcript', async () => {
  const s = setup({ manyLines: true, analysis: { analysis: { summary: 'A review of the quarter budget.', topics: [] }, stale: true } })
  const ov = await opened(s)
  const a = await ov.ask(OWNER)
  assert.match(a.text, /A review of the quarter budget\./)
  assert.match(a.text, /earlier version of this transcript/)
})

test('window: a settings change reaches the open windows (the pass settings, Recognise voices)', async () => {
  const s = setup()
  const ov = await opened(s)
  assert.equal(stateOf(ov, 'c1').view.recognise, true)
  s.live.settings.model = 'opus'
  s.live.voicesFile = null
  s.win.settingsChanged()
  const st = stateOf(ov, 'c1')
  assert.deepEqual([st.prep.model, st.view.recognise], ['opus', false])
})

test('window: a name kept without a new voice sample says so', async () => {
  const s = setup({ full: true })
  const ov = await opened(s)
  ov.send({ type: 'listen.name', req: 1, pass: PASS, scope: 'label', label: 'Speaker 2', name: 'Lena' }, OWNER)
  const d = lastDone(ov, 'c1')
  assert.equal(d.ok, true)
  assert.match(d.text, /^Speaker 2 is Lena\. /)
  assert.match(d.text, /not kept/)
  assert.match(d.text, /30/)
})

test('window: a window keeps the voices file it opened with; a closing window takes no more actions', async () => {
  const s = setup()
  const ov = await opened(s)
  s.live.voicesFile = '/elsewhere/voices.json' // a new meetings folder, its message still on the way
  ov.send({ type: 'listen.name', req: 1, pass: PASS, scope: 'label', label: 'Speaker 2', name: 'Lena' }, OWNER)
  assert.equal(s.data.calls.filter(([n]) => n === 'confirm').pop()[2].voicesFile, '/m/voices.json')
  const n = s.data.calls.length
  // The app ends the overlay a moment after close() (the copies are still connected meanwhile).
  const close = ov.handle.close
  ov.handle.close = () => setImmediate(close)
  s.win.closeAll()
  ov.send({ type: 'listen.forget', req: 2, pass: PASS, label: 'Speaker 2' }, OWNER)
  assert.equal(s.data.calls.length, n, 'nothing ran')
  assert.deepEqual([lastDone(ov, 'c1').req, lastDone(ov, 'c1').reason], [2, 'gone'])
})

test('window: a reload keeps the voices file; a closing window reads nothing more and starts no pass', async () => {
  const s = setup()
  const ov = await opened(s)
  const seen = []
  const view0 = s.data.N.view
  s.data.N.view = (dir, opts) => (seen.push(opts.voicesFile), view0(dir, opts))
  let started = 0
  s.facts.prepare = () => (started++, { ok: true })
  s.live.voicesFile = '/elsewhere/voices.json' // a new meetings folder, the window not closed yet
  s.win.reload(path.join('/m', A))
  assert.deepEqual(seen, ['/m/voices.json'])
  // The app ends the overlay a moment after close() (the copies are still connected meanwhile).
  const close = ov.handle.close
  ov.handle.close = () => setImmediate(close)
  s.win.closeAll()
  s.win.reload(path.join('/m', A))
  s.win.settingsChanged()
  ov.button('prepare', OWNER)
  assert.deepEqual(seen, ['/m/voices.json'], 'nothing read after the close')
  assert.equal(started, 0)
})

test('window: the same name confirmed again keeps the first Undo, unless something was written in between or the name differs', async () => {
  const s = setup({ rewrite: true })
  const ov = await opened(s)
  const name = (req, n) => (ov.send({ type: 'listen.name', req, pass: PASS, scope: 'label', label: 'Speaker 2', name: n }, OWNER), lastDone(ov, 'c1'))
  const d1 = name(1, 'Lena')
  assert.ok(d1.undo)
  const d2 = name(2, 'Lena')
  assert.deepEqual(d2.undo, d1.undo, 'the voice sample written again is not a new change')
  s.data.calls.length = 0
  ov.send({ type: 'listen.undo', req: 3, op: d1.undo.op }, OWNER)
  assert.equal(lastDone(ov, 'c1').ok, true, lastDone(ov, 'c1').text)
  // Again, but another window wrote in between: the Undo from before would wipe that write.
  const d4 = name(4, 'Lena')
  s.data.o.otherWrite = true
  const d5 = name(5, 'Lena')
  assert.notEqual(d5.undo && d5.undo.op, d4.undo.op)
  s.data.o.otherWrite = false
  // Another name is a change of its own.
  const d6 = name(6, 'Lena')
  const d7 = name(7, 'Maxim')
  assert.notEqual(d7.undo.op, d6.undo && d6.undo.op)
})
