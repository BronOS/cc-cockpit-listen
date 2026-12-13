'use strict'
// Search: the one fold and match rule (lib/fold.js) the page and the host share, and the search across meetings.
// Invented stand-ins only (Sam, Lena, Ruth, Tomas).

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const F = require('../lib/fold')
const S = require('../lib/search')
const M = require('../lib/meetings')
const N = require('../lib/naming')

function folder() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'listen-search-'))
}
/** A meeting folder with a transcript (rows: [speaker, start, text]) or only a live draft; audio so the list counts it. */
function meeting(root, name, { rows, draft, analysis, names } = {}) {
  const dir = path.join(root, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'them.wav'), 'RIFF')
  if (rows) fs.writeFileSync(path.join(dir, 'transcript.json'), JSON.stringify(rows.map(([speaker, start, text]) => ({ speaker, start, end: start + 4, text }))))
  if (draft) fs.writeFileSync(path.join(dir, 'live.jsonl'), draft.map(([speaker, start, text]) => JSON.stringify({ speaker, start, end: start + 3, text })).join('\n') + '\n')
  if (names) fs.writeFileSync(path.join(dir, 'names.json'), JSON.stringify(names))
  if (rows) N.relabel(dir, {})
  if (analysis) {
    const pass = analysis.pass || N.view(dir, {}).pass
    fs.writeFileSync(path.join(dir, 'analysis.json'), JSON.stringify({ version: 1, pass, at: 1, model: 'sonnet', effort: 'medium', instructions: '', costUsd: 0, title: analysis.title, summary: '', dropped: 0, topics: analysis.topics || [], decisions: [], actions: analysis.actions || [], extra: [] }))
  }
  return dir
}

const ACUTE = String.fromCodePoint(0x301) // a combining acute accent: text that arrives already decomposed

test('fold: accents and case folded, marks stripped', { timeout: 5000 }, () => {
  assert.equal(F.fold('Café ÉTÉ'), 'cafe ete')
  assert.equal(F.fold('Ёлка'), 'елка')
  assert.equal(F.fold('Tomás'), 'tomas')
  assert.equal(F.fold('Cafe' + ACUTE), 'cafe')
})

test('fold: indexed fold maps each folded character back into the original text', { timeout: 5000 }, () => {
  const s = 'Re' + ACUTE + 'sumé of Tomás'
  const { text, at } = F.foldIndexed(s)
  assert.equal(text, 'resume of tomas')
  assert.equal(at.length, text.length + 1)
  assert.equal(at[text.length], s.length)
  const k = text.indexOf('tomas')
  assert.equal(s.slice(at[k], at[k + 5]), 'Tomás')
  // "resume" covers the decomposed é too.
  assert.equal(s.slice(at[0], at[6]), 'Re' + ACUTE + 'sumé')
})

test('fold: query words are folded, split on space, unique, capped', { timeout: 5000 }, () => {
  assert.deepEqual(F.queryWords('  Budget  QUOTE budget '), ['budget', 'quote'])
  assert.deepEqual(F.queryWords(''), [])
  assert.deepEqual(F.queryWords('   '), [])
  assert.deepEqual(F.queryWords(null), [])
  assert.equal(F.queryWords(Array.from({ length: 100 }, (_, i) => 'w' + i).join(' ')).length, F.MAX_QUERY_WORDS)
})

