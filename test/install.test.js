'use strict'
// The install with a fake fetch and a fake ctx.processes (ditto, version and prepare scripted): the good path and
// the marker written last, a wrong size, a wrong hash, an interrupted install that resumes without downloading
// again, the placeholder pin, the platform check, the app-wide lock, installed() and Remove.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const I = require('../lib/install')
const pins = require('../lib/pins')
const { tmp, cleanup, testPin, fakeFetch, fakeProcesses } = require('./helpers/fake')

test.afterEach(cleanup)

const MAC = { platform: 'darwin', arch: 'arm64', release: '24.1.0' }
const ZIP = Buffer.from('PK fake zip bytes, long enough to come in several chunks of seven bytes')

/** The recorder's steps, scripted: ditto makes the app in the stage folder, version answers, prepare prints. */
function recorderScript(home, pin, o = {}) {
  const seen = { markerDuringPrepare: null }
  const procs = fakeProcesses((argv) => {
    if (argv[0] === '/usr/bin/ditto') {
      return {
        effect: () => {
          if (o.dittoEmpty) return
          const bin = path.join(argv[4], pin.app, pin.binary)
          fs.mkdirSync(path.dirname(bin), { recursive: true })
          fs.writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 })
        },
      }
    }
    if (argv[1] === 'version') return o.versionSignal ? { signal: 'SIGKILL', code: null } : { out: [o.version || pin.version] }
    if (argv[1] === 'prepare') {
      return {
        effect: () => (seen.markerDuringPrepare = fs.existsSync(I.layout(home, pin).marker)),
        out: ['progress: Parakeet Ultra', 'progress: Silero VAD', 'ready'],
        code: o.prepareFails ? 3 : 0,
        err: o.prepareFails ? 'error: no network' : undefined,
      }
    }
    return { code: 127 }
  })
  return { procs, seen }
}

test('a good zip: downloaded, unpacked, checked, models prepared; the marker comes last and the zip goes', async () => {
  const home = tmp()
  const pin = testPin(ZIP)
  const { procs, seen } = recorderScript(home, pin)
  const steps = []
  const fetchFn = fakeFetch(ZIP)
  const marker = await I.install({ home, pin, processes: procs, fetchFn, onStep: (s) => steps.push(s), ...MAC })
  const L = I.layout(home, pin)
  assert.deepEqual(marker.recorder, pin.version)
  assert.deepEqual(JSON.parse(fs.readFileSync(L.marker, 'utf8')).recorder, pin.version)
  assert.equal(seen.markerDuringPrepare, false, 'the marker is not there while prepare runs')
  assert.ok(fs.existsSync(L.binary))
  assert.ok(!fs.existsSync(L.zip) && !fs.existsSync(L.zip + '.part'))
  assert.deepEqual(I.installed(L, pin), { recorder: pin.version, at: marker.at })
  assert.deepEqual(fetchFn.calls, [pin.url])
  assert.deepEqual(
    procs.calls.map((a) => (a[0] === '/usr/bin/ditto' ? ['ditto', a[1], a[2], a[3]] : a.slice(1))),
    [['ditto', '-x', '-k', L.zip], ['version'], ['prepare', '--home', home]]
  )
  assert.deepEqual([...new Set(steps.map((s) => s.step))], ['download', 'unpack', 'check', 'models'])
  assert.ok(steps.some((s) => s.step === 'models' && s.detail === 'Silero VAD'))
  assert.equal(steps.filter((s) => s.step === 'download').pop().done, ZIP.length)
})

test('a wrong size stops at the download step, leaves no part file and no marker', async () => {
  const home = tmp()
  const pin = testPin(ZIP, { size: ZIP.length + 5 })
  const { procs } = recorderScript(home, pin)
  await assert.rejects(I.install({ home, pin, processes: procs, fetchFn: fakeFetch(ZIP), ...MAC }), /^Error: Download failed: size mismatch/)
  const L = I.layout(home, pin)
  assert.ok(!fs.existsSync(L.zip) && !fs.existsSync(L.zip + '.part') && !fs.existsSync(L.marker))
  assert.equal(procs.calls.length, 0, 'nothing is unpacked')

  const longer = testPin(ZIP, { size: ZIP.length - 5 })
  await assert.rejects(I.install({ home, pin: longer, processes: procs, fetchFn: fakeFetch(ZIP), ...MAC }), /larger than pinned/)
  assert.ok(!fs.existsSync(L.zip + '.part'))
})

