'use strict'
// The host with a fake ctx: who may start (owner's desktop view only, never server mode, never `ccc` from a Claude
// tab), posts only to the owner's views, live lines, stop from anywhere, the transcription in the starter window
// only, Ask Claude, the page naming meetings not paths, the settings page's install and `ccc listen status`.

const nodeTest = require('node:test')
/** Each test fails in seconds, never hangs. */
const test = (name, fn) => nodeTest(name, { timeout: 10000 }, fn)
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createListen } = require('../host')
const I = require('../lib/install')
const { tmp, cleanup, settle, until, fakeCtx, fakeInstall, fakeProcesses, writeState, writeCurrent, testPin, fakeFetch, fakeAnalysis } = require('./helpers/fake')
const { writeMeeting } = require('./helpers/voices')
// The plugin's own version, as `ccc listen status` prints it (a release bumps plugin.json only).
const VERSION_RE = require('../plugin.json').version.replace(/\./g, '\\.')
const RECORDER_RE = require('../lib/pins').RECORDER.version.replace(/\./g, '\\.')

const MAC = { platform: 'darwin', arch: 'arm64', release: '24.1.0' }
const hosts = []
nodeTest.afterEach(() => {
  for (const h of hosts.splice(0)) h.dispose()
  cleanup()
})

/** An exec that plays the recorder for `open`: state.json "recording" and recording.json at once. */
function recorderExec(home) {
  return async (argv) => {
    if (argv[0] === '/usr/bin/open' && argv.includes('record')) {
      const out = argv[argv.indexOf('--out') + 1]
      writeState(out, { state: 'recording', seconds: 1 })
      writeCurrent(home, out)
    }
    return { code: 0, stdout: '', stderr: '' }
  }
}

function setup(o = {}) {
  const home = o.home || tmp()
  const meetings = o.meetings || path.join(tmp(), 'Meetings')
  if (o.installed !== false) fakeInstall(home)
  const f = fakeCtx({ appDataDir: home, projectDir: o.projectDir || tmp(), serverMode: o.serverMode, settings: { meetingsFolder: meetings }, shared: o.shared, exec: o.exec || recorderExec(home), processes: o.processes })
  if (o.logs) f.ctx.log = { info: (s) => o.logs.push(s), warn: (s) => o.logs.push(s), error: (s) => o.logs.push(s) }
  const h = createListen(f.ctx, { env: MAC, tickMs: 1e9, startWaitMs: 2000, cliStartWaitMs: 2000, startPollMs: 5, claudeBin: '/fake/bin/claude', ...(o.deps || {}) })
  hosts.push(h)
  return { ...f, h, home, meetings }
}

const recordCalls = (f) => f.execCalls.filter((a) => a[0] === '/usr/bin/open' && a.includes('record'))

test('a guest\'s page gets only "guest": no state, no lines, no meetings, and its actions do nothing', async () => {
  const f = setup()
  await f.panel({ type: 'hello' }, 'web:2', 'read')
  await f.panel({ type: 'record' }, 'web:2', 'write')
  await f.panel({ type: 'stop' }, 'web:3', 'write')
  assert.deepEqual(f.postsTo('web:2'), [{ type: 'guest' }, { type: 'guest' }])
  assert.deepEqual(f.postsTo('web:3'), [{ type: 'guest' }])
  assert.equal(recordCalls(f).length, 0)
})

test('Record from the owner\'s browser view is refused; from the desktop it starts', async () => {
  const f = setup()
  await f.panel({ type: 'record' }, 'web:1', 'owner')
  assert.equal(recordCalls(f).length, 0)
  assert.match(f.postsTo('web:1').pop().text, /desktop window only/)
  await f.panel({ type: 'record' }, 'desktop', 'owner')
  assert.equal(recordCalls(f).length, 1)
  assert.deepEqual(recordCalls(f)[0].slice(0, 6), ['/usr/bin/open', '-n', '-g', I.layout(f.home).app, '--args', 'record'])
  assert.equal(f.h.mine.size, 1)
})

test('server mode never starts a recording, from the panel or ccc', async () => {
  const f = setup({ serverMode: true })
  await f.panel({ type: 'record' }, 'desktop', 'owner')
  const r = await f.ccc(['start'])
  assert.equal(recordCalls(f).length, 0)
  assert.equal(r.code, 1)
  assert.match(r.stderr, /desktop app only/)
})

test('ccc listen start is refused from a Claude tab and allowed from a shell; stop works from a Claude tab', async () => {
  const f = setup()
  const fromTab = await f.ccc(['start'], { tabId: 'tab-7' })
  assert.equal(fromTab.code, 1)
  assert.match(fromTab.stderr, /refused from a Claude tab/)
  assert.equal(recordCalls(f).length, 0)
  const fromShell = await f.ccc(['start'])
  assert.equal(fromShell.code, undefined)
  assert.match(fromShell.stdout, /^Recording into .*Meetings/)
  assert.equal(recordCalls(f).length, 1)
  const out = path.dirname(path.join(f.meetings, 'x'))
  const stop = await f.ccc(['stop'], { tabId: 'tab-7' })
  assert.match(stop.stdout, /^Stopping the recording/)
  const dir = fs.readdirSync(out).map((n) => path.join(out, n))[0]
  assert.ok(fs.existsSync(path.join(dir, 'stop')))
  assert.equal((await f.ccc(['bogus'])).code, 2)
  assert.match((await f.ccc(['help'])).stdout, /ccc listen start/)
})

test('not installed: Record says where to install', async () => {
  const f = setup({ installed: false })
  await f.panel({ type: 'record' }, 'desktop', 'owner')
  assert.equal(recordCalls(f).length, 0)
  assert.match(f.postsTo('desktop').pop().text, /Settings › Plugins › Listen › Install/)
})

test('every post names an owner view; live lines and levels reach the panel as the recording runs', async () => {
  const f = setup()
  await f.panel({ type: 'hello' }, 'desktop', 'owner')
  await f.panel({ type: 'hello' }, 'web:9', 'read')
  await f.panel({ type: 'record' }, 'desktop', 'owner')
  const out = [...f.h.mine][0]
  fs.writeFileSync(path.join(out, 'live.jsonl'), JSON.stringify({ start: 1, end: 2, speaker: 'Me', text: 'hello all' }) + '\n{"start":3,"te')
  await f.h.tick()
  const lines = f.postsTo('desktop').filter((m) => m.type === 'lines' && m.lines.length)
  assert.deepEqual(lines.pop().lines, [{ start: 1, end: 2, speaker: 'Me', text: 'hello all' }])
  const st = f.postsTo('desktop').filter((m) => m.type === 'state').pop()
  assert.equal(st.rec.state, 'recording')
  assert.equal(st.rec.here, true)
  assert.ok(f.posts.every((p) => typeof p.view === 'string'), 'nothing is broadcast')
  assert.deepEqual(f.postsTo('web:9'), [{ type: 'guest' }])
  assert.equal(f.badges.pop(), 'dot')
  // A panel opening mid-meeting gets the lines so far.
  await f.panel({ type: 'hello' }, 'web:1', 'owner')
  assert.deepEqual(f.postsTo('web:1').find((m) => m.type === 'lines').lines.map((l) => l.text), ['hello all'])
})

