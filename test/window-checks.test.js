'use strict'
// Checks of the meeting window as built, each from a run of the real window (a test cockpit, the fixture meetings of
// scripts/make-test-meeting.mjs) brought down to the smallest reproduction: what the person sees against design.md.
//  - Rows: a line the host left as `Speaker N` under a voice-named label (N.view: doubt why 'left') is drawn with the
//    label's name; design §3 says the "?" marks exactly that line, so it must read `Speaker N`. Ask and transcript.md
//    already say `Speaker N` for it; only the window says the name.
//  - The speaker box: a change made while the box is open (a tick, the Confirm that opens it) reaches the page as a
//    delta, and the open box keeps drawing the view from before it ("0 of 3 picked" after a tick, a fourth tick still
//    enabled; "Suggested by Claude: not a name until you confirm it" after Confirm). Reopening shows the right state.
const nodeTest = require('node:test')
// Every test has a time cap, so a red test fails in seconds even when a fake loops.
const test = (name, fn, ms = 5000) => nodeTest(name, { timeout: ms }, fn)
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { spawnSync } = require('node:child_process')

const ROOT = path.join(__dirname, '..')
const R = require('../overlay/rows.js')
const B = require('../overlay/box.js')
const S = require('../overlay/summary.js')
const RL = require('../overlay/rail.js')
const M = require('../overlay/meeting.js')
const LOGIC = require('../overlay/logic.js')
const N = require('../lib/naming.js')
const dom = () => import('./helpers/kit-fake-dom.mjs')

function loadKit() {
  const sandbox = { setTimeout, clearTimeout, setInterval, clearInterval }
  sandbox.globalThis = sandbox
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'kit', 'dist', 'cc-kit.js'), 'utf8'), sandbox)
  return sandbox.ccKit
}
const kit = loadKit()

// ---------- rows: the left line ----------

test('rows: a line the host left as Speaker N under a voice-named label reads Speaker N, with its "?"', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'listen-left-'))
  try {
    // The standard fixture with known voices: Speaker 3 is Ruth by voice, Speaker 4 Tomas, and two of their lines are
    // left as Speaker 3 / Speaker 4 because their own voice does not confirm the name (tone speech: no `say` needed).
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'make-test-meeting.mjs'), home, 'standard', '--speech', 'tone', '--known'], { encoding: 'utf8', timeout: 50000 })
    assert.equal(r.status, 0, r.stderr)
    const dir = path.join(home, '2026-12-11_093000')
    const view = N.view(dir, { voicesFile: path.join(home, 'voices.json'), meeting: path.basename(dir) })
    const left = view.lines.filter((l) => l.doubt && l.doubt.why === 'left')
    // Positive control: the fixture does produce left lines under named labels (else this test proves nothing).
    assert.ok(left.length >= 2, 'the fixture has left lines')
    for (const l of left) assert.ok(view.labels.find((x) => x.label === l.label && x.name), l.label + ' is named')
    for (const l of left) {
      const row = M.rowOf(l, view, (label) => B.shownName(view, label), () => false, null)
      assert.equal(row.doubt, true, 'the "?" is drawn')
      assert.equal(row.who, l.speaker, 'line ' + l.i + ': drawn "' + row.who + '", the host says "' + l.speaker + '"')
    }
    // A line of the same label that the voice confirms keeps the name (the rule must not unname the whole label).
    const kept = view.lines.find((l) => l.label === left[0].label && !l.doubt)
    assert.equal(M.rowOf(kept, view, (label) => B.shownName(view, label), () => false, null).who, B.shownName(view, kept.label))
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
}, 60000)

// ---------- the speaker box follows the host's changes ----------

const VIEW = {
  pass: 'p1',
  audio: true,
  recognise: true,
  measured: true,
  known: ['Lena', 'Ruth', 'Tomas'],
  labels: [
    { label: 'Me', name: null, source: null },
    { label: 'Speaker 1', name: 'Sam', source: 'confirmed' },
    { label: 'Speaker 2', name: null, source: null },
  ],
  suggested: [{ label: 'Speaker 2', name: 'Lena', quote: 'Lena, anything?', time: 9, line: 1 }],
  lines: [
    { i: 0, start: 0, end: 8, label: 'Speaker 1', speaker: 'Sam', text: "Okay, let's start.", fix: null },
    { i: 1, start: 9, end: 16, label: 'Speaker 1', speaker: 'Sam', text: 'Lena, anything from you?', fix: null },
    { i: 2, start: 17, end: 24, label: 'Speaker 1', speaker: 'Sam', text: 'Then the office.', fix: null },
    { i: 3, start: 25, end: 32, label: 'Speaker 1', speaker: 'Sam', text: 'And then hiring.', fix: null },
    { i: 4, start: 33, end: 45, label: 'Speaker 2', speaker: 'Speaker 2', text: 'Not much, the notes are done.', fix: null },
  ],
  clips: {
    'Speaker 1': [0, 1, 2, 3].map((i) => ({ i, start: i * 8 + (i ? 1 : 0), end: i * 8 + 8, seconds: 7, measured: true, ticked: false })),
    'Speaker 2': [{ i: 4, start: 33, end: 45, seconds: 12, measured: true, ticked: false }],
  },
}