test('a wrong hash stops at the download step and deletes the part', async () => {
  const home = tmp()
  const pin = testPin(ZIP, { sha256: 'a'.repeat(64) })
  const { procs } = recorderScript(home, pin)
  await assert.rejects(I.install({ home, pin, processes: procs, fetchFn: fakeFetch(ZIP), ...MAC }), /Download failed: checksum mismatch/)
  const L = I.layout(home, pin)
  assert.ok(!fs.existsSync(L.zip) && !fs.existsSync(L.zip + '.part') && !fs.existsSync(L.marker))
})

test('a cut connection and an HTTP error fail the download step with nothing left behind', async () => {
  const home = tmp()
  const pin = testPin(ZIP)
  const { procs } = recorderScript(home, pin)
  await assert.rejects(I.install({ home, pin, processes: procs, fetchFn: fakeFetch(ZIP, { cut: 14 }), ...MAC }), /Download failed: connection reset/)
  await assert.rejects(I.install({ home, pin, processes: procs, fetchFn: fakeFetch(ZIP, { status: 404 }), ...MAC }), /Download failed: HTTP 404/)
  assert.ok(!fs.existsSync(I.layout(home, pin).zip + '.part'))
})

test('an install interrupted at the models is "not installed"; Install again resumes without downloading again', async () => {
  const home = tmp()
  const pin = testPin(ZIP)
  const L = I.layout(home, pin)
  const first = recorderScript(home, pin, { prepareFails: true })
  await assert.rejects(I.install({ home, pin, processes: first.procs, fetchFn: fakeFetch(ZIP), ...MAC }), /^Error: Models failed: exit 3: error: no network/)
  assert.equal(I.installed(L, pin), null)
  assert.ok(fs.existsSync(L.zip), 'the checked zip is kept for the resume')

  const fetchFn = fakeFetch(ZIP)
  const second = recorderScript(home, pin)
  await I.install({ home, pin, processes: second.procs, fetchFn, ...MAC })
  assert.equal(fetchFn.calls.length, 0, 'the zip with the pinned hash is not downloaded again')
  assert.ok(I.installed(L, pin))
})

test('a zip that is there but wrong is downloaded again; a reinstall removes the old marker first', async () => {
  const home = tmp()
  const pin = testPin(ZIP)
  const L = I.layout(home, pin)
  fs.mkdirSync(L.runtime, { recursive: true })
  fs.writeFileSync(L.zip, 'not the pinned bytes')
  fs.writeFileSync(L.marker, JSON.stringify({ recorder: pin.version }))
  const fetchFn = fakeFetch(ZIP)
  const r = recorderScript(home, pin, { prepareFails: true })
  await assert.rejects(I.install({ home, pin, processes: r.procs, fetchFn, ...MAC }))
  assert.equal(fetchFn.calls.length, 1)
  assert.ok(!fs.existsSync(L.marker), 'an interrupted reinstall is not installed')
})

