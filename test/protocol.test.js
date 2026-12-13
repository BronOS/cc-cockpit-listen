'use strict'
// The seam between the meeting window's host side (lib/window.js) and its page (overlay/session.js): every post the
// host makes runs through the page's session as the app would deliver it (JSON, one port per copy, in order), and
// every message the session posts runs through the host's checks. The kit is real on both sides (kit/host's makePage
// inside lib/window.js, kit/dist's connect in a vm for the page); the data functions are fakes shaped as the data
// modules answer (the same shape as test/window.test.js's, copied here so neither test depends on the other's helpers).

const nodeTest = require('node:test')
/** Each test fails in seconds, never hangs. */
const test = (name, fn) => nodeTest(name, { timeout: 5000 }, fn)
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createWindows } = require('../lib/window')
const Session = require('../overlay/session')
const { fakeOverlays, fakeNotes, settle } = require('./helpers/fake')

const kitBox = { console }
kitBox.globalThis = kitBox
vm.createContext(kitBox)
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'kit', 'dist', 'cc-kit.js'), 'utf8'), kitBox)
const ccKit = kitBox.ccKit

const PASS = 'a1b2c3d4e5f60718'
const OWNER = { view: 'desktop', access: 'owner', copy: 'c1' }
const OWNER_WEB = { view: 'web:1', access: 'owner', copy: 'c2' }
const WRITE = { view: 'web:2', access: 'write', copy: 'g1', person: 'Tomas' }
const A = '2026-12-04_091636'
const plain = (x) => JSON.parse(JSON.stringify(x))

/**
 * An invented meeting held in memory: Sam, a Speaker 2 and a Me; every op counted, a pass mismatch refused. The
 * answers have the data modules' shape as built: a refusal's `reason` (invalid, limit, stale, busy, gone), `rev` on a
 * success, the tick's `warn`.
 */
function fakeData(o = {}) {
  const calls = []
  let rev = 1
  const st = {
    pass: PASS,
    labels: [
      { label: 'Speaker 1', name: 'Sam', source: 'confirmed' },
      { label: 'Speaker 2', name: null, source: null },
    ],
    lines: [
      { i: 0, start: 0, end: 6, speaker: 'Sam', label: 'Speaker 1', text: 'Morning all.', fix: null },
      { i: 1, start: 6, end: 12, speaker: 'Speaker 2', label: 'Speaker 2', text: 'Nothing from me.', fix: null, doubt: { why: 'left' } },
      { i: 2, start: 12, end: 13, speaker: 'Me', label: 'Me', text: 'Okay.', fix: null },
    ],
    clips: { 'Speaker 2': [{ i: 1, start: 6, end: 12, seconds: 6, measured: true, ticked: false }] },
    suggested: [],
    rejected: [],
    known: ['Sam'],
  }
  const ok = (extra = {}) => ({ ok: true, rev: String(++rev), ...extra })
  const guard = (name, op) => {
    calls.push([name, op])
    if (o.busyData) return { ok: false, reason: 'busy', message: 'Busy.' }
    if (op.pass !== st.pass) return { ok: false, reason: 'stale', message: 'The transcript changed.' }
    return null
  }
  const N = {
    view: (dir, opts) => structuredClone({ ...st, recognise: !!(opts && opts.voicesFile), measured: true, modelChanged: false, audio: true }),
    confirm: (dir, op) => guard('confirm', op) || ((st.labels.find((l) => l.label === op.label).name = op.name), ok({ sample: false, modelChanged: false })),
    forget: (dir, op) => guard('forget', op) || ((st.labels.find((l) => l.label === op.label).name = null), ok()),
    fixLine: (dir, op) => {
      const no = guard('fixLine', op)
      if (no) return no
      const l = st.lines[op.index]
      if (op.to === null) l.fix = null
      else {
        l.fix = op.to === 'me' ? 'me' : 'moved'
        delete l.doubt
        if (op.to === 'me') l.speaker = 'Me'
      }
      return ok({ line: op.index, tookBack: false })
    },
    tick: (dir, op) => guard('tick', op) || ok({ count: 1, warn: o.warn }),
    reject: (dir, op) => guard('reject', op) || (st.rejected.push({ label: op.label, name: op.name }), ok()),
    restore: (dir, snap, op) => {
      calls.push(['restore', op])
      if (op.rev !== String(rev)) return { ok: false, reason: 'stale', message: 'Changed since.' }
      Object.assign(st, structuredClone(snap.st))
      rev++
      return { ok: true }
    },
    setPass: (p) => (st.pass = p),
  }
  // Undo: a naming op asked with snap: true answers the state from before it as res.snap (no separate snapshot call).
  const snapshotNow = () => ({ st: structuredClone(st), rev: String(rev) })
  for (const k of ['confirm', 'forget', 'fixLine', 'reject', 'tick']) {
    const fn = N[k]
    N[k] = (dir, op) => {
      const snap = op && op.snap === true ? snapshotNow() : undefined
      const r = fn(dir, op)
      return r && r.ok && snap ? { ...r, snap } : r
    }
  }
  const Aud = {
    info: () => ({ ok: true, rate: 16000, seconds: 120, parts: 12, gain: 1.5 }),
    part: (dir, index) => (calls.push(['part', index]), { ok: true, index, rate: 16000, data: 'AAAA', last: index === 11 }),
    clip: (dir, s, e) => (calls.push(['clip', s, e]), { ok: true, rate: 16000, parts: ['AAAA', 'BBBB'] }),
  }
  return { calls, N, mods: () => ({ N, A: Aud, AN: { read: () => null }, M: { readDraft: () => null } }) }
}

