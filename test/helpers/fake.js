'use strict'
// Fakes for the tests: temp folders, a fake ctx (panels, settings page, cli, exec, processes, appStorage shared
// between "windows"), a fake ctx.processes whose children are scripted per argv, and the recorder's files.

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const pins = require('../../lib/pins')
const I = require('../../lib/install')

const dirs = []
function tmp(prefix = 'listen-') {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  dirs.push(d)
  return d
}
function cleanup() {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
}

const settle = async (n = 5) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r))
}
async function until(fn, ms = 3000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error('timed out waiting')
}

/** A pin that is filled in (tests never use the placeholders of lib/pins.js). */
function testPin(bytes, over = {}) {
  const crypto = require('node:crypto')
  return { ...pins.RECORDER, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), ...over }
}

/** A fetch that serves `bytes` in chunks; `calls` counts requests. opts.cut: stop after n bytes and throw. */
function fakeFetch(bytes, opts = {}) {
  const f = async (url) => {
    f.calls.push(url)
    if (opts.status) return { ok: false, status: opts.status, body: null }
    return {
      ok: true,
      status: 200,
      body: (async function* () {
        for (let i = 0; i < bytes.length; i += 7) {
          if (opts.cut !== undefined && i >= opts.cut) throw new Error('connection reset')
          yield bytes.subarray(i, i + 7)
        }
      })(),
    }
  }
  f.calls = []
  return f
}

/**
 * A fake ctx.processes. `script(argv)` answers { out?: [lines], err?, code?, signal?, effect?() , hold? (a
 * promise to wait for before exiting) }; every argv is recorded in `calls`.
 */
function fakeProcesses(script) {
  const calls = []
  return {
    calls,
    spawn(argv) {
      calls.push(argv.slice())
      const ans = script(argv) || {}
      if (ans.throws) throw new Error(ans.throws)
      const L = { data: [], err: [], exit: [] }
      let killed = false
      const child = {
        pid: 1000 + calls.length,
        write() {},
        end() {},
        onData: (f) => void L.data.push(f),
        onStderr: (f) => void L.err.push(f),
        onExit: (f) => void L.exit.push(f),
        kill() {
          killed = true
        },
      }
      setImmediate(async () => {
        try {
          if (ans.effect) await ans.effect()
        } catch {}
        for (const line of ans.out || []) L.data.forEach((f) => f(Buffer.from(line + '\n')))
        if (ans.err) L.err.forEach((f) => f(Buffer.from(ans.err + '\n')))
        if (ans.hold) await ans.hold
        L.exit.forEach((f) => f({ code: killed ? null : 'code' in ans ? ans.code : 0, signal: killed ? 'SIGTERM' : ans.signal || null }))
      })
      return child
    },
  }
}

/** Makes `home` look installed for the pinned recorder: the marker and an (empty) binary. */
function fakeInstall(home, pin = pins.RECORDER) {
  const L = I.layout(home, pin)
  fs.mkdirSync(path.dirname(L.binary), { recursive: true })
  fs.writeFileSync(L.binary, '#!/bin/sh\n', { mode: 0o755 })
  fs.writeFileSync(L.marker, JSON.stringify({ recorder: pin.version, at: 1 }))
  return L
}

/** Writes <dir>/state.json as the recorder would. */
function writeState(dir, st, now = Date.now()) {
  fs.mkdirSync(dir, { recursive: true })
  const body = {
    version: '0.1.0',
    state: 'recording',
    pid: 4242,
    startedAt: new Date(now - 30000).toISOString(),
    heartbeat: new Date(now).toISOString(),
    heartbeatMs: now,
    seconds: 30,
    levels: { them: -20, me: -30 },
    live: { ready: true, labels: false },
    ...st,
  }
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(body))
}

/** Writes <home>/recording.json for `out`. */
function writeCurrent(home, out, pid = 4242) {
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(path.join(home, 'recording.json'), JSON.stringify({ pid, out, startedAt: new Date().toISOString() }))
}

/**
 * A fake ctx for one window. shared: { store } so two windows see one appStorage. Records panel posts (with their
 * view), exec calls, sessions.open calls, notifications and badges.
 */
function fakeCtx({ appDataDir, projectDir, serverMode = false, settings, shared, exec, processes } = {}) {
  const store = (shared && shared.store) || new Map()
  const posts = []
  const L = { panel: [], page: [], views: [] }
  const execCalls = []
  const opened = []
  const notified = []
  const badges = []
  const headers = []
  let cli = null
  const ctx = {
    pluginId: 'bronos.listen',
    appDataDir,
    projectDir,
    serverMode,
    settings: { project: { meetingsFolder: '~/Meetings', ...(settings || {}) }, app: {} },
    log: { info() {}, warn() {}, error() {} },
    panels: {
      post: (id, m, o) => void posts.push({ id, m: structuredClone(m), view: o && o.view }),
      onMessage: (id, l) => (L.panel.push(l), () => {}),
      header: (id, h) => void headers.push(h),
    },
    views: { onChange: (l) => (L.views.push(l), () => {}) },
    badge: (id, v) => void badges.push(v),
    appStorage: {
      get: async (k) => (store.has(k) ? structuredClone(store.get(k)) : undefined),
      set: async (k, v) => void store.set(k, structuredClone(v)),
      delete: async (k) => void store.delete(k),
      keys: async () => [...store.keys()],
    },
    exec: async (argv, o) => {
      execCalls.push(argv.slice())
      return exec ? exec(argv, o) : { code: 0, stdout: '', stderr: '' }
    },
    processes: processes || fakeProcesses(() => ({})),
    sessions: { open: async (o) => (opened.push(o), { tabId: 't1' }) },
    notify: async (text, o) => (notified.push(text), { clicked: false }),
    settingsPage: { onOpen: (l) => (L.page.push(l), () => {}) },
    cli: { register: (name, h) => ((cli = h), () => {}) },
    onSettingsChange: () => () => {},
  }
  return {
    ctx,
    store,
    posts,
    execCalls,
    opened,
    notified,
    badges,
    headers,
    /** A panel message from a view with an access. */
    panel: (m, view = 'desktop', access = 'owner') => Promise.all(L.panel.map((l) => l(m, { view, access }))),
    ccc: (argv, call = {}) => cli(argv, { stdin: '', cwd: projectDir, signal: new AbortController().signal, ...call }),
    openPage() {
      const posted = []
      const msg = []
      const pg = { scope: 'app', post: (m) => void posted.push(structuredClone(m)), onMessage: (l) => void msg.push(l), onClose: () => {} }
      L.page.forEach((l) => l(pg))
      return { posted, send: (m) => Promise.all(msg.map((l) => l(m))) }
    },
    postsTo: (view) => posts.filter((p) => p.view === view).map((p) => p.m),
  }
}

module.exports = { tmp, cleanup, settle, until, testPin, fakeFetch, fakeProcesses, fakeInstall, writeState, writeCurrent, fakeCtx }
