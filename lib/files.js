'use strict'
// Small file helpers shared by the host's parts. Everything the recorder writes (state.json, recording.json,
// live.jsonl, record.log, transcript.md) is untrusted input here: read with a size cap, from a regular file only,
// parsed defensively, never turned into HTML.
//
// The locks (install, transcribe, a meeting's edits and pass, a folder's voices) are files made with O_EXCL and kept
// fresh by touching their mtime: a lock whose mtime is older than its stale age is free to take over. Liveness is read from the mtime, not from a pid probe,
// so nothing in this plugin ever sends a signal to a pid (design.md: a stale pid could be another process).

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

/** The text of a regular file, at most `max` bytes (null when missing, not a file, or bigger than max). */
function readCapped(p, max) {
  let fd
  try {
    fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0)) // NONBLOCK: a planted FIFO would block the open (and the host) forever
    const st = fs.fstatSync(fd)
    if (!st.isFile() || st.size > max) return null
    const buf = Buffer.alloc(st.size)
    let off = 0
    while (off < buf.length) {
      const n = fs.readSync(fd, buf, off, buf.length - off, off)
      if (!n) break
      off += n
    }
    return buf.subarray(0, off).toString('utf8')
  } catch {
    return null
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

/** A JSON object from a capped file, or null (missing, too big, not JSON, not a plain object). */
function readJson(p, max = 64 * 1024) {
  const t = readCapped(p, max)
  if (t === null) return null
  try {
    const v = JSON.parse(t)
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null
  } catch {
    return null
  }
}

/** The last `maxBytes` of a regular file as text (a cut first line dropped), or null. */
function tailText(p, maxBytes = 64 * 1024) {
  let fd
  try {
    fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0)) // NONBLOCK: a planted FIFO would block the open (and the host) forever
    const st = fs.fstatSync(fd)
    if (!st.isFile()) return null
    const start = Math.max(0, st.size - maxBytes)
    const buf = Buffer.alloc(st.size - start)
    const n = fs.readSync(fd, buf, 0, buf.length, start)
    let text = buf.subarray(0, n).toString('utf8')
    if (start > 0) text = text.slice(text.indexOf('\n') + 1)
    return text
  } catch {
    return null
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

/**
 * Text safe to print to a terminal or show as plain text: control characters (escape sequences above all: a log
 * line could otherwise move the cursor or retitle the person's terminal), bidi overrides and invisible format
 * characters dropped; tabs and line breaks kept.
 */
function plain(s) {
  return String(s).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/g, '')
}

/** One line of plain text, at most n characters (cut with an ellipsis). */
function oneLine(s, n) {
  const t = plain(s).replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n - 1) + '…' : t
}

/** The last n lines of a file's tail, each made plain and cut at 300 characters. */
function lastLines(p, n) {
  const t = tailText(p, 64 * 1024)
  if (t === null) return []
  return t
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .slice(-n)
    .map((l) => oneLine(l, 300))
}