function fakeSession(state) {
  const handlers = new Map()
  const calls = []
  let req = 0
  const s = {
    calls,
    state: () => state,
    on: (ev, fn) => {
      if (!handlers.has(ev)) handlers.set(ev, new Set())
      handlers.get(ev).add(fn)
      return () => handlers.get(ev).delete(fn)
    },
    emit: (ev, x) => {
      for (const fn of handlers.get(ev) || []) fn(x)
    },
    set: (next) => (state = next),
  }
  for (const k of ['name', 'fix', 'tick', 'reject', 'forget', 'undo', 'prepare', 'cancel', 'transcribe', 'reveal', 'trash', 'retry']) {
    s[k] = (x) => {
      if (calls.length > 100) throw new Error('the page asked more than 100 times')
      calls.push([k, x])
      return ++req
    }
  }
  return s
}
function fakePlayer() {
  const st = { play: 'paused', clip: null, underruns: 0 }
  const p = { state: () => st, on: () => () => {}, position: () => 0, dispose: () => {} }
  for (const k of ['play', 'pause', 'toggle', 'seek', 'playLine', 'playClip']) p[k] = () => {}
  return p
}

async function page(view = VIEW) {
  const D = await dom()
  const doc = new D.FakeDocument()
  const panel = D.fakePanel()
  panel.view = { remote: false }
  const state = { access: 'owner', meeting: { date: 'Fri 11 Dec 09:30', seconds: 300, kind: 'transcript' }, view, draft: null, analysis: null, prep: { state: 'none' }, audio: { ok: true, seconds: 300 }, busy: false, notesSent: null }
  const session = fakeSession(state)
  const P = M.mount({ doc, win: {}, panel, kit, session, player: fakePlayer(), logic: LOGIC, Rows: R, Box: B, Summary: S, Rail: RL, setTimeout: () => 0, clearTimeout: () => {} })
  session.emit('init', { access: 'owner', tab: 'notes', person: '', features: { notes: true, ask: true, discuss: true } })
  session.emit('state', state)
  await D.flush()
  const pop = () => [...D.all(doc.body)].find((e) => /(^| )pop( |$)/.test(e.getAttribute('class') || ''))
  /** The host's answer as the page gets it: the new view (session state), then the delta and the done. */
  const host = (view, delta, done) => {
    session.set({ ...session.state(), view })
    session.emit('delta', { pass: view.pass, lines: [], labels: false, clips: false, suggested: false, rejected: false, known: false, busy: false, notesSent: false, ...delta })
    if (done) session.emit('done', done)
  }
  return { D, doc, session, P, pop, host }
}

const ticked = (view, label, n) => ({ ...view, clips: { ...view.clips, [label]: view.clips[label].map((c, k) => ({ ...c, ticked: k < n })) } })
const off = (cb) => cb.getAttribute('disabled') !== null
const boxes = (D, pop) => D.byTag(pop, 'input').filter((x) => x.getAttribute('type') === 'checkbox')

test('box: a tick made in the open box shows in it: the count, and the fourth disabled with its reason', async () => {
  const { D, session, P, pop, host } = await page()
  D.button(P.rows.rowOf(0), 'Sam').click()
  assert.ok(pop(), 'the box is open')
  assert.match(pop().textContent, /0 of 3 picked/)
  let n = 0
  for (const k of [0, 1, 2]) {
    const cb = boxes(D, pop())[k]
    cb.checked = true
    cb.dispatch('change')
    assert.deepEqual(session.calls.at(-1), ['tick', { index: k, on: true }])
    n++
    host(ticked(VIEW, 'Speaker 1', n), { clips: true }, { req: n, kind: 'tick', ok: true, text: 'Added as a voice sample' })
  }
  assert.ok(pop(), 'the box stays open after a tick')
  assert.match(pop().textContent, /3 of 3 picked/, 'the open box counts the ticks the host took')
  const fourth = boxes(D, pop())[3]
  assert.equal(off(fourth), true, 'a fourth tick is disabled')
  assert.match(fourth.parentNode.getAttribute('title') || '', /Untick one to pick another/)
  // Positive control: the same view drawn fresh (close and reopen) shows exactly that.
  P.box.close()
  D.button(P.rows.rowOf(0), 'Sam').click()
  assert.match(pop().textContent, /3 of 3 picked/)
  assert.equal(off(boxes(D, pop())[3]), true)
})

