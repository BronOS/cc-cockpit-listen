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
    live: { ready: true },
    ...st,
  }
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(body))
}

/** Writes <home>/recording.json for `out`. */
function writeCurrent(home, out, pid = 4242) {
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(path.join(home, 'recording.json'), JSON.stringify({ pid, out, startedAt: new Date().toISOString() }))
}

/** main's page message cap (1 MiB less 8 KiB for the transport): a larger post throws, as the app's does. */
const PAGE_MESSAGE_CHARS = 1040384

/**
 * A fake ctx.overlay, shaped after the app (`ccc guide api` "Overlays"; host-api's cap of 3 open per plugin, checked in
 * main, so `start` returns a handle at once and its `result` rejects). Each started overlay is recorded with its
 * spec, posts (with their copy), hidden copies, buttons and focus count; test helpers drive it as the app would:
 * `connect(from)` a copy comes up, `send(m, from)` a page message, `button(id, from)`, `discuss(from)`,
 * `ask(from)`, `end(result)` (Esc, Discuss, a plugin reload).
 */
function fakeOverlays({ cap = 3 } = {}) {
  const started = []
  let open = 0
  const overlay = {
    started,
    start(spec) {
      if (!spec || spec.kind !== 'html' || typeof spec.file !== 'string') throw new TypeError('overlay.start: a bad spec')
      const L = { message: [], connect: [], disconnect: [], buttons: new Map(), discuss: [], ask: [] }
      const copies = new Map()
      let ended = false
      let settleResult
      const result = new Promise((resolve, reject) => (settleResult = { resolve, reject }))
      const ov = { spec: structuredClone(spec), posts: [], hidden: [], buttons: spec.buttons || [], focused: 0, closed: false, copies, L }
      const end = (r) => {
        if (ended) return
        ended = true
        ov.closed = true
        open--
        settleResult.resolve(r)
      }
      const handle = {
        result,
        post(m, o) {
          if (ended) return
          const text = JSON.stringify(m)
          if (text.length > PAGE_MESSAGE_CHARS) throw new Error('overlay.post: the message is too large')
          ov.posts.push({ m: JSON.parse(text), copy: o && o.copy })
        },
        onMessage: (fn) => (L.message.push(fn), () => (L.message = L.message.filter((f) => f !== fn))),
        onConnect(fn) {
          L.connect.push(fn)
          for (const from of copies.values()) fn(from)
          return () => (L.connect = L.connect.filter((f) => f !== fn))
        },
        onDisconnect: (fn) => (L.disconnect.push(fn), () => (L.disconnect = L.disconnect.filter((f) => f !== fn))),
        hide({ copy }) {
          ov.hidden.push(copy)
        },
        close: () => end({ kind: 'dismissed' }),
        focus() {
          if (!ended) ov.focused++
        },
        onButton: (id, fn) => void L.buttons.set(id, fn),
        setButtons(list) {
          if (!ended) ov.buttons = structuredClone(list)
        },
        onDiscuss: (fn) => void L.discuss.push(fn),
        onAsk: (fn) => void L.ask.push(fn),
      }
      Object.assign(ov, {
        handle,
        end,
        connect(from) {
          copies.set(from.copy, from)
          for (const fn of [...L.connect]) fn(from)
        },
        disconnect(from) {
          copies.delete(from.copy)
          for (const fn of [...L.disconnect]) fn(from)
        },
        send(m, from) {
          for (const fn of [...L.message]) fn(structuredClone(m), from)
        },
        button: (id, from) => L.buttons.get(id) && L.buttons.get(id)(from),
        async discuss(from) {
          for (const fn of L.discuss) {
            const r = await fn(from)
            if (r) return r
          }
          return null
        },
        async ask(from) {
          for (const fn of L.ask) {
            const r = await fn(from)
            if (r) return r
          }
          return null
        },
        /** Posts to one copy (kit messages included), in order. */
        to: (copy) => ov.posts.filter((p) => p.copy === copy).map((p) => p.m),
      })
      started.push(ov)
      if (open >= cap) {
        ended = true
        ov.closed = true
        setImmediate(() => settleResult.reject(new Error(`overlay: bronos.listen already has ${cap} overlays open`)))
      } else open++
      return handle
    },
    open: () => open,
  }
  return overlay
}