/** Writes a file by a temporary name beside it and a rename, so a reader never sees half of it. */
function writeAtomic(p, text) {
  const tmp = `${p}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  try {
    fs.writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 })
    fs.renameSync(tmp, p)
  } catch (e) {
    fs.rmSync(tmp, { force: true })
    throw e
  }
}

/** A path's mtime in ms, or null. */
function mtimeMs(p) {
  try {
    return fs.statSync(p).mtimeMs
  } catch {
    return null
  }
}

// ---------- locks ----------
//
// A lock is a folder (`p`) of numbered generation files: the holder is the highest number, alive while its mtime is
// within the stale age. Taking a free or stale lock creates the next number with O_EXCL, so of two hosts that both
// found the lock stale exactly one creates that number and the other is refused. Nothing is ever moved or deleted by
// name to take a lock over, so there is no gap in which a third host can slip in (a takeover by rename-aside and
// put-back had one: the put-back fails once a third host created the lock meanwhile, and two hosts held it). The
// winner deletes the numbers below its own (superseded); a release deletes its own number and the folder once empty.
//
// A plain file at `p` is a lock of an earlier load of the plugin (one file, no generations): fresh, it is held;
// stale, it is moved aside the old way before the folder is made. That path keeps the old gap, but only once, on the
// update, and only against a host already gone.

// The lock ids this load of the plugin took (id -> { f: its generation file, staleMs: the age it was taken with }). A plugin reload (a dev edit, an update) reads
// this file again, so a lock that names this host process but an id not in here is an orphan of an earlier load: its
// install or transcription was killed with the plugin, and only its touch timer might still be running (Oleg
// 2026-12-04: a reload mid-install left "An install is already running in another window" for good).
const held = new Map()

const isDir = (p) => {
  try {
    return fs.lstatSync(p).isDirectory()
  } catch {
    return false
  }
}

/** The generation numbers in a lock folder, highest first. */
function gensOf(p) {
  let names
  try {
    names = fs.readdirSync(p)
  } catch {
    return []
  }
  return names
    .filter((n) => n.length <= 15 && String(Number(n)) === n && Number.isSafeInteger(Number(n)) && Number(n) >= 0)
    .map(Number)
    .sort((a, b) => b - a)
}

/** One lock file's body when it is fresh (mtime within staleMs) and not an orphan of an earlier load, else null. */
function fileHolder(f, staleMs, now) {
  const m = mtimeMs(f)
  if (m === null || now - m > staleMs) return null
  const body = readJson(f, 4096)
  if (body && body.pid === process.pid && typeof body.id === 'string' && !held.has(body.id)) return null
  return body && typeof body.id === 'string' ? body : { id: '?' }
}

/**
 * The lock's body { id, pid, at, what } when it is held and fresh, else null: the highest live generation, not only
 * the top one (a taker that died between its write and its second listing leaves a number above the holder's, which
 * goes stale while the holder's heartbeat goes on).
 */
function lockHolder(p, staleMs, now = Date.now()) {
  if (!isDir(p)) return fileHolder(p, staleMs, now)
  for (const n of gensOf(p)) {
    const h = fileHolder(path.join(p, String(n)), staleMs, now)
    if (h) return h
  }
  return null
}

/**
 * Moves a stale lock file of an earlier load out of the way: true when `p` is free for the folder. Only a regular file
 * is moved; a lock folder that took the name between the read and the move (another host migrated it) is put back,
 * and a folder is never deleted.
 */
function clearOldFile(p, staleMs, now, hooks = {}) {
  let st
  try {
    st = fs.lstatSync(p)
  } catch {
    return true // gone meanwhile
  }
  if (!st.isFile() || fileHolder(p, staleMs, now)) return false
  const seen = readCapped(p, 4096)
  if (hooks.beforeOldMove) hooks.beforeOldMove() // tests: another host acting between our read and our move
  const aside = `${p}.${process.pid}.${crypto.randomBytes(6).toString('hex')}`
  try {
    fs.renameSync(p, aside)
  } catch {
    return true // gone meanwhile
  }
  let moved
  try {
    moved = fs.lstatSync(aside)
  } catch {
    return false
  }
  if (!moved.isFile()) {
    try {
      fs.renameSync(aside, p)
    } catch {}
    return false
  }
  if (readCapped(aside, 4096) !== seen) {
    try {
      fs.linkSync(aside, p)
    } catch {}
    fs.rmSync(aside, { force: true })
    return false
  }
  fs.rmSync(aside, { force: true })
  return true
}

/**
 * Takes the lock at `p` for a new id; returns the id, or null when a fresh lock is held (or another host took this
 * one over in the same moment). `now` is when staleness is judged (tests); `hooks.afterRead` runs after the lock was
 * read and before it is acted on (tests: another window acting in between).
 */
function takeLock(p, staleMs, what = '', now = Date.now(), hooks = {}) {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  const id = crypto.randomBytes(8).toString('hex')
  const body = JSON.stringify({ id, pid: process.pid, at: now, what })
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.mkdirSync(p, { mode: 0o700 })
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      if (!isDir(p) && !clearOldFile(p, staleMs, now, hooks)) return null
      if (!isDir(p)) continue
    }
    const g = gensOf(p)
    const top = g.length ? g[0] : -1
    // Any live generation is a holder (not only the top: a number can be used again once a release emptied the
    // folder), so every one we read must be stale; those are the only files we may delete.
    if (g.some((n) => fileHolder(path.join(p, String(n)), staleMs, now))) return null
    if (hooks.afterRead) hooks.afterRead()
    const mine = top + 1
    const f = path.join(p, String(mine))
    try {
      fs.writeFileSync(f, body, { flag: 'wx', mode: 0o600 })
    } catch (e) {
      if (e.code === 'EEXIST') return null // another host took this number: it holds the lock
      if (e.code === 'ENOENT') continue // a release removed the empty folder meanwhile
      throw e
    }
    held.set(id, { f, staleMs })
    // Listed again after our write: another live generation now (a host that took the lock anew while we decided)
    // means we give up. Whatever the order of the two writes, the later writer sees the earlier one, so at most one
    // of them stays (both may give up: the caller answers busy and the person clicks again).
    if (gensOf(p).some((n) => n !== mine && fileHolder(path.join(p, String(n)), staleMs, now))) {
      held.delete(id)
      fs.rmSync(f, { force: true })
      return null
    }
    for (const n of g) {
      const s = path.join(p, String(n))
      if (!fileHolder(s, staleMs, now)) fs.rmSync(s, { force: true }) // read as stale, and still stale
    }
    return id
  }
  return null
}

/**
 * Our generation file for `id`, when it is still there, still ours, and no live generation is above it. A live one
 * above is a host that took the lock over: ours is superseded. A stale one above is a taker that died before its
 * second listing: it never held the lock, so it must not stop our heartbeat (else a third host takes the lock once
 * that number is old, while we still run). Our own file may be stale (the Mac slept through the heartbeat): with
 * nobody live above it the next touch takes it up again, and a taker that read it as stale meanwhile sees it live in
 * its second listing and gives up.
 */
function ownFile(p, id, now = Date.now()) {
  const h = held.get(id)
  if (!h) return null
  const { f, staleMs } = h
  const g = gensOf(p)
  const mine = g.find((n) => path.join(p, String(n)) === f)
  if (mine === undefined) return null
  if (g.some((n) => n > mine && fileHolder(path.join(p, String(n)), staleMs, now))) return null
  const body = readJson(f, 4096)
  return body && body.id === id ? f : null
}

/** Marks the lock as alive (its mtime is the heartbeat), only while it is still ours (see ownFile). */
function touchLock(p, id) {
  const f = ownFile(p, id)
  if (!f) return false
  const t = new Date()
  try {
    fs.utimesSync(f, t, t)
    return true
  } catch {
    return false
  }
}

/** Removes the lock only when it is ours (a holder that was taken over as stale removes nothing of the new one). */
function releaseLock(p, id) {
  const h = held.get(id)
  held.delete(id)
  if (!h) return
  const { f } = h
  const body = readJson(f, 4096)
  if (body && body.id === id) fs.rmSync(f, { force: true })
  try {
    fs.rmdirSync(p) // only when empty: a lock of another host keeps it
  } catch {}
}

module.exports = { readCapped, readJson, tailText, plain, oneLine, lastLines, writeAtomic, mtimeMs, lockHolder, takeLock, touchLock, releaseLock }
