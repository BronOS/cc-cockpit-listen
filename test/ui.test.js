'use strict'
// The meeting window's UI (overlay/*.js) on the overlay kit's own fake DOM (test/helpers/kit-fake-dom.mjs): the rows
// and the RenderedDocument adapter the kit's notes and selection menu run on, the speaker box, the Summary card, the
// keys and the layouts. The kit runs as the page runs it, a classic script in its own realm.
const nodeTest = require('node:test')
// Every test has a time cap, so a red test fails in seconds even when a fake loops.
const test = (name, fn) => nodeTest(name, { timeout: 5000 }, fn)
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const R = require('../overlay/rows.js')

const ROOT = path.join(__dirname, '..')
const dom = () => import('./helpers/kit-fake-dom.mjs')

function loadKit() {
  const sandbox = { setTimeout, clearTimeout, setInterval, clearInterval }
  sandbox.globalThis = sandbox
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'kit', 'dist', 'cc-kit.js'), 'utf8'), sandbox)
  return sandbox.ccKit
}
const kit = loadKit()

/** An invented meeting: Sam opens, Lena (suggested) answers, Ruth asks Tomas. */
const ROWS = [
  { i: 0, start: 0, words: "Okay, let's start.", label: 'Speaker 1', spk: 'Sam', who: 'Sam' },
  { i: 1, start: 9, words: 'Lena, anything from you?', label: 'Speaker 1', spk: 'Sam', who: 'Sam' },
  { i: 2, start: 14, words: 'Not much, the notes are done.', label: 'Speaker 2', spk: 'Speaker 2', who: 'Lena?', whoClass: 'sg' },
  { i: 3, start: 192, words: 'Tomas, did the quote come?', label: 'Speaker 3', spk: 'Ruth', who: 'Ruth' },
]

/** A selection over a fake Range, as getSelection() gives it. */
function select(doc, a, aOff, b, bOff) {
  const range = doc.createRange()
  range.setStart(a, aOff)
  range.setEnd(b, bOff)
  doc.selection = { rangeCount: 1, isCollapsed: false, getRangeAt: () => range, toString: () => range.toString() }
  return range
}
const wordsNode = (row) => row.childNodes.find((c) => c.getAttribute && c.getAttribute('class') === 'w').firstChild

async function mount(extra = {}) {
  const { FakeDocument } = await dom()
  const doc = new FakeDocument()
  const root = doc.createElement('div')
  doc.body.appendChild(root)
  const played = []
  const timers = []
  const rows = R.create({
    doc,
    kit,
    root,
    nameOf: (r) => r.who.replace(/\?$/, ''),
    on: { play: (i) => played.push(i) },
    setTimeout: (fn, ms) => (timers.push({ fn, ms }), timers.length),
    clearTimeout: (id) => (timers[id - 1].fn = null),
    ...extra,
  })
  rows.render(ROWS, { audio: true, headings: [{ before: 0, title: 'Status' }] })
  return { doc, root, rows, played, timers }
}

test('ui: adapter text() is the words only, one row after another with a virtual newline', async () => {
  const { root, rows } = await mount()
  const text = rows.rendered.text()
  assert.equal(text, ROWS.map((r) => r.words).join('\n'))
  // The DOM holds times, names and a heading too, none of them in text().
  assert.match(root.textContent, /00:09/)
  assert.match(root.textContent, /Status/)
  assert.ok(!text.includes('00:09') && !text.includes('Sam') && !text.includes('Status'))
  // A rename redraws the rows and moves nothing.
  rows.render(ROWS.map((r) => ({ ...r, who: 'Somebody' })), { audio: true })
  assert.equal(rows.rendered.text(), text)
})

test('ui: adapter selection quotes "mm:ss Name: words" per row and anchors by time and lines', async () => {
  const { doc, rows } = await mount()
  const r1 = rows.rowOf(1)
  const r2 = rows.rowOf(2)
  select(doc, wordsNode(r1), 6, wordsNode(r2), 8)
  const sel = rows.rendered.selection()
  assert.equal(sel.quote, '00:09 Sam: anything from you?\n00:14 Lena: Not much')
  assert.equal(sel.text, sel.quote, 'Ask about this gets the same lines')
  assert.equal(rows.rendered.text().slice(sel.start, sel.end), 'anything from you?\nNot much')
  assert.equal(sel.anchor.t, 9)
  assert.equal(sel.anchor.lineFrom, 1)
  assert.equal(sel.anchor.lineTo, 2)
  for (const k of ['prefix', 'suffix', 'occurrence', 'length', 'at']) assert.ok(k in sel.anchor, k)
  assert.ok(JSON.stringify(sel.anchor).length <= 2048)
  // A selection that starts on a time or a name starts at that row's words.
  select(doc, r1.firstChild.firstChild, 0, wordsNode(r1), 4)
  assert.equal(rows.rendered.selection().quote, '00:09 Sam: Lena')
})

test('ui: adapter quote stays under the app cap and says how many lines it left out', () => {
  const many = Array.from({ length: 60 }, (_, i) => ({ i, start: i * 10, words: 'word '.repeat(30).trim(), who: 'Ruth' }))
  const lay = R.layout(many)
  const q = R.quoteOf(many, lay, 0, lay.length, (r) => r.who)
  assert.ok(q.length <= R.QUOTE_MAX, String(q.length))
  assert.match(q, /\n… \(\d+ more lines\)$/)
  // The cut quote still locates its whole place by the anchor's length.
  const anchor = { ...kit.makeAnchor(lay.full, 0, lay.length).anchor, lineFrom: 0, lineTo: 59 }
  assert.deepEqual(R.locateNote(many, lay, { quote: q, anchor }), { start: 0, end: lay.length })
})

test("ui: notes made on rows are marked by the kit, survive a rename, and stop locating when the lines change", async () => {
  const { doc, rows } = await mount()
  select(doc, wordsNode(rows.rowOf(1)), 6, wordsNode(rows.rowOf(2)), 8)
  const sel = rows.rendered.selection()
  const note = { id: 'n1', quote: sel.quote, anchor: sel.anchor, text: '' }
  kit.markNotes(rows.rendered, [rows.toKitNote(note)])
  // One range from the first word to the last (between rows it spans the next row's time and name, as any range).
  const [marked] = doc.highlighted('cc-kit-note')
  assert.ok(marked.startsWith('anything from you?') && marked.endsWith('Lena?Not much'), marked)
  assert.equal(kit.focusNote(rows.rendered, 'n1'), true)
  // A name with ": " in it still locates.
  const odd = R.quoteOf(rows.rows(), rows.layout(), sel.start, sel.end, () => 'Dr: Who')
  assert.deepEqual(R.locateNote(rows.rows(), rows.layout(), { quote: odd, anchor: sel.anchor }), { start: sel.start, end: sel.end })
  // Renamed speakers: the words and lines are the same, so it still locates.
  rows.render(ROWS.map((r) => ({ ...r, who: 'X' })), { audio: true })
  assert.ok(rows.locate(note))
  // Another transcript (Transcribe again): the words differ, nothing is marked, the note keeps its time.
  rows.render(ROWS.map((r) => ({ ...r, words: r.words + ' again' })), { audio: true })
  assert.equal(rows.locate(note), null)
  kit.markNotes(rows.rendered, [rows.toKitNote(note)])
  assert.deepEqual(doc.highlighted('cc-kit-note'), [])
})

test('ui: the kit finds a note already on the selection, so Discuss from the menu adds no second one', async () => {
  const { doc, rows } = await mount()
  const { fakePanel, flush } = await dom()
  select(doc, wordsNode(rows.rowOf(3)), 0, wordsNode(rows.rowOf(3)), 5)
  const sel = rows.rendered.selection()
  const panel = fakePanel({ state: { global: '', notes: [{ id: 'n1', quote: sel.quote, anchor: sel.anchor, text: '', rev: 1, author: { access: 'owner' } }], rev: 1 } })
  const side = doc.createElement('div')
  const notes = kit.mountNotes(side, { canWrite: true, doc, panel })
  await flush()
  assert.equal(notes.hasNoteAt(sel), true)
  select(doc, wordsNode(rows.rowOf(3)), 0, wordsNode(rows.rowOf(3)), 6)
  assert.equal(notes.hasNoteAt(rows.rendered.selection()), false)
})

test('ui: a click on the words plays only when it leaves no selection, 250 ms later', async () => {
  const { doc, rows, played, timers } = await mount()
  const w = wordsNode(rows.rowOf(2)).parentNode
  doc.selection = { rangeCount: 0, isCollapsed: true, toString: () => '' }
  w.dispatch('click')
  assert.equal(timers.at(-1).ms, 250)
  assert.deepEqual(played, [], 'nothing plays before the wait')
  timers.at(-1).fn()
  assert.deepEqual(played, [2])
  // A click that made a selection plays nothing.
  select(doc, wordsNode(rows.rowOf(2)), 0, wordsNode(rows.rowOf(2)), 3)
  w.dispatch('click')
  timers.at(-1).fn()
  assert.deepEqual(played, [2])
  // A double-click (selecting a word) cancels the click's play.
  doc.selection = { rangeCount: 0, isCollapsed: true, toString: () => '' }
  w.dispatch('click')
  w.dispatch('dblclick')
  assert.equal(timers.at(-1).fn, null)
  // The time always plays, at once.
  rows.rowOf(3).firstChild.dispatch('click')
  assert.deepEqual(played, [2, 3])
})

