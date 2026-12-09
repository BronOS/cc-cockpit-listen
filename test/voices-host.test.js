'use strict'
// Known voices through the host (design-voices.md §3-5): `ccc listen names` stores proposals only and checks them;
// Confirm, Rename and Forget this name are the owner's panel actions, refused for a guest and while the meeting is
// recorded or transcribed; a confirmation relabels and (Recognise voices on) keeps a voiceprint; a later meeting's
// final pass recognises it; the settings page lists and forgets voices. Synthetic voiceprints only.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createListen } = require('../host')
const R = require('../lib/recorder')
const { takeLock, releaseLock } = require('../lib/files')
const { tmp, cleanup, fakeCtx, fakeInstall, fakeProcesses, writeState } = require('./helpers/fake')
const { voices, writeMeeting } = require('./helpers/voices')

const MAC = { platform: 'darwin', arch: 'arm64', release: '24.1.0' }
const A = '2026-12-04_093015'
const B = '2026-12-05_093015'
const { of, print } = voices(['sam', 'tomas', 'lena'], 11)
const hosts = []
test.afterEach(() => {
  for (const h of hosts.splice(0)) h.dispose()
  cleanup()
})

/** A meeting's recorder files: Me, Speaker 1 (Sam), Speaker 4 (Lena), each with voiceprints. */
function meetingA(dir) {
  writeMeeting(dir, {
    lines: [
      { speaker: 'Me', start: 0, end: 3, text: 'Morning.' },
      { speaker: 'Speaker 1', start: 3, end: 9, text: 'Lena, anything from you?' },
      { speaker: 'Speaker 4', start: 9, end: 15, text: 'Nothing from me, Sam.' },
      { speaker: 'Speaker 1', start: 15, end: 16, text: 'Okay.' },
    ],
    prints: [
      { index: 1, seconds: 6, voiceprint: print({ sam: 0.95 }) },
      { index: 2, seconds: 6, voiceprint: print({ lena: 0.93 }) },
    ],
  })
  writeState(dir, { state: 'stopped', heartbeatMs: 1 })
}

function setup(o = {}) {
  const home = tmp()
  const meetings = path.join(tmp(), 'Meetings')
  fakeInstall(home)
  const f = fakeCtx({ appDataDir: home, projectDir: tmp(), settings: { meetingsFolder: meetings, recogniseVoices: o.recognise !== false }, processes: o.processes })
  const h = createListen(f.ctx, { env: MAC, tickMs: 1e9 })
  hosts.push(h)
  const dir = path.join(meetings, A)
  meetingA(dir)
  const read = (name, d = dir) => fs.readFileSync(path.join(d, name), 'utf8')
  const json = (name, d = dir) => JSON.parse(read(name, d))
  return { ...f, h, home, meetings, dir, read, json, voicesFile: path.join(meetings, 'voices.json'), last: (view = 'desktop') => f.postsTo(view).pop() }
}

const PROPOSALS = [
  { label: 'Speaker 4', name: 'Lena', quote: 'Nothing from me, Sam.', time: 9 },
  { label: 'Speaker 1', name: 'Sam', quote: 'Lena, anything from you?', time: 3 },
]

