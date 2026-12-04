'use strict'
// Recording control against the recorder's files: the folder setting, the start (open's argv, the wait, refused,
// failed, still starting), the heartbeat, stop as a file (never a signal), and one transcription across windows.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const R = require('../lib/recorder')
const { tmp, cleanup, fakeProcesses, writeState, writeCurrent } = require('./helpers/fake')

test.afterEach(cleanup)

test('the meetings folder: absolute, ~, ~/..., relative to the project; bad values say why', () => {
  const home = '/Users/me'
  const proj = '/Users/me/Projects/app'
  assert.deepEqual(R.resolveFolder('~/Meetings', proj, home), { dir: '/Users/me/Meetings' })
  assert.deepEqual(R.resolveFolder('~', proj, home), { dir: '/Users/me' })
  assert.deepEqual(R.resolveFolder('/Volumes/Data/meet/', proj, home), { dir: '/Volumes/Data/meet' })
  assert.deepEqual(R.resolveFolder('meetings', proj, home), { dir: '/Users/me/Projects/app/meetings' })
  assert.deepEqual(R.resolveFolder('../shared/meetings', proj, home), { dir: '/Users/me/Projects/shared/meetings' })
  assert.deepEqual(R.resolveFolder('  ~/M  ', proj, home), { dir: '/Users/me/M' })
  assert.match(R.resolveFolder('~bob/x', proj, home).error, /not ~name/)
  assert.match(R.resolveFolder('', proj, home).error, /empty/)
  assert.match(R.resolveFolder('a\0b', proj, home).error, /not a usable path/)
  assert.match(R.resolveFolder(42, proj, home).error, /not text/)
})

test('a folder inside a git work tree is found (the panel warns); one outside is not', () => {
  const root = tmp()
  fs.mkdirSync(path.join(root, 'repo', '.git'), { recursive: true })
  fs.mkdirSync(path.join(root, 'repo', 'meetings', 'x'), { recursive: true })
  assert.equal(R.gitRootOf(path.join(root, 'repo', 'meetings', 'x')), path.join(root, 'repo'))
  assert.equal(R.gitRootOf(path.join(root, 'repo', 'not-yet-made')), path.join(root, 'repo'))
  assert.equal(R.gitRootOf(path.join(root, 'plain')), null)
})

test('meeting folder names: the stamp, and only a stamp names a meeting', () => {
  assert.equal(R.stamp(new Date(2026, 11, 4, 9, 3, 5)), '2026-12-04_090305')
  const f = tmp()
  fs.mkdirSync(path.join(f, '2026-12-04_090305'))
  assert.equal(R.meetingDir(f, '2026-12-04_090305'), path.join(f, '2026-12-04_090305'))
  for (const bad of ['../x', '2026-12-04_090305/..', '/etc', '2026-12-04_09030', '', null]) assert.equal(R.meetingDir(f, bad), null)
})

test('the heartbeat: heartbeatMs or an ISO heartbeat; fresh under 10 s, stale after; current() trusts only fresh', () => {
  const home = tmp()
  const out = path.join(tmp(), '2026-12-04_090000')
  const now = Date.now()
  writeCurrent(home, out)
  writeState(out, { heartbeatMs: now - 3000, heartbeat: new Date(now - 3000).toISOString() }, now)
  let c = R.current(home, now)
  assert.equal(c.live, true)
  assert.equal(c.out, out)
  assert.equal(c.state.state, 'recording')
  assert.ok(Math.abs(c.ageMs - 3000) < 5)

  writeState(out, { heartbeatMs: now - 11000 }, now)
  c = R.current(home, now)
  assert.equal(c.live, false, 'a crashed recorder leaves a stale heartbeat')
  assert.ok(c.ageMs >= 11000)

  writeState(out, { heartbeatMs: undefined, heartbeat: new Date(now - 2000).toISOString() }, now)
  assert.equal(R.current(home, now).live, true, 'an ISO heartbeat alone is read')
  writeState(out, { heartbeatMs: undefined, heartbeat: undefined }, now)
  assert.equal(R.current(home, now).live, false, 'no heartbeat is never fresh')
  writeState(out, { heartbeatMs: now + 60000 }, now)
  assert.equal(R.current(home, now).live, false, 'a heartbeat from the future is not trusted')

  for (const final of ['stopped', 'failed', 'refused']) {
    writeState(out, { state: final, heartbeatMs: now - 1000 }, now)
    assert.equal(R.current(home, now).live, false, `a fresh ${final} is not a running recording`)
  }

  fs.writeFileSync(path.join(home, 'recording.json'), JSON.stringify({ pid: 1, out: 'relative/dir' }))
  assert.deepEqual(R.current(home, now), { live: false })
  fs.rmSync(path.join(home, 'recording.json'))
  assert.equal(R.current(home, now), null)
})