/** lib/window.js on fakes, with the page side wired in: open(...) gives a session per copy, as the app would load it. */
function rig(o = {}) {
  const data = fakeData(o)
  const overlay = fakeOverlays()
  const pages = new Map() // copy -> { ov, listeners }
  const realStart = overlay.start.bind(overlay)
  overlay.start = (spec) => {
    const h = realStart(spec)
    const ov = overlay.started[overlay.started.length - 1]
    const post = h.post
    // The app's delivery: JSON, to one copy (or every copy of this overlay), in order.
    h.post = (m, opts) => {
      post(m, opts)
      const text = JSON.stringify(m)
      for (const [copy, p] of pages) {
        if (p.ov !== ov || (opts && opts.copy && opts.copy !== copy)) continue
        for (const fn of p.listeners) fn(JSON.parse(text))
      }
    }
    return h
  }
  const ctx = { overlay, notes: fakeNotes(), appStorage: { get: async () => undefined, set: async () => {} }, log: { warn() {}, info() {} } }
  const logs = []
  const facts = {
    home: '/tmp/listen-home',
    serverMode: false,
    dirOf: (name) => (/^\d{4}-\d\d-\d\d_\d{6}$/.test(name) ? path.join('/m', name) : null),
    voicesFile: () => '/m/voices.json',
    busy: () => o.busy || null,
    passState: () => null,
    passSettings: () => ({ model: 'sonnet', effort: 'medium', instructions: '' }),
    prepare: () => ({ ok: true }),
    cancel: () => ({ ok: true }),
    transcribe: async () => ({ ok: true }),
    trash: async () => ({ ok: true }),
    reveal: async () => ({ ok: true }),
    notesSent: () => null,
    discussed() {},
    changed() {},
    notice() {},
  }
  const win = createWindows({ ctx, mods: data.mods, facts, now: () => 1000, log: (l) => logs.push(l) })
  /** A page copy: its panel, a session on it (the real kit's connect), then the copy connects as the app does. */
  const page = async (ov, from) => {
    const panel = {
      listeners: [],
      posted: [],
      onMessage(fn) {
        this.listeners.push(fn)
        return () => {}
      },
      post(m) {
        const msg = JSON.parse(JSON.stringify(m))
        this.posted.push(msg)
        ov.send(msg, from)
      },
    }
    pages.set(from.copy, { ov, listeners: panel.listeners })
    const s = Session.create({ panel, kit: ccKit })
    const events = []
    for (const e of ['init', 'status', 'state', 'delta', 'done', 'prep', 'goto', 'part', 'clipAudio']) s.on(e, (x) => events.push([e, plain(x)]))
    ov.connect(from)
    await settle()
    const of = (e) => events.filter(([k]) => k === e).map(([, x]) => x)
    return { s, events, of, panel, lastDone: () => of('done').pop() }
  }
  const open = async (how = {}) => {
    const r = win.open(A, { view: 'desktop', ...how })
    assert.equal(r.ok, true, JSON.stringify(r))
    return overlay.started[overlay.started.length - 1]
  }
  return { win, data, overlay, logs, page, open }
}

