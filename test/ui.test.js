'use strict'
// The meeting window's UI (overlay/*.js) on the overlay kit's own fake DOM (test/helpers/kit-fake-dom.mjs): the rows
// and the RenderedDocument adapter the kit's notes and selection menu run on, the speaker box, the Summary card, the
// keys and the layouts. The kit runs as the page runs it, a classic script in its own realm.
const test = require('node:test')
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
