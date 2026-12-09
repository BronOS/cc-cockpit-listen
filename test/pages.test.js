'use strict'
// The pages' decisions (panels/listen/logic.js, settings/logic.js), DOM-free.

const test = require('node:test')
const assert = require('node:assert/strict')
const P = require('../panels/listen/logic')
const S = require('../settings/logic')

test('panel: clock, meters, the main view', () => {
  assert.equal(P.clock(0), '0:00')
  assert.equal(P.clock(75.9), '1:15')
  assert.equal(P.clock(3723), '1:02:03')
  assert.equal(P.meterPercent(-60), 0)
  assert.equal(P.meterPercent(-90), 0)
  assert.equal(P.meterPercent(-30), 50)
  assert.equal(P.meterPercent(0), 100)
  assert.equal(P.meterPercent(null), 0)
  assert.equal(P.levelText(-180), 'no signal')
  assert.equal(P.levelText(-23.4), '-23 dBFS')
  assert.equal(P.mainView(null, false), 'loading')
  assert.equal(P.mainView({}, true), 'guest')
  assert.equal(P.mainView({ serverMode: true }), 'server')
  assert.equal(P.mainView({ unsupported: 'x' }), 'unsupported')
  assert.equal(P.mainView({ installed: false }), 'install')
  assert.equal(P.mainView({ installed: false, rec: {} }), 'ready', 'a running recording shows even after Remove')
  assert.equal(P.mainView({ installed: true }), 'ready')
})

test('panel: warnings, the recording line, meeting rows and their actions', () => {
  assert.deepEqual(P.warningTexts({ warnings: { them: false, me: false } }), [])
  const w = P.warningTexts({ warnings: { them: true, me: true } })
  assert.equal(w.length, 2)
  assert.match(w[0], /System Audio Recording/)
  assert.match(w[1], /Microphone/)
  assert.equal(P.recordingLine({ state: 'recording', seconds: 65, liveReady: false }), 'Recording · 1:05 · live transcript loading')
  assert.equal(P.recordingLine({ state: 'stopping', seconds: 65 }), 'Stopping · 1:05')
  assert.equal(P.meetingMeta({ seconds: 2530, transcript: true }), '42:10 · transcript')
  assert.equal(P.meetingMeta({ seconds: 10, draft: true, state: 'failed' }), '0:10 · live draft only · the recording failed')
  assert.equal(P.meetingMeta({ live: true, audio: true }), 'recording now · no transcript')
  assert.deepEqual(P.meetingActions({ transcript: true, draft: true, audio: true }), ['view', 'ask', 'retranscribe', 'reveal', 'trash'])
  assert.deepEqual(P.meetingActions({ draft: true, audio: true }, { remote: true }), ['view', 'transcribe', 'trash'])
  assert.deepEqual(P.meetingActions({ draft: true, audio: true }, { busy: true }), ['view', 'reveal', 'trash'])
  assert.deepEqual(P.meetingActions({ audio: true, live: true }), ['reveal'])
  assert.deepEqual(P.meetingActions({ audio: true, transcribing: true }), ['reveal'])
  assert.equal(P.atBottom(100, 200, 310), true)
  assert.equal(P.atBottom(0, 200, 1000), false)
})

test('settings: each state of the install', () => {
  assert.equal(S.view(null).mode, 'loading')
  assert.equal(S.view({ unsupported: 'Listen records on macOS only.' }).mode, 'unsupported')
  assert.equal(S.view({ placeholder: true }).mode, 'placeholder')
  const miss = S.view({ pinned: '0.1.0', error: 'Download failed: checksum mismatch' })
  assert.equal(miss.mode, 'missing')
  assert.match(miss.text, /1 GB/)
  assert.equal(miss.error, 'Download failed: checksum mismatch')
  const dl = S.view({ installing: { step: 'download', done: 12e6, total: 48e6, here: true } })
  assert.equal(dl.percent, 25)
  assert.deepEqual(dl.steps.map((s) => s.state), ['now', 'later', 'later', 'later'])
  assert.match(dl.steps[0].label, /12 of 48 MB/)
  assert.match(dl.help, /Install again picks up/)
  const md = S.view({ installing: { step: 'models', detail: 'Parakeet Ultra', here: false } })
  assert.deepEqual(md.steps.map((s) => s.state), ['done', 'done', 'done', 'now'])
  assert.match(md.steps[3].label, /Parakeet Ultra/)
  assert.equal(md.percent, null)
  assert.match(md.help, /another window/)
  assert.equal(S.view({ installed: { recorder: '0.1.0' }, recording: true }).recording, true)
})

