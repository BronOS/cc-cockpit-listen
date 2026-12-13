'use strict'
// Spike only (never shipped, deleted before merge): the host side of design §2's playback, over a meeting folder's
// me.wav and them.wav. Parts on a fixed 10 s grid, asked by integer index with the page's epoch, answered to the
// asking copy only; one fixed gain for the whole folder from a sparse peak scan. Logs each request and the page's
// own lines (lead times, underruns) to the plugin log (ccc plugin logs example.listen-spike).

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const FILES = ['me.wav', 'them.wav']
const PART_SECONDS = 10
const MAX_CHUNKS = 64
const MAX_GAIN = 4
const DEFAULT_FOLDER = '~/Library/Caches/listen-spike'

function readAt(fd, pos, len) {
  const b = Buffer.alloc(len)
  const n = fs.readSync(fd, b, 0, len, pos)
  return b.subarray(0, n)
}

/** As lib/audio.js's wavInfo: the chunks walked, 16-bit mono PCM only. */
function wavInfo(fd, size) {
  const head = readAt(fd, 0, 12)
  if (head.length < 12 || head.toString('latin1', 0, 4) !== 'RIFF' || head.toString('latin1', 8, 12) !== 'WAVE') return { error: 'not a WAV file' }
  let pos = 12
  let fmt = null
  for (let n = 0; n < MAX_CHUNKS && pos + 8 <= size; n++) {
    const h = readAt(fd, pos, 8)
    if (h.length < 8) break
    const id = h.toString('latin1', 0, 4)
    const len = h.readUInt32LE(4)
    if (id === 'fmt ') {
      const f = readAt(fd, pos + 8, Math.min(len, 40))
      if (f.length < 16) return { error: 'a short fmt chunk' }
      let tag = f.readUInt16LE(0)
      if (tag === 0xfffe && f.length >= 26) tag = f.readUInt16LE(24)
      fmt = { tag, channels: f.readUInt16LE(2), rate: f.readUInt32LE(4), bits: f.readUInt16LE(14) }
    } else if (id === 'data') {
      if (!fmt) return { error: 'no fmt chunk' }
      if (fmt.tag !== 1 || fmt.channels !== 1 || fmt.bits !== 16) return { error: 'not 16-bit mono PCM' }
      const offset = pos + 8
      const avail = Math.max(0, size - offset)
      const bytes = len > 0 && len <= avail ? len : avail
      return { rate: fmt.rate, offset, frames: Math.floor(bytes / 2) }
    }
    pos += 8 + len + (len % 2)
  }
  return { error: 'no samples' }
}

function openTracks(folder) {
  const tracks = []
  for (const f of FILES) {
    const file = path.join(folder, f)
    let st
    try {
      st = fs.lstatSync(file)
    } catch {
      continue
    }
    if (!st.isFile()) continue
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
    const w = wavInfo(fd, fs.fstatSync(fd).size)
    if (w.error) {
      fs.closeSync(fd)
      continue
    }
    tracks.push({ name: f, fd, ...w })
  }
  return tracks
}

/** Sparse peak scan: 1 s every 60 s of each track, mixed; a fixed gain for the whole folder. */
function scanGain(tracks, rate) {
  const frames = Math.max(...tracks.map((t) => t.frames))
  let peak = 0
  for (let at = 0; at < frames; at += 60 * rate) {
    const mix = new Float32Array(rate)
    for (const t of tracks) {
      const n = Math.max(0, Math.min(rate, t.frames - at))
      const b = readAt(t.fd, t.offset + at * 2, n * 2)
      for (let i = 0; i + 1 < b.length; i += 2) mix[i / 2] += b.readInt16LE(i)
    }
    for (const v of mix) peak = Math.max(peak, Math.abs(v))
  }
  return peak > 0 ? Math.min(MAX_GAIN, (0.9 * 32767) / peak) : 1
}

function expand(folder) {
  if (folder === '~') return os.homedir()
  if (folder.startsWith('~/')) return path.join(os.homedir(), folder.slice(2))
  return path.resolve(folder)
}