test('box: Confirm opens the box on the confirmed name, not the suggestion', async () => {
  const { D, session, P, pop, host } = await page()
  D.button(P.rail, 'Confirm').click()
  assert.deepEqual(session.calls.at(-1), ['name', { label: 'Speaker 2', name: 'Lena' }])
  // The host names Speaker 2 Lena: the done (which opens the box) and the delta that carries the new labels, in the
  // order seen in the real window (the box came up saying "Suggested by Claude").
  const named = { ...VIEW, labels: VIEW.labels.map((l) => (l.label === 'Speaker 2' ? { ...l, name: 'Lena', source: 'confirmed' } : l)), suggested: [] }
  session.emit('done', { req: 1, kind: 'name', ok: true, text: 'Speaker 2 is Lena', undo: { op: 'o1' } })
  host(named, { labels: true, suggested: true })
  assert.ok(pop(), 'the box is open on the clips')
  assert.doesNotMatch(pop().textContent, /Suggested by Claude/, 'the box still says the name is only a suggestion')
  assert.match(pop().textContent, /Named by you/)
})

// ---------- a row menu across a new transcript ----------

// In the real window: Transcribe again, then a row's ⋯ › This was… opened on line 0 ("Two replies already…") while it
// ran. The new transcript landed with the menu still open; a click on Tomas named the new line 0 ("Okay, let's start…"),
// a line the person never chose (names.json `lines["0"]`, sent with the new pass, so the host took it).
test('rows: a "This line was…" menu opened before a new transcript does not name a line of the new one', async () => {
  const { D, doc, session, P } = await page()
  D.button(P.rows.rowOf(4), '⋯').click()
  const was = [...D.all(doc.body)].find((e) => e.getAttribute('role') === 'menuitem' && /This was/.test(e.textContent))
  assert.ok(was, 'the row menu has This was…')
  was.click()
  const menuNow = () => [...D.all(doc.body)].find((e) => e.getAttribute('aria-label') === 'This line was')
  // Positive control: the menu is open on line 4 and offers Tomas.
  assert.ok(menuNow(), 'the This line was… menu is open')
  assert.ok(D.button(menuNow(), 'Tomas'), 'it offers Tomas')
  // Transcribe again finishes: a new pass whose line 4 is another sentence.
  const fresh = { ...VIEW, pass: 'p2', lines: VIEW.lines.map((l) => (l.i === 4 ? { ...l, text: 'Okay, so the release went out on Monday.' } : l)) }
  session.set({ ...session.state(), view: fresh })
  session.emit('state', session.state())
  await D.flush()
  const before = session.calls.length
  const stale = menuNow()
  if (stale && D.button(stale, 'Tomas')) D.button(stale, 'Tomas').click()
  const sent = session.calls.slice(before).filter(([k]) => k === 'fix' || k === 'name')
  assert.deepEqual(sent, [], 'a menu opened on "Not much, the notes are done." named line 4 of the new transcript: ' + JSON.stringify(sent))
})

// ---------- the Summary card ----------

test("summary: an action item's due does not follow the sentence's own full stop", () => {
  // The model writes items as sentences ("…send the numbers to the team.") and `due` as a bare word ("Monday"): the
  // card drew "…to the team., Monday" for most items of a real haiku pass.
  const t = S.actionText({ who: { label: 'Me' }, text: 'Check the cabling line items and send the numbers to the team.', due: 'Monday' }, (l) => l)
  assert.doesNotMatch(t, /[.!?],/, t)
  assert.match(t, /Monday/, 'the due is still shown')
  // Positive control: an item with no full stop keeps the join as designed.
  assert.equal(S.actionText({ who: { label: 'Tomas' }, text: 'Forward the quote', due: 'by Friday' }, (l) => l), 'Tomas: Forward the quote, by Friday')
})

// ---------- a naming delta on a long meeting ----------

