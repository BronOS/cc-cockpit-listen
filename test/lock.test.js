'use strict'
// Per-meeting and per-folder locks (lib/lock.js): two projects sharing a meetings folder have two hosts, and two
// windows of one project two hosts too; the locks keep their writes of names.json, voices.json and the pass apart.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const K = require('../lib/lock')

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'listen-lock-'))
}

test('lock: a second holder of a meeting\'s edit lock is refused as busy, and the lock is free again after', { timeout: 5000 }, () => {
  const home = tmp()
  const dir = path.join(home, 'm')
  let inner = null
  const r = K.withEdit(home, dir, () => {
    inner = K.withEdit(home, dir, () => 'never')
    return 'outer'
  })
  assert.equal(r, 'outer')
  assert.deepEqual(inner, { ok: false, busy: true, reason: 'busy', message: K.BUSY_TEXT })
  assert.equal(K.withEdit(home, dir, () => 'again'), 'again')
  // Another meeting's lock is another lock.
  K.withEdit(home, dir, () => assert.equal(K.withEdit(home, path.join(home, 'other'), () => 'free'), 'free'))
})

test('lock: the lock is released when fn throws', { timeout: 5000 }, () => {
  const home = tmp()
  assert.throws(() => K.withEdit(home, '/x', () => { throw new Error('boom') }), /boom/)
  assert.equal(K.withEdit(home, '/x', () => 1), 1)
  assert.deepEqual(fs.readdirSync(path.join(home, 'locks')), [])
})

test('lock: a stale lock is taken over (another process died holding it)', { timeout: 5000 }, () => {
  const home = tmp()
  const p = K.lockPath(home, 'edit', '/m')
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, JSON.stringify({ id: 'dead', pid: 999999, at: 0 }))
  const old = new Date(Date.now() - K.EDIT_STALE_MS - 5000)
  fs.utimesSync(p, old, old)
  assert.equal(K.withEdit(home, '/m', () => 'mine'), 'mine')
  // A fresh lock of another process is not.
  fs.writeFileSync(p, JSON.stringify({ id: 'alive', pid: 999999, at: Date.now() }))
  assert.equal(K.withEdit(home, '/m', () => 'never').busy, true)
})

test('lock: voices.json is locked per folder, so a lost update between two writers is closed', { timeout: 5000 }, () => {
  const home = tmp()
  const folder = path.join(home, 'meetings')
  const f = path.join(folder, 'voices.json')
  fs.mkdirSync(folder)
  fs.writeFileSync(f, '[]')
  // Two writers each read, add, write. Under the lock the second is refused while the first holds it, and when it
  // tries again it reads the first one's write.
  const add = (who) => K.withVoices(home, folder, () => {
    const v = JSON.parse(fs.readFileSync(f, 'utf8'))
    const nested = add2 ? add2() : null
    v.push(who)
    fs.writeFileSync(f, JSON.stringify(v))
    return { ok: true, nested }
  })
  let add2 = () => K.withVoices(home, folder, () => 'never')
  const a = add('Sam')
  assert.equal(a.nested.busy, true)
  add2 = null
  add('Lena')
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), ['Sam', 'Lena'])
})

test('lock: the edit lock and the voices lock nest (edit, then voices)', { timeout: 5000 }, () => {
  const home = tmp()
  const r = K.withEdit(home, '/m', () => K.withVoices(home, '/folder', () => 'both'))
  assert.equal(r, 'both')
})

test('lock: no home means no lock (callers from before the locks)', { timeout: 5000 }, () => {
  assert.equal(K.withEdit(undefined, '/m', () => 'plain'), 'plain')
  assert.equal(K.withVoices(null, '/f', () => 'plain'), 'plain')
})

