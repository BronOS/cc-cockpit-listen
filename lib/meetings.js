'use strict'
// Past meetings of a project's meetings folder, and their transcripts for the panel. The page names a meeting by
// its folder name only (2026-12-04_093015), never a path: the host joins it to the folder it resolved itself.

const fs = require('node:fs')
const path = require('node:path')
const { readCapped, plain } = require('./files')
const { parseLine } = require('./live')
const R = require('./recorder')

const MAX_LIST = 200
const MAX_VIEW = 512 * 1024 // characters of a transcript sent to the panel (a message is at most 1 MiB)

const isFile = (p) => {
  try {
    return fs.lstatSync(p).isFile()
  } catch {
    return false
  }
}

/** "2026-12-04 09:30" from a meeting folder's name. */
function dateText(name) {
  return `${name.slice(0, 10)} ${name.slice(11, 13)}:${name.slice(13, 15)}`
}

/**
 * The meetings in `folder`, newest first: { name, date, seconds, state, transcript, draft, audio, live,
 * transcribing }, and with a search cache (lib/search.js's, `cache`) Claude's `title`, the speakers' `names`
 * ([{ name, suggested }] by talk time) and `prepared` ('none', 'done' or 'stale'), read through the cache so the list,
 * refreshed every few seconds, reads a meeting's files only when they change. Only folders with the recorder's files
 * in them count (a folder whose start was refused is gone; anything else in the meetings folder is not ours to list).
 */
function list(folder, { home, now = Date.now(), cache } = {}) {
  let names = []
  try {
    names = fs.readdirSync(folder)
  } catch {
    return []
  }
  names = names.filter((n) => R.MEETING_RE.test(n)).sort().reverse()
  const out = []
  for (const name of names) {
    if (out.length >= MAX_LIST) break
    const dir = R.meetingDir(folder, name)
    if (!dir) continue
    const st = R.readState(dir)
    const audio = isFile(path.join(dir, 'me.wav')) || isFile(path.join(dir, 'them.wav'))
    if (!st && !audio) continue
    const live = !!st && R.fresh(st, now) && st.state !== 'stopped' && st.state !== 'failed' && st.state !== 'refused'
    out.push({
      name,
      date: dateText(name),
      seconds: st ? Math.round(st.seconds) : null,
      state: st ? (live ? st.state : st.state === 'stopped' || st.state === 'failed' ? st.state : 'ended') : 'unknown',
      transcript: isFile(path.join(dir, 'transcript.md')),
      draft: isFile(path.join(dir, 'live.md')),
      audio,
      live,
      transcribing: home ? R.transcribing(home, dir, now) : false,
      ...(cache ? extras(cache, dir) : {}),
    })
  }
  return out
}

function extras(cache, dir) {
  const e = cache.meeting(dir)
  return { title: e.title, names: e.names, prepared: e.prepared }
}

const DRAFT_MAX = 32 * 1024 * 1024

/**
 * The live draft (live.jsonl) of a meeting with no final transcript yet, for a read-only window: { lines: [{ i, start,
 * end, speaker, text }] } or null. A line that does not parse is skipped, and `i` counts the lines kept (a cut last
 * line, still being written, is not one).
 */
function readDraft(dir) {
  const t = readCapped(path.join(dir, 'live.jsonl'), DRAFT_MAX)
  if (t === null) return null
  const lines = []
  for (const raw of t.split('\n')) {
    const l = raw.trim() ? parseLine(raw) : null
    if (l) lines.push({ i: lines.length, start: l.start, end: l.end, speaker: l.speaker, text: l.text })
  }
  return { lines }
}

/**
 * A meeting's text for the panel: transcript.md, else the live draft live.md. { kind, text, truncated } or null.
 * Plain text only (the panel puts it in with textContent): control and bidi characters dropped.
 */
function readText(dir) {
  for (const [kind, file] of [
    ['transcript', 'transcript.md'],
    ['draft', 'live.md'],
  ]) {
    const p = path.join(dir, file)
    if (!isFile(p)) continue
    // Read a little more than shown: the file may be larger than MAX_VIEW characters only in bytes.
    const t = readCapped(p, 32 * 1024 * 1024)
    if (t === null) return { kind, text: '', truncated: true, tooBig: true }
    const text = plain(t)
    return { kind, text: text.slice(0, MAX_VIEW), truncated: text.length > MAX_VIEW }
  }
  return null
}

/**
 * Moves a meeting's folder to the person's Trash: macOS's own `trash` (macOS 15+, Finder's Put Back works), else a
 * rename into ~/.Trash (macOS 14; same volume only). Never deletes outright. o: { exec (ctx.exec), trashBin, home }.
 * Resolves { ok } or { ok: false, message }.
 */
async function trash(dir, o) {
  const bin = o.trashBin || '/usr/bin/trash'
  const gone = () => !fs.existsSync(dir)
  if (fs.existsSync(bin)) {
    const r = await o.exec([bin, '-s', dir], { timeoutMs: 30000 }).catch((e) => ({ code: 1, stderr: (e && e.message) || String(e) }))
    if (r.code === 0 && gone()) return { ok: true }
    return { ok: false, message: `macOS did not move it to the Trash (${plain(String(r.stderr || r.stdout || 'exit ' + r.code)).slice(0, 200) || 'no reason given'}).` }
  }
  const bin2 = path.join(o.home || require('node:os').homedir(), '.Trash')
  let target = path.join(bin2, path.basename(dir))
  for (let i = 2; fs.existsSync(target) && i < 100; i++) target = path.join(bin2, `${path.basename(dir)} ${i}`)
  try {
    fs.renameSync(dir, target)
    return { ok: true }
  } catch (e) {
    return { ok: false, message: e.code === 'EXDEV' ? 'The meetings folder is on another disk: move it to the Trash in Finder (Reveal in Finder).' : `Could not move it to the Trash (${e.code || e.message}).` }
  }
}

module.exports = { list, readText, readDraft, dateText, trash, MAX_LIST, MAX_VIEW }