test('fold: a line matches when every word is in its words or its speaker name; marks index the words', { timeout: 5000 }, () => {
  const words = 'Did the quote for the café come in?'
  assert.deepEqual(F.matchText(words, 'Ruth', F.queryWords('cafe QUOTE')), [
    [8, 13],
    [22, 26],
  ])
  // A word found only in the speaker's name still counts; it marks nothing in the words.
  assert.deepEqual(F.matchText(words, 'Ruth', F.queryWords('ruth quote')), [[8, 13]])
  assert.deepEqual(F.matchText(words, 'Ruth', F.queryWords('ruth')), [])
  // A substring inside a word counts.
  assert.deepEqual(F.matchText(words, 'Ruth', F.queryWords('quot')), [[8, 12]])
  // One word missing: no match.
  assert.equal(F.matchText(words, 'Ruth', F.queryWords('quote budget')), null)
  // No words: no match (an empty query finds nothing).
  assert.equal(F.matchText(words, 'Ruth', []), null)
  // Overlapping hits merge; every occurrence is marked.
  assert.deepEqual(F.matchText('the theme', '', F.queryWords('the them')), [
    [0, 3],
    [4, 8],
  ])
  // A missing speaker is no speaker.
  assert.deepEqual(F.matchText('Hello Lena', undefined, F.queryWords('lena')), [[6, 10]])
})

test('search: every word, folded, in a line or its speaker; newest meeting first; title and topic hits as rows', { timeout: 10000 }, async () => {
  const root = folder()
  meeting(root, '2026-12-01_090000', { rows: [['Speaker 1', 0, 'The budget for the café'], ['Speaker 2', 10, 'Budget again']], analysis: { title: 'Budget review', topics: [{ t: 10, line: 1, title: 'Café budget' }] } })
  meeting(root, '2026-12-08_100000', { rows: [['Me', 0, 'Nothing about money'], ['Speaker 1', 5, 'The CAFE budget is fine']] })
  meeting(root, '2026-12-09_100000', { draft: [['Me', 0, 'Live: cafe budget talk']] })
  fs.mkdirSync(path.join(root, 'not-a-meeting'))
  const s = S.create()
  const r = await s.query(root, 'Cafe  BUDGET', { limit: 50 })
  assert.deepEqual(
    r.hits.map((h) => [h.meeting, h.count, h.rows.map((x) => [x.i, x.speaker, x.text, x.marks])]),
    [
      ['2026-12-09_100000', 1, [[0, 'Me', 'Live: cafe budget talk', [[6, 10], [11, 17]]]]],
      ['2026-12-08_100000', 1, [[1, 'Speaker 1', 'The CAFE budget is fine', [[4, 8], [9, 15]]]]],
      ['2026-12-01_090000', 2, [[0, 'Speaker 1', 'The budget for the café', [[4, 10], [19, 23]]], [null, '', 'Café budget', [[0, 4], [5, 11]]]]],
    ]
  )
  const old = r.hits[2]
  assert.deepEqual([old.date, old.title, old.rows[0].t, old.rows[1].t], ['2026-12-01 09:00', 'Budget review', 0, 10])
  // The title is a hit too.
  assert.deepEqual((await s.query(root, 'review')).hits.map((h) => [h.meeting, h.rows[0].i, h.rows[0].text]), [['2026-12-01_090000', null, 'Budget review']])
  // A speaker's name counts, and marks nothing in the words.
  assert.deepEqual((await s.query(root, 'speaker again')).hits[0].rows.map((x) => [x.text, x.marks]), [['Budget again', [[7, 12]]]])
  // Nothing typed, nothing found.
  assert.deepEqual((await s.query(root, '   ')).hits, [])
  assert.deepEqual((await s.query(path.join(root, 'nowhere'), 'x')).hits, [])
})

test('search: 50 rows in all, a snippet of 300 characters around the first mark, the counts whole', { timeout: 10000 }, async () => {
  const root = folder()
  const long = 'x'.repeat(500) + ' needle ' + 'y'.repeat(500)
  meeting(root, '2026-12-01_090000', { rows: Array.from({ length: 40 }, (_, i) => ['Speaker 1', i * 5, 'needle ' + i]) })
  meeting(root, '2026-12-02_090000', { rows: Array.from({ length: 40 }, (_, i) => ['Speaker 1', i * 5, i === 0 ? long : 'needle ' + i]) })
  const r = await S.create().query(root, 'needle', { limit: 50 })
  assert.deepEqual(r.hits.map((h) => [h.meeting, h.count, h.rows.length]), [['2026-12-02_090000', 40, 40], ['2026-12-01_090000', 40, 10]])
  const snip = r.hits[0].rows[0]
  assert.ok(snip.text.length <= 302)
  assert.equal(snip.text.slice(snip.marks[0][0], snip.marks[0][1]), 'needle')
  assert.ok(snip.text.startsWith('…') && snip.text.endsWith('…'))
})