test('lock: one pass per meeting: a second take is refused, touch keeps it, release frees it, stale after 60 s', { timeout: 5000 }, () => {
  const home = tmp()
  const id = K.takePass(home, '/m')
  assert.deepEqual(Object.keys(id), ['id', 'path'])
  assert.ok(id)
  assert.equal(K.takePass(home, '/m'), null)
  assert.equal(K.passRunning(home, '/m'), true)
  assert.equal(K.touchPass(id), true)
  assert.equal(K.touchPass({ ...id, id: 'not-mine' }), false)
  K.releasePass({ ...id, id: 'not-mine' })
  assert.equal(K.passRunning(home, '/m'), true)
  K.releasePass(id)
  assert.equal(K.passRunning(home, '/m'), false)
  assert.equal(K.PASS_STALE_MS, 60000)
  // Stale: another process's pass lock not touched for over 60 s is free.
  const p = K.lockPath(home, 'pass', '/m')
  fs.writeFileSync(p, JSON.stringify({ id: 'dead', pid: 999999, at: 0 }))
  const old = new Date(Date.now() - 61000)
  fs.utimesSync(p, old, old)
  assert.equal(K.passRunning(home, '/m'), false)
  assert.ok(K.takePass(home, '/m'))
})

test('lock: two hosts that both find a lock stale cannot both take it, whatever lands in between', { timeout: 5000 }, () => {
  const F = require('../lib/files')
  const home = tmp()
  const p = K.lockPath(home, 'edit', '/m')
  const dead = F.takeLock(p, 1000, 'dead')
  assert.ok(dead)
  const later = Date.now() + 5000 // the first lock is stale by then
  let b = null
  let c = null
  // A reads the lock as stale; meanwhile B takes it over, and C tries while A acts.
  const a = F.takeLock(p, 1000, 'a', later, {
    afterRead: () => {
      b = F.takeLock(p, 1000, 'b', later)
    },
    afterMove: () => {
      c = F.takeLock(p, 1000, 'c', later)
    },
  })
  const holders = [a, b, c].filter(Boolean)
  assert.equal(holders.length, 1, 'one holder')
  assert.equal(F.lockHolder(p, 1000).id, holders[0])
  // Nobody else gets it while it is fresh; release frees it and leaves nothing behind.
  assert.equal(F.takeLock(p, 1000, 'd'), null)
  F.releaseLock(p, holders[0])
  assert.equal(F.lockHolder(p, 1000), null)
  assert.deepEqual(fs.readdirSync(path.dirname(p)), [])
  const e = F.takeLock(p, 1000, 'e')
  assert.ok(e)
  assert.ok(F.touchLock(p, e))
  F.releaseLock(p, e)
})

test('lock: a superseded holder can neither touch nor release the new holder\'s lock', { timeout: 5000 }, () => {
  const F = require('../lib/files')
  const home = tmp()
  const p = K.lockPath(home, 'pass', '/m')
  const old = F.takeLock(p, 1000, 'old')
  const now = F.takeLock(p, 1000, 'new', Date.now() + 5000)
  assert.ok(now)
  assert.equal(F.touchLock(p, old), false)
  F.releaseLock(p, old)
  assert.equal(F.lockHolder(p, 1000).id, now)
  F.releaseLock(p, now)
})

test('lock: one meeting is one lock through a symlink or another case of its path', { timeout: 5000 }, () => {
  const home = tmp()
  const real = path.join(home, 'Meetings', '2026-12-04_093015')
  fs.mkdirSync(real, { recursive: true })
  const link = path.join(home, 'link')
  fs.symlinkSync(path.join(home, 'Meetings'), link)
  const viaLink = path.join(link, '2026-12-04_093015')
  assert.equal(K.lockPath(home, 'edit', viaLink), K.lockPath(home, 'edit', real))
  const inner = K.withEdit(home, real, () => K.withEdit(home, viaLink, () => 'never'))
  assert.equal(inner.busy, true)
  // A case-insensitive volume (the Mac's default) names one folder in any case.
  const upper = path.join(home, 'MEETINGS', '2026-12-04_093015')
  if (fs.existsSync(upper)) assert.equal(K.lockPath(home, 'edit', upper), K.lockPath(home, 'edit', real))
  // A folder that does not exist yet still has a lock path.
  assert.match(K.lockPath(home, 'voices', path.join(home, 'none')), /voices-[0-9a-f]{16}\.lock$/)
})

