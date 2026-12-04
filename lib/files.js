'use strict'
// Small file helpers shared by the host's parts. Everything the recorder writes (state.json, recording.json,
// live.jsonl, record.log, transcript.md) is untrusted input here: read with a size cap, from a regular file only,
// parsed defensively, never turned into HTML.
//
// The locks (install, transcribe) are files made with O_EXCL and kept fresh by touching their mtime: a lock whose
// mtime is older than its stale age is free to take over. Liveness is read from the mtime, not from a pid probe,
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

/** The lock's body { id, pid, at, what } when it is held and fresh (mtime within staleMs), else null. */
// The lock ids this load of the plugin took. A plugin reload (a dev edit, an update) reads this file again, so a
// lock that names this host process but an id not in here is an orphan of an earlier load: its install or
// transcription was killed with the plugin, and only its touch timer might still be running (Oleg 2026-12-04: a reload
// mid-install left "An install is already running in another window" for good).
const held = new Set()

function lockHolder(p, staleMs, now = Date.now()) {
  const m = mtimeMs(p)
  if (m === null || now - m > staleMs) return null
  const body = readJson(p, 4096)
  if (body && body.pid === process.pid && typeof body.id === 'string' && !held.has(body.id)) return null
  return body && typeof body.id === 'string' ? body : { id: '?' }
}

/**
 * Takes the lock at `p` for a new id; returns the id, or null when a fresh lock is held. A stale lock is taken
 * over by renaming it aside and checking that the file moved is the one read as stale: unlinking it by name could
 * let two windows that both saw it stale each delete the other's fresh lock and both go on. A fresh lock moved by
 * mistake is put back with link (which never replaces) and we give up. (Speak's install lock, the same pattern.)
 */
function takeLock(p, staleMs, what = '', now = Date.now(), hooks = {}) {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  const id = crypto.randomBytes(8).toString('hex')
  const body = JSON.stringify({ id, pid: process.pid, at: now, what })
  const create = () => {
    try {
      fs.writeFileSync(p, body, { flag: 'wx', mode: 0o600 })
      held.add(id)
      return id
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      return null
    }
  }
  if (create()) return id
  if (lockHolder(p, staleMs, now)) return null
  const seen = readCapped(p, 4096)
  if (hooks.afterRead) hooks.afterRead() // tests: another window acting between our read and our rename
  const aside = `${p}.${process.pid}.${crypto.randomBytes(6).toString('hex')}`
  try {
    fs.renameSync(p, aside)
  } catch {
    return create() // gone meanwhile
  }
  if (readCapped(aside, 4096) !== seen) {
    try {
      fs.linkSync(aside, p)
    } catch {}
    fs.rmSync(aside, { force: true })
    return null
  }
  fs.rmSync(aside, { force: true })
  return create()
}

/** Marks the lock as alive (its mtime is the heartbeat), only while it is still ours. */
function touchLock(p, id) {
  const body = readJson(p, 4096)
  if (!body || body.id !== id) return false
  const t = new Date()
  try {
    fs.utimesSync(p, t, t)
    return true
  } catch {
    return false
  }
}

/** Removes the lock only when it is ours. */
function releaseLock(p, id) {
  held.delete(id)
  const body = readJson(p, 4096)
  if (body && body.id === id) fs.rmSync(p, { force: true })
}

module.exports = { readCapped, readJson, tailText, plain, oneLine, lastLines, writeAtomic, mtimeMs, lockHolder, takeLock, touchLock, releaseLock }