test('state.json is checked: unknown states, junk and oversized files read as nothing; text is cut', () => {
  const dir = tmp()
  writeState(dir, { state: 'exploded' })
  assert.equal(R.readState(dir), null)
  fs.writeFileSync(path.join(dir, 'state.json'), '{not json')
  assert.equal(R.readState(dir), null)
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ state: 'failed', error: 'x'.repeat(5000) + '\u001b[31m', pad: 'y'.repeat(70 * 1024) }))
  assert.equal(R.readState(dir), null, 'over 64 KiB')
  writeState(dir, { state: 'failed', error: '\u001b]0;pwned\u0007bad ' + 'x'.repeat(500), levels: { them: 'loud', me: -1e9 } })
  const st = R.readState(dir)
  assert.equal(st.state, 'failed')
  assert.ok(st.error.length <= 300 && !st.error.includes('\u001b'))
  assert.deepEqual(st.levels, { them: null, me: -200 })
})

/** An exec that answers `open` and plays the recorder: writes state.json as `states` says, one per poll. */
function openThat(states, code = 0) {
  const calls = []
  const exec = async (argv) => {
    calls.push(argv)
    const out = argv[argv.indexOf('--out') + 1]
    let i = 0
    if (states.length) {
      writeState(out, states[0])
      exec.next = () => {
        i = Math.min(i + 1, states.length - 1)
        writeState(out, states[i])
      }
    }
    return { code, stdout: '', stderr: code ? 'LSOpenURLsWithRole() failed' : '' }
  }
  exec.calls = calls
  exec.next = () => {}
  return exec
}

test('start launches the app through open with argv only, then waits for "recording"', async () => {
  const home = tmp()
  const folder = path.join(tmp(), 'Meetings')
  const exec = openThat([{ state: 'starting' }, { state: 'starting' }, { state: 'recording' }])
  const res = await R.start({ home, app: '/x/Listen Recorder.app', folder, exec, sleep: async () => exec.next(), waitMs: 60000 })
  assert.equal(res.ok, true)
  assert.equal(res.pending, undefined)
  assert.equal(path.dirname(res.out), folder)
  assert.match(path.basename(res.out), R.MEETING_RE)
  assert.deepEqual(exec.calls, [['/usr/bin/open', '-n', '-g', '/x/Listen Recorder.app', '--args', 'record', '--home', home, '--out', res.out]])
  assert.equal(fs.statSync(folder).mode & 0o777, 0o700, 'the meetings folder is private')
})