test('lock: a generation number used again (taken, released, taken anew meanwhile) never gives two holders', { timeout: 5000 }, () => {
  const F = require('../lib/files')
  const home = tmp()
  const p = K.lockPath(home, 'edit', '/m')
  F.takeLock(p, 1000, 'dead')
  const old = new Date(Date.now() - 5000)
  fs.utimesSync(path.join(p, '0'), old, old)
  let c = null
  // A reads generation 0 as stale. Meanwhile B takes the lock over (1) and releases it, and C takes it anew (0).
  const a = F.takeLock(p, 1000, 'a', Date.now(), {
    afterRead: () => {
      const b = F.takeLock(p, 1000, 'b')
      assert.ok(b)
      F.releaseLock(p, b)
      c = F.takeLock(p, 1000, 'c')
    },
  })
  assert.ok(c)
  assert.equal(a, null, 'A gives up: C holds a live generation')
  assert.equal(F.lockHolder(p, 1000).id, c)
  F.releaseLock(p, c)
  assert.equal(F.lockHolder(p, 1000), null)
})

test('lock: moving an old single-file lock aside never moves a live lock folder', { timeout: 5000 }, () => {
  const F = require('../lib/files')
  const home = tmp()
  const p = K.lockPath(home, 'edit', '/m')
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, JSON.stringify({ id: 'old', pid: 999999, at: 0 }))
  const old = new Date(Date.now() - 60000)
  fs.utimesSync(p, old, old)
  let c = null
  // Between reading the old file as stale and moving it, another host migrates it and takes the new lock.
  let a
  assert.doesNotThrow(() => {
    a = F.takeLock(p, 1000, 'a', Date.now(), {
      beforeOldMove: () => {
        fs.rmSync(p)
        c = F.takeLock(p, 1000, 'c')
      },
    })
  })
  assert.ok(c)
  assert.equal(a, null)
  assert.equal(F.lockHolder(p, 1000).id, c, 'the live folder is where it was')
  assert.deepEqual(fs.readdirSync(path.dirname(p)).filter((n) => n !== path.basename(p)), [], 'nothing left aside')
})

test('lock: the pass lock keeps its path for the whole pass, even when the meeting\'s path reads differently later', { timeout: 5000 }, () => {
  const home = tmp()
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'listen-lock-move-'))
  const dir = path.join(base, '2026-12-04_093015')
  fs.mkdirSync(dir)
  const lock = K.takePass(home, dir)
  assert.ok(lock)
  // The meetings folder moves (renamed in Finder): the old path no longer resolves to the same real path.
  fs.renameSync(base, base + '-moved')
  assert.equal(K.touchPass(lock), true)
  K.releasePass(lock)
  assert.deepEqual(fs.readdirSync(path.join(home, 'locks')), [])
})

test('lock: a taker that died between its write and its check leaves its number on top: the holder keeps its lock', { timeout: 5000 }, () => {
  const home = tmp()
  const dir = path.join(home, 'm')
  const lock = K.takePass(home, dir)
  assert.ok(lock)
  const mine = fs.readdirSync(lock.path)
  assert.deepEqual(mine, ['0'])
  // Another host's number above ours, its body written, then the host gone before it listed the folder again.
  const dead = path.join(lock.path, '1')
  fs.writeFileSync(dead, JSON.stringify({ id: 'feedfacefeedface', pid: 2 ** 22 + 7, at: Date.now(), what: 'pass' }))
  // While that number is fresh it is a holder: ours is not, and touch says so.
  assert.equal(K.touchPass(lock), false)
  // Once it is stale, ours is the highest live number: the pass still runs, and its heartbeat goes on.
  const old = new Date(Date.now() - K.PASS_STALE_MS - 1000)
  fs.utimesSync(dead, old, old)
  assert.equal(K.passRunning(home, dir), true)
  assert.equal(K.touchPass(lock), true)
  // A third host is refused while the heartbeat runs.
  assert.equal(K.takePass(home, dir), null)
  // Ours stale too (the Mac slept through the heartbeat): nobody live above, so the next touch takes it up again.
  fs.utimesSync(path.join(lock.path, '0'), old, old)
  assert.equal(K.passRunning(home, dir), false)
  assert.equal(K.touchPass(lock), true)
  assert.equal(K.passRunning(home, dir), true)
  K.releasePass(lock)
})
