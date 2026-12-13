'use strict'
// The meeting window's engine (overlay/logic.js, overlay/session.js, overlay/player.js), DOM-free. The session runs
// through the real overlay kit: its page side (kit/dist/cc-kit.js, ccKit.connect) loaded in a vm, its host side
// (kit/host/shared-page.js, makePage) over a fake overlay handle, so chunked states and greetings are the kit's own.
// The player runs against a fake AudioContext and a manual clock.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const L = require('../overlay/logic')
const Session = require('../overlay/session')
const Player = require('../overlay/player')
const { makePage } = require('../kit/host/shared-page.js')

const T_OPTS = { timeout: 5000 }

// ---- the real kit's page side ----
const kitBox = { console }
kitBox.globalThis = kitBox
vm.createContext(kitBox)
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'kit', 'dist', 'cc-kit.js'), 'utf8'), kitBox)
const ccKit = kitBox.ccKit

const flush = () => new Promise((r) => setImmediate(r))

/** A fake overlay handle and one panel per copy, wired as the app does (JSON both ways, one port per copy, in order). */
function overlayRig() {
  const on = { connect: [], message: [] }
  const panels = new Map()
  const handle = {
    post(m, o) {
      const text = JSON.stringify(m)
      if (text.length > 1040384) throw new Error('message too large')
      const targets = o && o.copy ? [o.copy] : [...panels.keys()]
      for (const c of targets) {
        const p = panels.get(c)
        if (p) for (const fn of p.listeners) fn(JSON.parse(text))
      }
    },
    onMessage: (fn) => (on.message.push(fn), () => {}),
    onConnect: (fn) => (on.connect.push(fn), () => {}),
    onDisconnect: () => () => {},
  }
  const ctx = { appStorage: { get: async () => undefined, set: async () => {} }, log: { warn() {}, info() {} }, openExternal: async () => {} }
  const hostHeard = []
  const connect = (copy, access = 'owner', view = 'desktop') => {
    const from = { copy, access, view }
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
        hostHeard.push([msg, from])
        for (const fn of on.message) fn(msg, from)
      },
    }
    panels.set(copy, panel)
    for (const fn of on.connect) fn(from)
    return panel
  }
  return { handle, ctx, connect, hostHeard, panels }
}

// ---- invented meeting fixtures (Sam, Lena, Ruth, Tomas) ----
const WORDS = ['Nothing from me today.', 'Tomas, did the quote for the budget come back?', 'Yeah.', 'Lena, anything on the café order?', 'The quote is late, Ruth.']
function viewOf(n = 5, pass = 'p1') {
  const labels = ['Speaker 1', 'Speaker 2', 'Speaker 3']
  const lines = []
  for (let i = 0; i < n; i++) {
    const label = labels[i % 3]
    lines.push({ i, start: i * 4, end: i * 4 + 3, speaker: label === 'Speaker 2' ? 'Ruth' : label, label, text: WORDS[i % WORDS.length] + (i >= WORDS.length ? ' #' + i : ''), fix: null })
  }
  return {
    pass,
    labels: labels.map((label) => ({ label, name: label === 'Speaker 2' ? 'Ruth' : null, source: label === 'Speaker 2' ? 'you' : null })),
    lines,
    clips: { 'Speaker 1': [{ i: 0, start: 0, end: 3, seconds: 3, measured: true, ticked: false }] },
    suggested: [], rejected: [], known: ['Ruth', 'Tomas'], recognise: true, measured: true, modelChanged: false, audio: true,
  }
}
function stateOf(over = {}) {
  return {
    v: 1, meeting: { date: '2026-12-11 09:30', seconds: 1480, kind: 'transcript' }, busy: false, view: viewOf(), draft: null,
    analysis: null, prep: { state: 'none' }, audio: { ok: true, rate: 16000, seconds: 1480, parts: 148, gain: 1.5 }, notesSent: null, ...over,
  }
}

/** A page copy connected through the kit to a host page that holds `state`; returns the rig, the host page and a session. */
async function opened(state = stateOf(), opts = {}) {
  const rig = overlayRig()
  let current = state
  const page = makePage(rig.handle, { ctx: rig.ctx, project: () => current, tabs: { ids: ['notes', 'ask'], first: 'notes' } })
  page.set(current)
  const panel = rig.connect('c1', opts.access || 'owner')
  const s = Session.create({ panel, kit: ccKit })
  const events = []
  for (const e of ['init', 'status', 'state', 'delta', 'done', 'prep', 'goto', 'drawer']) s.on(e, (x) => events.push([e, x]))
  await flush()
  await flush()
  return { rig, page, panel, s, events, setCurrent: (x) => (current = x) }
}

// ---------------------------------------------------------------------------------------------------------------
// loading