test('ui: no selection menu while a speaker filter is on; hidden rows fold into one separator', async () => {
  const { doc, root, rows } = await mount()
  const { fakePanel, byTag } = await dom()
  const panel = fakePanel()
  const side = doc.createElement('div')
  const notes = kit.mountNotes(side, { canWrite: true, doc, panel })
  const menu = kit.mountSelectionMenu(rows.rendered, { canWrite: true, notes, doc, panel })
  select(doc, wordsNode(rows.rowOf(3)), 0, wordsNode(rows.rowOf(3)), 5)
  doc.dispatch('selectionchange')
  assert.equal(menu.el.hidden, false)
  rows.setFilter('Sam')
  doc.dispatch('selectionchange')
  assert.equal(menu.el.hidden, true)
  assert.equal(rows.rendered.selection(), null)
  // The filter hides rows, never removes them: text() is unchanged; the other speakers fold.
  assert.equal(rows.rendered.text(), ROWS.map((r) => r.words).join('\n'))
  assert.equal(rows.rowOf(3).hidden, true)
  const folds = byTag(root, 'button').filter((b) => b.getAttribute('class') === 'fold')
  assert.deepEqual(folds.map((f) => f.textContent), ['· 2 lines of others ·'])
  rows.setFilter(null)
  assert.equal(rows.rowOf(3).hidden, false)
})

test('ui: a delta that keeps the words redraws its rows in place', async () => {
  const { rows } = await mount()
  const before = wordsNode(rows.rowOf(0))
  assert.equal(rows.patch([{ ...ROWS[2], who: 'Lena', whoClass: '' }]), true)
  assert.equal(rows.rowOf(2).childNodes[1].textContent, 'Lena')
  assert.equal(wordsNode(rows.rowOf(0)), before, 'other rows untouched')
  assert.equal(rows.patch([{ ...ROWS[2], words: 'changed' }]), false, 'changed words ask for a full redraw')
})

// ---------- the Summary card ----------

const S = require('../overlay/summary.js')
const ANALYSIS = {
  pass: 'p1',
  summary: 'Weekly status. The landlord sent a new quote.',
  decisions: [{ t: 188, line: 3, text: 'Sign by the 18th with the cabling out.' }],
  actions: [
    { t: 141, line: 3, text: 'Forward the quote', who: { label: 'Speaker 4' }, due: 'today' },
    { t: 131, line: 2, text: 'Check the line items', who: { text: 'the landlord' } },
  ],
  extra: [{ title: 'Risks', markdown: '- The 18th is tight\n- ![chart](http://e.com/x.png) see [site](http://e.com)\n\n<img src=x onerror=alert(1)><a href="http://e.com">x</a>' }],
  dropped: 2,
}

async function card(state, extra = {}) {
  const { FakeDocument, fakePanel } = await dom()
  const doc = new FakeDocument()
  const root = doc.createElement('div')
  doc.body.appendChild(root)
  const calls = []
  const c = S.create({ doc, kit, root, nameOfLabel: (l) => (l === 'Speaker 4' ? 'Tomas' : l), on: { seek: (t) => calls.push(['seek', t]), prepare: () => calls.push(['prepare']), cancel: () => calls.push(['cancel']), note: (q, a) => calls.push(['note', q, a]) }, ...extra })
  c.render(state)
  return { doc, root, c, calls, fakePanel }
}

test('ui: card states: none, running, failed, done and a stale analysis drawn muted with Prepare again', async () => {
  const { labelOf, byTag } = await dom()
  const buttons = (root) => byTag(root, 'button').map(labelOf)
  assert.deepEqual(S.cardState('draft', null, null), { top: null, card: null })
  let x = await card({ kind: 'transcript', prep: { state: 'none', model: 'sonnet', effort: 'medium', chars: 6123 }, analysis: null })
  assert.match(x.root.textContent, /about 6,000 characters\) to Claude: Sonnet · medium/)
  assert.deepEqual(buttons(x.root), ['Prepare with Claude'])
  byTag(x.root, 'button')[0].click()
  assert.deepEqual(x.calls, [['prepare']])
  x = await card({ kind: 'transcript', prep: { state: 'running' }, analysis: null })
  assert.deepEqual(buttons(x.root), ['Cancel'])
  x = await card({ kind: 'transcript', prep: { state: 'failed', message: 'the answer was not JSON' }, analysis: null })
  assert.match(x.root.textContent, /failed: the answer was not JSON/)
  assert.deepEqual(buttons(x.root), ['Try again'])
  x = await card({ kind: 'transcript', prep: { state: 'done' }, analysis: { analysis: ANALYSIS, stale: false } })
  const det = byTag(x.root, 'details')[0]
  assert.ok(det.hasAttribute('open'), 'the card starts open')
  assert.match(x.root.textContent, /2 action items · 1 decision/)
  assert.match(x.root.textContent, /Tomas: Forward the quote, today/, 'who by label, drawn with the current name')
  assert.match(x.root.textContent, /the landlord: Check the line items/)
  assert.match(x.root.textContent, /2 items left out/)
  assert.ok(!/earlier transcript/.test(x.root.textContent))
  // The fold is the person's: kept across a redraw.
  det.removeAttribute('open')
  det.dispatch('toggle')
  x.c.render({ kind: 'transcript', prep: { state: 'done' }, analysis: { analysis: ANALYSIS, stale: false } })
  assert.equal(byTag(x.root, 'details')[0].hasAttribute('open'), false)
  x = await card({ kind: 'transcript', prep: { state: 'done' }, analysis: { analysis: ANALYSIS, stale: true } })
  assert.match(byTag(x.root, 'details')[0].getAttribute('class'), /stale/)
  assert.match(x.root.textContent, /From an earlier transcript/)
  assert.ok(buttons(x.root).includes('Prepare again'))
  x = await card({ kind: 'draft', prep: null, analysis: null })
  assert.equal(x.root.hidden, true, 'no pass on a draft-only meeting')
})

test('ui: an item goes there and plays; + Note quotes it with its time and shows Noted once noted', async () => {
  const { labelOf, byTag } = await dom()
  const st = { kind: 'transcript', prep: { state: 'done' }, analysis: { analysis: ANALYSIS, stale: false }, notes: [] }
  const x = await card(st)
  byTag(x.root, 'button').find((b) => labelOf(b) === '02:21').click()
  assert.deepEqual(x.calls.at(-1), ['seek', 141])
  byTag(x.root, 'button').filter((b) => labelOf(b) === '+ Note')[1].click()
  assert.deepEqual(x.calls.at(-1), ['note', '02:21 Tomas: Forward the quote, today', { t: 141, lineFrom: 3, lineTo: 3 }])
  x.c.render({ ...st, notes: [{ quote: '02:21 Tomas: Forward the quote, today' }] })
  assert.equal(byTag(x.root, 'button').filter((b) => labelOf(b) === '+ Note').length, 2)
  assert.match(x.root.textContent, /Noted ✓/)
})

test("ui: the extra sections are Markdown with no HTML, no pictures and no live links", async () => {
  const { all } = await dom()
  const x = await card({ kind: 'transcript', prep: { state: 'done' }, analysis: { analysis: ANALYSIS, stale: false } })
  const tags = new Set([...all(x.root)].map((e) => e.nodeName))
  assert.ok(!tags.has('IMG') && !tags.has('A') && !tags.has('SCRIPT'), [...tags].join(' '))
  assert.match(x.root.textContent, /The 18th is tight/)
  assert.match(x.root.textContent, /chart/, 'a picture is its alt text')
  assert.match(x.root.textContent, /<img src=x onerror=alert\(1\)>/, 'raw HTML is shown as text')
  assert.deepEqual(x.doc.markupWrites, [])
})

// ---------- the speaker box ----------

const B = require('../overlay/box.js')
const VIEW = {
  pass: 'p1',
  audio: true,
  recognise: true,
  measured: true,
  known: ['Lena', 'Ruth', 'Tomas', 'Ann'],
  labels: [
    { label: 'Me', name: null, source: null },
    { label: 'Speaker 1', name: 'Sam', source: 'confirmed' },
    { label: 'Speaker 2', name: null, source: null },
    { label: 'Speaker 3', name: 'Ruth', source: 'voice', match: 0.71 },
  ],
  suggested: [{ label: 'Speaker 2', name: 'Lena', quote: 'Lena, anything?', time: 9, line: 1 }],
  lines: [
    { i: 0, start: 0, end: 8, label: 'Speaker 1', speaker: 'Sam', text: "Okay, let's start.", fix: null },
    { i: 1, start: 9, end: 13, label: 'Speaker 1', speaker: 'Sam', text: 'Lena, anything from you?', fix: null },
    { i: 2, start: 14, end: 26, label: 'Speaker 2', speaker: 'Speaker 2', text: 'Not much, the notes are done.', fix: null },
    { i: 3, start: 26, end: 29, label: 'Speaker 2', speaker: 'Speaker 2', text: 'Two replies already.', fix: null },
    { i: 4, start: 40, end: 52, label: 'Speaker 3', speaker: 'Ruth', text: 'The invoices are through.', fix: null },
  ],
  clips: {
    'Speaker 1': [{ i: 0, start: 0, end: 8, seconds: 8, measured: true, ticked: false }, { i: 1, start: 9, end: 13, seconds: 4, measured: true, ticked: false }],
    'Speaker 2': [{ i: 2, start: 14, end: 26, seconds: 12, measured: true, ticked: false }, { i: 3, start: 26, end: 29, seconds: 3, measured: true, ticked: false }],
    'Speaker 3': [{ i: 4, start: 40, end: 52, seconds: 12, measured: true, ticked: false }],
  },
}

async function box() {
  const { FakeDocument } = await dom()
  const doc = new FakeDocument()
  const calls = []
  const rec = (k) => (x) => calls.push([k, x])
  const b = B.create({ doc, on: { name: rec('name'), fix: rec('fix'), tick: rec('tick'), forget: rec('forget'), playClip: rec('playClip'), toast: rec('toast') } })
  return { doc, b, calls }
}

