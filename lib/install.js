'use strict'
// The recorder's install (design.md D1): the pinned zip from this repo's GitHub release, checked by size and SHA-256
// while it streams, unpacked with ditto, then `prepare` downloads and compiles the models. All of it under the
// plugin's own folder (ctx.appDataDir): runtime/ holds the zip and the app, models/ the models. Nothing goes into
// the system.
//
// - The marker runtime/installed.json { recorder: <version> } is written LAST and removed FIRST: an install that
//   was interrupted anywhere (a closed window kills its children, a crash, no network) is simply "not installed",
//   and Install again resumes: a zip already there with the pinned size and hash is not downloaded again, and
//   `prepare` is idempotent (it skips the models already complete).
// - Installed means the marker names the pinned version AND the binary is there: a plugin update that pins another
//   recorder reads as "not installed" until Install.
// - One install at a time for the app: <home>/install.lock (lib/files.js takeLock), its mtime touched every 10 s by
//   the installing window and stale after 60 s. A window's host process stops with the window, and its children
//   (ditto, prepare) are killed with it; the lock then goes stale and another window may install. Other windows
//   learn the progress from ctx.appStorage (the host publishes it).
// - Each failure names its step (download, unpack, check, models): a managed Mac may refuse to run the ad-hoc signed
//   recorder, and the person needs to know where it stopped.

const crypto = require('node:crypto')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const pins = require('./pins')
const { writeAtomic, readJson, takeLock, touchLock, releaseLock } = require('./files')
const { runLines, failure } = require('./proc')

const DOWNLOAD_IDLE_MS = 60 * 1000 // no byte for this long: the download stalled
const UNPACK_IDLE_MS = 5 * 60 * 1000
const CHECK_IDLE_MS = 60 * 1000
// `prepare` prints a line per model; Parakeet alone is several hundred MB, so a slow line gets an hour of silence.
const PREPARE_IDLE_MS = 60 * 60 * 1000
const LOCK_STALE_MS = 60 * 1000
const LOCK_TOUCH_MS = 10 * 1000

const STEPS = Object.freeze(['download', 'unpack', 'check', 'models'])
const STEP_NAMES = Object.freeze({ download: 'Download', unpack: 'Unpack', check: 'Check', models: 'Models' })

class InstallError extends Error {}

/** Every path of the install, from ctx.appDataDir. */
function layout(home, pin = pins.RECORDER) {
  const runtime = path.join(home, 'runtime')
  const app = path.join(runtime, pin.app)
  return {
    home,
    runtime,
    models: path.join(home, 'models'),
    zip: path.join(runtime, pins.zipName(pin)),
    app,
    binary: path.join(app, pin.binary),
    marker: path.join(runtime, 'installed.json'),
    lock: path.join(home, 'install.lock'),
  }
}

/**
 * Why this computer cannot run the recorder, or null: macOS on Apple silicon, macOS 14.4 or later (the Core Audio
 * process tap). `release` is os.release(), the Darwin kernel version: Darwin 23.4 is macOS 14.4.
 */
function unsupported({ platform = process.platform, arch = process.arch, release = os.release() } = {}) {
  if (platform !== 'darwin') return 'Listen records on macOS only (Apple silicon).'
  if (arch !== 'arm64') return 'Listen needs a Mac with Apple silicon.'
  const [major, minor] = String(release).split('.').map((n) => parseInt(n, 10))
  if (!(major > 23 || (major === 23 && minor >= 4))) return 'Listen needs macOS 14.4 or later (macOS 15 advised).'
  return null
}

/** The marker of an install of the pinned recorder whose binary is there, or null. */
function installed(L, pin = pins.RECORDER) {
  const m = readJson(L.marker, 4096)
  if (!m || m.recorder !== pin.version) return null
  try {
    if (!fs.statSync(L.binary).isFile()) return null
  } catch {
    return null
  }
  return { recorder: m.recorder, at: typeof m.at === 'number' ? m.at : null }
}

// ---------- the download ----------

/**
 * Streams pin.url to dest, checking size and SHA-256 as the bytes come; onBytes(n) for progress. A mismatch, an abort
 * or a stall deletes the part file, so a file at dest always has the pinned bytes.
 */