test('search: no 200 cap: every meeting folder is read, not only the list\'s', { timeout: 20000 }, async () => {
  const root = folder()
  for (let i = 0; i < 250; i++) meeting(root, '2026-01-01_' + String(100000 + i), { rows: [['Speaker 1', 0, i === 0 ? 'the oldest one' : 'filler']] })
  const r = await S.create().query(root, 'oldest')
  assert.deepEqual(r.hits.map((h) => h.meeting), ['2026-01-01_100000'])
})

test('search: cached by (path, mtime, size): unchanged files are not read again, a changed one is', { timeout: 10000 }, async () => {
  const root = folder()
  const dir = meeting(root, '2026-12-01_090000', { rows: [['Speaker 1', 0, 'alpha']] })
  const s = S.create()
  await s.query(root, 'alpha')
  const reads = s.stats().reads
  await s.query(root, 'alpha')
  assert.equal(s.stats().reads, reads, 'nothing read again')
  fs.writeFileSync(path.join(dir, 'transcript.json'), JSON.stringify([{ speaker: 'Speaker 1', start: 0, end: 3, text: 'beta gamma' }]))
  const r = await s.query(root, 'gamma')
  assert.equal(r.hits.length, 1)
  assert.ok(s.stats().reads > reads)
})

test('meetings: the list gains Claude\'s title, the names by talk time with suggestions, and prepared', { timeout: 10000 }, () => {
  const root = folder()
  const a = meeting(root, '2026-12-01_090000', {
    rows: [['Me', 0, 'hi'], ['Speaker 1', 4, 'long'], ['Speaker 1', 8, 'longer'], ['Speaker 2', 12, 'short'], ['Speaker 3', 16, 'x'], ['Speaker 3', 20, 'y'], ['Speaker 3', 24, 'z']],
    names: { suggested: [{ label: 'Speaker 2', name: 'Lena', quote: '', time: 0 }], confirmed: { 'Speaker 1': 'Ruth' } },
    analysis: { title: 'Weekly status' },
  })
  meeting(root, '2026-12-02_090000', { rows: [['Speaker 1', 0, 'x']], analysis: { title: 'Old', pass: '0000000000000000' } })
  meeting(root, '2026-12-03_090000', { rows: [['Speaker 1', 0, 'x']] })
  meeting(root, '2026-12-04_090000', { draft: [['Me', 0, 'live']] })
  const cache = S.create()
  const l = M.list(root, { cache })
  const by = Object.fromEntries(l.map((m) => [m.name, m]))
  assert.deepEqual([by['2026-12-01_090000'].title, by['2026-12-01_090000'].prepared], ['Weekly status', 'done'])
  assert.deepEqual(by['2026-12-01_090000'].names, [
    { name: 'Speaker 3', suggested: false },
    { name: 'Ruth', suggested: false },
    { name: 'Lena', suggested: true },
  ])
  assert.deepEqual([by['2026-12-02_090000'].title, by['2026-12-02_090000'].prepared], ['Old', 'stale'])
  assert.deepEqual([by['2026-12-03_090000'].title, by['2026-12-03_090000'].prepared], [null, 'none'])
  assert.deepEqual([by['2026-12-04_090000'].names, by['2026-12-04_090000'].prepared], [[], 'none'])
  // Without a cache the list is 0.4's.
  assert.equal(M.list(root, {})[0].title, undefined)
  assert.ok(a)
})