test('protocol: the state, a delta and goto on open reach the page as the host meant them', async () => {
  const r = rig()
  const ov = await r.open({ index: 1, query: 'nothing' })
  const p = await r.page(ov, OWNER)
  const st = p.s.state()
  assert.equal(st.status, 'ready')
  assert.equal(st.access, 'owner')
  assert.equal(st.view.pass, PASS)
  assert.deepEqual(st.view.lines.map((l) => l.text), ['Morning all.', 'Nothing from me.', 'Okay.'])
  assert.deepEqual(plain(st.audio), { ok: true, rate: 16000, seconds: 120, parts: 12, gain: 1.5 })
  assert.equal(st.meeting.kind, 'transcript')
  assert.deepEqual(p.of('goto'), [{ seq: 1, index: 1, query: 'nothing' }], 'open at the line, once')
  const again = await r.page(ov, { ...OWNER, copy: 'c3' })
  assert.deepEqual(again.of('goto'), [], 'a second copy of that view (a reload) starts where it is')
  // A naming change: the host's delta, merged by the session, gives what the host's own view now holds.
  const req = p.s.fix({ index: 1, to: 'me' })
  await settle()
  assert.equal(p.lastDone().req, req)
  const d = p.of('delta').pop()
  assert.deepEqual(d.lines, [1])
  const l1 = p.s.state().view.lines[1]
  assert.deepEqual([l1.fix, l1.speaker, l1.text, 'doubt' in l1], ['me', 'Me', 'Nothing from me.', false])
  assert.deepEqual(plain(p.s.state().view.lines), plain(again.s.state().view.lines), 'every owner copy got the delta')
  assert.deepEqual(plain(p.s.state().view.lines), plain(r.data.N.view('/m/' + A, {}).lines), "the page's view is the host's")
})

test('protocol: listen.done reaches the session with its req, warn and undo', async () => {
  const r = rig({ warn: { name: 'Ruth', score: 0.62 } })
  const ov = await r.open()
  const p = await r.page(ov, OWNER)
  const req = p.s.name({ label: 'Speaker 2', name: 'Lena' })
  await settle()
  const d = p.lastDone()
  assert.deepEqual([d.req, d.kind, d.ok], [req, 'name', true])
  assert.equal(typeof d.text, 'string')
  assert.ok(d.undo && d.undo.op, 'an Undo op comes with the toast')
  assert.equal(p.s.state().view.labels.find((l) => l.label === 'Speaker 2').name, 'Lena')
  const ureq = p.s.undo(d.undo.op)
  await settle()
  assert.deepEqual([p.lastDone().req, p.lastDone().kind, p.lastDone().ok], [ureq, 'undo', true])
  assert.equal(p.s.state().view.labels.find((l) => l.label === 'Speaker 2').name, null, 'undone, and the page knows it')
  const treq = p.s.tick({ index: 1, on: true })
  await settle()
  assert.deepEqual(p.lastDone(), { req: treq, kind: 'tick', ok: true, text: p.lastDone().text, warn: { name: 'Ruth', score: 0.62 } })
})