test('each later step says where it stopped: unpack, check (a Mac that refuses the recorder), a wrong version', async () => {
  const pin = testPin(ZIP)
  let home = tmp()
  await assert.rejects(I.install({ home, pin, processes: recorderScript(home, pin, { dittoEmpty: true }).procs, fetchFn: fakeFetch(ZIP), ...MAC }), /^Error: Unpack failed: the zip has no Listen Recorder\.app/)
  home = tmp()
  await assert.rejects(I.install({ home, pin, processes: recorderScript(home, pin, { versionSignal: true }).procs, fetchFn: fakeFetch(ZIP), ...MAC }), /^Error: Check failed: the recorder did not run \(killed by SIGKILL \(macOS may have refused/)
  home = tmp()
  await assert.rejects(I.install({ home, pin, processes: recorderScript(home, pin, { version: '9.9.9' }).procs, fetchFn: fakeFetch(ZIP), ...MAC }), /Check failed: the recorder says "9\.9\.9", expected version/)
  assert.equal(I.installed(I.layout(home, pin), pin), null)
})

test('the placeholder pin and another platform are refused before any download', async () => {
  const home = tmp()
  const fetchFn = fakeFetch(ZIP)
  await assert.rejects(I.install({ home, pin: { ...pins.RECORDER, size: 0, sha256: 'PLACEHOLDER' }, processes: fakeProcesses(() => ({})), fetchFn, ...MAC }), /no recorder pinned yet/)
  await assert.rejects(I.install({ home, pin: testPin(ZIP), processes: fakeProcesses(() => ({})), fetchFn, ...MAC, platform: 'linux' }), /macOS only/)
  await assert.rejects(I.install({ home, pin: testPin(ZIP), processes: fakeProcesses(() => ({})), fetchFn, ...MAC, arch: 'x64' }), /Apple silicon/)
  await assert.rejects(I.install({ home, pin: testPin(ZIP), processes: fakeProcesses(() => ({})), fetchFn, ...MAC, release: '23.3.0' }), /14\.4/)
  assert.equal(fetchFn.calls.length, 0)
  assert.equal(I.unsupported({ ...MAC, release: '23.4.0' }), null)
})

test('one install at a time for the app: a fresh lock refuses, a stale one is taken over, the lock is released', async () => {
  const home = tmp()
  const pin = testPin(ZIP)
  const L = I.layout(home, pin)
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(L.lock, JSON.stringify({ id: 'other', pid: 1, at: Date.now() }))
  await assert.rejects(I.installLocked({ home, pin, processes: recorderScript(home, pin).procs, fetchFn: fakeFetch(ZIP), ...MAC }), /already running in another window/)
  const old = new Date(Date.now() - I.LOCK_STALE_MS - 5000)
  fs.utimesSync(L.lock, old, old)
  await I.installLocked({ home, pin, processes: recorderScript(home, pin).procs, fetchFn: fakeFetch(ZIP), ...MAC })
  assert.ok(I.installed(L, pin))
  assert.ok(!fs.existsSync(L.lock), 'released')
})

test('installed() needs the pinned version and the binary; Remove deletes runtime/ and models/ only', async () => {
  const home = tmp()
  const pin = testPin(ZIP)
  const L = I.layout(home, pin)
  fs.mkdirSync(path.dirname(L.binary), { recursive: true })
  fs.writeFileSync(L.marker, JSON.stringify({ recorder: '0.0.9' }))
  fs.writeFileSync(L.binary, 'x')
  assert.equal(I.installed(L, pin), null, 'another version')
  fs.writeFileSync(L.marker, JSON.stringify({ recorder: pin.version }))
  assert.ok(I.installed(L, pin))
  fs.rmSync(L.binary)
  assert.equal(I.installed(L, pin), null, 'no binary')
  fs.mkdirSync(L.models, { recursive: true })
  fs.writeFileSync(path.join(L.models, 'm.bin'), 'x')
  fs.writeFileSync(path.join(home, 'storage.json'), '{}')
  await I.removeAll(L)
  assert.ok(!fs.existsSync(L.runtime) && !fs.existsSync(L.models))
  assert.ok(fs.existsSync(path.join(home, 'storage.json')))
})

test('a lock left by an earlier load of the plugin in this host process is free (a reload mid-install)', () => {
  const fs = require('node:fs')
  const os = require('node:os')
  const path = require('node:path')
  const F = require('../lib/files')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'listen-orphan-'))
  const p = path.join(dir, 'install.lock')
  // What an earlier load wrote: this pid, an id this load never took, fresh.
  fs.writeFileSync(p, JSON.stringify({ id: 'feedfacefeedface', pid: process.pid, at: Date.now(), what: 'install' }))
  assert.equal(F.lockHolder(p, 60000), null)
  const id = F.takeLock(p, 60000, 'install')
  assert.ok(id)
  // Our own lock is held; another process's fresh lock is held too.
  assert.ok(F.lockHolder(p, 60000))
  F.releaseLock(p, id)
  fs.writeFileSync(p, JSON.stringify({ id: 'abcdabcdabcdabcd', pid: process.pid + 1, at: Date.now(), what: 'install' }))
  assert.ok(F.lockHolder(p, 60000))
  assert.equal(F.takeLock(p, 60000, 'install'), null)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('runLines settles at once on abort, even when the child never reports its exit (the plugin stopped)', async () => {
  const { runLines } = require('../lib/proc')
  let killed = 0
  const child = { pid: 1, write() {}, end() {}, onData() {}, onStderr() {}, onExit() {}, kill: () => killed++ }
  const ac = new AbortController()
  const p = runLines({ spawn: () => child }, ['/bin/x'], { signal: ac.signal })
  ac.abort()
  const r = await p
  assert.equal(r.signal, 'aborted')
  assert.equal(killed, 1)
})