test('ui: Use as sample only on clips of 5 s or more, for a named speaker, three at most', () => {
  assert.equal(B.tickState(VIEW, 'Speaker 1', { start: 0, end: 5 }).can, true, '5.0 s counts')
  const short = B.tickState(VIEW, 'Speaker 1', { start: 9, end: 13 })
  assert.equal(short.can, false)
  assert.equal(short.why, '4 s · too short')
  assert.match(B.tickState(VIEW, 'Speaker 2', { start: 14, end: 26 }).why, /Name this speaker first/, 'a suggestion is not a name')
  const full = { ...VIEW, clips: { 'Speaker 1': [1, 2, 3].map((i) => ({ i, start: 0, end: 9, ticked: true })) } }
  assert.equal(B.tickState(full, 'Speaker 1', { start: 20, end: 30 }).can, false, 'a fourth waits')
  assert.equal(B.tickState(full, 'Speaker 1', { start: 0, end: 9, ticked: true }).can, true, 'a ticked one can be unticked')
  assert.equal(B.tickState({ ...VIEW, recognise: false }, 'Speaker 1', { start: 0, end: 9 }).show, false)
  assert.equal(B.tickState({ ...VIEW, measured: false }, 'Speaker 1', { start: 0, end: 9 }).show, false)
  assert.match(B.clipsHead({ ...VIEW, recognise: false }, 'Speaker 1'), /Voices are not kept/)
  assert.match(B.clipsHead({ ...VIEW, measured: false }, 'Speaker 1'), /no voiceprints: Transcribe again/)
  assert.match(B.clipsHead(VIEW, 'Speaker 1'), /0 of 3 picked \(none ticked: the whole speaker is used\)/)
})

test('ui: Me comes first in every re-assign menu, then the labels, the known names and New name', async () => {
  const choices = B.reassignChoices(VIEW, VIEW.lines[2]).map((c) => (c.sep ? '|' : c.label))
  assert.deepEqual(choices, ['Me', 'Sam', 'Ruth', '|', 'Lena', 'Tomas', 'Ann', '|', 'New name…'])
  assert.equal(B.reassignChoices(VIEW, { i: 9, label: 'Me' })[0].label, 'Sam', 'a Me line has no Me')
  // The box's Not this speaker… opens the same list; Me sends fix 'me'.
  const { doc, b, calls } = await box()
  const { button } = await dom()
  const pop = b.open(VIEW, 'Speaker 2', 2, null)
  button(pop, 'Not this speaker…').click()
  const { byTag, labelOf } = await dom()
  const menuButtons = byTag(doc.body, 'button').filter((x) => x.getAttribute('role') === 'menuitem')
  assert.equal(labelOf(menuButtons[0]), 'Me')
  menuButtons[0].click()
  assert.deepEqual(calls, [['fix', { index: 2, to: 'me' }]])
})

test('ui: the box names on click (every line or this line), plays a clip, forgets; Me has no box', async () => {
  const { b, calls } = await box()
  const { button, byTag } = await dom()
  let pop = b.open(VIEW, 'Speaker 2', 3, null)
  assert.match(pop.textContent, /Suggested by Claude: not a name until you confirm it/)
  const input = byTag(pop, 'input')[0]
  assert.equal(input.value, 'Lena', 'the suggestion is filled in, not applied')
  button(pop, 'Every line of Speaker 2 (2)').click()
  assert.deepEqual(calls.at(-1), ['name', { label: 'Speaker 2', name: 'Lena' }])
  pop = b.open(VIEW, 'Speaker 2', 3, null)
  byTag(pop, 'input')[0].value = 'Ann'
  button(pop, 'This line only').click()
  assert.deepEqual(calls.at(-1), ['name', { index: 3, name: 'Ann' }])
  pop = b.open(VIEW, 'Speaker 3', null, null)
  assert.match(pop.textContent, /Recognised by voice \(0\.71\)/)
  assert.equal(button(pop, 'This line only'), undefined, 'opened from the rail: no line')
  byTag(pop, 'button').find((x) => x.getAttribute('title') === 'Play this clip (pauses the meeting)').click()
  assert.deepEqual(calls.at(-1), ['playClip', 4])
  button(pop, 'Forget this name').click()
  assert.deepEqual(calls.at(-1), ['forget', { label: 'Speaker 3' }])
  assert.equal(b.open(VIEW, 'Me', 0, null), null)
  assert.equal(calls.at(-1)[0], 'toast')
  // No audio: naming only.
  pop = b.open({ ...VIEW, audio: false }, 'Speaker 1', 0, null)
  assert.equal(byTag(pop, 'input').filter((x) => x.getAttribute('type') === 'checkbox').length, 0)
  assert.equal(button(pop, 'Not this speaker…'), undefined)
})

test("ui: a question mark only where the host doubts a line's voice", () => {
  // Claude's pass gives no doubts (only the host's voice check does): the rows draw '?' from view.lines[].doubt alone.
  const src = fs.readFileSync(path.join(ROOT, 'overlay', 'rows.js'), 'utf8')
  assert.match(src, /if \(!r\.doubt\) return/)
  for (const f of ['rows.js', 'box.js', 'summary.js']) assert.ok(!/doubts/.test(fs.readFileSync(path.join(ROOT, 'overlay', f), 'utf8')), f)
})

// ---------- the rail ----------

const RL = require('../overlay/rail.js')
const lineAtT = (lines, t) => {
  let k = -1
  lines.forEach((l, j) => {
    if (l.start <= t) k = j
  })
  return k
}

test('ui: suggestions read "Lena?" until confirmed, and a rejected pair is gone', async () => {
  assert.equal(B.shownName(VIEW, 'Speaker 2'), 'Lena?')
  assert.equal(B.shownName(VIEW, 'Speaker 3'), 'Ruth')
  assert.deepEqual(RL.openSuggestions(VIEW).map((s) => s.name), ['Lena'])
  assert.deepEqual(RL.openSuggestions({ ...VIEW, rejected: [{ label: 'Speaker 2', name: 'lena' }] }), [])
  const named = { ...VIEW, labels: VIEW.labels.map((l) => (l.label === 'Speaker 2' ? { ...l, name: 'Lena', source: 'confirmed' } : l)) }
  assert.deepEqual(RL.openSuggestions(named), [])
  const { FakeDocument, button } = await dom()
  const doc = new FakeDocument()
  const c = doc.createElement('div')
  const calls = []
  RL.create({ doc, shownName: (l) => B.shownName(VIEW, l), on: { confirm: (s) => calls.push(['confirm', s.label, s.name]), reject: (s) => calls.push(['reject', s.label, s.name]), clue: (i) => calls.push(['clue', i]) } }).render(c, { view: VIEW, audio: true, topics: [] })
  assert.match(c.textContent, /Speaker 2 → Lena\?/)
  assert.match(c.textContent, /“Lena, anything\?”/)
  assert.match(c.textContent, /Lena\?/, 'the speakers list shows the suggestion as a question too')
  button(c, 'Confirm').click()
  button(c, 'Not Lena').click()
  assert.deepEqual(calls, [['confirm', 'Speaker 2', 'Lena'], ['reject', 'Speaker 2', 'Lena']])
})

test('ui: topics sit on their line; from an earlier transcript they sit by time, muted', () => {
  const lines = VIEW.lines
  const read = { analysis: { topics: [{ t: 0, line: 0, title: 'Status' }, { t: 27, line: 2, title: 'Replies' }] }, stale: false }
  assert.deepEqual(RL.placeTopics(read, lines, lineAtT).map((t) => [t.before, t.muted]), [[0, false], [2, false]])
  assert.deepEqual(RL.placeTopics({ ...read, stale: true }, lines, lineAtT).map((t) => [t.before, t.muted]), [[0, true], [3, true]])
  assert.equal(RL.currentTopic(RL.placeTopics(read, lines, lineAtT), 30), 1)
})

test("ui: talk time leaves out the call's echo", () => {
  const v = { labels: [{ label: 'Me' }, { label: 'Speaker 1' }], lines: [{ label: 'Me', start: 0, end: 10 }, { label: 'Me', start: 10, end: 14, echo: { as: 'Speaker 1' } }, { label: 'Speaker 1', start: 14, end: 20, fix: null }] }
  assert.deepEqual(RL.talkTimes(v), [{ label: 'Me', seconds: 10 }, { label: 'Speaker 1', seconds: 6 }])
})

// ---------- the whole page, on fakes of the session and the player (their published API) ----------

const M = require('../overlay/meeting.js')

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
      calls.push([k, x])
      return ++req
    }
  }
  return s
}
function fakePlayer(play = 'paused') {
  const calls = []
  const handlers = new Map()
  let st = { play, clip: null, underruns: 0 }
  const p = {
    calls,
    state: () => st,
    on: (ev, fn) => (handlers.has(ev) || handlers.set(ev, new Set()), handlers.get(ev).add(fn), () => {}),
    emit: (ev, x) => {
      if (ev === 'state') st = x
      for (const fn of handlers.get(ev) || []) fn(x)
    },
    position: () => 0,
    dispose: () => calls.push(['dispose']),
  }
  for (const k of ['play', 'pause', 'toggle', 'seek', 'playLine', 'playClip']) p[k] = (x) => calls.push([k, x])
  return p
}
// The real page logic (lineAt, followState, searchHits with the shared fold, foldFilter).
const LOGIC = require('../overlay/logic.js')

async function page(stateOver = {}, o = {}) {
  const D = await dom()
  const doc = new D.FakeDocument()
  const panel = D.fakePanel()
  panel.view = { remote: false }
  const state = { access: 'owner', meeting: { date: 'Fri 11 Dec 09:30', seconds: 300, kind: 'transcript' }, view: VIEW, draft: null, analysis: null, prep: { state: 'none' }, audio: { ok: true, seconds: 300 }, busy: false, notesSent: null, ...stateOver }
  const session = fakeSession(state)
  const player = fakePlayer(o.play)
  const timers = []
  const P = M.mount({ doc, win: {}, panel, kit: o.kit || kit, session, player, logic: LOGIC, Rows: R, Box: B, Summary: S, Rail: RL, setTimeout: (fn) => (timers.push(fn), timers.length), clearTimeout: () => {} })
  session.emit('init', { access: state.access, tab: 'notes', person: '', features: { notes: true, ask: true, discuss: true } })
  session.emit('state', state)
  await D.flush()
  return { D, doc, panel, session, player, P, timers }
}