test("protocol: parts and clips reach the player's events, a rate refusal included", async () => {
  const r = rig()
  const ov = await r.open()
  const p = await r.page(ov, OWNER)
  const req = p.s.request('play', { epoch: 1, index: 3 })
  await settle()
  assert.deepEqual(p.of('part').pop(), { type: 'listen.part', req, epoch: 1, index: 3, rate: 16000, data: 'AAAA', last: false })
  for (let k = 0; k < 40; k++) p.s.request('play', { epoch: 2, index: k % 12 })
  await settle()
  const rated = p.of('part').filter((m) => m.error === 'rate')
  assert.ok(rated.length >= 1, "past the host's cap: error 'rate' on the part")
  assert.ok(rated.every((m) => Number.isInteger(m.epoch) && Number.isInteger(m.index)), 'with the epoch and index the player matches it by')
  const creq = p.s.request('clip', { epoch: 3, index: 1 })
  await settle()
  const clips = p.of('clipAudio')
  assert.deepEqual(clips.map((m) => [m.req, m.epoch, m.index, m.part, m.parts, m.rate]), [[creq, 3, 1, 0, 2, 16000], [creq, 3, 1, 1, 2, 16000]])
  assert.deepEqual(r.data.calls.filter(([n]) => n === 'clip').pop(), ['clip', 6, 12], "the host played the line's own times")
  for (let k = 0; k < 12; k++) p.s.request('clip', { epoch: 4 + k, index: 1 })
  await settle()
  assert.ok(p.of('clipAudio').some((m) => m.error === 'rate'), "clips have their own cap: error 'rate'")
})

test("protocol: the page's messages pass the host's checks; refusals carry the right reason; a non-owner gets nothing", async () => {
  const r = rig()
  const ov = await r.open()
  const p = await r.page(ov, OWNER)
  const web = await r.page(ov, OWNER_WEB)
  const run = async (fn) => {
    const req = fn()
    await settle()
    const d = p.of('done').concat(web.of('done')).filter((x) => x.req === req && x.kind)
    return d.pop()
  }
  // Accepted from the owner, each through the host's own checks.
  for (const [what, fn] of [
    ['name a label', () => p.s.name({ label: 'Speaker 2', name: 'Lena' })],
    ['name a line', () => p.s.name({ index: 1, name: 'Tomas' })],
    ['fix to Me', () => p.s.fix({ index: 1, to: 'me' })],
    ['fix to a label', () => p.s.fix({ index: 0, to: { label: 'Speaker 2' } })],
    ['fix back', () => p.s.fix({ index: 0, to: null })],
    ['tick', () => p.s.tick({ index: 1, on: true })],
    ['reject', () => p.s.reject({ label: 'Speaker 2', name: 'Ruth' })],
    ['forget', () => p.s.forget({ label: 'Speaker 1' })],
    ['prepare', () => p.s.prepare()],
    ['cancel', () => p.s.cancel()],
    ['transcribe', () => p.s.transcribe()],
    ['reveal on the desktop', () => p.s.reveal()],
  ]) {
    const d = await run(fn)
    assert.ok(d, what + ': answered')
    assert.equal(d.ok, true, what + ': ' + JSON.stringify(d))
  }
  // Refused, with the reason the page can act on.
  assert.equal((await run(() => web.s.reveal())).reason, 'desktop', 'Reveal from a browser view')
  const stale = (await run(() => p.s.undo('u999'))).reason
  assert.equal(stale, 'stale', 'an Undo of something no longer the last change')
  r.data.N.setPass('another-pass-id')
  assert.equal((await run(() => p.s.name({ label: 'Speaker 2', name: 'Lena' }))).reason, 'stale', 'a pass changed under the page')
  r.data.N.setPass(PASS)
  const busy = rig({ busy: 'transcribing' })
  const bov = await busy.open()
  const bp = await busy.page(bov, OWNER)
  bp.s.name({ label: 'Speaker 2', name: 'Lena' })
  await settle()
  assert.deepEqual([bp.lastDone().ok, bp.lastDone().reason], [false, 'busy'], 'naming while it transcribes')
  // A guest's copy: hidden at connect, never greeted; what it posts anyway reaches nobody.
  const g = await r.page(ov, WRITE)
  assert.equal(g.s.state().access, null)
  assert.equal(g.s.state().view, null, 'never sent the meeting')
  const before = ov.posts.length
  const calls = r.data.calls.length
  for (const m of [
    { type: 'listen.name', req: 1, pass: PASS, scope: 'label', label: 'Speaker 2', name: 'Lena' },
    { type: 'listen.play', req: 2, epoch: 0, index: 0 },
    { type: 'listen.trash', req: 3 },
  ]) g.panel.post(m)
  await settle()
  assert.equal(ov.posts.length, before, 'no answer to anyone')
  assert.equal(r.data.calls.length, calls, 'nothing ran')
  // Trash last: it ends the window.
  assert.equal((await run(() => p.s.trash())).ok, true)
})