// Agreed numbers for the long meeting: 2,700 rows interactive within 2 s of opening, a delta redrawn within 100 ms. In
// the real window (a 4 h stand-in of 3,176 rows, Electron's Chromium on an M-series Mac) every naming or Forget delta
// took about 400 ms of main-thread work (long tasks of ~70 ms and ~330 ms, six runs): any `labels` delta redraws every
// row. Time in a fake DOM says nothing about a browser's, so this pins the cause: a naming delta rebuilds rows whose
// speaker did not change.
test('rows: naming one speaker on a 2,700-row meeting leaves the other speakers\' rows as they are', async () => {
  const labels = ['Speaker 1', 'Speaker 2', 'Speaker 3']
  const lines = Array.from({ length: 2700 }, (_, i) => ({ i, start: i * 5, end: i * 5 + 4, label: labels[i % 3], speaker: labels[i % 3], text: 'Line ' + i + ' of the long meeting.', fix: null }))
  const long = { ...VIEW, known: [], suggested: [], labels: [{ label: 'Me', name: null, source: null }, ...labels.map((label) => ({ label, name: null, source: null }))], lines, clips: {} }
  const { D, P, host } = await page(long)
  const before = lines.map((l) => P.rows.rowOf(l.i))
  assert.ok(before.every(Boolean), 'all 2,700 rows are drawn')
  const named = { ...long, labels: long.labels.map((x) => (x.label === 'Speaker 2' ? { ...x, name: 'Lena', source: 'confirmed' } : x)), lines: lines.map((l) => (l.label === 'Speaker 2' ? { ...l, speaker: 'Lena' } : l)) }
  host(named, { labels: true, lines: lines.filter((l) => l.label === 'Speaker 2').map((l) => l.i) }, { req: 1, kind: 'name', ok: true, text: 'Speaker 2 is Lena.' })
  await D.flush()
  // Positive control: the named speaker's rows are redrawn with the name.
  for (const i of [1, 4, 2698]) assert.ok(D.button(P.rows.rowOf(i), 'Lena'), 'row ' + i + ' reads Lena')
  const rebuilt = lines.filter((l) => l.label !== 'Speaker 2' && P.rows.rowOf(l.i) !== before[l.i]).length
  assert.equal(rebuilt, 0, rebuilt + ' rows of other speakers were rebuilt for one name')
}, 20000)

// ---------- the player's parts fit one message at every rate the player takes ----------

// The app's longest overlay message, as JSON text (cc-cockpit's MAX_OVERLAY_MESSAGE_LENGTH: 1 MiB less 8 KiB for the
// envelope). A post over it throws in the host, and the window shows "Stopped · Try again" for good: in the real window
// a 48 kHz meeting never played (every part refused, the log "message of 1280086 chars exceeds 1040384").
const OVERLAY_MESSAGE_MAX = 1024 * 1024 - 8 * 1024
const A = require('../lib/audio.js')
function toneWav(file, rate, seconds) {
  const n = rate * seconds
  const b = Buffer.alloc(44 + n * 2)
  b.write('RIFF', 0)
  b.writeUInt32LE(36 + n * 2, 4)
  b.write('WAVE', 8)
  b.write('fmt ', 12)
  b.writeUInt32LE(16, 16)
  b.writeUInt16LE(1, 20)
  b.writeUInt16LE(1, 22)
  b.writeUInt32LE(rate, 24)
  b.writeUInt32LE(rate * 2, 28)
  b.writeUInt16LE(2, 32)
  b.writeUInt16LE(16, 34)
  b.write('data', 36)
  b.writeUInt32LE(n * 2, 40)
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 220 * i) / rate)), 44 + i * 2)
  fs.writeFileSync(file, b)
}

test('player: a part of a 48 kHz recording fits in one overlay message', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'listen-rate-'))
  try {
    for (const rate of [16000, 44100, 48000]) {
      const dir = path.join(home, String(rate))
      fs.mkdirSync(dir)
      toneWav(path.join(dir, 'me.wav'), rate, 25)
      toneWav(path.join(dir, 'them.wav'), rate, 25)
      const inf = A.info(dir)
      // Positive control: the player takes the recording (else a refusal would pass this test).
      assert.equal(inf.ok, true, rate + ' Hz is taken')
      // The agreed behaviour: parts and clips go out at most 24 kHz, and info reports that rate (44.1 kHz goes out at
      // a whole divisor of its own rate, so only the cap is asserted there).
      assert.ok(inf.rate <= 24000, rate + ' Hz goes out at ' + inf.rate + ' Hz')
      if (rate !== 44100) assert.equal(inf.rate, Math.min(rate, 24000))
      for (let k = 0; k < inf.parts; k++) {
        const p = A.part(dir, k, inf.gain)
        assert.equal(p.ok, true)
        const len = JSON.stringify({ type: 'listen.part', ...p }).length
        assert.ok(len <= OVERLAY_MESSAGE_MAX, rate + ' Hz part ' + k + ' is ' + len + ' characters, over ' + OVERLAY_MESSAGE_MAX)
      }
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
}, 20000)