test('ui: keys per the design: Space, arrows, Shift+arrows, Cmd+F or /; never in a field, on a button or in a popup', () => {
  const none = { field: false, control: false, popup: false, selection: false }
  const k = (key, mods = {}, ctx = {}) => M.keyAction({ key, ...mods }, { ...none, ...ctx })
  assert.equal(k(' '), 'toggle')
  assert.equal(k('ArrowLeft'), 'back5')
  assert.equal(k('ArrowRight'), 'fwd5')
  assert.equal(k('ArrowLeft', { shiftKey: true }), 'prevLine')
  assert.equal(k('ArrowRight', { shiftKey: true }), 'nextLine')
  assert.equal(k('ArrowRight', { shiftKey: true }, { selection: true }), null, 'Shift+arrow extends a selection')
  assert.equal(k('f', { metaKey: true }), 'search')
  assert.equal(k('f', { ctrlKey: true }, { field: true }), 'search', 'Cmd/Ctrl+F from anywhere')
  assert.equal(k('/'), 'search')
  assert.equal(k('/', {}, { field: true }), null)
  assert.equal(k(' ', {}, { field: true }), null)
  assert.equal(k(' ', {}, { control: true }), null, 'Space on a focused button is the button')
  assert.equal(k('ArrowLeft', {}, { popup: true }), null)
  assert.equal(k('Escape'), null, 'Esc is the app')
  assert.equal(k('Enter'), null)
})

test('ui: a naming result shows its toast with Undo, which undoes by the op; a refusal shows its text', async () => {
  const { doc, session, D } = await page()
  session.emit('done', { req: 1, kind: 'name', ok: true, text: 'Speaker 2 is Lena', undo: { op: 'op7' } })
  const t = [...D.all(doc.body)].find((e) => /(^| )toast( |$)/.test(e.getAttribute('class') || ''))
  assert.match(t.textContent, /Speaker 2 is Lena/)
  D.button(t, 'Undo').click()
  assert.deepEqual(session.calls.at(-1), ['undo', 'op7'])
  session.emit('done', { req: 2, kind: 'tick', ok: true, text: 'Added as a voice sample', warn: { name: 'Ruth', score: 0.62 } })
  assert.match([...D.all(doc.body)].find((e) => /toast/.test(e.getAttribute('class') || '')).textContent, /sounds like Ruth \(0\.62\)/)
  session.emit('done', { req: 3, kind: 'name', ok: false, reason: 'busy', text: 'Naming waits until the transcription ends.' })
  const err = [...D.all(doc.body)].find((e) => /toast err/.test(e.getAttribute('class') || ''))
  assert.match(err.textContent, /waits until the transcription ends/)
})

test('ui: Confirm names at once, then opens the box on the clips once the host agrees', async () => {
  const { doc, session, P, D } = await page()
  D.button(P.rail, 'Confirm').click()
  assert.deepEqual(session.calls.at(-1), ['name', { label: 'Speaker 2', name: 'Lena' }])
  assert.equal(P.box.isOpen(), false)
  session.emit('done', { req: 1, kind: 'name', ok: true, text: 'Speaker 2 is Lena', undo: { op: 'o' } })
  assert.equal(P.box.isOpen(), true)
  assert.match(doc.body.textContent, /Clips, longest first/)
})

test('ui: a search result opening the window fills the query and flashes the line, never plays', async () => {
  const { session, player, P, D } = await page()
  session.emit('goto', { seq: 1, index: 4, query: 'invoices' })
  assert.equal(P.q.value, 'invoices')
  assert.equal(P.cnt.textContent, '1 of 1')
  assert.match(P.rows.rowOf(4).getAttribute('class'), /flash/)
  assert.deepEqual(player.calls, [])
  // The query: no hits says which words.
  P.q.value = 'budget quote'
  P.q.dispatch('input')
  assert.equal(P.cnt.textContent, 'No line has all of: budget quote')
})

test('ui: a draft-only meeting reads, plays and takes notes, with no naming and no box', async () => {
  const draft = { lines: VIEW.lines.map(({ i, start, end, speaker, text }) => ({ i, start, end, speaker, text })) }
  const { session, P, D } = await page({ view: null, draft, meeting: { date: 'x', seconds: 60, kind: 'draft' } })
  P.rows.rowOf(2).childNodes[1].click()
  assert.equal(P.box.isOpen(), false)
  const m = P.lineMenu(2, null)
  assert.deepEqual(D.byTag(m, 'button').map(D.labelOf), ['Note this line'])
  assert.equal(P.root.textContent.includes('Prepare with Claude'), false)
})

test('ui: data-play mirrors the player; no audio hides the player and keeps the rest', async () => {
  const { player, P } = await page()
  player.emit('state', { play: 'playing', clip: null, underruns: 2 })
  assert.equal(P.root.getAttribute('data-play'), 'playing')
  assert.equal(P.root.getAttribute('data-underruns'), '2')
  const x = await page({ audio: { ok: false } }, { play: 'none' })
  assert.match(x.P.root.textContent, /No audio: me\.wav and them\.wav/)
})

test('ui: Transcribe again asks first when the meeting has notes; Move to Trash always asks', async () => {
  const { session, panel, P, D, doc } = await page()
  panel.pushNotes({ global: '', notes: [{ id: 'n', quote: 'q', anchor: null, text: '', rev: 1, author: { access: 'owner' } }], rev: 1 })
  D.button(P.moreMenu(), 'Transcribe again…').click()
  assert.equal(session.calls.length, 0)
  const confirm = [...D.all(doc.body)].find((e) => e.getAttribute('role') === 'alertdialog')
  assert.match(confirm.textContent, /This meeting has 1 note/)
  assert.deepEqual(D.byTag(confirm, 'button').map(D.labelOf), ['Cancel', 'Transcribe again'])
  D.button(confirm, 'Transcribe again').click()
  assert.deepEqual(session.calls.at(-1), ['transcribe', undefined])
  D.button(P.moreMenu(), 'Move to Trash…').click()
  assert.equal(session.calls.length, 1)
})

test('ui: no markup write anywhere with hostile meeting text', async () => {
  const evil = '<img src=x onerror=alert(1)>'
  const v = { ...VIEW, labels: VIEW.labels.map((l) => (l.label === 'Speaker 3' ? { ...l, name: evil } : l)), lines: VIEW.lines.map((l) => ({ ...l, text: l.text + evil })) }
  const { doc, session, P, D } = await page({ view: v, analysis: { analysis: { ...ANALYSIS, summary: evil, topics: [{ t: 0, line: 0, title: evil }] }, stale: false } })
  session.emit('done', { req: 1, kind: 'name', ok: true, text: evil })
  P.box.open(v, 'Speaker 3', 4, null)
  P.lineMenu(4, null)
  assert.deepEqual(doc.markupWrites, [])
  assert.ok(!D.byTag(doc.body, 'img').length)
})

test('ui: the page loads its scripts in order and folds the rail under 1100 px and the bar under 700 px', () => {
  const html = fs.readFileSync(path.join(ROOT, 'overlay', 'meeting.html'), 'utf8')
  const srcs = [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1])
  assert.deepEqual(srcs, ['/__sdk/panel.js', '../kit/dist/cc-kit.js', '../lib/fold.js', 'logic.js', 'session.js', 'player.js', 'rows.js', 'box.js', 'summary.js', 'rail.js', 'meeting.js'])
  assert.ok(!/<script>/.test(html) && !/\son[a-z]+=/.test(html), 'no inline script')
  const css = fs.readFileSync(path.join(ROOT, 'overlay', 'meeting.css'), 'utf8')
  assert.match(css, /@media \(max-width: 1099px\) \{[^}]*\.rail \{ display: none; \}[^}]*\.narrow-only \{ display: inline-flex; \}/)
  assert.match(css, /@media \(max-width: 699px\)/)
  // Colours only from the theme: no hex or rgb literal.
  assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(/i.test(css), 'a colour literal in meeting.css')
})

test('ui: no page file writes markup', () => {
  for (const f of ['rows.js', 'box.js', 'summary.js', 'rail.js', 'meeting.js']) {
    const src = fs.readFileSync(path.join(ROOT, 'overlay', f), 'utf8')
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|DOMParser/.test(src), f)
  }
})

test('ui: in the search, Enter goes to the next hit, Shift+Enter to the one before, and the clear button empties it', async () => {
  const { P, D } = await page()
  P.q.value = 'e'
  P.q.dispatch('input')
  const n = P.cnt.textContent.split(' of ')[1]
  assert.equal(P.cnt.textContent, '1 of ' + n)
  P.q.dispatch('keydown', { key: 'Enter' })
  assert.equal(P.cnt.textContent, '2 of ' + n)
  assert.ok(Number(n) > 3, 'enough hits that a wrong direction shows')
  P.q.dispatch('keydown', { key: 'Enter', shiftKey: true })
  assert.equal(P.cnt.textContent, '1 of ' + n)
  P.q.dispatch('keydown', { key: 'Enter', shiftKey: true })
  assert.equal(P.cnt.textContent, n + ' of ' + n, 'Shift+Enter from the first wraps to the last')
  D.byTag(P.root, 'button').find((b) => b.getAttribute('aria-label') === 'Clear the search').click()
  assert.equal(P.q.value, '')
  assert.equal(P.cnt.textContent, '')
})

test('ui: following: the person scrolling while it plays (wheel, PageDown) shows the pill, and the pill goes back', async () => {
  const { doc, player, P } = await page()
  assert.equal(P.pill.hidden, true)
  player.emit('state', { play: 'playing', clip: null, underruns: 0 })
  assert.equal(P.follow().playing, true, 'the sound starting starts following')
  P.main.dispatch('wheel')
  assert.equal(P.pill.hidden, false)
  P.pill.click()
  assert.equal(P.pill.hidden, true)
  doc.dispatch('keydown', { key: 'PageDown' })
  assert.equal(P.pill.hidden, false, 'paging by keys is scrolling too')
  player.emit('state', { play: 'paused', clip: null, underruns: 0 })
  assert.equal(P.follow().playing, false)
  assert.equal(P.pill.hidden, true)
})