test('meetings: readDraft: the live draft by position, bad lines skipped', { timeout: 5000 }, () => {
  const root = folder()
  const dir = meeting(root, '2026-12-04_090000', { draft: [['Me', 0, 'one'], ['Others', 3, 'two']] })
  fs.appendFileSync(path.join(dir, 'live.jsonl'), 'not json\n' + JSON.stringify({ speaker: 'Me', start: 9, end: 10, text: 'three' }) + '\n{"speaker":"Me","sta')
  assert.deepEqual(M.readDraft(dir), {
    lines: [
      { i: 0, start: 0, end: 3, speaker: 'Me', text: 'one' },
      { i: 1, start: 3, end: 6, speaker: 'Others', text: 'two' },
      { i: 2, start: 9, end: 10, speaker: 'Me', text: 'three' },
    ],
  })
  assert.equal(M.readDraft(path.join(root, 'nowhere')), null)
})

test('search: action items are hits too, with their time', { timeout: 5000 }, async () => {
  const root = folder()
  meeting(root, '2026-12-01_090000', { rows: [['Speaker 1', 0, 'hello'], ['Speaker 2', 20, 'the money part']], analysis: { title: 'Weekly', actions: [{ t: 20, line: 1, text: 'Send the invoice to Atlas', who: null, due: '' }] } })
  const r = await S.create().query(root, 'invoice')
  assert.deepEqual(r.hits.map((h) => h.rows.map((x) => [x.i, x.t, x.text, x.marks])), [[[null, 20, 'Send the invoice to Atlas', [[9, 16]]]]])
})

test('search: a line hidden as the call\'s echo on the microphone is not a hit', { timeout: 5000 }, async () => {
  const root = folder()
  const dir = meeting(root, '2026-12-01_090000', { rows: [['Speaker 1', 0, 'the budget is fine'], ['Me', 0.2, 'the budget is fine'], ['Me', 8, 'my budget note']] })
  const s = S.create()
  assert.deepEqual((await s.query(root, 'budget')).hits[0].rows.map((x) => [x.i, x.speaker]), [[0, 'Speaker 1'], [1, 'Me'], [2, 'Me']])
  // The person marks line 1 as the call heard by the microphone: it leaves the results (the cache sees names.json).
  fs.writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ suggested: [], confirmed: {}, lines: { 1: 'echo' } }))
  N.relabel(dir, {})
  assert.deepEqual((await s.query(root, 'budget')).hits[0].rows.map((x) => [x.i, x.speaker]), [[0, 'Speaker 1'], [2, 'Me']])
})

test('fold: a final sigma folds as sigma, so a query matches it however it was typed', { timeout: 5000 }, () => {
  const words = (q) => F.queryWords(q)
  for (const q of ['ΔΡΟΜΟΣ', 'δρομος', 'δρομοσ', 'δρόμος']) assert.ok(F.matchText('Ο ΔΡΟΜΟΣ ΕΙΝΑΙ', '', words(q)), q)
  assert.ok(F.matchText('ο δρόμος', '', words('ΔΡΟΜΟΣ')))
})

test('search: a snippet never cuts a character in half (an emoji is two code units)', { timeout: 5000 }, async () => {
  const smile = String.fromCodePoint(0x1f600)
  const root = folder()
  meeting(root, '2026-12-01_090000', { rows: [['Speaker 1', 0, smile.repeat(400) + ' needle ' + smile.repeat(400)]] })
  const row = (await S.create().query(root, 'needle')).hits[0].rows[0]
  assert.ok(row.text.isWellFormed(), 'no lone surrogate')
  assert.equal(row.text.slice(row.marks[0][0], row.marks[0][1]), 'needle')
  for (let k = 1; k < 4; k++) {
    const t = smile.repeat(k) + 'x' + smile.repeat(300) + ' needle'
    const sn = S.snippet(t, [[t.length - 6, t.length]])
    assert.ok(sn.text.isWellFormed())
    assert.equal(sn.text.slice(sn.marks[0][0], sn.marks[0][1]), 'needle')
  }
})