test('ccc listen names: stored as proposals only; every entry checked; needs "-" so stdin is read', async () => {
  const f = setup()
  const ok = await f.ccc(['names', A, '-'], { stdin: JSON.stringify(PROPOSALS) })
  assert.equal(ok.code, undefined, ok.stderr)
  assert.match(ok.stdout, /Stored 2 proposals/)
  const names = f.json('names.json')
  assert.deepEqual(names.suggested.map((s) => [s.label, s.name]), [['Speaker 4', 'Lena'], ['Speaker 1', 'Sam']])
  assert.deepEqual(names.confirmed, {})
  assert.ok(!fs.existsSync(f.voicesFile), 'never voices.json')
  assert.doesNotMatch(f.read('transcript.json'), /"Lena"/, 'never the transcript')

  const refused = async (stdin, re, argv = ['names', A, '-']) => {
    const r = await f.ccc(argv, { stdin })
    assert.ok(r.code > 0, stdin)
    assert.match(r.stderr, re)
  }
  await refused(JSON.stringify([{ label: 'Speaker 9', name: 'X', time: 1 }]), /Speaker 9 is not a speaker of this meeting/)
  await refused(JSON.stringify([{ label: 'Me', name: 'X', time: 1 }]), /"Speaker N" label/)
  await refused(JSON.stringify([{ label: 'Speaker 4', name: 'Lena\u001b[2J', time: 1 }]), /one line of plain text/)
  await refused(JSON.stringify([{ label: 'Speaker 4', name: 'x'.repeat(61), time: 1 }]), /at most 60/)
  await refused(JSON.stringify([{ label: 'Speaker 4', name: 'Speaker 1', time: 1 }]), /is a label/)
  await refused(JSON.stringify([{ label: 'Speaker 4', name: 'Lena', time: '0:09' }]), /time must be/)
  await refused(JSON.stringify({ label: 'Speaker 4' }), /JSON array/)
  await refused('not json', /stdin must be JSON/)
  await refused('[]', /usage: ccc listen names/, ['names', A])
  await refused('[]', /not in this project's meetings folder/, ['names', '../x', '-'])
  assert.equal(f.json('names.json').suggested.length, 2, 'a refused call changed nothing')
  // While the meeting is recorded: refused.
  writeState(f.dir, { state: 'recording' })
  await refused('[]', /being recorded/)
})

test('confirm and forget: a guest gets nothing; refused while recording or transcribing', async () => {
  const f = setup()
  const before = f.read('transcript.json')
  await f.panel({ type: 'confirm', name: A, label: 'Speaker 4', person: 'Lena' }, 'web:2', 'write')
  await f.panel({ type: 'forget', name: A, label: 'Speaker 4' }, 'web:2', 'read')
  assert.deepEqual(f.postsTo('web:2'), [{ type: 'guest' }, { type: 'guest' }])
  assert.equal(f.read('transcript.json'), before)
  assert.ok(!fs.existsSync(path.join(f.dir, 'names.json')))

  writeState(f.dir, { state: 'recording' })
  await f.panel({ type: 'confirm', name: A, label: 'Speaker 4', person: 'Lena' })
  assert.match(f.last().text, /being recorded/)
  writeState(f.dir, { state: 'stopped', heartbeatMs: 1 })
  const lock = R.transcribeLockPath(f.home, f.dir)
  const id = takeLock(lock, 60000, 'transcribe')
  await f.panel({ type: 'confirm', name: A, label: 'Speaker 4', person: 'Lena' })
  assert.match(f.last().text, /being transcribed/)
  await f.panel({ type: 'forget', name: A, label: 'Speaker 4' })
  assert.match(f.last().text, /being transcribed/)
  releaseLock(lock, id)
  assert.equal(f.read('transcript.json'), before)
  // Bad input: an unknown label, a label-like name.
  await f.panel({ type: 'confirm', name: A, label: 'Speaker 9', person: 'Lena' })
  assert.match(f.last().text, /not a speaker of this meeting/)
  await f.panel({ type: 'confirm', name: A, label: 'Speaker 4', person: 'Me' })
  assert.match(f.last().text, /is a label/)
})

test('confirm relabels, keeps the voice; rename moves it; forget takes it back; repeating changes nothing', async () => {
  const f = setup()
  await f.ccc(['names', A, '-'], { stdin: JSON.stringify(PROPOSALS) })
  await f.panel({ type: 'view', name: A })
  const first = f.last()
  assert.equal(first.type, 'text')
  assert.deepEqual(first.speakers.labels.map((l) => [l.label, l.name, l.suggestions.map((s) => s.name)]), [['Speaker 1', null, ['Sam']], ['Speaker 4', null, ['Lena']]])

  await f.panel({ type: 'confirm', name: A, label: 'Speaker 4', person: 'Lena' })
  assert.match(f.last().text, /Speaker 4 is Lena; their voice is kept/)
  const text = f.postsTo('desktop').filter((m) => m.type === 'text').pop()
  assert.match(text.text, /\[00:09\] \*\*Lena:\*\* Nothing from me/)
  assert.deepEqual(text.speakers.labels.find((l) => l.label === 'Speaker 4').source, 'confirmed')
  const lines = f.json('transcript.json')
  assert.deepEqual(lines.map((l) => [l.speaker, l.label]), [['Me', undefined], ['Speaker 1', 'Speaker 1'], ['Lena', 'Speaker 4'], ['Speaker 1', 'Speaker 1']])
  assert.match(f.read('transcript.md'), /^Recognised: Speaker 1 \(not recognised\), Lena \(Speaker 4, named here\)$/m)
  const v = f.json('voices.json', f.meetings)
  assert.equal(v.model, 'wespeaker_v2')
  assert.deepEqual(v.people.map((p) => [p.name, p.samples.map((s) => [s.meeting, s.label])]), [['Lena', [[A, 'Speaker 4']]]])
  assert.equal(v.people[0].samples[0].voiceprint.length, 256)
  for (const m of f.posts) assert.doesNotMatch(JSON.stringify(m.m), /voiceprint/, 'no voiceprint ever reaches a page')

  // Again: the same files, byte for byte.
  const snap = ['transcript.json', 'transcript.md', 'names.json'].map((n) => f.read(n))
  await f.panel({ type: 'confirm', name: A, label: 'Speaker 4', person: 'Lena' })
  assert.deepEqual(['transcript.json', 'transcript.md', 'names.json'].map((n) => f.read(n)), snap)
  assert.equal(f.json('voices.json', f.meetings).people[0].samples.length, 1, 'one sample per meeting and label')

  // Rename: the sample moves to the new name.
  await f.panel({ type: 'confirm', name: A, label: 'Speaker 4', person: 'Maxim' })
  assert.deepEqual(f.json('voices.json', f.meetings).people.map((p) => [p.name, p.samples.length]), [['Maxim', 1]])
  assert.match(f.read('transcript.md'), /\*\*Maxim:\*\*/)

  // Forget this name: back to the label, the sample taken back, no voice may name it again.
  await f.panel({ type: 'forget', name: A, label: 'Speaker 4' })
  assert.match(f.last().text, /Speaker 4 is a label again/)
  assert.deepEqual(f.json('voices.json', f.meetings).people, [])
  assert.equal(f.json('names.json').confirmed['Speaker 4'], null)
  assert.match(f.read('transcript.md'), /\*\*Speaker 4:\*\* Nothing from me/)
})

test('Recognise voices off: a name applies to the meeting, nothing is stored', async () => {
  const f = setup({ recognise: false })
  await f.panel({ type: 'confirm', name: A, label: 'Speaker 1', person: 'Sam' })
  assert.equal(f.last().text, 'Speaker 1 is Sam.')
  assert.match(f.read('transcript.md'), /\*\*Sam:\*\* Lena, anything from you/)
  assert.match(f.read('transcript.md'), /\*\*Sam:\*\* Okay\./, 'a short line takes its label\'s name')
  assert.ok(!fs.existsSync(f.voicesFile))
})

test('a later meeting\'s final pass recognises a confirmed voice; names of the previous pass are reset', async () => {
  const procs = fakeProcesses((argv) => ({
    effect: () => {
      const dir = argv[4]
      writeMeeting(dir, {
        lines: [
          { speaker: 'Speaker 2', start: 0, end: 6, text: 'Morning, everyone.' },
          { speaker: 'Speaker 3', start: 6, end: 12, text: 'Hi.' },
          { speaker: 'Speaker 2', start: 12, end: 13, text: 'Right.' },
        ],
        prints: [
          { index: 0, seconds: 6, voiceprint: print({ sam: 0.86, lena: 0.2 }) },
          { index: 1, seconds: 6, voiceprint: print({ tomas: 0.9 }) },
        ],
        session: { startedAt: '2026-12-05T09:30:15Z', seconds: 13 },
      })
      fs.writeFileSync(path.join(dir, 'transcript.md'), '# Meeting transcript\n')
    },
  }))
  const f = setup({ processes: procs })
  await f.panel({ type: 'confirm', name: A, label: 'Speaker 1', person: 'Sam' })
  await f.panel({ type: 'confirm', name: A, label: 'Speaker 4', person: 'Lena' })
  const dirB = path.join(f.meetings, B)
  fs.mkdirSync(dirB)
  fs.writeFileSync(path.join(dirB, 'names.json'), JSON.stringify({ suggested: [], confirmed: { 'Speaker 2': 'Ruth' } }))
  writeState(dirB, { state: 'stopped', heartbeatMs: 1 })
  fs.writeFileSync(path.join(dirB, 'them.wav'), 'RIFF')
  await f.panel({ type: 'transcribe', name: B })
  assert.equal(f.last().text, 'Transcript ready.')
  const md = f.read('transcript.md', dirB)
  assert.match(md, /^Speakers: Me, Sam, Speaker 3$/m)
  assert.match(md, /^Recognised: Sam \(Speaker 2, voice 0\.\d\d\), Speaker 3 \(not recognised\)$/m)
  assert.match(md, /\[00:12\] \*\*Sam:\*\* Right\./)
  const lines = f.json('transcript.json', dirB)
  assert.deepEqual({ ...lines[0], match: undefined }, { end: 6, label: 'Speaker 2', match: undefined, speaker: 'Sam', start: 0, text: 'Morning, everyone.' })
  assert.ok(lines[0].match >= 0.55 && lines[2].match === lines[0].match, 'the label\'s similarity on its named lines')
  assert.deepEqual(f.json('names.json', dirB).confirmed, {}, 'the old pass\'s confirmation is gone (its labels may differ)')
  // A voice match left alone is no confirmation: no sample of meeting B.
  assert.ok(f.json('voices.json', f.meetings).people.every((p) => p.samples.every((s) => s.meeting === A)))
})

test('a speakers.json older than the pass is the previous pass\'s: removed, never matched', async () => {
  const procs = fakeProcesses((argv) => ({
    effect: () => {
      // The new pass writes transcript.json, but its voiceprint step failed: speakers.json is the old one.
      fs.writeFileSync(path.join(argv[4], 'transcript.json'), JSON.stringify([{ speaker: 'Speaker 1', start: 0, end: 9, text: 'x' }, { speaker: 'Speaker 2', start: 9, end: 18, text: 'y' }]))
    },
  }))
  const f = setup({ processes: procs })
  await f.panel({ type: 'confirm', name: A, label: 'Speaker 1', person: 'Sam' })
  const old = new Date(Date.now() - 60000)
  fs.utimesSync(path.join(f.dir, 'speakers.json'), old, old)
  fs.writeFileSync(path.join(f.dir, 'me.wav'), 'RIFF')
  await f.panel({ type: 'transcribe', name: A })
  assert.equal(f.last().text, 'Transcript ready.')
  assert.ok(!fs.existsSync(path.join(f.dir, 'speakers.json')))
  assert.match(f.read('transcript.md'), /\(names other than Me are not known\)/)
})

test('settings page: known people with sample counts, Forget a person, Forget all voices', async () => {
  const f = setup()
  await f.panel({ type: 'confirm', name: A, label: 'Speaker 1', person: 'Sam' })
  await f.panel({ type: 'confirm', name: A, label: 'Speaker 4', person: 'Lena' })
  const pg = f.openPage()
  await pg.send({ type: 'ready' })
  const voicesMsg = () => pg.posted.filter((m) => m.type === 'voices').pop()
  assert.deepEqual(voicesMsg().people, [{ name: 'Sam', samples: 1 }, { name: 'Lena', samples: 1 }])
  assert.equal(voicesMsg().on, true)
  assert.doesNotMatch(JSON.stringify(pg.posted), /voiceprint/)
  await pg.send({ type: 'forgetPerson', person: 'sam' })
  assert.deepEqual(voicesMsg().people, [{ name: 'Lena', samples: 1 }])
  await pg.send({ type: 'forgetPerson', person: 'Nobody' })
  assert.match(pg.posted.find((m) => m.type === 'refused').reason, /No such person/)
  await pg.send({ type: 'forgetVoices' })
  assert.ok(!fs.existsSync(f.voicesFile))
  assert.deepEqual(voicesMsg(), { type: 'voices', on: true, file: f.voicesFile, exists: false, people: [] })
  // The meeting keeps its names: they are text, not voices.
  assert.match(f.read('transcript.md'), /\*\*Sam:\*\*/)
})

test('settings page with Recognise voices off: voices.json is not read, Forget all still deletes it', async () => {
  const f = setup({ recognise: false })
  fs.writeFileSync(f.voicesFile, JSON.stringify({ model: 'wespeaker_v2', people: [{ name: 'Sam', samples: [{ meeting: A, seconds: 5, at: 1, voiceprint: of.sam }] }] }))
  const pg = f.openPage()
  await pg.send({ type: 'ready' })
  const msg = pg.posted.find((m) => m.type === 'voices')
  assert.deepEqual([msg.on, msg.exists, msg.people], [false, true, []])
  await pg.send({ type: 'forgetPerson', person: 'Sam' })
  assert.match(pg.posted.find((m) => m.type === 'refused').reason, /off/)
  await pg.send({ type: 'forgetVoices' })
  assert.ok(!fs.existsSync(f.voicesFile))
})

test('correcting a wrong voice match: every line takes the confirmed name, and that person gets the sample', async () => {
  const f = setup()
  // Sam is known from another meeting, so Speaker 1 here is recognised as Sam by voice.
  fs.writeFileSync(f.voicesFile, JSON.stringify({ model: 'wespeaker_v2', people: [{ name: 'Sam', samples: [{ meeting: B, label: 'Speaker 2', seconds: 6, at: 1, voiceprint: print({ sam: 0.95 }) }] }] }))
  await f.panel({ type: 'confirm', name: A, label: 'Speaker 4', person: 'Lena' })
  assert.match(f.read('transcript.md'), /\*\*Sam:\*\* Lena, anything from you/, 'recognised by voice')
  // The person says Speaker 1 is Tomas: every line of it, the measured one included.
  await f.panel({ type: 'confirm', name: A, label: 'Speaker 1', person: 'Tomas' })
  const lines = f.json('transcript.json').filter((l) => l.label === 'Speaker 1')
  assert.deepEqual(lines.map((l) => [l.speaker, l.match]), [['Tomas', undefined], ['Tomas', undefined]])
  const v = f.json('voices.json', f.meetings)
  assert.deepEqual(v.people.map((p) => [p.name, p.samples.map((s) => s.meeting + ' ' + s.label)]), [['Sam', [B + ' Speaker 2']], ['Lena', [A + ' Speaker 4']], ['Tomas', [A + ' Speaker 1']]])
})

test('per-line fixes: a Me line hidden as echo, a line moved, undo; refusals; never a voice sample', async () => {
  const f = setup()
  // A Me line is only ever removed as echo (its words are also in the call's track): hidden in transcript.md,
  // kept in transcript.json, counted in the header.
  await f.panel({ type: 'fixLine', name: A, index: 0, text: 'Morning.', to: 'echo' })
  assert.equal(f.last().text, 'Removed from the transcript as the call\'s echo.')
  let md = f.read('transcript.md')
  assert.doesNotMatch(md, /Morning\./)
  assert.match(md, /^Corrected by hand: 1 "Me" line removed as the call's echo$/m)
  assert.deepEqual(f.json('transcript.json')[0], { end: 3, hidden: 'echo', speaker: 'Me', start: 0, text: 'Morning.' })
  // Another speaker's line moved to a name: that line only, its label's other lines unchanged.
  await f.panel({ type: 'fixLine', name: A, index: 3, text: 'Okay.', to: { name: 'Ruth' } })
  md = f.read('transcript.md')
  assert.match(md, /\*\*Ruth:\*\* Okay\./)
  assert.match(md, /\*\*Speaker 1:\*\* Lena, anything from you\?/)
  assert.match(md, /^Corrected by hand: 1 line moved to another speaker, 1 "Me" line removed as the call's echo$/m)
  assert.deepEqual(f.json('names.json').lines, { 0: 'echo', 3: { name: 'Ruth' } })
  // The panel sees each line with its fix.
  const view = f.postsTo('desktop').filter((m) => m.type === 'text').pop().speakers.lines
  assert.deepEqual(view.map((l) => [l.i, l.speaker, l.fix]), [[0, 'Me', 'echo'], [1, 'Speaker 1', null], [2, 'Speaker 4', null], [3, 'Ruth', 'moved']])
  // Refused: echo on someone else's line, a move of a Me line, an unknown label, a stale text, an unknown line.
  const refused = async (m, re) => {
    await f.panel({ type: 'fixLine', name: A, ...m })
    assert.equal(f.last().error, true, JSON.stringify(m))
    assert.match(f.last().text, re)
  }
  await refused({ index: 2, text: 'Nothing from me, Sam.', to: 'echo' }, /Only a line of yours/)
  await refused({ index: 0, text: 'Morning.', to: { name: 'Ruth' } }, /only be removed as the call's echo/)
  await refused({ index: 2, text: 'Nothing from me, Sam.', to: { label: 'Speaker 9' } }, /not a speaker of this meeting/)
  await refused({ index: 2, text: 'Something else.', to: { label: 'Speaker 1' } }, /transcript changed/)
  await refused({ index: 40, to: 'echo' }, /not in this transcript/)
  await refused({ index: 2, text: 'Nothing from me, Sam.', to: { name: 'Speaker 2' } }, /is a label/)
  // Read and write guests never fix a line (every panel action is the owner's).
  await f.panel({ type: 'fixLine', name: A, index: 2, text: 'Nothing from me, Sam.', to: { label: 'Speaker 1' } }, 'web:2', 'write')
  assert.equal(f.json('names.json').lines[2], undefined)
  // Undo puts the line back; moving a line to its own label is an undo too.
  await f.panel({ type: 'fixLine', name: A, index: 0, text: 'Morning.', to: null })
  assert.match(f.read('transcript.md'), /\*\*Me:\*\* Morning\./)
  await f.panel({ type: 'fixLine', name: A, index: 3, text: 'Okay.', to: { label: 'Speaker 1' } })
  assert.deepEqual(f.json('names.json').lines || {}, {})
  assert.doesNotMatch(f.read('transcript.md'), /Corrected by hand/)
  assert.ok(!fs.existsSync(f.voicesFile), 'a line fix keeps no voice')
})

test('a moved line leaves its label\'s sample; a fix lasts through a confirmation and is reset by a new pass', async () => {
  const f = setup()
  // Speaker 4's measured line moved to Ruth: confirming Speaker 4 then has no voice of its own to keep.
  await f.panel({ type: 'fixLine', name: A, index: 2, text: 'Nothing from me, Sam.', to: { name: 'Ruth' } })
  await f.panel({ type: 'confirm', name: A, label: 'Speaker 4', person: 'Lena' })
  assert.match(f.read('transcript.md'), /\*\*Ruth:\*\* Nothing from me, Sam\./, 'the fix wins over the confirmed name')
  const v = fs.existsSync(f.voicesFile) ? f.json('voices.json', f.meetings) : { people: [] }
  assert.deepEqual(v.people.filter((p) => p.name === 'Lena'), [])
  // A new final pass may renumber the lines: its fixes start again, like its names.
  require('../lib/naming').afterPass(f.dir, { voicesFile: f.voicesFile })
  assert.deepEqual(f.json('names.json').lines, undefined)
  assert.match(f.read('transcript.md'), /\*\*Speaker 4:\*\* Nothing from me, Sam\./)
})

test('Me by voice through the host: a voice-hidden line is shown with whose voice, "It was me" keeps it, Undo leaves it out again', async () => {
  const f = setup()
  // Me lines measured on the mic: two clearly the person's (the synthetic voice `lena` stands in for theirs: no Lena is
  // on this call), one in Sam's voice.
  writeMeeting(f.dir, {
    lines: [
      { speaker: 'Me', start: 0, end: 6, text: 'Morning all.' },
      { speaker: 'Speaker 1', start: 6, end: 12, text: 'Lena, anything from you?' },
      { speaker: 'Me', start: 12, end: 17, text: 'Lena anything from you' },
      { speaker: 'Me', start: 17, end: 23, text: 'Then let us start.' },
    ],
    prints: [{ index: 1, seconds: 6, voiceprint: print({ sam: 0.95 }) }],
    me: [
      { index: 0, seconds: 6, voiceprint: print({ lena: 0.95 }), mine: 0.95 },
      { index: 2, seconds: 5, voiceprint: print({ sam: 0.9 }), mine: 0.1 },
      { index: 3, seconds: 6, voiceprint: print({ lena: 0.93 }), mine: 0.9 },
    ],
  })
  require('../lib/naming').afterPass(f.dir, { voicesFile: f.voicesFile })
  let md = f.read('transcript.md')
  assert.doesNotMatch(md, /Lena anything from you/)
  assert.match(md, /^Left out: 1 "Me" line in the voice of someone on the call/m)
  assert.equal(f.json('transcript.json')[2].echoOf, 'Speaker 1')
  await f.panel({ type: 'view', name: A })
  let v = f.postsTo('desktop').filter((m) => m.type === 'text').pop().speakers
  assert.equal(v.audio, true)
  assert.deepEqual(v.lines.map((l) => [l.i, l.fix, l.echo ? l.echo.as : null]), [[0, null, null], [1, null, null], [2, null, 'Speaker 1'], [3, null, null]])
  await f.panel({ type: 'fixLine', name: A, index: 2, text: 'Lena anything from you', to: 'me' })
  assert.equal(f.last().text, 'Kept as yours.')
  md = f.read('transcript.md')
  assert.match(md, /\*\*Me:\*\* Lena anything from you/)
  assert.doesNotMatch(md, /Left out/)
  v = f.postsTo('desktop').filter((m) => m.type === 'text').pop().speakers
  assert.deepEqual([v.lines[2].fix, v.lines[2].echo.as], ['me', 'Speaker 1'])
  await f.panel({ type: 'fixLine', name: A, index: 1, text: 'Lena, anything from you?', to: 'me' })
  assert.match(f.last().text, /Only a line of yours/)
  await f.panel({ type: 'fixLine', name: A, index: 2, text: 'Lena anything from you', to: null })
  assert.doesNotMatch(f.read('transcript.md'), /Lena anything from you/)
})

test('play: the owner gets the line\'s stretch of the recording in parts; a guest nothing; no audio, an error', async () => {
  const f = setup()
  // A real 16-bit WAV for them.wav (the helper writes a stub): 2 s of a constant level.
  const data = Buffer.alloc(32000 * 2)
  for (let i = 0; i < 32000; i++) data.writeInt16LE(1000, i * 2)
  const fmt = Buffer.from([1, 0, 1, 0, 0x80, 0x3e, 0, 0, 0, 0x7d, 0, 0, 2, 0, 16, 0])
  const ck = (id, b) => Buffer.concat([Buffer.from(id, 'latin1'), Buffer.from(new Uint32Array([b.length]).buffer), b])
  const body = Buffer.concat([Buffer.from('WAVE'), ck('fmt ', fmt), ck('data', data)])
  fs.writeFileSync(path.join(f.dir, 'them.wav'), Buffer.concat([ck('RIFF', body).subarray(0, 8), body]))
  await f.panel({ type: 'play', name: A, id: 7, start: 0.5, end: 1 })
  const parts = f.postsTo('desktop').filter((m) => m.type === 'audio')
  assert.deepEqual(parts.map((m) => [m.id, m.part, m.parts, m.rate]), [[7, 0, 1, 16000]])
  assert.equal(Buffer.from(parts[0].data, 'base64').length, Math.ceil(1.1 * 16000) * 2)
  await f.panel({ type: 'play', name: A, id: 8, start: 0.5, end: 1 }, 'web:2', 'write')
  assert.deepEqual(f.postsTo('web:2').map((m) => m.type), ['guest'])
  await f.panel({ type: 'play', name: A, id: 'x', start: 0.5, end: 1 })
  assert.equal(f.postsTo('desktop').filter((m) => m.type === 'audio').length, 1, 'a bad id: nothing')
  fs.rmSync(path.join(f.dir, 'them.wav'))
  await f.panel({ type: 'play', name: A, id: 9, start: 0.5, end: 1 })
  assert.deepEqual(f.postsTo('desktop').filter((m) => m.type === 'audio').pop(), { type: 'audio', id: 9, error: 'No recording to play: the meeting\'s audio files are gone or cannot be read.' })
})