test('ui: the more menu offers Prepare again on a done analysis, not while one runs, and never for a draft', async () => {
  const labels = (m) => m.childNodes.filter((n) => n.tagName === 'BUTTON').map((b) => b.textContent)
  const done = await page({ analysis: { analysis: ANALYSIS, stale: false }, prep: { state: 'done' } })
  assert.ok(labels(done.P.moreMenu()).includes('Prepare again'))
  done.D.button(done.P.moreMenu(), 'Prepare again').click()
  assert.deepEqual(done.session.calls.at(-1), ['prepare', undefined])
  const running = await page({ analysis: { analysis: ANALYSIS, stale: false }, prep: { state: 'running' } })
  assert.ok(!labels(running.P.moreMenu()).includes('Prepare again'))
  const none = await page({ analysis: null, prep: { state: 'none' } })
  assert.ok(!labels(none.P.moreMenu()).includes('Prepare again'), 'the card has Prepare with Claude')
})

test('ui: the box on an unnamed speaker says once to name it first; each clip keeps a disabled Use as sample', async () => {
  const { doc, b } = await box()
  assert.match(B.clipsHead(VIEW, 'Speaker 2'), /^Clips, longest first\. Name this speaker to pick clean ones as voice samples\.$/)
  b.open(VIEW, 'Speaker 2', 2, null)
  const { byTag } = await dom()
  const labels = byTag(doc.body, 'label')
  assert.ok(labels.length >= 1)
  for (const l of labels) {
    assert.equal(l.textContent, 'Use as sample')
    assert.notEqual(byTag(l, 'input')[0].getAttribute('disabled'), null)
  }
  assert.ok(!doc.body.textContent.includes('Name this speaker first'), 'said once, in the head, not per clip')
})


// ---------- naming, notes, search and the panel: rules an earlier test could pass without ----------

const clone = (x) => JSON.parse(JSON.stringify(x))
const dialogs = (D, doc) => [...D.all(doc.body)].filter((e) => e.getAttribute && e.getAttribute('role') === 'dialog')
const theBox = (D, doc) => dialogs(D, doc).find((e) => /^Speaker /.test(e.getAttribute('aria-label') || ''))
const checkboxes = (D, el) => D.byTag(el, 'input').filter((x) => x.getAttribute('type') === 'checkbox')
const toastEl = (D, doc) => [...D.all(doc.body)].find((e) => /(^| )toast( |$)/.test(e.getAttribute('class') || ''))
/** The view after the person named Speaker 2 Lena (the suggestion confirmed). */
const NAMED = (() => {
  const v = clone(VIEW)
  v.labels[2] = { label: 'Speaker 2', name: 'Lena', source: 'confirmed' }
  v.suggested = []
  v.lines[2].speaker = 'Lena'
  v.lines[3].speaker = 'Lena'
  return v
})()