test('start: refused removes the empty meeting folder; failed keeps it; open failing says so', async () => {
  const home = tmp()
  const folder = tmp()
  let res = await R.start({ home, app: '/a.app', folder, exec: openThat([{ state: 'refused', reason: 'another recording is running in /x' }]), sleep: async () => {} })
  assert.equal(res.ok, false)
  assert.match(res.message, /refused: another recording is running in \/x/)
  assert.deepEqual(fs.readdirSync(folder), [])

  res = await R.start({ home, app: '/a.app', folder, exec: openThat([{ state: 'failed', error: 'no input device' }]), sleep: async () => {}, now: () => Date.now() + 2000 })
  assert.equal(res.ok, false)
  assert.match(res.message, /failed: no input device/)
  assert.equal(fs.readdirSync(folder).length, 1)

  res = await R.start({ home, app: '/a.app', folder, exec: openThat([], 1), sleep: async () => {}, now: () => Date.now() + 4000 })
  assert.equal(res.ok, false)
  assert.match(res.message, /did not open the recorder \(LSOpenURLsWithRole/)
  assert.equal(fs.readdirSync(folder).length, 1, 'its empty folder is gone')
})

test('start: still "starting" when the wait ends is pending (a permission prompt), not a failure', async () => {
  const home = tmp()
  let t = 1_000_000
  const res = await R.start({ home, app: '/a.app', folder: tmp(), exec: openThat([{ state: 'starting' }]), now: () => t, sleep: async (ms) => (t += ms), waitMs: 3000, pollMs: 500 })
  assert.equal(res.ok, true)
  assert.equal(res.pending, true)
  assert.match(res.message, /allow it/)
})

test('start: refused at once while a fresh recording runs (no second open)', async () => {
  const home = tmp()
  const out = path.join(tmp(), '2026-12-04_100000')
  writeCurrent(home, out)
  writeState(out, {})
  const exec = openThat([{ state: 'recording' }])
  const res = await R.start({ home, app: '/a.app', folder: tmp(), exec })
  assert.equal(res.ok, false)
  assert.match(res.message, /already running/)
  assert.equal(exec.calls.length, 0)
})

test('stop creates <out>/stop and nothing else; asking twice is fine; no file of the plugin signals a pid', () => {
  const out = tmp()
  R.requestStop(out)
  R.requestStop(out)
  assert.equal(fs.readFileSync(path.join(out, 'stop'), 'utf8'), '')
  const root = path.join(__dirname, '..')
  const files = ['host.js', ...fs.readdirSync(path.join(root, 'lib')).map((f) => path.join('lib', f))]
  for (const f of files) {
    const src = fs.readFileSync(path.join(root, f), 'utf8')
    assert.doesNotMatch(src, /process\.kill\s*\(/, `${f} signals a pid`)
    assert.doesNotMatch(src, /['"]kill['"]/, `${f} runs kill`)
  }
})

test('transcribe runs once across windows: a second call while one runs is refused, the lock goes after', async () => {
  const home = tmp()
  const dir = path.join(tmp(), '2026-12-04_110000')
  writeState(dir, { state: 'stopped', heartbeatMs: Date.now() - 60000 })
  fs.writeFileSync(path.join(dir, 'me.wav'), 'RIFF')
  let release
  const hold = new Promise((r) => (release = r))
  const progress = []
  const procs = fakeProcesses((argv) => ({
    out: ['progress: finding speech', 'progress: transcribing', dir + '/transcript.md'],
    effect: () => fs.writeFileSync(path.join(dir, 'transcript.md'), '# Transcript\n'),
    hold,
  }))
  const a = R.transcribe({ home, binary: '/bin/rec', dir, processes: procs, onProgress: (s) => progress.push(s) })
  await new Promise((r) => setImmediate(r))
  assert.equal(R.transcribing(home, dir), true)
  // Another window (another host process: the same files, its own processes).
  const other = fakeProcesses(() => ({}))
  const b = await R.transcribe({ home, binary: '/bin/rec', dir, processes: other })
  assert.equal(b.ok, false)
  assert.equal(b.busy, true)
  assert.equal(other.calls.length, 0)
  release()
  const ra = await a
  assert.equal(ra.ok, true)
  assert.deepEqual(procs.calls, [['/bin/rec', 'transcribe', '--home', home, dir]])
  assert.deepEqual(progress, ['finding speech', 'transcribing'])
  assert.equal(R.transcribing(home, dir), false)
})

test('transcribe: a stale lock (its window died) is taken over; a live recording or no audio is refused', async () => {
  const home = tmp()
  const dir = path.join(tmp(), '2026-12-04_120000')
  writeState(dir, { state: 'recording' })
  assert.match((await R.transcribe({ home, binary: '/b', dir, processes: fakeProcesses(() => ({})) })).message, /still being recorded/)
  writeState(dir, { state: 'stopped' })
  assert.match((await R.transcribe({ home, binary: '/b', dir, processes: fakeProcesses(() => ({})) })).message, /no audio/)
  fs.writeFileSync(path.join(dir, 'them.wav'), 'RIFF')
  const lock = R.transcribeLockPath(home, dir)
  fs.mkdirSync(path.dirname(lock), { recursive: true })
  fs.writeFileSync(lock, JSON.stringify({ id: 'dead', pid: 1 }))
  const old = new Date(Date.now() - 120000)
  fs.utimesSync(lock, old, old)
  const procs = fakeProcesses(() => ({ effect: () => fs.writeFileSync(path.join(dir, 'transcript.md'), 'x') }))
  assert.equal((await R.transcribe({ home, binary: '/b', dir, processes: procs })).ok, true)
  const failing = fakeProcesses(() => ({ code: 2, err: 'error: model missing' }))
  fs.rmSync(path.join(dir, 'transcript.md'))
  const r = await R.transcribe({ home, binary: '/b', dir, processes: failing })
  assert.equal(r.ok, false)
  assert.match(r.message, /Transcribe failed: exit 2: error: model missing/)
})