test('the final transcription runs in the window that started the recording, and not in another one', async () => {
  const home = tmp()
  const shared = { store: new Map() }
  const meetings = path.join(tmp(), 'Meetings')
  const spawnA = fakeProcesses((argv) => ({ effect: () => fs.writeFileSync(path.join(argv[4], 'transcript.md'), '# t\n'), out: ['progress: transcribing'] }))
  const spawnB = fakeProcesses(() => ({}))
  const a = setup({ home, meetings, shared, processes: spawnA })
  const b = setup({ home, meetings, shared, processes: spawnB })
  await a.panel({ type: 'record' }, 'desktop', 'owner')
  const out = [...a.h.mine][0]
  await a.h.tick()
  await b.h.tick()
  // The recorder stops: its final state, recording.json removed.
  fs.writeFileSync(path.join(out, 'me.wav'), 'RIFF')
  writeState(out, { state: 'stopped' })
  fs.rmSync(path.join(home, 'recording.json'))
  await b.h.tick()
  await a.h.tick()
  await until(() => a.notified.length === 1)
  assert.deepEqual(spawnA.calls, [[I.layout(home).binary, 'transcribe', '--home', home, out]])
  assert.equal(spawnB.calls.length, 0)
  assert.ok(fs.existsSync(path.join(out, 'transcript.md')))
  await a.h.tick()
  assert.equal(spawnA.calls.length, 1, 'once')
})