/** A fake ctx.notes(key): the app's notes per key in this project, with onChange after every write. */
function fakeNotes() {
  const keys = new Map()
  const listeners = new Map()
  let ids = 0
  const of = (key) => {
    if (!keys.has(key)) keys.set(key, { global: '', notes: [], rev: 0 })
    return keys.get(key)
  }
  const changed = (key) => {
    of(key).rev++
    for (const fn of listeners.get(key) || []) fn()
  }
  const notes = (key) => ({
    list: async () => structuredClone(of(key)),
    add: async ({ quote, anchor, text }) => {
      const n = { id: 'n' + ++ids, quote, anchor, text, rev: 1, author: { plugin: true }, at: Date.now() }
      of(key).notes.push(n)
      changed(key)
      return n.id
    },
    change: async (id, { text }) => {
      const n = of(key).notes.find((x) => x.id === id)
      if (n) n.text = text
      changed(key)
    },
    remove: async (id) => {
      of(key).notes = of(key).notes.filter((x) => x.id !== id)
      changed(key)
    },
    setGlobal: async (text) => {
      of(key).global = text
      changed(key)
    },
    onChange: (fn) => {
      if (!listeners.has(key)) listeners.set(key, [])
      listeners.get(key).push(fn)
      return () => listeners.set(key, listeners.get(key).filter((f) => f !== fn))
    },
  })
  notes.keys = keys
  return notes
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
  const overlay = fakeOverlays()
  const notes = fakeNotes()
  const storage = new Map()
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
    overlay,
    notes,
    storage: {
      get: async (k) => (storage.has(k) ? structuredClone(storage.get(k)) : undefined),
      set: async (k, v) => void storage.set(k, structuredClone(v)),
      delete: async (k) => void storage.delete(k),
      keys: async () => [...storage.keys()],
    },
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
    overlay,
    notes,
    storage,
  }
}

/**
 * Until the data task's modules are merged into this branch: the functions it adds, filled in over the real 0.4
 * modules in the interface's shapes, so the host's tests run here on the real naming files. Each fill-in gives way
 * to the real function as soon as the module has it (a view that carries its own `pass`, a `snapshot`, a
 * search module), so after the merge the tests run on the real ones with no edit here; then drop this.
 */
function pendingData() {
  const crypto = require('node:crypto')
  const real = (p) => {
    try {
      return require(p)
    } catch (e) {
      if (e && e.code === 'MODULE_NOT_FOUND' && String(e.message).includes(p.split('/').pop())) return {}
      throw e
    }
  }
  const N0 = require('../../lib/naming')
  const A0 = require('../../lib/audio')
  const M0 = require('../../lib/meetings')
  const V0 = require('../../lib/voices')
  const AN0 = real('../../lib/analysis')
  const S0 = real('../../lib/search')
  const { readCapped } = require('../../lib/files')
  const passOf = (dir) => {
    const lines = V0.parseTranscript(readCapped(path.join(dir, 'transcript.json'), 16 * 1024 * 1024))
    return lines ? crypto.createHash('sha256').update(JSON.stringify(lines.map((l) => [l.start, l.end, l.text, l.label]))).digest('hex').slice(0, 16) : null
  }
  const later = { ok: false, message: 'Not on this branch yet.' }
  return {
    N: {
      snapshot: () => null,
      restore: () => ({ ok: false, stale: true, message: 'That can no longer be undone.' }),
      tick: () => later,
      reject: () => later,
      ...N0,
      view: (dir, o) => {
        const v = N0.view(dir, o)
        return !v || typeof v.pass === 'string' ? v : { clips: {}, suggested: [], rejected: [], ...v, pass: passOf(dir) }
      },
    },
    A: {
      info: (dir) => (A0.hasAudio(dir) ? { ok: true, rate: 16000, seconds: 0, parts: 1, gain: 1 } : { ok: false, message: 'No recording.' }),
      part: () => later,
      ...A0,
    },
    M: { readDraft: () => null, ...M0 },
    AN: { ...fakeAnalysis(), ...AN0 },
    S: S0.create ? S0 : { create: () => ({ query: async () => ({ hits: [] }) }) },
  }
}

/**
 * A fake lib/analysis: the real module's lists, `read` from `reads` (dir -> { analysis, stale }), `run` answering from `runs`
 * (a queue of results or functions of the args; at most 20 calls, so a loop fails fast). Records each run's args.
 */
function fakeAnalysis({ runs = [], reads = new Map() } = {}) {
  const calls = []
  const lists = require('../../lib/analysis')
  return {
    MODELS: lists.MODELS,
    EFFORTS: lists.EFFORTS,
    DEFAULTS: lists.DEFAULTS,
    INSTRUCTIONS_MAX: lists.INSTRUCTIONS_MAX,
    calls,
    reads,
    read: (dir) => reads.get(dir) || null,
    run: async (args) => {
      calls.push(args)
      if (calls.length > 20) throw new Error('fake analysis: too many runs')
      const next = runs.length ? runs.shift() : { ok: false, message: 'no scripted run' }
      return typeof next === 'function' ? next(args) : next
    },
  }
}

module.exports = { pendingData, fakeAnalysis, tmp, cleanup, settle, until, testPin, fakeFetch, fakeProcesses, fakeInstall, writeState, writeCurrent, fakeCtx, fakeOverlays, fakeNotes, PAGE_MESSAGE_CHARS }