exports.activate = (ctx) => {
  let open = null // { handle, tracks, rate, frames, gain, folder }
  const log = (t) => {
    try {
      ctx.log.info(t)
    } catch {}
  }

  const info = () => {
    if (!open || !open.tracks.length) return { type: 'spike.info', ok: false, folder: open && open.folder, message: 'No me.wav or them.wav there (run node spike/make-wavs.mjs).' }
    const parts = Math.ceil(open.frames / (open.rate * PART_SECONDS))
    return { type: 'spike.info', ok: true, folder: open.folder, rate: open.rate, seconds: open.frames / open.rate, parts, gain: open.gain, tracks: open.tracks.map((t) => t.name) }
  }

  const part = (index) => {
    const { tracks, rate, gain } = open
    const per = rate * PART_SECONDS
    const from = index * per
    const n = Math.max(0, Math.min(per, open.frames - from))
    const mix = new Float32Array(n)
    for (const t of tracks) {
      const m = Math.max(0, Math.min(n, t.frames - from))
      const b = readAt(t.fd, t.offset + from * 2, m * 2)
      for (let i = 0; i + 1 < b.length; i += 2) mix[i / 2] += b.readInt16LE(i)
    }
    const out = Buffer.alloc(n * 2)
    for (let i = 0; i < n; i++) out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(mix[i] * gain))), i * 2)
    return { rate, data: out.toString('base64'), last: from + n >= open.frames }
  }

  const start = (from) => {
    if (from && from.access && from.access !== 'owner') return
    if (open) return open.handle.focus()
    const s = (ctx.settings && ctx.settings.project) || {}
    const folder = expand(typeof s.folder === 'string' && s.folder ? s.folder : DEFAULT_FOLDER)
    const tracks = openTracks(folder)
    const rate = tracks.length ? tracks[0].rate : 16000
    const usable = tracks.filter((t) => t.rate === rate)
    const frames = usable.length ? Math.max(...usable.map((t) => t.frames)) : 0
    const t0 = Date.now()
    const gain = usable.length ? scanGain(usable, rate) : 1
    log(`open ${folder}: ${usable.map((t) => t.name).join('+') || 'no tracks'}, ${rate} Hz, ${(frames / rate / 60).toFixed(1)} min, gain ${gain.toFixed(2)} (scan ${Date.now() - t0} ms)`)
    const handle = ctx.overlay.start({ kind: 'html', file: 'overlay/player.html', title: 'Listen playback spike', size: 'large', discuss: false })
    open = { handle, tracks: usable, rate, frames, gain, folder }
    const post = (m, copy) => {
      try {
        handle.post(m, copy ? { copy } : undefined)
      } catch (e) {
        log('post failed: ' + (e && e.message))
      }
    }
    if (typeof handle.onConnect === 'function') {
      handle.onConnect((f) => {
        if (f && f.access !== 'owner') {
          try {
            handle.hide({ copy: f.copy })
          } catch {}
          return
        }
        log(`copy ${f.copy} connected in ${f.view}`)
        post(info(), f.copy)
      })
    }
    handle.onMessage((m, f) => {
      if (!m || typeof m !== 'object' || (f && f.access && f.access !== 'owner')) return
      const copy = f && f.copy
      if (m.type === 'spike.hello') return post(info(), copy)
      if (m.type === 'spike.log' && typeof m.line === 'string') return log(`[${(f && f.view) || '?'}] ${m.line.slice(0, 1500)}`)
      if (m.type === 'spike.play') {
        const { epoch, index } = m
        if (!Number.isInteger(epoch) || !Number.isInteger(index) || index < 0) return
        if (!open.tracks.length) return post({ type: 'spike.part', epoch, index, error: 'gone' }, copy)
        const t = Date.now()
        const p = part(index)
        if (!p.data) return post({ type: 'spike.part', epoch, index, error: 'range' }, copy)
        post({ type: 'spike.part', epoch, index, ...p }, copy)
        log(`part ${(f && f.view) || '?'} ${epoch} ${index} read ${Date.now() - t} ms`)
      }
    })
    handle.result.then(
      () => {
        for (const t of open.tracks) fs.closeSync(t.fd)
        open = null
        log('closed')
      },
      (e) => {
        for (const t of open.tracks) fs.closeSync(t.fd)
        open = null
        log('overlay failed: ' + (e && e.message))
      }
    )
  }

  ctx.commands.register('open', (from) => start(from))
  ctx.cli.register('listen-spike', async (argv) => {
    if (argv[0] !== 'open') return { stderr: 'usage: ccc listen-spike open\n', code: 2 }
    start(null)
    return { stdout: 'opened\n' }
  })
}

exports.deactivate = () => {}