test('ui: the box opened by Confirm is drawn again when the naming lands', async () => {
  const { doc, session, P, D } = await page()
  D.button(P.rail, 'Confirm').click()
  session.emit('done', { req: 1, kind: 'name', ok: true, text: 'Speaker 2 is Lena', undo: { op: 'o' } })
  assert.match(theBox(D, doc).textContent, /Name this speaker to pick/, 'the host had not sent the new names yet')
  session.set({ ...session.state(), view: NAMED })
  session.emit('delta', { pass: 'p1', lines: [2, 3], labels: true })
  const b = theBox(D, doc)
  assert.ok(b, 'the box stays open')
  assert.match(b.textContent, /Lena's samples · 0 of 3 picked/)
  assert.equal(checkboxes(D, b).filter((c) => c.getAttribute('disabled') === null).length, 1, 'the 12 s clip can be ticked now')
})

test('ui: a tick redraws the box from the view; a refused tick unchecks', async () => {
  const { doc, session, P, D } = await page()
  P.box.open(VIEW, 'Speaker 1', null, null, {})
  const cb = checkboxes(D, theBox(D, doc))[0]
  cb.checked = true
  cb.dispatch('change')
  assert.deepEqual(session.calls.at(-1), ['tick', { index: 0, on: true }])
  session.emit('done', { req: 1, kind: 'tick', ok: false, text: 'Three samples already.' })
  assert.equal(checkboxes(D, theBox(D, doc))[0].checked, false, 'refused: the box shows what the view says')
  const ticked = clone(VIEW)
  ticked.clips['Speaker 1'][0].ticked = true
  session.set({ ...session.state(), view: ticked })
  session.emit('delta', { pass: 'p1', clips: true })
  const b = theBox(D, doc)
  assert.equal(checkboxes(D, b)[0].checked, true)
  assert.match(b.textContent, /1 of 3 picked/)
})

test('ui: the box drawn again stays where it was, keeps the clip playing and the name being typed', async () => {
  const { doc, session, player, P, D } = await page()
  P.box.open(VIEW, 'Speaker 1', null, null, {})
  const first = theBox(D, doc)
  first.style.left = '312px'
  first.style.top = '140px'
  const input = D.byTag(first, 'input').find((x) => x.getAttribute('type') === 'text')
  input.value = 'Sammy'
  input.dispatch('input')
  doc.activeElement = input // the fake document keeps no focus: the field had it
  player.emit('state', { play: 'paused', clip: 1, underruns: 0 })
  session.emit('delta', { pass: 'p1', clips: true })
  const b = theBox(D, doc)
  assert.ok(b === first, 'drawn again in place: the same element')
  assert.equal(b.style.left, '312px')
  assert.equal(b.style.top, '140px')
  const again = D.byTag(b, 'input').find((x) => x.getAttribute('type') === 'text')
  assert.equal(again.value, 'Sammy')
  assert.equal(again.focused, 1, 'the field keeps the keys')
  assert.match([...D.all(b)].find((e) => e.getAttribute && e.getAttribute('data-i') === '1').getAttribute('class'), /playing/)
})

test('ui: under 1100 px a speaker picked from Speakers ▾ opens its box and the box stays', async () => {
  const { doc, P, D, timers } = await page()
  D.button(P.bar, 'Speakers ▾').click()
  const menu = dialogs(D, doc).find((e) => e.getAttribute('aria-label') === 'Speakers')
  assert.ok(menu)
  const pick = D.byTag(menu, 'button').find((b) => /Lena/.test(b.textContent))
  pick.click()
  for (const fn of timers.splice(0)) fn()
  assert.equal(P.box.isOpen(), true)
  assert.ok(theBox(D, doc), 'the box is still in the page')
  assert.equal(dialogs(D, doc).some((e) => e.getAttribute('aria-label') === 'Speakers'), false, 'the menu went')
})

test('ui: a click on a note card scrolls to its place and flashes it, also when it locates', async () => {
  const { doc, panel, P, D } = await page()
  const lay = P.rows.layout()
  const at = lay.starts[2] + 'Not much, '.length
  const k = kit.makeAnchor(lay.full, at, at + 'the notes'.length)
  const note = { id: 'n1', quote: '00:14 Lena?: the notes', anchor: { ...k.anchor, t: 14, lineFrom: 2, lineTo: 2 }, text: '', rev: 1, author: { access: 'owner' } }
  assert.ok(P.rows.locate(note), 'the note locates')
  panel.pushNotes({ global: '', notes: [note], rev: 1 })
  await D.flush()
  const q = [...D.all(doc.body)].find((e) => /cc-kit-note-q/.test(e.getAttribute('class') || ''))
  assert.ok(q, 'the card shows its quote')
  q.click()
  assert.match(P.rows.rowOf(2).getAttribute('class'), /flash/)
})

test('ui: a line the voice check left out shows its label, in the row, the filter and the search', async () => {
  const v = clone(VIEW)
  v.lines.push({ i: 5, start: 60, end: 66, label: 'Speaker 3', speaker: 'Speaker 3', text: 'One more thing on invoices.', fix: null, doubt: { why: 'left' } })
  const { P, D, doc } = await page({ view: v })
  const who = P.rows.rowOf(5).childNodes[1]
  assert.equal(who.textContent, 'Speaker 3')
  assert.equal(P.rows.rowOf(4).childNodes[1].textContent, 'Ruth', 'the label is still Ruth on its other lines')
  assert.ok(P.rows.rowOf(5).childNodes.some((c) => /(^| )doubt( |$)/.test(c.getAttribute && (c.getAttribute('class') || ''))), 'with its ?')
  assert.deepEqual(D.byTag(P.spk, 'option').map((o) => o.textContent), ['All speakers', 'Sam', 'Lena?', 'Ruth', 'Speaker 3'])
  P.q.value = 'ruth invoices'
  P.q.dispatch('input')
  assert.equal(P.cnt.textContent, '1 of 1', 'only the line the transcript gives Ruth')
  const w = wordsNode(P.rows.rowOf(5))
  select(doc, w, 0, w, 3)
  assert.match(P.rows.rendered.selection().quote, /^01:00 Speaker 3: One$/, 'a note quote names it by its label')
})

test('ui: the search matches a left line by its label, not the name the transcript still holds for it', async () => {
  const v = clone(VIEW)
  // The voice check left the line out, but its speaker field still holds the recognised name.
  v.lines.push({ i: 5, start: 60, end: 66, label: 'Speaker 3', speaker: 'Ruth', text: 'One more thing on invoices.', fix: null, doubt: { why: 'left' } })
  const { P } = await page({ view: v })
  assert.equal(P.rows.rowOf(5).childNodes[1].textContent, 'Speaker 3')
  P.q.value = 'speaker invoices'
  P.q.dispatch('input')
  assert.equal(P.cnt.textContent, '1 of 1', 'found by the label its row shows')
  P.q.value = 'ruth more thing'
  P.q.dispatch('input')
  assert.match(P.cnt.textContent, /^No line has all of/, 'not by the name its row does not show')
})

test("ui: the name on a moved line opens its current speaker's box; This line was… lists from there", async () => {
  const v = clone(VIEW)
  v.lines[3] = { ...v.lines[3], speaker: 'Ruth', fix: 'moved' }
  const { doc, P, D } = await page({ view: v })
  P.rows.rowOf(3).childNodes[1].click()
  const b = theBox(D, doc)
  assert.equal(b.getAttribute('aria-label'), 'Speaker Ruth')
  const choices = B.reassignChoices(v, v.lines[3]).filter((c) => !c.sep).map((c) => c.label)
  assert.deepEqual(choices, ['Me', 'Sam', 'Lena?', 'Lena', 'Tomas', 'Ann', 'New name…'], 'Ruth is where it is now, so not offered')
  const toTomas = { i: 3, label: 'Speaker 2', speaker: 'Tomas', fix: 'moved' }
  assert.equal(B.currentLabel(v, toTomas), null, 'moved to a name with no label')
  const fromTomas = B.reassignChoices(v, toTomas).filter((c) => !c.sep).map((c) => c.label)
  assert.ok(fromTomas.includes('Lena?') && fromTomas.includes('Ruth'), 'every label, its old one too')
  assert.ok(!fromTomas.includes('Tomas'), 'not the name it has now')
  // A note on the moved line names it as its row does.
  const w = wordsNode(P.rows.rowOf(3))
  select(doc, w, 0, w, 3)
  assert.match(P.rows.rendered.selection().quote, /^00:26 Ruth: Two$/)
})

test('ui: the search finds a line by the name its row shows', async () => {
  const v = clone(VIEW)
  v.lines[3] = { ...v.lines[3], speaker: 'Ruth', fix: 'moved' }
  const { P } = await page({ view: v })
  P.q.value = 'ruth'
  P.q.dispatch('input')
  assert.equal(P.cnt.textContent, '1 of 2', 'the moved line and Ruth\'s own, never Lena\'s line under the same label')
})

test('ui: Shift+→ while playing moves by a seek (the player debounces), never a new play per key', async () => {
  const { doc, player } = await page({}, { play: 'playing' })
  doc.dispatch('keydown', { key: 'ArrowRight', shiftKey: true })
  doc.dispatch('keydown', { key: 'ArrowRight', shiftKey: true, repeat: true })
  assert.deepEqual(player.calls.map((c) => c[0]), ['seek', 'seek'])
  assert.equal(player.calls[0][1], 9)
})

test('ui: a naming patches the rows in place: the words, the now row and the search position stay', async () => {
  const { session, P } = await page()
  const row = P.rows.rowOf(2)
  const words = wordsNode(row)
  P.rows.setNow(3)
  P.q.value = 'the'
  P.q.dispatch('input')
  P.step(1)
  assert.equal(P.cnt.textContent, '2 of 2')
  session.set({ ...session.state(), view: NAMED })
  session.emit('delta', { pass: 'p1', lines: [2, 3], labels: true })
  // ok(a === b), never equal(a, b): a failing equal would print two DOM trees, which takes minutes.
  assert.ok(P.rows.rowOf(2) === row, 'the same row element')
  assert.ok(wordsNode(P.rows.rowOf(2)) === words, 'the same words node: a selection in it survives')
  assert.equal(row.childNodes[1].textContent, 'Lena')
  assert.match(P.rows.rowOf(3).getAttribute('class'), /(^| )now( |$)/)
  assert.equal(P.cnt.textContent, '2 of 2')
})

test('ui: every change of a query stops following, refining one included', async () => {
  const { player, P } = await page()
  player.emit('state', { play: 'playing', clip: null, underruns: 0 })
  P.q.value = 'in'
  P.q.dispatch('input')
  assert.equal(P.follow().follow, false)
  P.pill.click()
  assert.equal(P.follow().follow, true)
  P.q.value = 'inv'
  P.q.dispatch('input')
  assert.equal(P.follow().follow, false)
})

test('ui: the box shows every ticked clip past the eighth and counts picks per person', () => {
  const many = Array.from({ length: 10 }, (_, k) => ({ i: k, start: k * 10, end: k * 10 + 9, measured: true, ticked: k === 8 }))
  const v = { ...clone(VIEW), lines: [], clips: { 'Speaker 1': many } }
  assert.deepEqual(B.clipRows(v, 'Speaker 1').map((c) => c.i), [0, 1, 2, 3, 4, 5, 6, 7, 8])
  const two = clone(VIEW)
  two.labels.push({ label: 'Speaker 4', name: 'Sam', source: 'confirmed' })
  two.clips['Speaker 1'][0].ticked = true
  two.clips['Speaker 4'] = [{ i: 9, start: 90, end: 99, measured: true, ticked: true }, { i: 10, start: 100, end: 109, measured: true, ticked: true }]
  assert.match(B.clipsHead(two, 'Speaker 1'), /3 of 3 picked/)
  assert.equal(B.tickState(two, 'Speaker 1', { start: 0, end: 9, measured: true }).can, false, 'Sam has three on his other label')
})

test('ui: a clip under 5 s reads its whole seconds, never rounded up to 5', () => {
  assert.equal(B.tickState(VIEW, 'Speaker 1', { start: 0, end: 4.6 }).why, '4 s · too short')
})

test('ui: under 700 px the search still shows its count and its no-hits line', () => {
  const css = fs.readFileSync(path.join(ROOT, 'overlay', 'meeting.css'), 'utf8')
  const narrow = css.slice(css.indexOf('@media (max-width: 699px)'))
  const block = narrow.slice(0, narrow.indexOf('\n}'))
  assert.ok(block.includes('.search .cnt'), 'the narrow layout places the count')
  assert.ok(!/\.search \.cnt \{[^}]*display: none/.test(block))
})

test('ui: a note on the second of two equal words marks the second', () => {
  const rows = [{ i: 0, start: 0, words: 'yes, and then yes again', who: 'Sam' }]
  const lay = R.layout(rows)
  const made = kit.makeAnchor(lay.full, 14, 17)
  const note = { id: 'n', quote: '00:00 Sam: yes', anchor: { ...made.anchor, t: 0, lineFrom: 0, lineTo: 0 } }
  assert.deepEqual(R.locateNote(rows, lay, note), { start: 14, end: 17 })
  const first = kit.makeAnchor(lay.full, 0, 3)
  assert.deepEqual(R.locateNote(rows, lay, { ...note, anchor: { ...first.anchor, t: 0, lineFrom: 0, lineTo: 0 } }), { start: 0, end: 3 })
})

test('ui: a refused or abandoned clip leaves the Undo toast alone (the player reports its own failures)', async () => {
  const { doc, session, D } = await page()
  session.emit('done', { req: 1, kind: 'name', ok: true, text: 'Speaker 2 is Lena', undo: { op: 'o' } })
  session.emit('done', { req: 2, kind: 'clip', ok: false, reason: 'superseded', text: 'This clip could not be played.' })
  const t = toastEl(D, doc)
  assert.match(t.textContent, /Speaker 2 is Lena/)
  assert.ok(D.button(t, 'Undo'))
})

test('ui: ˄ ˅ step only through the hits the speaker filter shows', async () => {
  const { P } = await page()
  P.spk.value = 'Ruth'
  P.spk.dispatch('change')
  P.q.value = 'the'
  P.q.dispatch('input')
  assert.equal(P.cnt.textContent, '1 of 1', 'the count covers the rows the filter shows: Ruth\'s')
  P.step(1)
  assert.equal(P.cnt.textContent, '1 of 1', 'Lena\'s hidden line is skipped')
  P.step(-1)
  assert.equal(P.cnt.textContent, '1 of 1')
  P.spk.value = ''
  P.spk.dispatch('change')
  assert.match(P.cnt.textContent, /^\d of 2$/, 'every hit again once the filter is cleared')
})

// ---------- the panel page, run as the app runs it ----------

async function panelPage() {
  const D = await dom()
  const doc = new D.FakeDocument()
  const main = doc.createElement('div')
  main.setAttribute('id', 'main')
  doc.body.appendChild(main)
  doc.getElementById = (id) => [...D.all(doc.body)].find((e) => e.getAttribute && e.getAttribute('id') === id) || null
  const posts = []
  const timers = []
  let onMsg = null
  const ccPanel = { view: { remote: false }, post: (m) => posts.push(m), onMessage: (f) => (onMsg = f), onConnect: (f) => f() }
  const sb = { document: doc, ccPanel, ListenLogic: require('../panels/listen/logic.js'), setTimeout: (fn) => (timers.push(fn), timers.length), clearTimeout: () => {} }
  sb.globalThis = sb
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'panels', 'listen', 'index.js'), 'utf8'), sb)
  const send = (m) => onMsg(m)
  send({ type: 'state', installed: true, folder: { path: '/x' } })
  send({ type: 'meetings', list: [{ name: 'm1', date: 'Fri 11 Dec', seconds: 60, transcript: true, audio: true }] })
  return { D, doc, posts, timers, send }
}

test('panel: Transcribe again asks first, in place, as the window does', async () => {
  const { D, doc, posts } = await panelPage()
  const b = D.button(doc.body, 'Transcribe again')
  b.click()
  assert.equal(posts.filter((p) => p.type === 'transcribe').length, 0, 'the first click only asks')
  assert.equal(b.textContent, 'Confirm: Transcribe again')
  assert.match(doc.getElementById('meetings').textContent, /a note that no longer matches keeps only its time and its quote/, 'the warning shows while it waits')
  b.click()
  assert.ok(!/no longer matches/.test(doc.getElementById('meetings').textContent), 'and goes once it is sent')
  assert.equal(JSON.stringify(posts.at(-1)), JSON.stringify({ type: 'transcribe', name: 'm1' }))
})

test('panel: a state message keeps the hit list as it is when the hits did not change', async () => {
  const { D, doc, posts, timers, send } = await panelPage()
  const gq = doc.getElementById('gq')
  gq.value = 'invoices'
  gq.dispatch('input')
  for (const fn of timers.splice(0)) fn()
  const seq = posts.at(-1).seq
  send({ type: 'hits', seq, hits: [{ meeting: 'm1', title: 'Weekly', date: 'Fri', names: [], count: 1, rows: [{ i: 4, t: 40, speaker: 'Ruth', text: 'The invoices are through.', marks: [[4, 12]] }] }] })
  const list = D.byTag(doc.getElementById('meetings'), 'ul')[0]
  assert.ok(list)
  send({ type: 'state', installed: true, folder: { path: '/x' } })
  send({ type: 'meetings', list: [{ name: 'm1', date: 'Fri 11 Dec', seconds: 60, transcript: true, audio: true }] })
  assert.ok(D.byTag(doc.getElementById('meetings'), 'ul')[0] === list, 'the same list element')
})