test('trash: the trash command when it moved the folder; else a rename into ~/.Trash with a free name', async () => {
  const fs = require('node:fs')
  const os = require('node:os')
  const path = require('node:path')
  const M = require('../lib/meetings')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'listen-trash-'))
  const home = path.join(root, 'home')
  fs.mkdirSync(path.join(home, '.Trash'), { recursive: true })
  const dir = path.join(root, 'm', '2026-12-02_090000')
  fs.mkdirSync(dir, { recursive: true })
  // A bin that exists and "works": exec removes the folder as the real one would.
  const bin = path.join(root, 'trash')
  fs.writeFileSync(bin, '')
  const calls = []
  const ok = await M.trash(dir, { trashBin: bin, exec: async (argv) => (calls.push(argv), fs.rmSync(argv[2], { recursive: true }), { code: 0 }) })
  assert.deepEqual(ok, { ok: true })
  assert.deepEqual(calls, [[bin, '-s', dir]])
  // No bin: renamed into ~/.Trash, " 2" when the name is taken.
  fs.mkdirSync(dir, { recursive: true })
  fs.mkdirSync(path.join(home, '.Trash', '2026-12-02_090000'))
  assert.deepEqual(await M.trash(dir, { trashBin: path.join(root, 'none'), home, exec: async () => assert.fail('no exec') }), { ok: true })
  assert.ok(fs.existsSync(path.join(home, '.Trash', '2026-12-02_090000 2')))
  assert.ok(!fs.existsSync(dir))
  fs.rmSync(root, { recursive: true, force: true })
})

