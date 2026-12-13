'use strict'
// Locks for the writes the meeting window adds (design-window.md §7). Two hosts can write one meeting: two windows of
// a project each have their own plugin host, and two projects may share a meetings folder. So:
//  - edit-<hash>: one meeting's names.json, transcript.json / .md and analysis.json, around each naming, fix and
//    analysis write. Held only for one synchronous write (fn is sync), so a holder never waits: a second caller is
//    refused as busy and the person clicks again.
//  - voices-<hash>: a folder's voices.json (read, change, write). Taken inside the edit lock when an op writes both,
//    always in that order (edit, then voices), so two ops never wait on each other crosswise.
//  - pass-<hash>: one Claude pass per meeting, held for the whole run and touched while it runs.
// Files in <home>/locks made with O_EXCL (lib/files.js), alive by their mtime, never by a pid probe.

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { takeLock, touchLock, releaseLock, lockHolder } = require('./files')

const EDIT_STALE_MS = 10 * 1000 // an edit is one synchronous write: a lock this old was left by a killed process
const PASS_STALE_MS = 60 * 1000 // the pass touches its lock every few seconds while it runs
const BUSY_TEXT = 'Another window is changing this meeting right now: try again.'

/**
 * A key as one name for one folder: its real path, so a symlink, a case variant on a case-insensitive volume or a
 * `..` reach the same lock (a different spelling would be a second lock, and two hosts would write at once). A
 * folder not there yet: its parent's real path and its own name.
 */
function canonical(key) {
  const k = path.resolve(String(key))
  try {
    return fs.realpathSync.native(k)
  } catch {}
  try {
    return path.join(fs.realpathSync.native(path.dirname(k)), path.basename(k))
  } catch {
    return k
  }
}

function lockPath(home, kind, key) {
  const h = crypto.createHash('sha256').update(canonical(key)).digest('hex').slice(0, 16)
  return path.join(home, 'locks', `${kind}-${h}.lock`)
}

function withLock(home, kind, key, fn) {
  // No home: a caller from before the locks (0.4's host and its tests) runs unlocked, as it always did.
  if (!home) return fn()
  const p = lockPath(home, kind, key)
  const id = takeLock(p, EDIT_STALE_MS, kind)
  if (!id) return { ok: false, busy: true, reason: 'busy', message: BUSY_TEXT }
  try {
    return fn()
  } finally {
    releaseLock(p, id)
  }
}

/** Runs fn (synchronous) holding the meeting's edit lock; { ok: false, busy: true, message } when it is held. */
const withEdit = (home, dir, fn) => withLock(home, 'edit', dir, fn)

/** Runs fn (synchronous) holding the folder's voices.json lock; { ok: false, busy: true, message } when it is held. */
const withVoices = (home, folder, fn) => withLock(home, 'voices', folder, fn)

/**
 * Takes the meeting's pass lock: a handle { id, path } for touchPass and releasePass, or null while a pass runs (in
 * any window). The path is the handle's for the whole pass, never computed again.
 */
function takePass(home, dir) {
  const p = lockPath(home, 'pass', dir)
  const id = takeLock(p, PASS_STALE_MS, 'pass')
  return id ? { id, path: p } : null
}
const touchPass = (lock) => !!lock && touchLock(lock.path, lock.id)
const releasePass = (lock) => {
  if (lock) releaseLock(lock.path, lock.id)
}
/** Whether some window runs a pass on the meeting now (the panel's "Preparing…" in every window). */
const passRunning = (home, dir, now = Date.now()) => !!lockHolder(lockPath(home, 'pass', dir), PASS_STALE_MS, now)

module.exports = { withEdit, withVoices, takePass, touchPass, releasePass, passRunning, lockPath, EDIT_STALE_MS, PASS_STALE_MS, BUSY_TEXT }