// ---------- the window after review: places, passes, filters and lengths ----------

test('ui: the summary keeps its paragraphs, and an item\'s due goes inside its sentence', async () => {
  const { byTag } = await dom()
  const x = await card({ kind: 'transcript', prep: { state: 'done' }, analysis: { analysis: { ...ANALYSIS, summary: 'Weekly status.\n\nThe landlord sent a new quote.', actions: [{ t: 1, line: 0, text: 'Send the numbers to the team.', who: { label: 'Speaker 4' }, due: 'Monday' }] }, stale: false } })
  const paras = byTag(x.root, 'p').filter((p) => /sumtext/.test(p.getAttribute('class') || ''))
  assert.deepEqual(paras.map((p) => p.textContent), ['Weekly status.', 'The landlord sent a new quote.'])
  assert.match(x.root.textContent, /Tomas: Send the numbers to the team, Monday\./)
})

test('ui: a pass running in another window shows no Cancel and says where to cancel it', async () => {
  const { labelOf, byTag } = await dom()
  const x = await card({ kind: 'transcript', prep: { state: 'running', elsewhere: true }, analysis: null })
  assert.deepEqual(byTag(x.root, 'button').map(labelOf), [])
  assert.match(x.root.textContent, /in another window/)
  const own = await card({ kind: 'transcript', prep: { state: 'running' }, analysis: null })
  assert.deepEqual(byTag(own.root, 'button').map(labelOf), ['Cancel'], 'this window\'s own pass keeps its Cancel')
})

test('ui: a line left as its label under a voice-named label reads the label with "?", with no fresh match', async () => {
  // Recognise voices off: the host sends no doubt, but the transcript still says Speaker 3 for that line.
  const v = clone(VIEW)
  v.recognise = false
  v.lines.push({ i: 5, start: 60, end: 66, label: 'Speaker 3', speaker: 'Speaker 3', text: 'One more thing on invoices.', fix: null })
  const { P } = await page({ view: v })
  assert.equal(P.rows.rowOf(5).childNodes[1].textContent, 'Speaker 3')
  assert.ok(P.rows.rowOf(5).childNodes.some((c) => /(^| )doubt( |$)/.test(c.getAttribute && (c.getAttribute('class') || ''))), 'with its ?')
  assert.equal(P.rows.rowOf(4).childNodes[1].textContent, 'Ruth', 'the label\'s other lines keep the name')
  assert.equal(P.rows.rowOf(2).childNodes[1].textContent, 'Lena?', 'an unnamed label\'s lines are not "left"')
})

test('ui: the box and a row menu opened on one transcript send nothing once another arrives', async () => {
  const { doc, session, P, D } = await page()
  P.box.open(VIEW, 'Speaker 1', 0, null, {})
  // Transcribe again lands while the box is open; the click comes before the page drew the new state.
  session.set({ ...session.state(), view: { ...clone(VIEW), pass: 'p2' } })
  const before = session.calls.length
  D.byTag(theBox(D, doc), 'button').find((b) => /^Every line/.test(b.textContent)).click()
  assert.deepEqual(session.calls.slice(before), [], 'nothing named on the new transcript')
  assert.match(toastEl(D, doc).textContent, /transcript changed/)
  // Drawn: an open box closes with the transcript it was opened on.
  session.emit('state', session.state())
  P.box.open(session.state().view, 'Speaker 1', 0, null, {})
  assert.ok(theBox(D, doc))
  session.set({ ...session.state(), view: { ...clone(VIEW), pass: 'p3' } })
  session.emit('state', session.state())
  assert.ok(theBox(D, doc) === undefined, 'closed with its transcript')
  // A row's ⋯ menu picked after a new transcript arrived sends nothing either.
  const m = P.lineMenu(2, null)
  session.set({ ...session.state(), view: { ...clone(VIEW), pass: 'p4' } })
  const n = session.calls.length
  D.byTag(m, 'button').find((b) => b.textContent === 'This was…').click()
  const was = dialogs(D, doc).concat([...D.all(doc.body)]).find((e) => e.getAttribute && e.getAttribute('aria-label') === 'This line was')
  assert.ok(was === undefined, 'no This line was… list for the old line')
  assert.equal(session.calls.length, n)
})

test('ui: the box Confirm opens sits by its label\'s row as it is after the naming, never in the corner', async () => {
  const { doc, session, P, D } = await page()
  const proto = Object.getPrototypeOf(P.rail)
  const had = Object.prototype.hasOwnProperty.call(proto, 'getBoundingClientRect')
  const orig = proto.getBoundingClientRect
  try {
    // The rail's own rows have a place; a button that left the page measures 0 × 0 (the Confirm clicked).
    proto.getBoundingClientRect = function () {
      const on = this.parentNode && this.getAttribute && this.getAttribute('data-label') === 'Speaker 2'
      return on ? { left: 820, top: 300, right: 990, bottom: 324, width: 170, height: 24 } : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }
    }
    D.button(P.rail, 'Confirm').click()
    session.set({ ...session.state(), view: NAMED })
    session.emit('delta', { pass: 'p1', lines: [2, 3], labels: true })
    session.emit('done', { req: 1, kind: 'name', ok: true, text: 'Speaker 2 is Lena', undo: { op: 'o' } })
    let b = theBox(D, doc)
    assert.ok(b)
    assert.equal(b.style.left, '572px', 'by the rail row, kept inside the window')
    assert.equal(b.style.top, '330px', 'under it')
    // Narrow: the rail does not show and no row of the label is on screen: the box centres itself.
    b.remove()
    P.box.close()
    proto.getBoundingClientRect = function () {
      return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }
    }
    session.set({ ...session.state(), view: VIEW })
    session.emit('state', session.state())
    D.button(P.rail, 'Confirm').click()
    session.set({ ...session.state(), view: NAMED })
    session.emit('delta', { pass: 'p1', lines: [2, 3], labels: true })
    session.emit('done', { req: 2, kind: 'name', ok: true, text: 'Speaker 2 is Lena', undo: { op: 'o' } })
    b = theBox(D, doc)
    assert.notEqual(b.style.left, '8px')
    assert.equal(b.style.left, '290px', 'centred')
  } finally {
    if (had) proto.getBoundingClientRect = orig
    else delete proto.getBoundingClientRect
  }
})

test('ui: a note card scrolls to its note (the kit\'s focus too), and shows a row the speaker filter hid', async () => {
  const focused = []
  const spy = Object.create(kit)
  Object.defineProperty(spy, 'focusNote', { value: (r, id) => (focused.push(id), kit.focusNote(r, id)) })
  const { doc, panel, P, D } = await page({}, { kit: spy })
  const lay = P.rows.layout()
  const at = lay.starts[2] + 'Not much, '.length
  const k = kit.makeAnchor(lay.full, at, at + 'the notes'.length)
  const note = { id: 'n1', quote: '00:14 Lena?: the notes', anchor: { ...k.anchor, t: 14, lineFrom: 2, lineTo: 2 }, text: '', rev: 1, author: { access: 'owner' } }
  panel.pushNotes({ global: '', notes: [note], rev: 1 })
  await D.flush()
  {
    let scrolled = 0
    P.rows.rowOf(2).scrollIntoView = () => scrolled++
    P.spk.value = 'Sam'
    P.spk.dispatch('change')
    assert.ok(P.rows.rowOf(2).hidden, 'the filter hides Lena\'s row')
    ;[...D.all(doc.body)].find((e) => /cc-kit-note-q/.test(e.getAttribute('class') || '')).click()
    assert.equal(P.spk.value, '', 'the filter is cleared')
    assert.ok(!P.rows.rowOf(2).hidden, 'the row shows')
    assert.deepEqual(focused, ['n1'], 'the kit focuses the note')
    assert.ok(scrolled >= 1, 'the row is scrolled to')
    assert.match(P.rows.rowOf(2).getAttribute('class'), /flash/)
  }
})

test('ui: a clip of 5 s by the host\'s rule can be ticked (8.2 − 3.2 is 4.999… in floating point)', () => {
  assert.equal(B.tickState(VIEW, 'Speaker 1', { start: 3.2, end: 8.2, measured: true }).can, true)
  assert.equal(B.tickState(VIEW, 'Speaker 1', { start: 0, end: 4.996, measured: true }).why, '4 s · too short')
})

test('ui: New name… on a line moved to a name with no speaker here names that line, not its old speaker', async () => {
  const v = clone(VIEW)
  v.lines[3] = { ...v.lines[3], speaker: 'Tomas', fix: 'moved' }
  const { doc, session, P, D } = await page({ view: v })
  D.byTag(P.lineMenu(3, null), 'button').find((b) => b.textContent === 'This was…').click()
  const was = [...D.all(doc.body)].find((e) => e.getAttribute && e.getAttribute('aria-label') === 'This line was')
  D.byTag(was, 'button').find((b) => b.textContent === 'New name…').click()
  assert.ok(theBox(D, doc) === undefined, 'not the box of Speaker 2, where the line was before')
  const box = dialogs(D, doc).find((e) => e.getAttribute('aria-label') === 'Name this line')
  assert.ok(box)
  const input = D.byTag(box, 'input')[0]
  input.value = 'Tom'
  D.button(box, 'This line only').click()
  assert.deepEqual(session.calls.at(-1), ['name', { index: 3, name: 'Tom' }])
})