test('page: the modules load as classic scripts in one page, in meeting.html\'s order', T_OPTS, () => {
  // Classic scripts share one global scope: two top-level \`const api\` would throw the second script out.
  const box = { console, atob, setTimeout, clearTimeout, setInterval, clearInterval }
  box.globalThis = box
  vm.createContext(box)
  for (const f of ['kit/dist/cc-kit.js', 'lib/fold.js', 'overlay/logic.js', 'overlay/session.js', 'overlay/player.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), box, { filename: f })
  }
  assert.equal(typeof box.ListenPageLogic.lineAt, 'function')
  assert.equal(typeof box.ListenSession.create, 'function')
  assert.equal(typeof box.ListenPlayer.create, 'function')
  assert.deepEqual([...box.ListenPageLogic.searchHits([{ i: 0, text: 'Café', speaker: 'Sam' }], null, [], 'cafe').lines.map((h) => h.i)], [0])
})

// ---------------------------------------------------------------------------------------------------------------
// logic

test('page: the line under a time', T_OPTS, () => {
  const lines = [{ start: 0 }, { start: 4 }, { start: 8.5 }, { start: 30 }]
  assert.equal(L.lineAt(lines, -1), -1)
  assert.equal(L.lineAt([], 3), -1)
  assert.equal(L.lineAt(lines, 0), 0)
  assert.equal(L.lineAt(lines, 3.99), 0)
  assert.equal(L.lineAt(lines, 4), 1)
  assert.equal(L.lineAt(lines, 8.49), 1)
  assert.equal(L.lineAt(lines, 8.5), 2)
  assert.equal(L.lineAt(lines, 29.9), 2, 'the silence after a line stays on it')
  assert.equal(L.lineAt(lines, 5000), 3)
  const many = Array.from({ length: 2700 }, (_, k) => ({ start: k * 5 }))
  assert.equal(L.lineAt(many, 5 * 1234 + 2), 1234)
})

test('page: follow (read-along stops on the person\'s scroll or a query, resumes from Back to or the next play)', T_OPTS, () => {
  let f = L.followState(undefined, { type: 'tick' })
  assert.deepEqual([f.follow, f.pill], [true, false])
  f = L.followState(f, { type: 'play' })
  assert.deepEqual([f.follow, f.pill, f.playing], [true, false, true])
  f = L.followState(f, { type: 'userScroll' })
  assert.deepEqual([f.follow, f.pill], [false, true], 'a scroll while playing stops following and shows Back to')
  for (const type of ['tick', 'tick']) f = L.followState(f, { type })
  assert.deepEqual([f.follow, f.pill], [false, true], 'time passing never resumes it')
  f = L.followState(f, { type: 'back' })
  assert.deepEqual([f.follow, f.pill], [true, false])
  f = L.followState(f, { type: 'userScroll' })
  f = L.followState(f, { type: 'pause' })
  assert.deepEqual([f.follow, f.pill, f.playing], [false, false, false], 'no pill while paused')
  f = L.followState(f, { type: 'seek' })
  assert.equal(f.follow, false, 'a seek while paused is not a play')
  f = L.followState(f, { type: 'play' })
  assert.deepEqual([f.follow, f.pill], [true, false], 'the next play follows again (a line click is a play)')
  f = L.followState(f, { type: 'query', on: true })
  assert.deepEqual([f.follow, f.pill], [false, true], 'typing a query stops following; Back to shows while playing')
  f = L.followState(f, { type: 'query', on: false })
  assert.deepEqual([f.follow, f.pill], [false, true], 'clearing the query does not resume')
  f = L.followState(f, { type: 'query', on: true })
  f = L.followState(f, { type: 'play' })
  assert.equal(f.follow, true, 'a play follows again, query or not')
  f = L.followState(f, { type: 'userScroll' })
  f = L.followState(f, { type: 'seek' })
  assert.equal(f.follow, true, 'a seek while playing plays from there: it follows')
  const paused = L.followState(undefined, { type: 'userScroll' })
  assert.deepEqual([paused.follow, paused.pill], [false, false])
})

test('page: search, every word, folded, hides nothing', T_OPTS, () => {
  const lines = [
    { i: 0, label: 'Speaker 1', speaker: 'Speaker 1', text: 'Nothing from me today.' },
    { i: 1, label: 'Speaker 2', speaker: 'Ruth', text: 'Tomas, did the QUOTE for the budget come back?' },
    { i: 2, label: 'Speaker 3', speaker: 'Speaker 3', text: 'Lena, anything on the Café order?' },
    { i: 3, label: 'Speaker 2', speaker: 'Ruth', text: 'The quote is late.' },
  ]
  const topics = [{ title: 'Budget and quotes', t: 0, line: 0 }, { title: 'Status', t: 30, line: 3 }]
  let r = L.searchHits(lines, null, topics, 'budget quote')
  assert.deepEqual(r.lines.map((h) => h.i), [1], 'every word must appear in the line')
  assert.deepEqual(r.lines[0].ranges, [[15, 20], [29, 35]], 'ranges index the words as shown')
  assert.deepEqual(r.lines[0].ranges.map(([a, b]) => lines[1].text.slice(a, b)), ['QUOTE', 'budget'])
  assert.deepEqual(r.topics, [0], 'a topic title is its own hit')
  assert.equal(r.count, 2)
  r = L.searchHits(lines, null, topics, 'cafe')
  assert.deepEqual(r.lines.map((h) => h.i), [2], 'accents and case are folded')
  assert.equal(lines[2].text.slice(...r.lines[0].ranges[0]), 'Café')
  r = L.searchHits(lines, null, topics, 'ruth late')
  assert.deepEqual(r.lines.map((h) => h.i), [3], "the speaker's shown name counts")
  assert.deepEqual(r.lines[0].ranges, [[13, 17]])
  // The name each line shows: a line moved to another speaker is searched under that name, not its label's.
  const moved = lines.map((l) => (l.i === 3 ? { ...l, speaker: 'Tomas' } : l))
  assert.deepEqual(L.searchHits(moved, null, topics, 'tomas late').lines.map((h) => h.i), [3])
  assert.deepEqual(L.searchHits(moved, null, topics, 'ruth').lines.map((h) => h.i), [1], 'not under the label\'s other name')
  // The page's own row names (a left line shows its label, "Speaker 2?"), one per line.
  const byLine = (l) => (l.i === 1 ? 'Jan' : l.speaker)
  assert.deepEqual(L.searchHits(lines, byLine, topics, 'jan budget').lines.map((h) => h.i), [1], 'a function gives the shown name per line')
  assert.deepEqual(L.searchHits(lines, { 1: 'Jan' }, topics, 'jan budget').lines.map((h) => h.i), [1], 'an object by line index')
  const labelMap = { 'Speaker 2': 'Pia' } // keyed by label: not a row's name, so each line keeps its own
  assert.deepEqual(L.searchHits(moved, labelMap, topics, 'pia').lines.map((h) => h.i), [])
  assert.deepEqual(L.foldFilter(lines, 'Jan', byLine), [{ fold: [0, 0], n: 1 }, { show: 1 }, { fold: [2, 3], n: 2 }], 'the filter by the same names')
  r = L.searchHits(lines, null, topics, '   ')
  assert.deepEqual([r.count, r.lines.length, r.topics.length], [0, 0, 0])
  // Search hides nothing: lines folded away by the speaker filter are still searched and counted.
  const shown = L.foldFilter(lines, 'Ruth')
  assert.deepEqual(shown, [{ fold: [0, 0], n: 1 }, { show: 1 }, { fold: [2, 2], n: 1 }, { show: 3 }])
  assert.deepEqual(L.searchHits(lines, null, [], 'nothing').lines.map((h) => h.i), [0])
  assert.deepEqual(L.foldFilter(lines, null), lines.map((l) => ({ show: l.i })))
})

// ---------------------------------------------------------------------------------------------------------------
// session

test('page: session joins a chunked kit state and greets', T_OPTS, async () => {
  const big = stateOf({ view: viewOf(9000) }) // well over one page message: the kit sends it in chunks
  assert.ok(JSON.stringify(big).length > 1000000)
  const { s, events } = await opened(big)
  assert.equal(events.find(([e]) => e === 'init')[1].access, 'owner')
  assert.equal(s.state().view.lines.length, 9000)
  assert.equal(s.state().status, 'ready')
  assert.ok(events.some(([e]) => e === 'state'))
})

test('page: deltas replace changed lines whole, keep the text, drop another pass', T_OPTS, async () => {
  const st = stateOf()
  st.view.lines[2].doubt = true
  const { page, s, events } = await opened(st)
  page.each({ type: 'listen.delta', pass: 'p1', lines: [{ i: 2, start: 8, end: 11, speaker: 'Lena', label: 'Speaker 3', fix: { name: 'Lena' } }], labels: [{ label: 'Speaker 3', name: 'Lena', source: 'you' }], busy: true })
  await flush()
  const l2 = s.state().view.lines[2]
  assert.equal(l2.speaker, 'Lena')
  assert.equal(l2.doubt, undefined, 'a cleared doubt is gone (the line is replaced, not merged)')
  assert.equal(l2.text, st.view.lines[2].text, 'the text stays the state\'s')
  assert.equal(s.state().view.labels.length, 1, 'labels replaced whole')
  assert.equal(s.state().busy, true)
  const d = events.filter(([e]) => e === 'delta').pop()[1]
  assert.deepEqual(d.lines, [2])
  assert.equal(d.labels, true)
  assert.equal(d.clips, false)
  page.each({ type: 'listen.delta', pass: 'p0', lines: [{ i: 0, start: 0, end: 3, speaker: 'Sam', label: 'Speaker 1', fix: null }] })
  await flush()
  assert.equal(s.state().view.lines[0].speaker, 'Speaker 1', 'a delta of another pass changes nothing')
  page.each({ type: 'listen.delta', pass: 'p1', lines: [{ i: 99, start: 0, end: 1, speaker: 'x', label: 'Speaker 1' }] })
  await flush()
  assert.equal(s.state().view.lines.length, 5, 'a line outside the view is dropped')
})

test('page: a late copy draws from kit state alone (no delta missed)', T_OPTS, async () => {
  const st = stateOf({ view: viewOf(9000) })
  assert.ok(JSON.stringify(st).length > 1000000, 'chunked, as a long meeting is')
  const o = await opened(st)
  const delta = { type: 'listen.delta', pass: 'p1', lines: [{ i: 7, start: 28, end: 31, speaker: 'Tomas', label: 'Speaker 2', fix: { name: 'Tomas' } }], suggested: [{ label: 'Speaker 3', name: 'Lena', quote: 'Lena, anything', time: 12, line: 3 }] }
  o.page.each(delta)
  // The host's current state, as its project() returns it to a copy that connects now.
  const now = JSON.parse(JSON.stringify(st))
  const { type, pass, ...rest } = delta
  now.view.lines[7] = { ...rest.lines[0], text: now.view.lines[7].text }
  now.view.suggested = rest.suggested
  o.setCurrent(now)
  const late = o.rig.connect('c2')
  const s2 = Session.create({ panel: late, kit: ccKit })
  await flush()
  await flush()
  const plain = (x) => JSON.parse(JSON.stringify(x)) // a chunked state is parsed in the kit's realm
  assert.deepEqual(plain(s2.state().view), plain(o.s.state().view))
  assert.equal(s2.state().view.lines[7].speaker, 'Tomas')
})

test('page: refusals surface as an event, never silence', T_OPTS, async () => {
  const { s, events, rig, page } = await opened()
  const req = s.name({ label: 'Speaker 3', name: 'Lena' })
  const sent = rig.hostHeard.map(([m]) => m).find((m) => m.type === 'listen.name')
  assert.deepEqual(sent, { type: 'listen.name', req, pass: 'p1', scope: 'label', label: 'Speaker 3', name: 'Lena' })
  page.post('c1', { type: 'listen.done', req, kind: 'name', ok: false, text: 'Not while it transcribes.', reason: 'busy' })
  await flush()
  const done = events.filter(([e]) => e === 'done').map(([, d]) => d)
  assert.deepEqual(done[0], { req, kind: 'name', ok: false, text: 'Not while it transcribes.', reason: 'busy' })
  // The session's own refusals come the same way: a bad argument, a line outside the view.
  const r2 = s.fix({ index: 99, to: 'me' })
  const r3 = s.tick({ index: 1, on: 'yes' })
  await flush()
  const mine = events.filter(([e]) => e === 'done').map(([, d]) => d).filter((d) => d.req === r2 || d.req === r3)
  assert.equal(mine.length, 2)
  for (const d of mine) assert.deepEqual([d.ok, d.reason], [false, 'invalid'])
  assert.equal(rig.hostHeard.filter(([m]) => m.type === 'listen.fix' || m.type === 'listen.tick').length, 0, 'nothing posted')
  // The player's asks carry the epoch; a clip carries the state's pass, never one the page made up.
  const rp = s.request('play', { epoch: 4, index: 2 })
  const rc = s.request('clip', { epoch: 4, index: 1 })
  const asks = rig.hostHeard.map(([m]) => m).filter((m) => m.type === 'listen.play' || m.type === 'listen.clip')
  assert.deepEqual(asks, [{ type: 'listen.play', req: rp, epoch: 4, index: 2 }, { type: 'listen.clip', req: rc, pass: 'p1', epoch: 4, index: 1 }])
  // A malformed done from the host is dropped, not passed on.
  page.post('c1', { type: 'listen.done', req: 'x', kind: 'name', ok: 'no' })
  await flush()
  assert.equal(events.filter(([e]) => e === 'done').length, 3)
})

test('page: a draft window refuses naming before posting', T_OPTS, async () => {
  const { s, events, rig } = await opened(stateOf({ meeting: { date: 'x', seconds: 60, kind: 'draft' }, view: null, draft: { lines: [{ i: 0, start: 0, end: 2, speaker: 'Me', text: 'Hello.' }] } }))
  const reqs = [s.name({ label: 'Speaker 1', name: 'Sam' }), s.forget({ label: 'Speaker 1' }), s.fix({ index: 0, to: 'echo' }), s.tick({ index: 0, on: true }), s.reject({ label: 'Speaker 1', name: 'Sam' }), s.prepare()]
  await flush()
  const done = events.filter(([e]) => e === 'done').map(([, d]) => d)
  assert.deepEqual(done.map((d) => d.req), reqs)
  assert.ok(done.every((d) => d.ok === false && d.reason === 'invalid'))
  assert.equal(rig.hostHeard.filter(([m]) => typeof m.type === 'string' && m.type.startsWith('listen.')).length, 0)
  s.transcribe()
  assert.equal(rig.hostHeard.filter(([m]) => m.type === 'listen.transcribe').length, 1, 'a draft can still be transcribed')
})

test('page: goto once per seq, from the kit state on open and from listen.goto', T_OPTS, async () => {
  const { s, events, page } = await opened(stateOf({ goto: { seq: 1, index: 3, query: 'quote' } }))
  const gotos = () => events.filter(([e]) => e === 'goto').map(([, g]) => g)
  assert.deepEqual(gotos(), [{ seq: 1, index: 3, query: 'quote' }])
  page.set(stateOf({ goto: { seq: 1, index: 3, query: 'quote' } }))
  await flush()
  assert.equal(gotos().length, 1, 'the same seq again (a state replayed) is not a second jump')
  page.post('c1', { type: 'listen.goto', seq: 2, index: 4 })
  page.post('c1', { type: 'listen.goto', seq: 2, index: 4 })
  page.post('c1', { type: 'listen.goto', seq: 3, index: 400 })
  await flush()
  assert.deepEqual(gotos(), [{ seq: 1, index: 3, query: 'quote' }, { seq: 2, index: 4 }], 'once per seq; an index outside the lines is dropped')
  assert.ok(s.state())
})

test('page: prep updates the state; retry asks the kit again', T_OPTS, async () => {
  const { s, events, page, rig } = await opened()
  const analysis = { version: 1, pass: 'p1', title: 'Budget', summary: 'Short.', topics: [], decisions: [], actions: [], extra: [] }
  page.post('c1', { type: 'listen.prep', prep: { state: 'done' }, analysis })
  page.post('c1', { type: 'listen.prep', prep: 'nope' })
  await flush()
  const preps = events.filter(([e]) => e === 'prep').map(([, x]) => x)
  assert.equal(preps.length, 1, 'a malformed prep is dropped')
  assert.deepEqual(s.state().prep, { state: 'done' })
  assert.equal(s.state().analysis.title, 'Budget')
  page.post('c1', { type: 'listen.prep', prep: { state: 'running' } })
  await flush()
  assert.equal(s.state().analysis.title, 'Budget', 'no analysis key keeps the last one')
  let retried = 0
  page.fail('Could not read.', { retry: () => retried++ })
  await flush()
  s.retry()
  await flush()
  assert.equal(retried, 1)
  assert.ok(rig.hostHeard.some(([m]) => m.type === 'cc-kit.retry'))
})

test('page: kit status and the drawer pass through', T_OPTS, async () => {
  const { s, events, page } = await opened()
  page.loading()
  await flush()
  page.fail('Could not read the meeting.', { retry: () => {} })
  await flush()
  page.drawer({ view: 'desktop' }, { tab: 'ask', toggle: true })
  await flush()
  const st = events.filter(([e]) => e === 'status').map(([, x]) => x.status)
  assert.deepEqual(st.slice(-2), ['loading', 'failed'])
  assert.equal(s.state().status, 'failed')
  assert.deepEqual({ ...events.filter(([e]) => e === 'drawer').pop()[1] }, { toggle: true, tab: 'ask' }) // made in the kit's realm
})

// ---------------------------------------------------------------------------------------------------------------
// player

/** A fake Web Audio and a manual clock: currentTime and Date both move only by advance(). */
function audioRig() {
  const clock = { t: 0, timers: [], seq: 0 }
  const made = []
  class FakeContext {
    constructor(opts) {
      this.sampleRate = opts && opts.sampleRate ? opts.sampleRate : 48000
      this.outputLatency = 0.02
      this.baseLatency = 0.01
      this.state = 'suspended'
      this.sources = []
      this.destination = {}
      this.resumed = 0
      made.push(this)
    }
    get currentTime() {
      return clock.t
    }
    resume() {
      this.resumed++
      this.state = 'running'
      return Promise.resolve()
    }
    close() {
      this.state = 'closed'
      return Promise.resolve()
    }
    createBuffer(ch, n, rate) {
      return { duration: n / rate, length: n, copyToChannel() {}, getChannelData: () => new Float32Array(n) }
    }
    createBufferSource() {
      const src = { connect() {}, start: (when, off = 0) => Object.assign(src, { when, off, started: true }), stop: () => (src.stopped = true), onended: null }
      this.sources.push(src)
      return src
    }
  }
  const timers = {
    now: () => clock.t * 1000,
    setTimeout: (fn, ms) => (clock.timers.push({ id: ++clock.seq, at: clock.t + ms / 1000, fn }), clock.seq),
    clearTimeout: (id) => (clock.timers = clock.timers.filter((x) => x.id !== id)),
    setInterval: (fn, ms) => (clock.timers.push({ id: ++clock.seq, at: clock.t + ms / 1000, fn, every: ms / 1000 }), clock.seq),
    clearInterval: (id) => (clock.timers = clock.timers.filter((x) => x.id !== id)),
  }
  /** Moves time to `t`, running due timers and ending sources whose time is up, in time order. */
  const advanceTo = (t) => {
    let guard = 0
    for (;;) {
      if (++guard > 100000) throw new Error('advance looped')
      const ctx = made[made.length - 1]
      const ends = ctx ? ctx.sources.filter((s) => s.started && !s.stopped && !s.ended && s.when + (s.buffer ? s.buffer.duration - s.off : 0) <= t) : []
      const due = clock.timers.filter((x) => x.at <= t)
      const nextEnd = ends.length ? Math.min(...ends.map((s) => s.when + s.buffer.duration - s.off)) : Infinity
      const nextTimer = due.length ? Math.min(...due.map((x) => x.at)) : Infinity
      if (nextEnd === Infinity && nextTimer === Infinity) break
      if (nextEnd <= nextTimer) {
        const s = ends.find((x) => x.when + x.buffer.duration - x.off === nextEnd)
        clock.t = Math.max(clock.t, nextEnd)
        s.ended = true
        if (s.onended) s.onended()
      } else {
        const x = due.find((y) => y.at === nextTimer)
        clock.t = Math.max(clock.t, nextTimer)
        if (x.every) x.at += x.every
        else clock.timers = clock.timers.filter((y) => y !== x)
        x.fn()
      }
    }
    clock.t = Math.max(clock.t, t)
  }
  return { clock, made, FakeContext, timers, advanceTo, ctx: () => made[made.length - 1] }
}

/** A fake session for the player: state() with audio, request() recorded, on('part' | 'clipAudio' | 'state' | 'done'). */
function fakeSession(audio = { ok: true, rate: 16000, seconds: 95, parts: 10, gain: 1 }, view = viewOf(5)) {
  const fns = {}
  const asked = []
  let req = 0
  let model = { access: 'owner', meeting: { kind: 'transcript' }, view, draft: null, audio }
  return {
    asked,
    auto: false,
    onAsk: null,
    state: () => model,
    setState(next) {
      model = { ...model, ...next }
      for (const fn of fns.state || []) fn(model)
    },
    on(e, fn) {
      ;(fns[e] = fns[e] || []).push(fn)
      return () => (fns[e] = fns[e].filter((x) => x !== fn))
    },
    request(kind, fields) {
      if (asked.length > 1000) throw new Error('the player asked more than 1000 times')
      const a = { kind, req: ++req, ...fields }
      asked.push(a)
      if (this.onAsk) this.onAsk(a)
      return req
    },
    emit(e, x) {
      for (const fn of fns[e] || []) fn(x)
    },
  }
}

const pcm = (seconds, rate = 16000) => Buffer.alloc(Math.round(seconds * rate) * 2).toString('base64')
const partFor = (a, audio, over = {}) => {
  const seconds = audio.hostSeconds || audio.seconds // the file as the host reads it now
  if (a.index * 10 >= seconds) return { type: 'listen.part', epoch: a.epoch, index: a.index, error: 'range', message: 'Past the end.' }
  const len = Math.min(10, seconds - a.index * 10)
  return { type: 'listen.part', epoch: a.epoch, index: a.index, rate: audio.rate, data: pcm(len, audio.rate), last: (a.index + 1) * 10 >= seconds, ...over }
}

function playerRig(audio) {
  const ar = audioRig()
  const sess = fakeSession(audio)
  const p = Player.create({ session: sess, AudioContext: ar.FakeContext, timers: ar.timers })
  const states = []
  p.on('state', (x) => states.push(x))
  const errors = []
  p.on('error', (x) => errors.push(x))
  let inFlight = 0
  let rateErrors = 0
  const hostAsks = []
  sess.onAsk = (a) => {
    if (a.kind !== 'play') return
    const open = sess.asked.filter((x) => x.kind === 'play' && !x.answered && x.epoch === a.epoch).length
    inFlight = Math.max(inFlight, open)
    if (!sess.auto) return
    // The host's cap as lib/window.js keeps it: at most 30 part asks per copy in any 10 s, past it a 'rate' error.
    // Counted as rateOk counts: only the asks it let through, over the last 10 s.
    const t = ar.clock.t
    const recent = hostAsks.filter((x) => t - x < 10)
    if (recent.length >= 30) {
      rateErrors++
      ar.timers.setTimeout(() => answer((x) => x === a, { error: 'rate', data: undefined, rate: undefined }), 5)
      return
    }
    hostAsks.push(t)
    ar.timers.setTimeout(() => answer((x) => x === a), sess.delay || 50)
  }
  const answer = (filter = () => true, over) => {
    const pending = sess.asked.filter((a) => a.kind === 'play' && !a.answered && filter(a))
    for (const a of pending) {
      a.answered = true
      sess.emit('part', partFor(a, sess.state().audio, over))
    }
    return pending.length
  }
  return { ar, sess, p, states, errors, answer, plays: () => sess.asked.filter((a) => a.kind === 'play'), maxInFlight: () => inFlight, rateErrors: () => rateErrors }
}

test('page: player queue (the part needed first, two ahead once it plays, back to back, at the recording rate)', T_OPTS, () => {
  const { ar, p, sess, answer, plays, maxInFlight } = playerRig()
  assert.equal(p.state().play, 'paused')
  p.play(0)
  assert.equal(ar.made.length, 1, 'the context is made inside the call (the gesture)')
  assert.equal(ar.ctx().sampleRate, 16000)
  assert.ok(ar.ctx().resumed >= 1)
  assert.deepEqual(plays().map((a) => a.index), [0], 'only the part needed now: a person skipping asks one part per stop')
  assert.equal(p.state().play, 'loading')
  answer()
  assert.equal(p.state().play, 'playing')
  ar.advanceTo(0.9)
  assert.deepEqual(plays().map((a) => a.index), [0], 'nothing ahead before a second of sound')
  ar.advanceTo(1.3)
  assert.deepEqual(plays().map((a) => a.index), [0, 1, 2], 'then two parts ahead (20 s)')
  answer()
  const starts = ar.ctx().sources.map((s) => s.when)
  assert.ok(Math.abs(starts[1] - starts[0] - 10) < 1e-9 && Math.abs(starts[2] - starts[1] - 10) < 1e-9, 'back to back')
  ar.advanceTo(starts[0] + 10.3)
  assert.deepEqual(plays().map((a) => a.index), [0, 1, 2, 3], 'part 0 ended: part 3 asked')
  sess.auto = true
  answer()
  ar.advanceTo(200)
  assert.equal(p.state().play, 'paused', 'the last part ended')
  assert.ok(Math.abs(p.position() - 95) < 0.1)
  assert.deepEqual(plays().map((a) => a.index), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 'each part asked once, never past the last')
  assert.ok(maxInFlight() <= 2, 'never more than two asks awaited')
  assert.equal(p.state().underruns, 0)
  const ends = ar.ctx().sources.map((s) => [s.when, s.when + s.buffer.duration - s.off])
  for (let k = 1; k < ends.length; k++) assert.ok(Math.abs(ends[k][0] - ends[k - 1][1]) < 1e-9, 'no gap and no overlap at any join')
  p.play()
  assert.equal(plays().pop().index, 0, 'play from the end starts again at 0')
})

test('page: player, a first part with under 3 s left asks the next at once', T_OPTS, () => {
  const { p, plays } = playerRig()
  p.play(8)
  assert.deepEqual(plays().map((a) => a.index), [0, 1])
  const q = playerRig()
  q.p.play(6.9)
  assert.deepEqual(q.plays().map((a) => a.index), [0])
})

test('page: player, a slow host never has more than two asks awaited, none asked twice', T_OPTS, () => {
  const { ar, p, sess, plays, maxInFlight } = playerRig()
  sess.auto = true
  sess.delay = 2500 // inside the stall time, but slow
  p.play(0)
  ar.advanceTo(200)
  assert.equal(p.state().play, 'paused', 'played to the end')
  assert.ok(Math.abs(p.position() - 95) < 0.1)
  assert.ok(maxInFlight() <= 2, 'at most two awaited at any ask: ' + maxInFlight())
  assert.equal(new Set(plays().map((a) => a.index)).size, plays().length, 'no part asked twice')
})

test('page: player, seeks are debounced (one ask when the scrubber rests)', T_OPTS, () => {
  const { ar, p, plays, answer } = playerRig()
  p.play(0)
  answer()
  const before = plays().length
  for (const t of [20, 25, 30, 35, 40]) {
    p.seek(t)
    ar.advanceTo(ar.clock.t + 0.03)
  }
  assert.equal(plays().length, before, 'nothing asked while seeks keep coming')
  assert.ok(Math.abs(p.position() - 40) < 1e-9, 'the position moves at once')
  ar.advanceTo(ar.clock.t + 0.2)
  assert.deepEqual(plays().slice(before).map((a) => a.index), [4], 'one ask, for where it rested')
})

test("page: player, a person skipping by keys never meets the host's cap", T_OPTS, () => {
  const { ar, p, sess, plays, rateErrors, states } = playerRig({ ok: true, rate: 16000, seconds: 3600, parts: 360, gain: 1 })
  sess.auto = true
  p.play(0)
  ar.advanceTo(2)
  // Taps of Shift+→ / → as a person goes: just slower than the seek rest (160 ms) for 20 s, every 250 ms for 20 s,
  // then every 400 ms for 20 s; each tap asks once the rest is over, so only the player's own budget keeps the count.
  let t = 0
  for (const [gap, n] of [[0.16, 125], [0.25, 80], [0.4, 50]]) {
    for (let k = 0; k < n; k++) {
      t += 5
      p.seek(t)
      ar.advanceTo(ar.clock.t + gap)
    }
  }
  ar.advanceTo(ar.clock.t + 3)
  assert.equal(rateErrors(), 0, 'the host never refused an ask for its rate')
  assert.ok(!states.some((s) => s.play === 'stopped'), 'never stopped')
  assert.equal(p.state().play, 'playing', 'plays where the person stopped skipping')
  assert.ok(Math.abs(p.position() - (t + 3 - 0.05)) < 1.2, 'at the last place, ' + p.position() + ' vs ' + t)
  assert.ok(plays().length < 200, 'fewer asks than seeks: ' + plays().length)
})

test('page: player, after a burst of taps the sound comes within a second of the last', T_OPTS, () => {
  for (const [start, gap, n] of [[0, 0.16, 26], [7.6, 0.16, 30], [0, 0.25, 30]]) {
    const { ar, p, sess, rateErrors } = playerRig({ ok: true, rate: 16000, seconds: 3600, parts: 360, gain: 1 })
    sess.auto = true
    let t = start
    p.play(t)
    ar.advanceTo(2)
    for (let k = 0; k < n; k++) {
      t += 5
      p.seek(t)
      ar.advanceTo(ar.clock.t + gap)
    }
    const stop = ar.clock.t
    ar.advanceTo(stop + 1)
    assert.equal(p.state().play, 'playing', 'sound within 1 s of the last tap (from ' + start + ', every ' + gap + ' s)')
    assert.equal(rateErrors(), 0)
  }
})

test('page: player, Play at the end of a live recording stays at the end and plays what came since', T_OPTS, () => {
  const audio = { ok: true, rate: 16000, seconds: 30, parts: 3, gain: 1 }
  const { ar, p, sess, plays, errors } = playerRig(audio)
  sess.setState({ meeting: { kind: 'draft' }, busy: true }) // a live draft: still being recorded
  sess.auto = true
  p.play(25)
  ar.advanceTo(10)
  assert.equal(p.state().play, 'paused')
  assert.ok(Math.abs(p.position() - 30) < 0.1)
  // Nothing new yet: Play asks at the end, finds nothing, and stays there.
  const before = plays().length
  p.play()
  ar.advanceTo(11)
  assert.deepEqual(plays().slice(before).map((a) => a.index), [3], 'asked from the end, never from 0:00')
  assert.equal(p.state().play, 'paused')
  assert.ok(Math.abs(p.position() - 30) < 0.1)
  assert.equal(errors.length, 0)
  // 15 s more recorded: Play goes on from where it ended.
  audio.hostSeconds = 45
  p.play()
  ar.advanceTo(12)
  assert.equal(p.state().play, 'playing')
  assert.ok(p.position() >= 30 && p.position() < 32, 'from the old end: ' + p.position())
  ar.advanceTo(40)
  assert.equal(p.state().play, 'paused')
  assert.ok(Math.abs(p.position() - 45) < 0.1)
  // Play again with nothing new, past the length it was opened with: it stays at 45, not back at 30.
  p.play()
  ar.advanceTo(41)
  assert.equal(p.state().play, 'paused')
  assert.ok(Math.abs(p.position() - 45) < 0.1, 'stays at the end it reached: ' + p.position())
  // A finished meeting (a transcript) at its end still starts again from 0:00.
  sess.setState({ meeting: { kind: 'transcript' } })
  p.play()
  assert.equal(plays().pop().index, 0)
})

test('page: player, Play at the end of a stopped draft starts again from 0:00, like a transcript', T_OPTS, () => {
  // An untranscribed meeting whose recording stopped: a draft, no longer busy. Its end does not move.
  const { ar, p, sess, plays, errors } = playerRig({ ok: true, rate: 16000, seconds: 30, parts: 3, gain: 1 })
  sess.setState({ meeting: { kind: 'draft' }, busy: false })
  sess.auto = true
  p.play(25)
  ar.advanceTo(10)
  assert.equal(p.state().play, 'paused')
  assert.ok(Math.abs(p.position() - 30) < 0.1)
  const before = plays().length
  p.play()
  ar.advanceTo(11)
  assert.equal(plays().slice(before)[0].index, 0, 'from 0:00, never past the end')
  assert.equal(p.state().play, 'playing')
  assert.ok(p.position() < 2, 'plays from the start: ' + p.position())
  assert.equal(errors.length, 0)
  // Recording again (busy): the end is live once more, and Play there asks from the end.
  p.play(30)
  ar.advanceTo(20)
  sess.setState({ busy: true })
  const at = plays().length
  p.play()
  ar.advanceTo(21)
  assert.deepEqual(plays().slice(at).map((a) => a.index), [3], 'a live end asks from the end')
})

test('page: player, the length grows with the recording (for the scrubber and the time label)', T_OPTS, () => {
  const { ar, p, sess } = playerRig({ ok: true, rate: 16000, seconds: 30, parts: 3, gain: 1, hostSeconds: 55 })
  const seen = []
  p.on('length', (x) => seen.push(x))
  assert.equal(p.length(), 30, 'the length it was opened with')
  sess.auto = true
  p.play(25)
  ar.advanceTo(80)
  assert.equal(p.length(), 55)
  assert.deepEqual(seen.map((x) => x.seconds), [40, 50, 55], 'once per growth, never for the opened length')
})

test('page: player, a play with nothing left to schedule ends paused, not loading', T_OPTS, () => {
  // A grown recording (55 s, opened at 30) played to its end, then played from 52 while the host answers 'range'
  // for that part: nothing of this play was scheduled, so it ends at once instead of waiting in 'loading'.
  const audio = { ok: true, rate: 16000, seconds: 30, parts: 3, gain: 1, hostSeconds: 55 }
  const { ar, p, sess } = playerRig(audio)
  sess.auto = true
  p.play(25)
  ar.advanceTo(80)
  audio.hostSeconds = 50
  p.play(52)
  ar.advanceTo(81)
  assert.equal(p.state().play, 'paused')
})

test('page: player, a grown recording can be sought to its real end after it finished', T_OPTS, () => {
  const { ar, p, sess } = playerRig({ ok: true, rate: 16000, seconds: 30, parts: 3, gain: 1, hostSeconds: 55 })
  sess.auto = true
  p.play(25)
  ar.advanceTo(80)
  assert.ok(Math.abs(p.position() - 55) < 0.1)
  p.seek(53)
  assert.ok(Math.abs(p.position() - 53) < 1e-9, 'the seek is not cut at the last not-last part (50 s)')
})

test('page: player, a growing recording plays on past the end it was opened with', T_OPTS, () => {
  const audio = { ok: true, rate: 16000, seconds: 30, parts: 3, gain: 1, hostSeconds: 55 }
  const { ar, p, sess, plays } = playerRig(audio)
  sess.auto = true
  p.play(25)
  ar.advanceTo(80)
  assert.deepEqual(plays().map((a) => a.index), [2, 3, 4, 5], 'asked on until a part said last')
  assert.equal(p.state().play, 'paused', 'ended at the last part, not stopped')
  assert.ok(Math.abs(p.position() - 55) < 0.1)
  // Past the end it was opened with, 'range' means the recording ends there: what is scheduled plays out, then paused.
  const q = playerRig({ ok: true, rate: 16000, seconds: 30, parts: 3, gain: 1 })
  q.p.play(25)
  q.answer((a) => a.index === 2, { last: false })
  q.ar.advanceTo(1.3)
  const a3 = q.plays().find((a) => a.index === 3)
  assert.ok(a3, 'asked past the end it was opened with')
  a3.answered = true
  q.sess.emit('part', { type: 'listen.part', epoch: a3.epoch, index: 3, error: 'range', message: 'Past the end.' })
  assert.equal(q.p.state().play, 'playing', 'the sound already scheduled plays out')
  q.ar.advanceTo(8)
  assert.equal(q.p.state().play, 'paused')
  assert.ok(Math.abs(q.p.position() - 30) < 0.1)
  assert.equal(q.errors.length, 0)
  // Inside the end it was opened with, 'range' is a fault: Stopped, with a word.
  const g = playerRig({ ok: true, rate: 16000, seconds: 30, parts: 3, gain: 1, hostSeconds: 20 })
  g.sess.auto = true
  g.p.play(25)
  g.ar.advanceTo(1)
  assert.equal(g.p.state().play, 'stopped')
  assert.match(g.p.state().message, /Stopped/)
})

test('page: player, the line lights at the played line, never the one before (output latency)', T_OPTS, () => {
  const { ar, p, answer } = playerRig()
  const seen = []
  p.on('position', (x) => seen.push(x))
  p.playLine(1) // starts at 4 s
  answer()
  const s0 = ar.ctx().sources[0]
  ar.advanceTo(s0.when + 0.01)
  assert.ok(p.position() >= 4, 'not before the line that plays: ' + p.position())
  assert.equal(L.lineAt(viewOf(5).lines, p.position()), 1)
  ar.advanceTo(s0.when + 0.26)
  const after = seen.filter((x) => x.t >= 0 && seen.indexOf(x) > 0)
  assert.ok(after.length >= 1)
  assert.ok(after.every((x) => x.line === 1), JSON.stringify(after))
  assert.ok(p.position() >= 4)
})

test('page: player position, an offset inside the first part, output latency', T_OPTS, () => {
  const { ar, p, answer, plays } = playerRig()
  p.play(13.5)
  assert.deepEqual(plays().map((a) => a.index), [1])
  answer()
  const first = ar.ctx().sources[0]
  assert.equal(first.off, 3.5)
  ar.advanceTo(first.when + 2)
  assert.ok(Math.abs(p.position() - (15.5 - 0.02)) < 1e-6, 'part start + offset + elapsed - output latency')
  const pos = []
  p.on('position', (x) => pos.push(x))
  ar.advanceTo(first.when + 3)
  assert.ok(pos.length >= 2)
  assert.equal(pos[pos.length - 1].line, L.lineAt(viewOf(5).lines, pos[pos.length - 1].t))
})

test('page: player epochs (a seek drops late parts, even of an index it asks again)', T_OPTS, () => {
  const { ar, p, sess, answer, plays } = playerRig()
  p.play(10)
  const first = plays().slice()
  assert.deepEqual(first.map((a) => a.index), [1])
  p.seek(15)
  ar.advanceTo(ar.clock.t + 0.2)
  const second = plays().filter((a) => a.epoch > first[0].epoch)
  assert.deepEqual(second.map((a) => a.index), [1])
  sess.emit('part', partFor(first[0], sess.state().audio))
  assert.equal(ar.ctx().sources.length, 0, "an old epoch's part 1 is not the new part 1")
  answer((a) => a === second[0])
  assert.equal(ar.ctx().sources.length, 1)
  assert.equal(ar.ctx().sources[0].off, 5)
})

test('page: player, an error part stops at once', T_OPTS, () => {
  const { ar, p, sess, errors, answer, plays } = playerRig()
  p.play(0)
  answer()
  ar.advanceTo(1.3)
  assert.equal(p.state().play, 'playing')
  const a1 = plays().find((a) => a.index === 1)
  a1.answered = true
  sess.emit('part', { type: 'listen.part', epoch: a1.epoch, index: 1, error: 'gone', message: 'The audio files are gone.' })
  assert.equal(p.state().play, 'stopped')
  assert.ok(ar.ctx().sources[0].stopped, 'the sound stops at once')
  assert.match(p.state().message, /Stopped/)
  assert.equal(errors[0].reason, 'gone')
  answer()
  assert.equal(ar.ctx().sources.length, 1, 'a part of the stopped epoch plays nothing')
})

test('page: player, the 3 s stall', T_OPTS, () => {
  const { ar, p, answer } = playerRig()
  p.play(0)
  answer()
  ar.advanceTo(1.3) // parts 1 and 2 asked about now, never answered
  ar.advanceTo(4.0)
  assert.equal(p.state().play, 'playing')
  ar.advanceTo(4.6)
  assert.equal(p.state().play, 'stopped', 'an ask unanswered for 3 s')
  assert.match(p.state().message, /Try again/)
  const at = p.position()
  p.play()
  assert.ok(Math.abs(p.position() - at) < 0.05, 'Try again resumes at the position')
  assert.equal(p.state().play, 'loading')
})

test('page: player, a rate refusal is retried once after 1 s', T_OPTS, () => {
  const { ar, p, sess, plays } = playerRig()
  p.play(0)
  const a0 = plays()[0]
  a0.answered = true
  sess.emit('part', { type: 'listen.part', epoch: a0.epoch, index: 0, error: 'rate' })
  assert.equal(plays().length, 1)
  ar.advanceTo(0.95)
  assert.equal(plays().length, 1, 'not before the second is up')
  ar.advanceTo(1.3)
  assert.deepEqual(plays().map((a) => a.index), [0, 0], 'asked again once')
  const again = plays()[1]
  again.answered = true
  sess.emit('part', { type: 'listen.part', epoch: again.epoch, index: 0, error: 'rate' })
  assert.equal(p.state().play, 'stopped', 'a second refusal stops')
})

test("page: player, a rate-refused part waits out its backoff (a part's end does not ask it early)", T_OPTS, () => {
  const { ar, p, sess, answer, plays } = playerRig()
  p.play(9.5) // half a second left: parts 0 and 1 asked at once
  assert.deepEqual(plays().map((a) => a.index), [0, 1])
  answer((a) => a.index === 0)
  const a1 = plays()[1]
  a1.answered = true
  sess.emit('part', { type: 'listen.part', epoch: a1.epoch, index: 1, error: 'rate' })
  ar.advanceTo(0.9) // part 0 ended at 0.55
  assert.deepEqual(plays().map((a) => a.index), [0, 1], 'part 1 not asked again before its second is up')
  ar.advanceTo(1.3)
  assert.deepEqual(plays().map((a) => a.index), [0, 1, 1])
})

test('page: player, a refused ask (listen.done) counts only for its own req; rate there retries once', T_OPTS, () => {
  const { ar, p, sess, answer, plays } = playerRig()
  p.play(0)
  const old = plays().slice()
  p.seek(40)
  ar.advanceTo(ar.clock.t + 0.2)
  sess.emit('done', { req: old[0].req, kind: 'play', ok: false, text: 'Too many asks.', reason: 'limit' })
  assert.equal(p.state().play, 'loading', 'a refusal of an ask a seek abandoned changes nothing')
  assert.equal(answer((a) => a.epoch !== old[0].epoch), 1, 'the new ask is still awaited')
  assert.equal(p.state().play, 'playing')
  ar.advanceTo(ar.clock.t + 1.3) // two ahead asked
  const ask = plays().pop()
  assert.equal(ask.index, 6)
  sess.emit('done', { req: ask.req, kind: 'play', ok: false, text: '', reason: 'rate' })
  assert.equal(p.state().play, 'playing')
  ar.advanceTo(ar.clock.t + 1.05)
  const again = plays().pop()
  assert.deepEqual([again.index, again.req !== ask.req], [6, true], 'a rate refusal by done is asked again once')
  sess.emit('done', { req: again.req, kind: 'play', ok: false, text: 'Not now.', reason: 'rate' })
  assert.equal(p.state().play, 'stopped')
})

test('page: player, a seek to the end stays at the end', T_OPTS, () => {
  const { ar, p, plays } = playerRig()
  p.play(0)
  p.seek(95)
  ar.advanceTo(ar.clock.t + 0.2)
  assert.deepEqual(plays().slice(1).map((a) => a.index), [9], 'asks the last part, never 0 again')
  p.pause()
  p.seek(95)
  p.play()
  assert.equal(plays().pop().index, 0, 'play from the end (no time given) starts again at 0')
})

test('page: player, a part at another rate stops; no audio is none', T_OPTS, () => {
  const { p, answer } = playerRig()
  p.play(0)
  answer(() => true, { rate: 44100 })
  assert.equal(p.state().play, 'stopped')
  const none = playerRig({ ok: false, message: 'No recording to play.' })
  assert.equal(none.p.state().play, 'none')
  none.p.play(0)
  assert.equal(none.plays().length, 0)
  assert.equal(none.ar.made.length, 0)
})

test('page: player, an underrun is counted and the late part plays at once', T_OPTS, () => {
  const { ar, p, answer } = playerRig()
  p.play(9.5)
  answer((a) => a.index === 0)
  assert.equal(p.state().play, 'playing')
  ar.advanceTo(2)
  answer((a) => a.index === 1)
  assert.equal(p.state().underruns, 1)
  assert.equal(p.state().play, 'playing')
  const s1 = ar.ctx().sources[1]
  assert.ok(s1.when >= 2 && s1.when < 2.1, 'played as soon as it came, not at its missed slot')
})

test('page: player clips pause the meeting, share the epoch, end paused', T_OPTS, () => {
  const { ar, p, sess, answer } = playerRig()
  p.play(0)
  answer()
  p.playClip(2)
  const clip = sess.asked.find((a) => a.kind === 'clip')
  assert.equal(clip.index, 2)
  assert.equal(p.state().clip, 2)
  assert.notEqual(p.state().play, 'playing', 'the meeting is paused')
  const before = ar.ctx().sources.length
  sess.emit('clipAudio', { type: 'listen.clipAudio', epoch: clip.epoch - 1, index: 2, part: 0, parts: 1, rate: 16000, data: pcm(3) })
  assert.equal(ar.ctx().sources.length, before, "another epoch's clip is dropped")
  sess.emit('clipAudio', { type: 'listen.clipAudio', epoch: clip.epoch, index: 2, part: 0, parts: 1, rate: 16000, data: pcm(3) })
  assert.equal(ar.ctx().sources.length, before + 1)
  ar.advanceTo(ar.clock.t + 4)
  assert.equal(p.state().clip, null)
  assert.equal(p.state().play, 'paused', 'the meeting stays paused after a clip')
})