async function download(pin, dest, { fetchFn = fetch, signal, onBytes, idleMs = DOWNLOAD_IDLE_MS } = {}) {
  const part = dest + '.part'
  await fsp.mkdir(path.dirname(dest), { recursive: true })
  // Our own abort, tied to the caller's: a connection that stops sending would otherwise hold the install, and its
  // lock, forever.
  const ac = new AbortController()
  let stalled = false
  const onAbort = () => ac.abort()
  if (signal) {
    if (signal.aborted) ac.abort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  let idle = null
  const arm = () => {
    clearTimeout(idle)
    idle = setTimeout(() => {
      stalled = true
      ac.abort()
    }, idleMs)
    if (idle.unref) idle.unref()
  }
  const failed = (e) => {
    if (e instanceof InstallError) return e
    if (stalled) return new InstallError(`no data for ${Math.round(idleMs / 1000)} s (stalled)`)
    if (signal && signal.aborted) return new InstallError('cancelled')
    const why = e && e.cause && e.cause.code ? e.cause.code : e && e.message ? e.message : String(e)
    return new InstallError(String(why).slice(0, 120))
  }
  let fh = null
  try {
    arm()
    let res
    try {
      res = await fetchFn(pin.url, { signal: ac.signal, redirect: 'follow' })
    } catch (e) {
      throw failed(e)
    }
    if (!res.ok || !res.body) throw new InstallError(`HTTP ${res.status}`)
    // A part file a killed install left, or a link planted in its place: removed, then made new and exclusive, so
    // the bytes never go through a link somewhere else.
    await fsp.rm(part, { force: true })
    fh = await fsp.open(part, 'wx', 0o600)
    const hash = crypto.createHash('sha256')
    let size = 0
    try {
      for await (const chunk of res.body) {
        arm()
        const buf = Buffer.from(chunk)
        size += buf.length
        if (size > pin.size) throw new InstallError('the file is larger than pinned')
        hash.update(buf)
        // A short write (a full disk) must not pass: the hash is of what came in, so the file must hold all of it.
        for (let off = 0; off < buf.length; ) {
          const { bytesWritten } = await fh.write(buf, off, buf.length - off)
          if (!bytesWritten) throw new InstallError('cannot write the file (disk full?)')
          off += bytesWritten
        }
        if (onBytes) onBytes(buf.length)
      }
    } catch (e) {
      throw failed(e)
    }
    if (stalled) throw failed(null)
    const st = await fh.stat()
    await fh.close()
    fh = null
    if (size !== pin.size || st.size !== pin.size) throw new InstallError(`size mismatch (${size} bytes, pinned ${pin.size})`)
    if (hash.digest('hex') !== pin.sha256) throw new InstallError('checksum mismatch')
    await fsp.rename(part, dest)
  } catch (e) {
    if (fh) await fh.close().catch(() => {})
    await fsp.rm(part, { force: true }).catch(() => {})
    throw failed(e)
  } finally {
    clearTimeout(idle)
    if (signal) signal.removeEventListener('abort', onAbort)
  }
}

/** A file already at dest with the pinned size and SHA-256 (a resumed install skips the download). */
async function hasPinned(pin, dest) {
  try {
    const st = await fsp.lstat(dest)
    if (!st.isFile() || st.size !== pin.size) return false
    const hash = crypto.createHash('sha256')
    for await (const chunk of fs.createReadStream(dest)) hash.update(chunk)
    return hash.digest('hex') === pin.sha256
  } catch {
    return false
  }
}

// ---------- the install ----------

/**
 * Installs the pinned recorder. o: { home, processes (ctx.processes), fetchFn, pin, onStep({ step, done?, total?,
 * detail? }), signal, platform/arch/release (tests), idleMs (tests: { download, unpack, check, prepare }) }.
 * Resolves { recorder } once the marker is written; rejects an InstallError whose message names the step.
 */
async function install(o) {
  const pin = o.pin || pins.RECORDER
  const L = layout(o.home, pin)
  const idle = o.idleMs || {}
  const step = (s, extra = {}) => o.onStep && o.onStep({ step: s, ...extra })
  const why = unsupported(o)
  if (why) throw new InstallError(why)
  if (pins.isPlaceholder(pin)) throw new InstallError('This build of Listen has no recorder pinned yet (lib/pins.js holds placeholders), so there is nothing to download.')
  const at = (name, fn) =>
    Promise.resolve()
      .then(fn)
      .catch((e) => {
        throw new InstallError(`${STEP_NAMES[name]} failed: ${(e && e.message) || e}`)
      })
  const aborted = () => {
    if (o.signal && o.signal.aborted) throw new InstallError('cancelled')
  }

  await fsp.mkdir(L.runtime, { recursive: true })
  // Removed first, written last: from here on an interruption reads as "not installed".
  await fsp.rm(L.marker, { force: true })

  step('download', { done: 0, total: pin.size })
  await at('download', async () => {
    if (await hasPinned(pin, L.zip)) return
    await fsp.rm(L.zip, { force: true }) // a wrong or half file: never reused
    let done = 0
    await download(pin, L.zip, { fetchFn: o.fetchFn, signal: o.signal, idleMs: idle.download, onBytes: (n) => step('download', { done: (done += n), total: pin.size }) })
  })
  aborted()

  step('unpack')
  await at('unpack', async () => {
    // Into a fresh folder beside the app, then swapped in: a half-unpacked app from an interrupted run is never
    // merged with the new files, and the old app goes only once the new one is whole.
    for (const n of await fsp.readdir(L.runtime)) if (n.startsWith('.unpack-')) await fsp.rm(path.join(L.runtime, n), { recursive: true, force: true })
    const stage = path.join(L.runtime, `.unpack-${crypto.randomBytes(4).toString('hex')}`)
    await fsp.mkdir(stage)
    try {
      const r = await runLines(o.processes, ['/usr/bin/ditto', '-x', '-k', L.zip, stage], { cwd: L.runtime, signal: o.signal, idleMs: idle.unpack || UNPACK_IDLE_MS })
      if (r.code !== 0) throw new Error(`ditto: ${failure(r, idle.unpack || UNPACK_IDLE_MS)}`)
      const staged = path.join(stage, pin.app)
      let ok = false
      try {
        ok = fs.lstatSync(path.join(staged, pin.binary)).isFile()
      } catch {}
      if (!ok) throw new Error(`the zip has no ${pin.app}/${pin.binary}`)
      await fsp.rm(L.app, { recursive: true, force: true })
      await fsp.rename(staged, L.app)
    } finally {
      await fsp.rm(stage, { recursive: true, force: true })
    }
  })
  aborted()

  step('check')
  await at('check', async () => {
    // The first run of the downloaded binary: where a Mac that refuses ad-hoc signed code says so.
    const r = await runLines(o.processes, [L.binary, 'version'], { cwd: L.runtime, signal: o.signal, idleMs: idle.check || CHECK_IDLE_MS })
    if (r.code !== 0) throw new Error(`the recorder did not run (${failure(r, idle.check || CHECK_IDLE_MS)})`)
    if (!r.lastOut.includes(pin.version)) throw new Error(`the recorder says "${r.lastOut.slice(0, 60)}", expected version ${pin.version}`)
  })
  aborted()

  step('models', { detail: 'starting' })
  await at('models', async () => {
    const idleMs = idle.prepare || PREPARE_IDLE_MS
    const r = await runLines(o.processes, [L.binary, 'prepare', '--home', o.home], {
      cwd: L.runtime,
      idleMs,
      signal: o.signal,
      onLine: (line) => {
        const m = /^progress:\s*(.*)$/.exec(line)
        if (m) step('models', { detail: m[1].slice(0, 120) })
      },
    })
    if (r.code !== 0) throw new Error(failure(r, idleMs))
  })

  const marker = { recorder: pin.version, at: Date.now() }
  writeAtomic(L.marker, JSON.stringify(marker))
  // The zip is not needed once the app is in place; a later Install downloads it again.
  await fsp.rm(L.zip, { force: true })
  return marker
}

/**
 * install() under the app-wide lock, the lock's mtime touched while it runs. Resolves install()'s answer, or
 * rejects InstallError('busy') when another window installs.
 */
async function installLocked(o) {
  const L = layout(o.home, o.pin || pins.RECORDER)
  const id = takeLock(L.lock, LOCK_STALE_MS, 'install')
  if (!id) throw new InstallError('An install is already running in another window.')
  const t = setInterval(() => touchLock(L.lock, id), o.touchMs || LOCK_TOUCH_MS)
  if (t.unref) t.unref()
  try {
    return await install(o)
  } finally {
    clearInterval(t)
    releaseLock(L.lock, id)
  }
}

/** Deletes runtime/ and models/ (the stores' own storage.json beside them stays). */
async function removeAll(L) {
  await fsp.rm(L.runtime, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
  await fsp.rm(L.models, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
}

module.exports = {
  layout,
  unsupported,
  installed,
  download,
  hasPinned,
  install,
  installLocked,
  removeAll,
  InstallError,
  STEPS,
  STEP_NAMES,
  LOCK_STALE_MS,
}