test('panel: speaker rows, their source, the names a rename offers, a typed name checked', () => {
  const sp = {
    labels: [
      { label: 'Speaker 1', name: 'Sam', source: 'voice', match: 0.861, split: { Tomas: 2 }, suggestions: [{ name: 'sam', quote: 'q', time: 3 }] },
      { label: 'Speaker 4', name: null, source: null, split: {}, suggestions: [{ name: 'Lena', quote: 'Lena, anything from you?', time: 76 }] },
      { label: 'Speaker 5', name: 'Ruth', source: 'confirmed', split: {}, suggestions: [{ name: 'Olga', quote: 'x', time: 1 }] },
      { label: 'Speaker 6', name: null, source: 'cleared', split: {}, suggestions: [] },
    ],
    known: ['Tomas', 'Sam'],
    recognise: true,
    measured: true,
  }
  const rows = P.speakerRows(sp)
  assert.deepEqual(rows.map((r) => r.title), ['Speaker 1 · Sam', 'Speaker 4', 'Speaker 5 · Ruth', 'Speaker 6'])
  assert.deepEqual(rows.map((r) => r.meta), ['recognised by voice 0.86 · 2 lines by voice to Tomas', 'not recognised', 'named by you', 'name forgotten'])
  assert.deepEqual(rows.map((r) => [r.confirm, r.forget]), [[true, true], [false, false], [false, true], [false, false]])
  assert.deepEqual(rows[0].suggestions, [], 'a proposal of the name it has already is not shown')
  assert.deepEqual(rows[1].suggestions, [{ name: 'Lena', quote: 'Lena, anything from you?', stamp: '[1:16]' }])
  assert.deepEqual(rows[2].suggestions, [], 'a confirmed label shows no proposals')
  assert.equal(P.speakerSource({ source: null, split: {} }, { recognise: false }), 'not named')
  assert.deepEqual(P.nameChoices(sp, 'Speaker 4'), ['Tomas', 'Sam', 'Lena'])
  assert.deepEqual(P.nameChoices(sp, 'Speaker 1'), ['Tomas', 'Sam'], 'one per person, known names first')
  // This was…: the other labels with their names, then known names not on a label; nothing for a Me line.
  assert.deepEqual(
    P.moveChoices({ labels: [{ label: 'Speaker 1', name: 'Sam' }, { label: 'Speaker 4', name: null }], known: ['Sam', 'Tomas'] }, { label: 'Speaker 1', fix: null }).map((c) => [c.text, c.to]),
    [['Speaker 4', { label: 'Speaker 4' }], ['Tomas', { name: 'Tomas' }]]
  )
  assert.equal(P.moveChoices({ labels: [{ label: 'Speaker 1' }], known: [] }, { label: 'Speaker 1', fix: 'moved' })[0].text, 'Speaker 1', 'a moved line may go back to its label')
  assert.deepEqual(P.moveChoices({ labels: [{ label: 'Speaker 1' }], known: ['Sam'] }, { label: 'Me' }), [])
  assert.equal(P.headerText('# Meeting transcript\n\nStarted: x\nSpeakers: Me\n\n[00:01] **Me:** Hi\n'), '# Meeting transcript\n\nStarted: x\nSpeakers: Me')
  assert.equal(P.nameError(' Lena '), null)
  for (const bad of ['', '  ', 'Me', 'Speaker 2', 'x'.repeat(61)]) assert.ok(P.nameError(bad), bad)
  assert.match(P.speakersNote({ recognise: false }), /off for this project/)
  assert.match(P.speakersNote({ recognise: true, measured: false }), /no voiceprints/)
  assert.match(P.speakersNote({ recognise: true, measured: true, modelChanged: true }), /another voice model/)
  assert.match(P.speakersNote({ recognise: true, measured: true }), /keeps that speaker's voice/)
  assert.deepEqual(P.speakerRows(null), [])
})

test('settings: the Known voices group in each state', () => {
  assert.equal(S.voicesView(null).mode, 'loading')
  assert.deepEqual(S.voicesView({ error: 'No folder' }), { mode: 'error', text: 'No folder', forgetAll: false })
  const off = S.voicesView({ on: false, exists: true, file: '/m/voices.json' })
  assert.equal(off.mode, 'off')
  assert.equal(off.forgetAll, true, 'Forget all works with the setting off')
  assert.match(off.text, /still in voices\.json/)
  assert.equal(S.voicesView({ on: false, exists: false }).forgetAll, false)
  const empty = S.voicesView({ on: true, exists: false, people: [] })
  assert.equal(empty.mode, 'empty')
  assert.match(empty.text, /Confirm a speaker's name/)
  const ppl = S.voicesView({ on: true, exists: true, people: [{ name: 'Sam', samples: 1 }, { name: 'Lena', samples: 10 }] })
  assert.deepEqual(ppl.people.map((p) => p.text), ['1 sample', '10 samples'])
  assert.equal(ppl.forgetAll, true)
})

test('viewer lines: gone and the note after a line; base64 samples decoded', () => {
  const L = P
  const sp = { labels: [{ label: 'Speaker 1', name: 'Sam' }, { label: 'Speaker 2', name: null }] }
  const echo = { as: 'Speaker 1', match: 0.8 }
  assert.equal(L.lineGone({ fix: 'echo' }), true)
  assert.equal(L.lineGone({ echo }), true)
  assert.equal(L.lineGone({ echo, fix: 'me' }), false)
  assert.equal(L.lineGone({ fix: 'moved' }), false)
  assert.equal(L.lineNote(sp, { echo }), 'left out: the voice of Sam, 0.80, heard by your microphone')
  assert.equal(L.lineNote(sp, { echo: { as: 'Speaker 2', match: 0.5 }, fix: 'me' }), 'kept as yours; the voice sounded like Speaker 2')
  assert.equal(L.lineNote(sp, { fix: 'echo' }), 'removed: the call\'s echo')
  assert.equal(L.lineNote(sp, {}), '')
  const b = Buffer.alloc(6)
  ;[0, -32768, 32767].forEach((v, i) => b.writeInt16LE(v, i * 2))
  assert.deepEqual(Array.from(L.pcm16(b.toString('base64'))), [0, -32768, 32767])
  assert.equal(L.pcm16('%%%').length, 0)
})
