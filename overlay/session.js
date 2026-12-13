'use strict'
// The meeting window's protocol client: the only module that posts to the host (ccPanel.post). It joins the kit's
// state (ccKit.connect: greetings, chunked states, loading and failure), merges the host's deltas, checks every host
// message's shape before anything is drawn from it (overlay/logic.js), and gives every action one answer.
//
// API (the window's drawing code builds on it; the page loads it as a classic script, globalThis.ListenSession):
//   const s = ListenSession.create({ panel = ccPanel, kit = ccKit })
//   s.state()      { access, tab, person, features, status, meeting, busy, view, draft, analysis, prep, audio, notesSent }
//   s.on(event, fn) -> off      init, drawer, status, state, delta, done, prep, goto (and part, clipAudio for the player)
//   s.name({ label, name }) | s.name({ index, name }), s.fix({ index, to }), s.tick({ index, on }), s.reject({ label, name }),
//   s.forget({ label }), s.undo(op), s.prepare(), s.cancel(), s.transcribe(), s.reveal(), s.trash(), s.retry()
//   s.request('play', { epoch, index }) | s.request('clip', { epoch, index })   (the player's)
// Every action returns `req` and gets exactly one `done` with it: the host's (listen.done echoes req), or the
// session's own refusal on the next tick (reason 'invalid': not the owner, a draft, no view yet, a bad argument), so
// a click is never met with silence and the page needs one handler for both. The page names nothing: the pass and a
// line's text come from the state, the meeting from the overlay the host bound the page to.
//
// Wrapped in a function: the page loads its scripts as classic scripts in one global scope, where two top-level
// `const api` (lib/fold.js has one too) would throw the second script out.
;(() => {
  const PageLogic = typeof module === 'object' && module.exports ? require('./logic.js') : globalThis.ListenPageLogic

  const MAX_NAME = 200
  const EVENTS = ['init', 'drawer', 'status', 'state', 'delta', 'done', 'prep', 'goto', 'part', 'clipAudio']
  const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)
  const isIndex = (x) => Number.isInteger(x) && x >= 0

  function create(opts = {}) {
    const panel = opts.panel || globalThis.ccPanel
    const kit = opts.kit || globalThis.ccKit
    const later = typeof opts.defer === 'function' ? opts.defer : (fn) => Promise.resolve().then(fn)
    const fns = new Map(EVENTS.map((e) => [e, new Set()]))
    const emit = (event, x) => {
      for (const fn of [...fns.get(event)]) {
        try {
          fn(x)
        } catch (e) {
          // One listener's bug must not stop the others (or the session) from hearing the rest.
          if (typeof console === 'object') console.error('listen: a ' + event + ' listener threw', e)
        }
      }
    }
    let model = {
      access: null, tab: '', person: '', features: {}, status: 'loading',
      meeting: null, busy: false, view: null, draft: null, analysis: null, prep: { state: 'none' }, audio: { ok: false }, notesSent: null,
    }
    let req = 0
    let lastGoto = -1 // the host's seq only grows; a state replayed with the same goto is not a second jump

    const setStatus = (status, message, retry) => {
      model = { ...model, status }
      const x = { status }
      if (message) x.message = message
      if (retry) x.retry = true
      emit('status', x)
    }
    const goto = (g) => {
      if (!g || g.seq <= lastGoto) return
      lastGoto = g.seq
      emit('goto', g)
    }

    const off = kit.connect(
      {
        init(x) {
          model = { ...model, access: x.access, tab: x.tab, person: x.person, features: x.features }
          emit('init', x)
        },
        state(raw) {
          const s = PageLogic.checkState(raw)
          if (!s) return setStatus('failed', 'This meeting could not be shown.')
          const { goto: g, ...rest } = s
          const was = model.status
          model = { ...model, ...rest, status: 'ready' }
          if (was !== 'ready') emit('status', { status: 'ready' })
          emit('state', model)
          goto(g)
        },
        loading: () => setStatus('loading'),
        failed: (x) => setStatus('failed', x && x.message, x && x.retry),
        drawer: (d) => emit('drawer', d),
        message(m) {
          if (!isObj(m) || typeof m.type !== 'string') return
          switch (m.type) {
            case 'listen.delta': {
              const r = PageLogic.mergeDelta(model, m)
              if (!r) return
              model = r.state
              emit('delta', r.changed)
              return
            }
            case 'listen.done': {
              const d = PageLogic.checkDone(m)
              if (d) emit('done', d)
              return
            }
            case 'listen.prep':
              if (!isObj(m.prep) || typeof m.prep.state !== 'string') return
              model = { ...model, prep: m.prep, analysis: isObj(m.analysis) ? m.analysis : m.analysis === null ? null : model.analysis }
              emit('prep', { prep: model.prep, analysis: model.analysis })
              return
            case 'listen.goto':
              goto(PageLogic.checkGoto(m, model))
              return
            case 'listen.part':
            case 'listen.clipAudio':
              if (isIndex(m.epoch) && isIndex(m.index)) emit(m.type === 'listen.part' ? 'part' : 'clipAudio', m)
              return
            default:
          }
        },
      },
      { panel }
    )

    // ---- actions ----
    const refuse = (kind, text) => {
      const r = ++req
      later(() => emit('done', { req: r, kind, ok: false, text, reason: 'invalid' }))
      return r
    }
    const send = (kind, fields) => {
      const r = ++req
      try {
        panel.post({ type: 'listen.' + kind, req: r, ...fields })
      } catch (e) {
        later(() => emit('done', { req: r, kind, ok: false, text: 'Could not reach Listen: ' + ((e && e.message) || e), reason: 'invalid' }))
      }
      return r
    }
    const owner = () => model.access === 'owner'
    const draft = () => !!(model.meeting && model.meeting.kind === 'draft')
    /** Naming needs the owner, a final transcript's view (never a draft) and a pass to send with it. */
    const namingRefusal = () => {
      if (!owner()) return 'Only the owner can name speakers.'
      if (draft()) return 'A draft has no speakers to name: transcribe the meeting first.'
      if (!model.view || typeof model.view.pass !== 'string') return 'The transcript is not loaded yet.'
      return ''
    }
    const lineOf = (index) => (isIndex(index) && model.view ? model.view.lines.find((l) => l.i === index) : null)
    const hasLabel = (label) => typeof label === 'string' && !!model.view && Array.isArray(model.view.labels) && model.view.labels.some((x) => x && x.label === label)
    const goodName = (name) => typeof name === 'string' && name.trim() !== '' && name.length <= MAX_NAME
    const goodTo = (to) => to === null || to === 'echo' || to === 'me' || (isObj(to) && (typeof to.label === 'string' || goodName(to.name)))

    const naming = (kind, check, fields) => {
      const no = namingRefusal()
      if (no) return refuse(kind, no)
      if (!check()) return refuse(kind, 'That is not a speaker or a line of this transcript.')
      return send(kind, { pass: model.view.pass, ...fields() })
    }

    return {
      state: () => model,
      on(event, fn) {
        if (!fns.has(event) || typeof fn !== 'function') throw new TypeError('listen session: no event ' + event)
        fns.get(event).add(fn)
        return () => fns.get(event).delete(fn)
      },
      name(o = {}) {
        if ('index' in o) {
          const l = lineOf(o.index)
          return naming('name', () => !!(l && l.label && goodName(o.name)), () => ({ scope: 'line', index: o.index, text: l.text, name: o.name }))
        }
        return naming('name', () => hasLabel(o.label) && goodName(o.name), () => ({ scope: 'label', label: o.label, name: o.name }))
      },
      forget: (o = {}) => naming('forget', () => hasLabel(o.label), () => ({ label: o.label })),
      fix(o = {}) {
        const l = lineOf(o.index)
        return naming('fix', () => !!(l && l.label && goodTo(o.to)), () => ({ index: o.index, text: l.text, to: o.to }))
      },
      tick(o = {}) {
        const l = lineOf(o.index)
        return naming('tick', () => !!(l && typeof o.on === 'boolean'), () => ({ index: o.index, on: o.on }))
      },
      reject: (o = {}) => naming('reject', () => hasLabel(o.label) && goodName(o.name), () => ({ label: o.label, name: o.name })),
      undo(op) {
        if (!owner()) return refuse('undo', 'Only the owner can undo.')
        if (!(typeof op === 'string' && op !== '' && op.length <= 200) && !isIndex(op)) return refuse('undo', 'Nothing to undo.')
        return send('undo', { op })
      },
      prepare() {
        if (!owner() || draft()) return refuse('prepare', draft() ? 'Transcribe the meeting first: Claude prepares a final transcript.' : 'Only the owner can run Claude here.')
        return send('prepare', {})
      },
      cancel: () => (owner() ? send('cancel', {}) : refuse('cancel', 'Only the owner can cancel.')),
      transcribe: () => (owner() ? send('transcribe', {}) : refuse('transcribe', 'Only the owner can transcribe.')),
      reveal: () => (owner() ? send('reveal', {}) : refuse('reveal', 'Only the owner can reveal the folder.')),
      trash: () => (owner() ? send('trash', {}) : refuse('trash', 'Only the owner can move a meeting to the Trash.')),
      retry() {
        if (kit && typeof kit.retry === 'function') kit.retry(panel)
        else panel.post({ type: 'cc-kit.retry' })
      },
      /** The player's asks: a part of the meeting, or one line's clip (the clip's pass from the state). */
      request(kind, f = {}) {
        if (!owner()) return refuse(kind, 'Only the owner can play the recording.')
        if (kind === 'play') {
          if (!isIndex(f.epoch) || !isIndex(f.index)) return refuse('play', 'Which part?')
          return send('play', { epoch: f.epoch, index: f.index })
        }
        if (kind === 'clip') {
          const l = lineOf(f.index)
          if (!l || !isIndex(f.epoch) || !model.view) return refuse('clip', 'That line is not in this transcript.')
          return send('clip', { pass: model.view.pass, epoch: f.epoch, index: f.index })
        }
        return refuse('play', 'Which part?')
      },
      dispose() {
        if (typeof off === 'function') off()
        for (const set of fns.values()) set.clear()
      },
    }
  }

  const api = { create }
  if (typeof module === 'object' && module.exports) module.exports = api
  else globalThis.ListenSession = api
})()