test('ui: the box drawn again keeps a Not this speaker… list open and the focus on the clip ticked', async () => {
  const { doc, session, P, D } = await page()
  P.box.open(NAMED, 'Speaker 2', null, null, {})
  session.set({ ...session.state(), view: NAMED })
  const b = theBox(D, doc)
  D.byTag(b, 'button').find((x) => x.textContent === 'Not this speaker…').click()
  const list = () => [...D.all(doc.body)].find((e) => e.getAttribute && e.getAttribute('aria-label') === 'This line was')
  assert.ok(list(), 'the list is open')
  const cb = checkboxes(D, b)[0]
  doc.activeElement = cb // the fake document keeps no focus: the tick had it
  const ticked = clone(NAMED)
  ticked.clips['Speaker 2'][0].ticked = true
  session.set({ ...session.state(), view: ticked })
  session.emit('delta', { pass: 'p1', clips: true })
  assert.ok(theBox(D, doc) === b, 'the same box')
  assert.ok(list(), 'the list is still open')
  const again = checkboxes(D, theBox(D, doc))[0]
  assert.equal(again.checked, true)
  assert.equal(again.focused, 1, 'the ticked clip keeps the focus')
})

test('ui: the scrubber and the time follow the player\'s length as a recording grows', async () => {
  const { player, P, D } = await page()
  const time = [...D.all(P.bar)].find((e) => e.getAttribute && e.getAttribute('class') === 'time')
  assert.match(time.textContent, /\/ 05:00$/)
  player.length = () => 420
  player.emit('length', { seconds: 420 })
  assert.match(time.textContent, /\/ 07:00$/)
})

test('ui: at 1000 px the bar keeps one row: the player gives way and its time never shrinks into the scrubber', () => {
  const css = fs.readFileSync(path.join(ROOT, 'overlay', 'meeting.css'), 'utf8')
  const narrow = css.slice(css.indexOf('@media (max-width: 1099px)'), css.indexOf('@media (max-width: 699px)'))
  assert.match(narrow, /\.player \{ flex-basis: 200px; \}/)
  assert.match(narrow, /\.search \.q \{ width: 200px; \}/)
  assert.match(narrow, /\.spk \{ max-width: 150px; \}/)
  assert.match(css, /\.time \{[^}]*white-space: nowrap;[^}]*flex: none;/)
})

test('ui: a row patch writes only what changed: a new name sets the text, never the same class, title or label again', async () => {
  const { rows } = await mount()
  const row = rows.rowOf(3)
  const who = row.childNodes[1]
  const doubt = row.childNodes.find((c) => c.getAttribute && /doubt/.test(c.getAttribute('class') || ''))
  const sets = []
  for (const e of [row, who]) {
    const orig = e.setAttribute.bind(e)
    e.setAttribute = (k, v) => (sets.push(k), orig(k, v))
  }
  assert.equal(rows.patch([{ ...ROWS[3], who: 'Ruth Berg', spk: 'Ruth Berg' }]), true)
  assert.equal(rows.rowOf(3).childNodes[1].textContent, 'Ruth Berg')
  assert.deepEqual(sets, [], 'no attribute written again with its own value')
  assert.ok(rows.rowOf(3).childNodes.includes(doubt), 'the "?" slot is kept when the doubt did not change')
  // Positive control: a change of class is written.
  assert.equal(rows.patch([{ ...ROWS[3], who: 'Ruth?', spk: 'Speaker 3', whoClass: 'sg' }]), true)
  assert.deepEqual(sets, ['class', 'title'])
})

test('ui: a note that no longer locates jumps by its time, and shows a row the speaker filter hid', async () => {
  const { doc, panel, P, D } = await page()
  // Its words are gone (Transcribe again changed the line): only its time, 0:14, is left to go by.
  const note = { id: 'n2', quote: '00:14 Lena?: words no longer here', anchor: { at: 9999, length: 5, prefix: 'zzz', suffix: 'zzz', occurrence: 0, t: 14, lineFrom: 2, lineTo: 2 }, text: '', rev: 1, author: { access: 'owner' } }
  assert.ok(!P.rows.locate(note), 'the note does not locate')
  panel.pushNotes({ global: '', notes: [note], rev: 1 })
  await D.flush()
  P.spk.value = 'Sam'
  P.spk.dispatch('change')
  assert.ok(P.rows.rowOf(2).hidden, 'the filter hides the row at 0:14')
  ;[...D.all(doc.body)].find((e) => /cc-kit-note-q/.test(e.getAttribute('class') || '')).click()
  assert.equal(P.spk.value, '', 'the filter is cleared')
  assert.ok(!P.rows.rowOf(2).hidden, 'the row shows')
  assert.match(P.rows.rowOf(2).getAttribute('class'), /flash/)
})

test('ui: with every hit under other speakers the count says the filter hides them, and recounts when it clears', async () => {
  const { P } = await page()
  P.spk.value = 'Sam'
  P.spk.dispatch('change')
  P.q.value = 'notes'
  P.q.dispatch('input')
  assert.equal(P.cnt.textContent, '1 hit hidden by the filter')
  P.spk.value = ''
  P.spk.dispatch('change')
  assert.equal(P.cnt.textContent, '1 of 1')
  P.q.value = 'nothing like it'
  P.q.dispatch('input')
  assert.equal(P.cnt.textContent, 'No line has all of: nothing like it', 'no hit at all still says so')
})

test('ui: New name… in a Not this speaker… list kept open across a redraw reads the view as it is now', async () => {
  const { doc, session, P, D } = await page()
  P.box.open(VIEW, 'Speaker 2', null, null, {})
  const b = theBox(D, doc)
  D.byTag(b, 'button').find((x) => x.textContent === 'Not this speaker…').click()
  // Meanwhile line 2 was moved to Sam (another window): the box redraws, the list stays open.
  const moved = clone(VIEW)
  moved.lines[2] = { ...moved.lines[2], speaker: 'Sam', fix: 'moved' }
  session.set({ ...session.state(), view: moved })
  session.emit('delta', { pass: 'p1', lines: [2] })
  const list = [...D.all(doc.body)].find((e) => e.getAttribute && e.getAttribute('aria-label') === 'This line was')
  assert.ok(list, 'the list is still open')
  D.byTag(list, 'button').find((x) => x.textContent === 'New name…').click()
  const now = dialogs(D, doc).find((e) => /^Speaker /.test(e.getAttribute('aria-label') || ''))
  assert.equal(now.getAttribute('aria-label'), 'Speaker Sam', 'the speaker the line is under now')
})

test('ui: an answer that changed nothing and brings no Undo leaves the standing toast and its Undo', async () => {
  const { doc, session, D } = await page()
  session.set({ ...session.state(), view: NAMED })
  session.emit('delta', { pass: 'p1', lines: [2, 3], labels: true, suggested: true })
  session.emit('done', { req: 1, kind: 'name', ok: true, text: 'Speaker 2 is Lena', undo: { op: 'u1' } })
  assert.ok(D.button(toastEl(D, doc), 'Undo'))
  // Enter in the box that already holds "Lena": the host changes nothing and answers with no Undo.
  session.emit('done', { req: 2, kind: 'name', ok: true, text: 'Speaker 2 is Lena' })
  const t = toastEl(D, doc)
  assert.ok(D.button(t, 'Undo'), 'the Undo still stands')
  D.button(t, 'Undo').click()
  assert.deepEqual(session.calls.at(-1), ['undo', 'u1'])
  // Positive control: an answer after a real change, even with no Undo, is shown.
  session.emit('done', { req: 3, kind: 'name', ok: true, text: 'Speaker 2 is Lena' })
  session.set({ ...session.state(), view: VIEW })
  session.emit('delta', { pass: 'p1', lines: [2, 3], labels: true })
  session.emit('done', { req: 4, kind: 'forget', ok: true, text: 'Forgot Lena' })
  assert.match(toastEl(D, doc).textContent, /Forgot Lena/)
})

test('ui: a patched row is drawn exactly as a fresh render of the same state (seeded random deltas)', async () => {
  const { FakeDocument } = await dom()
  // A small seeded generator (mulberry32): the same deltas on every run, so a failure names its step.
  let seed = 20261213
  const rnd = () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const pick = (xs) => xs[Math.floor(rnd() * xs.length)]
  const make = () => {
    const doc = new FakeDocument()
    const root = doc.createElement('div')
    doc.body.appendChild(root)
    const rows = R.create({ doc, kit, root, nameOf: (r) => r.who.replace(/\?$/, ''), on: {}, setTimeout: () => 0, clearTimeout: () => {} })
    return rows
  }
  /** An element as drawn: its tag, every attribute (class as a set of words), and its children in order. */
  const shape = (n) => {
    if (n.nodeType === 3) return JSON.stringify(n.nodeValue)
    const attrs = [...n.attrs].map(([k, v]) => k + '=' + (k === 'class' ? v.split(' ').filter(Boolean).sort().join(' ') : v)).sort()
    return n.tagName.toLowerCase() + '[' + attrs.join(',') + '](' + Array.from(n.childNodes).map(shape).join(',') + ')'
  }
  const field = () => ({
    who: pick(['Sam', 'Lena?', 'Speaker 2', 'Ruth', 'Me', 'Speaker 3']),
    whoClass: pick(['', 'sg', 'un']),
    colour: pick([null, 0, 1, 2, 3]),
    label: pick(['Speaker 1', 'Speaker 2', 'Me', null]),
    gone: rnd() < 0.3,
    goneText: pick(['', 'left out: the call\'s echo', 'left out: the call\'s echo (Lena\'s voice)']),
    doubt: rnd() < 0.4,
  })
  let state = Array.from({ length: 12 }, (_, i) => ({ i, start: i * 5, words: 'Line ' + i + ' of the stand-in meeting.', ...field() }))
  state = state.map((r) => ({ ...r, spk: r.who }))
  const patched = make()
  patched.render(state, { audio: true })
  for (let step = 0; step < 300; step++) {
    // Some rows change some fields; the rest are sent as they are (a naming sends every row).
    state = state.map((r) => {
      if (rnd() < 0.5) return r
      const f = field()
      const next = { ...r }
      for (const k of Object.keys(f)) if (rnd() < 0.5) next[k] = f[k]
      next.spk = next.who
      return next
    })
    assert.equal(patched.patch(state), true)
    const fresh = make()
    fresh.render(state, { audio: true })
    for (const r of state) assert.equal(shape(patched.rowOf(r.i)), shape(fresh.rowOf(r.i)), 'step ' + step + ', row ' + r.i)
  }
}, 20000)