test('Transcribe from the list: refused while the meeting records, run once, a page path is never followed', async () => {
  const procs = fakeProcesses((argv) => ({ effect: () => fs.writeFileSync(path.join(argv[4], 'transcript.md'), 'x') }))
  const f = setup({ processes: procs })
  const dir = path.join(f.meetings, '2026-12-01_100000')
  writeState(dir, { state: 'recording' })
  fs.writeFileSync(path.join(dir, 'them.wav'), 'RIFF')
  await f.panel({ type: 'transcribe', name: '2026-12-01_100000' }, 'desktop', 'owner')
  assert.match(f.postsTo('desktop').pop().text, /still being recorded/)
  writeState(dir, { state: 'stopped', heartbeatMs: Date.now() - 60000 })
  await f.panel({ type: 'transcribe', name: '2026-12-01_100000' }, 'desktop', 'owner')
  assert.equal(procs.calls.length, 1)
  assert.equal(f.postsTo('desktop').pop().text, 'Transcript ready.')
  for (const name of ['../../etc', '/tmp', '2026-12-01_100000/../x']) {
    await f.panel({ type: 'transcribe', name }, 'desktop', 'owner')
    assert.match(f.postsTo('desktop').pop().text, /not in this project's meetings folder/)
    await f.panel({ type: 'open', name }, 'desktop', 'owner')
    assert.match(f.postsTo('desktop').pop().text, /not in this project's meetings folder/)
  }
  assert.equal(f.overlay.started.length, 0)
})

test('host: panel no ask', async () => {
  // The panel's transcript view, naming, line fixes, play and Ask Claude moved to the meeting window or went: the
  // host answers none of them, opens no Claude tab and changes no file.
  const f = setup()
  const name = '2026-12-02_090000'
  const dir = path.join(f.meetings, name)
  meeting(dir, 12)
  const files = () => fs.readdirSync(dir).map((n) => n + ':' + fs.readFileSync(path.join(dir, n), 'utf8').length).join()
  const before = files()
  for (const m of [
    { type: 'view', name },
    { type: 'ask', name },
    { type: 'confirm', name, label: 'Speaker 1', person: 'Sam' },
    { type: 'forget', name, label: 'Speaker 1' },
    { type: 'fixLine', name, index: 0, text: 'x', to: 'echo' },
    { type: 'play', name, id: 1, start: 0, end: 1 },
  ]) {
    const n = f.posts.length
    await f.panel(m, 'desktop', 'owner')
    assert.deepEqual(f.posts.slice(n), [], m.type)
  }
  assert.equal(f.opened.length, 0)
  assert.equal(files(), before)
})

/** A transcribed meeting of `n` lines, `step` s apart (Speaker 1 and Speaker 2 taking turns); the last ends at `lastEnd` when given. */
function meeting(dir, n, step = 12, lastEnd) {
  writeMeeting(dir, {
    lines: Array.from({ length: n }, (_, i) => ({ speaker: i % 2 ? 'Speaker 2' : 'Speaker 1', start: i * step, end: i === n - 1 && lastEnd != null ? lastEnd : i * step + step - 1, text: `Line ${i} about the budget.` })),
    prints: [],
  })
  writeState(dir, { state: 'stopped', heartbeatMs: 1 })
  fs.writeFileSync(path.join(dir, 'transcript.md'), '# t\n')
}

test('host: open from search', async () => {
  const hits = [{ meeting: '2026-12-02_090000', date: '2026-12-02 09:00', title: 'Weekly status', names: [], count: 1, rows: [{ i: 3, t: 36, speaker: 'Speaker 2', text: 'Line 3 about the budget.', marks: [[13, 19]] }] }]
  let release
  const slow = new Promise((r) => (release = r))
  const queries = []
  const S = {
    create: () => ({
      query: async (folder, q, o) => {
        queries.push([folder, q, o])
        if (q === 'slow') await slow
        return { hits: q === 'slow' ? [] : hits }
      },
    }),
  }
  const f = setup({ deps: { S } })
  const name = '2026-12-02_090000'
  meeting(path.join(f.meetings, name), 12)
  // Search answers with the page's seq; an answer overtaken by a newer query from that view is dropped.
  const first = f.panel({ type: 'search', seq: 1, q: 'slow' }, 'desktop', 'owner')
  await f.panel({ type: 'search', seq: 2, q: 'budget' }, 'desktop', 'owner')
  release()
  await first
  const answers = f.postsTo('desktop').filter((m) => m.type === 'hits')
  assert.deepEqual(answers.map((m) => m.seq), [2])
  assert.deepEqual(answers[0].hits, hits)
  assert.deepEqual(queries[1], [f.meetings, 'budget', { limit: 50 }])
  await f.panel({ type: 'search', seq: 3, q: 'x'.repeat(201) }, 'desktop', 'owner')
  assert.match(f.postsTo('desktop').pop().error, /at most 200/)
  await f.panel({ type: 'search', seq: 4, q: 'budget' }, 'web:2', 'read')
  assert.deepEqual(f.postsTo('web:2'), [{ type: 'guest' }])
  // A click on a row opens the window at that line with the query, and nothing plays.
  await f.panel({ type: 'open', name, index: 3, query: 'budget' }, 'desktop', 'owner')
  const ov = f.overlay.started[0]
  ov.connect({ view: 'desktop', access: 'owner', copy: 'c1' })
  await settle()
  const st = ov.to('c1').find((m) => m.type === 'cc-kit.state').state
  assert.deepEqual([st.goto.index, st.goto.query], [3, 'budget'])
  assert.equal(ov.posts.filter((p) => p.m.type === 'listen.part' || p.m.type === 'listen.clipAudio').length, 0, 'never plays')
  // A second click on another row of the same meeting: the open window goes there.
  await f.panel({ type: 'open', name, index: 5, query: 'budget' }, 'desktop', 'owner')
  assert.equal(f.overlay.started.length, 1)
  assert.equal(ov.focused, 1)
  assert.equal(ov.to('c1').filter((m) => m.type === 'listen.goto').pop().index, 5)
  // A bad index or query is no open at all.
  const n = f.overlay.started.length
  await f.panel({ type: 'open', name: '2026-12-03_090000', index: -1 }, 'desktop', 'owner')
  await f.panel({ type: 'open', name: '2026-12-03_090000', query: 'x'.repeat(201) }, 'desktop', 'owner')
  assert.equal(f.overlay.started.length, n)
})

test('host: the 4th meeting window is refused with a notice', async () => {
  const f = setup()
  const names = ['2026-12-01_090000', '2026-12-02_090000', '2026-12-03_090000', '2026-12-04_090000']
  for (const n of names) meeting(path.join(f.meetings, n), 3)
  for (const n of names) await f.panel({ type: 'open', name: n }, 'desktop', 'owner')
  assert.equal(f.overlay.started.length, 3)
  const said = f.postsTo('desktop').pop()
  assert.deepEqual([said.type, said.error], ['notice', true])
  assert.match(said.text, /At most 3 meetings/)
})

test('host: auto prepare', async () => {
  const AN = fakeAnalysis({ runs: [{ ok: false, noResult: true, message: 'exit 1, no result' }, { ok: true, analysis: {}, dropped: 0 }] })
  let lines = 12
  let step = 12
  let lastEnd
  const procs = fakeProcesses((argv) => ({ effect: () => meeting(argv[4], lines, step, lastEnd) }))
  const f = setup({ processes: procs, deps: { AN } })
  f.ctx.settings.project.autoPrepare = true
  f.ctx.settings.project.prepareModel = 'haiku'
  f.ctx.settings.project.prepareEffort = 'low'
  f.ctx.settings.project.prepareInstructions = 'Write in English.'
  const name = '2026-12-01_100000'
  const dir = path.join(f.meetings, name)
  writeState(dir, { state: 'stopped', heartbeatMs: 1 })
  fs.writeFileSync(path.join(dir, 'them.wav'), 'RIFF')
  await f.panel({ type: 'transcribe', name }, 'desktop', 'owner')
  await until(() => !f.h.passes.size && AN.calls.length === 2)
  // Run after the final pass, with the project's settings, the claude found on the PATH, and once more only because
  // Claude exited with no result.
  assert.deepEqual(AN.calls.map((c) => [c.dir, c.bin, c.settings]), [
    [dir, '/fake/bin/claude', { model: 'haiku', effort: 'low', instructions: 'Write in English.' }],
    [dir, '/fake/bin/claude', { model: 'haiku', effort: 'low', instructions: 'Write in English.' }],
  ])
  assert.equal(AN.calls[0].processes, f.ctx.processes)
  assert.ok(AN.calls[0].signal instanceof AbortSignal)

  // A bad answer is not retried; a short recording (fewer than 10 lines, or under 2:00) is not run at all.
  const runs = [{ ok: false, message: 'not one JSON object' }]
  const AN2 = fakeAnalysis({ runs })
  // The view as the data functions give it, with the first `hide` lines taken out as the call's echo.
  let hide = 0
  const N0 = require('../lib/naming')
  const N2 = { ...N0, view: (d, o) => { const v = N0.view(d, o); return v && { ...v, lines: v.lines.map((l, i) => (i < hide ? { ...l, fix: 'echo' } : l)) } } }
  const g = setup({ processes: fakeProcesses((argv) => ({ effect: () => meeting(argv[4], lines, step, lastEnd) })), deps: { AN: AN2, N: N2 } })
  g.ctx.settings.project.autoPrepare = true
  const dir2 = path.join(g.meetings, name)
  writeState(dir2, { state: 'stopped', heartbeatMs: 1 })
  fs.writeFileSync(path.join(dir2, 'them.wav'), 'RIFF')
  await g.panel({ type: 'transcribe', name }, 'desktop', 'owner')
  await until(() => !g.h.passes.size && AN2.calls.length === 1)
  await settle()
  assert.equal(AN2.calls.length, 1, 'a bad answer: no retry')
  assert.deepEqual(AN2.calls[0].settings, { model: 'sonnet', effort: 'medium', instructions: '' }, 'the app\'s defaults')
  // Nine lines over three minutes: too few lines.
  lines = 9
  step = 20
  await g.panel({ type: 'transcribe', name }, 'desktop', 'owner')
  await settle()
  assert.equal(AN2.calls.length, 1, 'nine lines: skipped')
  step = 12
  // Exactly 10 lines of 12 s: the last ends at 119 s, under 2:00: skipped. 11 lines ends at 131 s: run.
  lines = 10
  await g.panel({ type: 'transcribe', name }, 'desktop', 'owner')
  await settle()
  assert.equal(AN2.calls.length, 1, 'under two minutes: skipped')
  // Exactly 10 lines ending at exactly 2:00: run.
  lastEnd = 120
  runs.push({ ok: true, analysis: {}, dropped: 0 })
  await g.panel({ type: 'transcribe', name }, 'desktop', 'owner')
  await until(() => !g.h.passes.size && AN2.calls.length === 2)
  // Twelve lines over three minutes, three of them the call's echo: nine shown, skipped.
  lines = 12
  lastEnd = 180
  hide = 3
  await g.panel({ type: 'transcribe', name }, 'desktop', 'owner')
  await settle()
  assert.equal(AN2.calls.length, 2, 'echo lines do not count')
  hide = 0
  lastEnd = undefined
  // The setting off: never.
  g.ctx.settings.project.autoPrepare = false
  lines = 30
  await g.panel({ type: 'transcribe', name }, 'desktop', 'owner')
  await settle()
  assert.equal(AN2.calls.length, 2, 'the setting off: no run')
  // Never on load: a new host over the same transcribed meeting runs nothing.
  const AN3 = fakeAnalysis()
  const k = setup({ meetings: g.meetings, deps: { AN: AN3 } })
  k.ctx.settings.project.autoPrepare = true
  await k.h.tick()
  await k.panel({ type: 'hello' }, 'desktop', 'owner')
  assert.equal(AN3.calls.length, 0)
})

test('host: a click on Prepare is never retried; the list shows running and failed; Cancel aborts', async () => {
  let finish
  const AN = fakeAnalysis({
    runs: [
      (args) => new Promise((r) => (finish = () => r({ ok: false, noResult: true, message: 'exit 1, no result' }))),
      (args) => new Promise((r) => args.signal.addEventListener('abort', () => r({ ok: false, canceled: true }))),
    ],
  })
  const f = setup({ deps: { AN } })
  const name = '2026-12-02_090000'
  meeting(path.join(f.meetings, name), 12)
  await f.panel({ type: 'prepare', name }, 'desktop', 'owner')
  assert.equal(f.postsTo('desktop').pop().text, 'Preparing with Claude…')
  await f.panel({ type: 'meetings' }, 'desktop', 'owner')
  assert.equal(f.postsTo('desktop').filter((m) => m.type === 'meetings').pop().list[0].prepared, 'running')
  await f.panel({ type: 'prepare', name }, 'desktop', 'owner')
  assert.match(f.postsTo('desktop').pop().text, /preparing this meeting already/)
  finish()
  await until(() => !f.h.passes.size)
  assert.equal(AN.calls.length, 1, 'a click: no retry')
  await f.panel({ type: 'meetings' }, 'desktop', 'owner')
  assert.equal(f.postsTo('desktop').filter((m) => m.type === 'meetings').pop().list[0].prepared, 'failed')
  // From the window: Prepare, then Cancel.
  await f.panel({ type: 'open', name }, 'desktop', 'owner')
  const ov = f.overlay.started[0]
  ov.connect({ view: 'desktop', access: 'owner', copy: 'c1' })
  await settle()
  assert.equal(ov.to('c1').find((m) => m.type === 'cc-kit.state').state.prep.state, 'failed')
  ov.send({ type: 'listen.prepare', req: 1 }, { view: 'desktop', access: 'owner', copy: 'c1' })
  assert.equal(ov.to('c1').filter((m) => m.type === 'listen.prep').pop().prep.state, 'running')
  ov.send({ type: 'listen.cancel', req: 2 }, { view: 'desktop', access: 'owner', copy: 'c1' })
  await until(() => !f.h.passes.size)
  await settle()
  assert.equal(ov.to('c1').filter((m) => m.type === 'listen.prep').pop().prep.state, 'none', 'canceled: not a failure')
  // Refused while the meeting is being transcribed.
  const lock = require('../lib/recorder').transcribeLockPath(f.home, path.join(f.meetings, name))
  const { takeLock } = require('../lib/files')
  takeLock(lock, 60000, 'transcribe')
  await f.panel({ type: 'prepare', name }, 'desktop', 'owner')
  assert.match(f.postsTo('desktop').pop().text, /being transcribed/)
})

test('host: a plugin stop kills a running pass and closes the windows', async () => {
  const AN = fakeAnalysis({ runs: [(args) => new Promise((r) => args.signal.addEventListener('abort', () => r({ ok: false, canceled: true })))] })
  const f = setup({ deps: { AN } })
  const name = '2026-12-02_090000'
  meeting(path.join(f.meetings, name), 12)
  await f.panel({ type: 'open', name }, 'desktop', 'owner')
  await f.panel({ type: 'prepare', name }, 'desktop', 'owner')
  const run = f.h.passes.get(path.join(f.meetings, name)).done
  f.h.dispose()
  assert.equal((await run).canceled, true)
  assert.equal(f.overlay.started[0].closed, true)
})

test('host: Discuss records the notes sent for the panel row; Trash from the panel clears the notes and closes the window', async () => {
  // The Mac's Trash stood in for: the folder goes, nothing reaches the real Trash.
  const trashed = []
  const M = { ...require('../lib/meetings'), trash: async (d) => (trashed.push(d), fs.rmSync(d, { recursive: true }), { ok: true }) }
  const f = setup({ deps: { M } })
  const name = '2026-12-02_090000'
  const dir = path.join(f.meetings, name)
  meeting(dir, 12)
  await f.panel({ type: 'open', name }, 'desktop', 'owner')
  const ov = f.overlay.started[0]
  const owner = { view: 'desktop', access: 'owner', copy: 'c1' }
  ov.connect(owner)
  await settle()
  const notes = f.notes('listen:' + name)
  await notes.add({ quote: '00:12 Speaker 2: Line 1 about the budget.', anchor: { t: 12, lineFrom: 1, lineTo: 1 }, text: 'a Jira task' })
  await notes.add({ quote: '00:24 Speaker 1: Line 2 about the budget.', anchor: { t: 24, lineFrom: 2, lineTo: 2 }, text: 'ask Ruth' })
  await ov.discuss(owner)
  ov.end({ kind: 'discussed', tabId: 't1', queued: false })
  await settle()
  const row = f.postsTo('desktop').filter((m) => m.type === 'meetings').pop().list.find((m) => m.name === name)
  assert.equal(row.notesSent.count, 2)
  assert.deepEqual(f.storage.get('notesSent')[name].count, 2, 'kept for the next start')
  // Esc (dismissed) records nothing.
  await f.panel({ type: 'open', name }, 'desktop', 'owner')
  const ov2 = f.overlay.started[1]
  ov2.connect(owner)
  await settle()
  await notes.add({ quote: 'q', text: 'a third' })
  await ov2.discuss(owner)
  ov2.end({ kind: 'dismissed' })
  await settle()
  assert.equal(f.storage.get('notesSent')[name].count, 2)
  // Trash from the panel: the notes go and an open window closes.
  await f.panel({ type: 'open', name }, 'desktop', 'owner')
  const ov3 = f.overlay.started[2]
  await notes.add({ quote: 'q', text: 'one more' })
  await f.panel({ type: 'trash', name }, 'desktop', 'owner')
  assert.deepEqual(trashed, [dir])
  assert.equal(f.postsTo('desktop').pop().text, 'Moved to the Trash.')
  assert.equal(ov3.closed, true)
  assert.deepEqual((await notes.list()).notes, [])
})

test('host: claude is found on the absolute PATH entries only, else plain claude', async () => {
  const bin = tmp()
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const rel = path.relative(process.cwd(), bin)
  const binOf = async (pathEnv) => {
    const AN = fakeAnalysis({ runs: [{ ok: true, analysis: {}, dropped: 0 }] })
    const f = setup({ deps: { AN, claudeBin: undefined, pathEnv } })
    meeting(path.join(f.meetings, '2026-12-02_090000'), 3)
    await f.panel({ type: 'prepare', name: '2026-12-02_090000' }, 'desktop', 'owner')
    await settle()
    await until(() => !f.h.passes.size)
    return AN.calls.length ? AN.calls[0].bin : f.postsTo('desktop').pop().text
  }
  assert.equal(await binOf(`${rel}${path.delimiter}${bin}`), path.join(bin, 'claude'))
  // A relative entry would resolve against the folder the host runs in (the project's): never searched, and with no
  // absolute entry holding claude, no run at all (never a bare `claude` for the system to find).
  assert.equal(await binOf(rel), 'Claude Code was not found on your login PATH.')
  assert.equal(await binOf(''), 'Claude Code was not found on your login PATH.')
})

test('host: the naming files are written under their locks: the plugin home on every call', async () => {
  const N0 = require('../lib/naming')
  const calls = []
  const spy = (k) => (...a) => (calls.push([k, a]), N0[k](...a))
  const N = { ...N0, afterPass: spy('afterPass'), suggest: spy('suggest'), forgetPerson: spy('forgetPerson'), forgetAll: spy('forgetAll') }
  const procs = fakeProcesses((argv) => ({ effect: () => meeting(argv[4], 4) }))
  const f = setup({ processes: procs, deps: { N } })
  f.ctx.settings.project.recogniseVoices = true
  const name = '2026-12-01_100000'
  const dir = path.join(f.meetings, name)
  writeState(dir, { state: 'stopped', heartbeatMs: 1 })
  fs.writeFileSync(path.join(dir, 'them.wav'), 'RIFF')
  await f.panel({ type: 'transcribe', name }, 'desktop', 'owner')
  await until(() => calls.some(([k]) => k === 'afterPass'))
  await f.ccc(['names', name, '-'], { stdin: JSON.stringify([{ label: 'Speaker 2', name: 'Lena', quote: 'Line 1 about the budget.', time: 12 }]) })
  const pg = f.openPage()
  await pg.send({ type: 'ready' })
  await pg.send({ type: 'forgetPerson', person: 'Lena' })
  await pg.send({ type: 'forgetVoices' })
  const homeOf = (k) => {
    const c = calls.find(([n]) => n === k)
    assert.ok(c, k + ' was called')
    return c[1][c[1].length - 1].home
  }
  for (const k of ['afterPass', 'suggest', 'forgetPerson', 'forgetAll']) assert.equal(homeOf(k), f.home, k)
})

test('host: no log line names a path', async () => {
  const logs = []
  const procs = fakeProcesses((argv) => ({ effect: () => meeting(argv[4], 12) }))
  const f = setup({ logs, processes: procs, deps: { AN: fakeAnalysis({ runs: [(args) => (args.log(`pass failed: ENOENT: no such file, open '${os.homedir()}/x/analysis.json'`), { ok: false, message: 'no' })] }) } })
  f.ctx.settings.project.recogniseVoices = true
  const name = '2026-12-01_100000'
  const dir = path.join(f.meetings, name)
  writeState(dir, { state: 'stopped', heartbeatMs: 1 })
  fs.writeFileSync(path.join(dir, 'them.wav'), 'RIFF')
  await f.panel({ type: 'record' }, 'desktop', 'owner')
  await f.panel({ type: 'stop' }, 'desktop', 'owner')
  await f.panel({ type: 'transcribe', name }, 'desktop', 'owner')
  await until(() => logs.some((l) => /^transcribed/.test(l)))
  await f.panel({ type: 'prepare', name }, 'desktop', 'owner')
  await until(() => !f.h.passes.size)
  const pg = f.openPage()
  await pg.send({ type: 'ready' })
  await pg.send({ type: 'forgetVoices' })
  await f.panel({ type: 'open', name }, 'desktop', 'owner')
  assert.ok(logs.length >= 4, JSON.stringify(logs))
  for (const l of logs) {
    assert.ok(!l.includes(f.meetings) && !l.includes(f.home) && !l.includes(os.homedir()), l)
    assert.doesNotMatch(l, /(^|[\s'"(=:])(\/|~\/)[^\s'"]*\//, l)
  }
})

test('host: a new meetings folder closes the open windows; another setting leaves them', async () => {
  const f = setup()
  const name = '2026-12-02_090000'
  meeting(path.join(f.meetings, name), 3)
  await f.panel({ type: 'open', name }, 'desktop', 'owner')
  const ov = f.overlay.started[0]
  f.settingsChanged({ autoPrepare: true })
  assert.equal(ov.closed, false)
  f.settingsChanged({ meetingsFolder: path.join(tmp(), 'Elsewhere') })
  assert.equal(ov.closed, true)
  await settle()
  // The same name in the new folder opens a new window there.
  meeting(path.join(f.ctx.settings.project.meetingsFolder, name), 3)
  await f.panel({ type: 'open', name }, 'desktop', 'owner')
  assert.equal(f.overlay.started.length, 2)
  assert.equal(f.overlay.started[1].closed, false)
})

test('host: names proposed by ccc reach an open window as a delta', async () => {
  const f = setup()
  const name = '2026-12-02_090000'
  meeting(path.join(f.meetings, name), 4)
  await f.panel({ type: 'open', name }, 'desktop', 'owner')
  const ov = f.overlay.started[0]
  ov.connect({ view: 'desktop', access: 'owner', copy: 'c1' })
  await settle()
  const r = await f.ccc(['names', name, '-'], { stdin: JSON.stringify([{ label: 'Speaker 2', name: 'Lena', quote: 'Line 1 about the budget.', time: 12 }]) })
  assert.match(r.stdout, /meeting's window/)
  const delta = ov.to('c1').filter((m) => m.type === 'listen.delta').pop()
  assert.deepEqual(delta.labels.find((l) => l.label === 'Speaker 2').suggestions.map((s) => s.name), ['Lena'])
})

test('Reveal in Finder: open -R on the meeting folder, desktop only', async () => {
  const f = setup()
  const dir = path.join(f.meetings, '2026-12-02_090000')
  writeState(dir, { state: 'stopped', heartbeatMs: 1 })
  await f.panel({ type: 'reveal', name: '2026-12-02_090000' }, 'web:1', 'owner')
  assert.equal(f.execCalls.length, 0)
  await f.panel({ type: 'reveal', name: '2026-12-02_090000' }, 'desktop', 'owner')
  assert.deepEqual(f.execCalls, [['/usr/bin/open', '-R', dir]])
})

test('Move to Trash: the trash command on a listed meeting only, never while it records; the list is sent again', async () => {
  const f = setup()
  const name = '2026-12-02_090000'
  const dir = path.join(f.meetings, name)
  writeState(dir, { state: 'stopped', heartbeatMs: 1 })
  await f.panel({ type: 'trash', name: '../x' }, 'desktop', 'owner')
  await f.panel({ type: 'trash', name: '2026-12-09_090000' }, 'desktop', 'owner')
  assert.equal(f.execCalls.length, 0, 'not a meeting name, or no such folder')
  await f.panel({ type: 'trash', name }, 'desktop', 'guest-ish')
  assert.equal(f.execCalls.length, 0, 'not for a guest')
  await f.panel({ type: 'trash', name }, 'desktop', 'owner')
  const call = f.execCalls.find((a) => /trash$/.test(a[0]))
  if (fs.existsSync('/usr/bin/trash')) {
    // The fake exec leaves the folder: the host must not claim it moved.
    assert.deepEqual(call, ['/usr/bin/trash', '-s', dir])
    assert.match(f.postsTo('desktop').pop().text, /did not move it/)
  }
})

test('the settings page installs (fake download and recorder) and shows the state; Remove asks nothing of a running recording', async () => {
  const ZIP = Buffer.from('a zip for the host test, long enough for a few chunks')
  const pin = testPin(ZIP)
  const home = tmp()
  const procs = fakeProcesses((argv) => {
    if (argv[0] === '/usr/bin/ditto') return { effect: () => (fs.mkdirSync(path.join(argv[4], pin.app, 'Contents', 'MacOS'), { recursive: true }), fs.writeFileSync(path.join(argv[4], pin.app, pin.binary), 'x')) }
    if (argv[1] === 'version') return { out: [pin.version] }
    return { out: ['progress: Parakeet Ultra'] }
  })
  const f = setup({ home, installed: false, processes: procs, deps: { pin, fetchFn: fakeFetch(ZIP) } })
  const pg = f.openPage()
  await pg.send({ type: 'ready' })
  assert.equal(pg.posted.pop().installed, null)
  await pg.send({ type: 'install' })
  const last = pg.posted[pg.posted.length - 1]
  assert.equal(last.installing, null)
  assert.equal(last.installed.recorder, pin.version)
  assert.ok(pg.posted.some((m) => m.installing && m.installing.step === 'models' && m.installing.detail === 'Parakeet Ultra'))
  assert.equal(f.store.has('install'), false, 'the shared progress is cleared')
  // Remove is refused while a recording runs, then works.
  const out = path.join(tmp(), '2026-12-03_100000')
  writeState(out, {})
  writeCurrent(home, out)
  await pg.send({ type: 'remove' })
  assert.match(pg.posted.find((m) => m.type === 'refused').reason, /recording is running/)
  fs.rmSync(path.join(home, 'recording.json'))
  await pg.send({ type: 'remove' })
  assert.ok(!fs.existsSync(path.join(home, 'runtime')))
})

test('ccc listen status: versions, install state, the recording and its log, control characters dropped', async () => {
  const f = setup()
  const out = path.join(f.meetings, '2026-12-03_100000')
  writeState(out, { seconds: 75.4, levels: { them: -22.5, me: -41 } })
  writeCurrent(f.home, out)
  fs.writeFileSync(path.join(out, 'record.log'), Array.from({ length: 15 }, (_, i) => `line ${i}`).join('\n') + '\n\u001b]0;title\u0007evil\n')
  const s = (await f.ccc(['status'])).stdout
  assert.match(s, new RegExp(`^Listen ${VERSION_RE}, recorder ${RECORDER_RE} pinned`))
  assert.match(s, new RegExp(`Install: recorder ${RECORDER_RE} installed`))
  assert.match(s, /Recording: recording, 1:15 into .*2026-12-03_100000/)
  assert.match(s, /levels: them -22\.5 dBFS, me -41\.0 dBFS/)
  assert.match(s, /heartbeat \d+\.\d s ago/)
  assert.match(s, /line 14/)
  assert.doesNotMatch(s, /line 4\n/)
  assert.ok(!s.includes('\u001b') && !s.includes('\u0007'))
  assert.match((await f.ccc([])).stdout, /^Listen /)
  // The panel's Diagnostics shows the same text, to the owner only.
  await f.panel({ type: 'diagnostics' }, 'desktop', 'owner')
  assert.match(f.postsTo('desktop').pop().text, new RegExp(`^Listen ${VERSION_RE}, recorder ${RECORDER_RE} pinned[\\s\\S]*line 14`))
  await f.panel({ type: 'diagnostics' }, 'web:5', 'read')
  assert.deepEqual(f.postsTo('web:5'), [{ type: 'guest' }])
})

test('a recording started in another project shows with its folder, not as this project\'s', async () => {
  const f = setup()
  const out = path.join(tmp(), 'Elsewhere', '2026-12-03_100000')
  writeState(out, {})
  writeCurrent(f.home, out)
  await f.panel({ type: 'hello' }, 'desktop', 'owner')
  const st = f.postsTo('desktop').find((m) => m.type === 'state')
  assert.equal(st.rec.here, false)
  assert.equal(st.rec.out, out)
  await f.panel({ type: 'stop' }, 'desktop', 'owner')
  assert.ok(fs.existsSync(path.join(out, 'stop')), 'stop works for any recording')
  await settle()
})

test('while macOS asks for permissions ("starting", no recording.json yet) the starter shows it, refuses a second Record and can stop it', async () => {
  let home
  const exec = async (argv) => {
    if (argv[0] === '/usr/bin/open' && argv.includes('record')) writeState(argv[argv.indexOf('--out') + 1], { state: 'starting', seconds: 0 })
    return { code: 0, stdout: '', stderr: '' }
  }
  home = tmp()
  const f = setup({ home, exec, deps: { startWaitMs: 20 } })
  await f.panel({ type: 'record' }, 'desktop', 'owner')
  assert.match(f.postsTo('desktop').pop().text, /allow it/)
  await f.panel({ type: 'hello' }, 'desktop', 'owner')
  const st = f.postsTo('desktop').find((m) => m.type === 'state' && m.rec)
  assert.equal(st.rec.state, 'starting')
  await f.panel({ type: 'record' }, 'desktop', 'owner')
  assert.match(f.postsTo('desktop').pop().text, /running already/)
  assert.equal(recordCalls(f).length, 1)
  await f.panel({ type: 'stop' }, 'desktop', 'owner')
  assert.ok(fs.existsSync(path.join([...f.h.mine][0], 'stop')))
})

const K = require('../lib/lock')
const lastState = (ov, copy = 'c1') => ov.to(copy).filter((m) => m.type === 'cc-kit.state').pop().state
const lastPrep = (ov, copy = 'c1') => ov.to(copy).filter((m) => m.type === 'listen.prep' || m.type === 'cc-kit.state').map((m) => (m.type === 'listen.prep' ? m.prep : m.state.prep)).pop()
const OWNER_C1 = { view: 'desktop', access: 'owner', copy: 'c1' }
const ticks = async (h, n = 5) => {
  for (let i = 0; i < n; i++) await h.tick()
}

test("host: another window's pass shows here as running, refuses a second, and its end updates the window", async () => {
  const f = setup()
  const name = '2026-12-02_090000'
  const dir = path.join(f.meetings, name)
  meeting(dir, 12)
  const held = K.takePass(f.home, dir)
  assert.ok(held, 'the other window holds the pass')
  await f.panel({ type: 'open', name }, 'desktop', 'owner')
  const ov = f.overlay.started[0]
  ov.connect(OWNER_C1)
  await settle()
  assert.equal(lastPrep(ov).state, 'running')
  await f.panel({ type: 'meetings' }, 'desktop', 'owner')
  assert.equal(f.postsTo('desktop').filter((m) => m.type === 'meetings').pop().list[0].prepared, 'running')
  await f.panel({ type: 'prepare', name }, 'desktop', 'owner')
  assert.match(f.postsTo('desktop').pop().text, /another window/)
  K.releasePass(held)
  await ticks(f.h, 1)
  assert.equal(lastPrep(ov).state, 'none', 'the other window ended: Prepare shows again')
})

test('host: the automatic run waits for a pass still running, then runs once', async () => {
  let release
  const AN = fakeAnalysis({
    runs: [() => new Promise((r) => (release = () => r({ ok: false, stale: true, message: 'transcribed again' }))), { ok: true, analysis: {}, dropped: 0 }],
  })
  const procs = fakeProcesses((argv) => ({ effect: () => meeting(argv[4], 12) }))
  const f = setup({ processes: procs, deps: { AN } })
  const name = '2026-12-01_100000'
  const dir = path.join(f.meetings, name)
  meeting(dir, 12)
  writeState(dir, { state: 'stopped', heartbeatMs: 1 })
  fs.writeFileSync(path.join(dir, 'them.wav'), 'RIFF')
  await f.panel({ type: 'prepare', name }, 'desktop', 'owner') // the old pass
  f.ctx.settings.project.autoPrepare = true
  await f.panel({ type: 'transcribe', name }, 'desktop', 'owner')
  await settle()
  assert.equal(AN.calls.length, 1, 'not while the old one runs')
  release()
  await until(() => AN.calls.length === 2 && !f.h.passes.size)
  await settle()
  assert.equal(AN.calls.length, 2, 'once')
})

test('host: the automatic run is retried once only', async () => {
  const noResult = { ok: false, noResult: true, message: 'exit 1, no result' }
  const AN = fakeAnalysis({ runs: [noResult, noResult, { ok: true, analysis: {}, dropped: 0 }] })
  const procs = fakeProcesses((argv) => ({ effect: () => meeting(argv[4], 12) }))
  const f = setup({ processes: procs, deps: { AN } })
  f.ctx.settings.project.autoPrepare = true
  const name = '2026-12-01_100000'
  const dir = path.join(f.meetings, name)
  writeState(dir, { state: 'stopped', heartbeatMs: 1 })
  fs.writeFileSync(path.join(dir, 'them.wav'), 'RIFF')
  await f.panel({ type: 'transcribe', name }, 'desktop', 'owner')
  await until(() => AN.calls.length === 2 && !f.h.passes.size)
  await settle()
  assert.equal(AN.calls.length, 2)
  await f.panel({ type: 'meetings' }, 'desktop', 'owner')
  assert.equal(f.postsTo('desktop').filter((m) => m.type === 'meetings').pop().list[0].prepared, 'failed')
})

test("host: an answer not saved for another window's long edit is a failure with its reason; Transcribe again clears a failure", async () => {
  const AN = fakeAnalysis({ runs: [{ ok: false, busy: true, message: K.BUSY_TEXT }] })
  const procs = fakeProcesses((argv) => ({ effect: () => meeting(argv[4], 12) }))
  const f = setup({ processes: procs, deps: { AN } })
  const name = '2026-12-02_090000'
  const dir = path.join(f.meetings, name)
  meeting(dir, 12)
  await f.panel({ type: 'prepare', name }, 'desktop', 'owner')
  await until(() => !f.h.passes.size)
  await f.panel({ type: 'open', name }, 'desktop', 'owner')
  const ov = f.overlay.started[0]
  ov.connect(OWNER_C1)
  await settle()
  const prep = lastPrep(ov)
  assert.equal(prep.state, 'failed')
  assert.match(prep.message, /another window/)
  // A new transcript: the old failure is about a transcript that is gone.
  writeState(dir, { state: 'stopped', heartbeatMs: 1 })
  fs.writeFileSync(path.join(dir, 'them.wav'), 'RIFF')
  await f.panel({ type: 'transcribe', name }, 'desktop', 'owner')
  await until(() => f.postsTo('desktop').some((m) => m.type === 'meetings' && m.list[0] && m.list[0].prepared !== 'failed'))
  await f.panel({ type: 'meetings' }, 'desktop', 'owner')
  assert.notEqual(f.postsTo('desktop').filter((m) => m.type === 'meetings').pop().list[0].prepared, 'failed')
})

test("host: names and voices changed elsewhere reach an open window, from the moment it opened", async () => {
  const N0 = require('../lib/naming')
  let views = 0
  const N = { ...N0, view: (...a) => (views++, N0.view(...a)) }
  const f = setup({ deps: { N } })
  f.ctx.settings.project.recogniseVoices = true
  const name = '2026-12-02_090000'
  const dir = path.join(f.meetings, name)
  meeting(dir, 4)
  await f.panel({ type: 'open', name }, 'desktop', 'owner')
  // Another window names a speaker before this host's first look: still seen.
  const before = views
  fs.writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ version: 1, labels: {}, lines: {} }))
  await ticks(f.h)
  assert.ok(views > before, 'names.json changed after the window opened')
  // A tick in another window changes only voices.json.
  const mid = views
  fs.writeFileSync(path.join(f.meetings, 'voices.json'), JSON.stringify({ version: 1, people: [] }))
  await ticks(f.h)
  assert.ok(views > mid, 'voices.json changed')
})

test('host: a settings change reaches the open windows', async () => {
  const f = setup()
  const name = '2026-12-02_090000'
  meeting(path.join(f.meetings, name), 4)
  await f.panel({ type: 'open', name }, 'desktop', 'owner')
  const ov = f.overlay.started[0]
  ov.connect(OWNER_C1)
  await settle()
  assert.equal(lastPrep(ov).model, 'sonnet')
  f.settingsChanged({ prepareModel: 'opus', prepareEffort: 'high' })
  assert.deepEqual([lastPrep(ov).model, lastPrep(ov).effort], ['opus', 'high'])
})

test('host: Forget all voices refused (another window holds the voices) says so and claims nothing', async () => {
  const logs = []
  const N0 = require('../lib/naming')
  const N = { ...N0, forgetAll: () => ({ ok: false, busy: true, message: K.BUSY_TEXT }) }
  const f = setup({ logs, deps: { N } })
  const pg = f.openPage()
  await pg.send({ type: 'ready' })
  await pg.send({ type: 'forgetVoices' })
  assert.equal(pg.posted.filter((m) => m.type === 'refused').pop().reason, K.BUSY_TEXT)
  assert.ok(!logs.some((l) => /forgot all voices/.test(l)))
})

test("host: a log line names an error's code, never its message (a path with a space in it)", async () => {
  const logs = []
  const err = () => Object.assign(new Error("EACCES: permission denied, open '/Users/sam smith/My Meetings/voices.json'"), { code: 'EACCES', syscall: 'open' })
  const N0 = require('../lib/naming')
  let views = 0
  const N = { ...N0, forgetAll: () => { throw err() }, view: (...a) => { if (++views > 1) throw err(); return N0.view(...a) } }
  const f = setup({ logs, deps: { N } })
  const name = '2026-12-02_090000'
  meeting(path.join(f.meetings, name), 4)
  await f.panel({ type: 'open', name }, 'desktop', 'owner')
  await f.ccc(['names', name, '-'], { stdin: JSON.stringify([{ label: 'Speaker 2', name: 'Lena', quote: 'Line 1 about the budget.', time: 12 }]) })
  const pg = f.openPage()
  await pg.send({ type: 'ready' })
  await pg.send({ type: 'forgetVoices' })
  const errs = logs.filter((l) => /EACCES/.test(l))
  assert.ok(errs.length >= 2, JSON.stringify(logs))
  for (const l of logs) assert.doesNotMatch(l, /smith|My Meetings|permission denied/, l)
})

test('host: Cancel during an older pass also drops the automatic run waiting for it', async () => {
  const AN = fakeAnalysis({
    runs: [(a) => new Promise((r) => a.signal.addEventListener('abort', () => r({ ok: false, canceled: true, message: 'canceled' }))), { ok: true, analysis: {}, dropped: 0 }],
  })
  const procs = fakeProcesses((argv) => ({ effect: () => meeting(argv[4], 12) }))
  const f = setup({ processes: procs, deps: { AN } })
  const name = '2026-12-01_100000'
  const dir = path.join(f.meetings, name)
  meeting(dir, 12)
  writeState(dir, { state: 'stopped', heartbeatMs: 1 })
  fs.writeFileSync(path.join(dir, 'them.wav'), 'RIFF')
  await f.panel({ type: 'open', name }, 'desktop', 'owner')
  const ov = f.overlay.started[0]
  ov.connect(OWNER_C1)
  await settle()
  await f.panel({ type: 'prepare', name }, 'desktop', 'owner') // the old pass
  f.ctx.settings.project.autoPrepare = true
  await f.panel({ type: 'transcribe', name }, 'desktop', 'owner')
  await settle()
  assert.equal(AN.calls.length, 1, 'the automatic run waits')
  ov.send({ type: 'listen.cancel', req: 1 }, OWNER_C1)
  await until(() => !f.h.passes.size)
  await settle()
  await ticks(f.h, 2)
  await settle()
  assert.equal(AN.calls.length, 1, 'Cancel stops what Claude would do for the meeting now, the waiting run too')
  assert.equal(lastPrep(ov).state, 'none')
})

test("host: the window's state says the pass runs in another window (no Cancel there); its own pass does not", async () => {
  const AN = fakeAnalysis({ runs: [(a) => new Promise((r) => a.signal.addEventListener('abort', () => r({ ok: false, canceled: true, message: 'canceled' })))] })
  const f = setup({ deps: { AN } })
  const name = '2026-12-02_090000'
  const dir = path.join(f.meetings, name)
  meeting(dir, 12)
  const held = K.takePass(f.home, dir)
  await f.panel({ type: 'open', name }, 'desktop', 'owner')
  const ov = f.overlay.started[0]
  ov.connect(OWNER_C1)
  await settle()
  assert.deepEqual([lastPrep(ov).state, lastPrep(ov).elsewhere], ['running', true])
  ov.send({ type: 'listen.cancel', req: 1 }, OWNER_C1)
  const d = ov.to('c1').filter((m) => m.type === 'listen.done').pop()
  assert.equal(d.ok, false)
  assert.match(d.text, /another window/)
  K.releasePass(held)
  await ticks(f.h, 1)
  ov.send({ type: 'listen.prepare', req: 2 }, OWNER_C1)
  await settle()
  assert.equal(lastPrep(ov).state, 'running')
  assert.equal(lastPrep(ov).elsewhere, undefined)
  ov.send({ type: 'listen.cancel', req: 3 }, OWNER_C1)
  await until(() => !f.h.passes.size)
})

test("host: Cancel refused for another window's pass still drops this window's automatic run waiting for it", async () => {
  const AN = fakeAnalysis({ runs: [{ ok: true, analysis: {}, dropped: 0 }] })
  const procs = fakeProcesses((argv) => ({ effect: () => meeting(argv[4], 12) }))
  const f = setup({ processes: procs, deps: { AN } })
  const name = '2026-12-01_100000'
  const dir = path.join(f.meetings, name)
  meeting(dir, 12)
  writeState(dir, { state: 'stopped', heartbeatMs: 1 })
  fs.writeFileSync(path.join(dir, 'them.wav'), 'RIFF')
  await f.panel({ type: 'open', name }, 'desktop', 'owner')
  const ov = f.overlay.started[0]
  ov.connect(OWNER_C1)
  await settle()
  const held = K.takePass(f.home, dir)
  f.ctx.settings.project.autoPrepare = true
  await f.panel({ type: 'transcribe', name }, 'desktop', 'owner')
  await settle()
  ov.send({ type: 'listen.cancel', req: 1 }, OWNER_C1)
  const d = ov.to('c1').filter((m) => m.type === 'listen.done').pop()
  assert.equal(d.ok, false)
  assert.match(d.text, /another window/)
  K.releasePass(held)
  await ticks(f.h, 2)
  await settle()
  assert.equal(AN.calls.length, 0, 'the run that waited here does not start')
})
