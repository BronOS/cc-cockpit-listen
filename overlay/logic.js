'use strict'
// The meeting window's decisions, free of the DOM so node:test can check them (test/page.test.js requires this file;
// the page loads it as a classic script after ../lib/fold.js, where it is globalThis.ListenPageLogic). The page's
// other modules (session.js, player.js, and the drawing code) only act on what these return. Nothing here is a
// permission: the host checks every action again.
//
// API (the window's drawing code builds on it):
//   lineAt(lines, t)                       the index of the last line starting at or before t, -1 before the first
//   followState(prev, event)               read-along: { follow, pill, playing, query }
//   searchHits(lines, names, topics, q)    in-meeting search: { words, lines: [{ i, ranges }], topics: [k], count }
//   foldFilter(lines, speaker)             the speaker filter: [{ show: i } | { fold: [from, to], n }]
//   pcmFloat(b64)                          a host audio part (base64 16-bit LE) as Float32 samples
//   checkState / mergeDelta / checkDone / checkGoto   the host messages' shapes, used by session.js
//
// Wrapped in a function: the page loads its scripts as classic scripts in one global scope, where two top-level
// `const api` (lib/fold.js has one too) would throw the second script out.
;(() => {
  const Fold = typeof module === 'object' && module.exports ? require('../lib/fold.js') : globalThis.ListenFold

  /**
   * The line playing at `t` seconds: the last line whose start is at or before t, so the silence after a line stays on
   * it (the transcript does not jump back to nothing between lines). Binary search: 2,700 lines for 4 hours, asked about
   * four times a second. `lines` sorted by start, as the recorder writes them.
   */
  function lineAt(lines, t) {
    if (!Array.isArray(lines) || !lines.length || !(t >= lines[0].start)) return -1
    let lo = 0
    let hi = lines.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (lines[mid].start <= t) lo = mid
      else hi = mid - 1
    }
    return lo
  }

  /**
   * Read-along. The view follows the playing line until the person scrolls it themself (wheel, touch, PageUp/PageDown,
   * a scrollbar drag: never a `scroll` event, which the page's own scrollIntoView fires too) or types a search query
   * (they are reading the hits); then it stays where they left it, with "↓ Back to <position>" (`pill`) while sound
   * plays, and follows again only from Back to or the next play (a line click, or a seek while playing, which plays
   * from there), query or not. Clearing the query does not resume it, and following never comes back by itself:
   * yanked back after a few seconds, the text would move away from someone reading or selecting.
   */
  function followState(prev, event) {
    const s = prev && typeof prev === 'object' ? { ...prev } : { follow: true, pill: false, playing: false, query: false }
    const type = event && event.type
    if (type === 'play') {
      s.playing = true
      s.follow = true
    } else if (type === 'seek') {
      if (s.playing) s.follow = true
    } else if (type === 'pause') {
      s.playing = false
    } else if (type === 'userScroll') {
      s.follow = false
    } else if (type === 'back') {
      s.follow = true
    } else if (type === 'query') {
      s.query = !!(event && event.on)
      if (s.query) s.follow = false
    }
    s.pill = !s.follow && s.playing
    return s
  }

  /**
   * In-meeting search, one rule with the panel's search across meetings (lib/fold.js): a line is a hit when every word
   * of the query is in its folded words or its shown speaker name; `ranges` index `line.text` (the words as shown,
   * what the adapter's text() holds), empty when the name alone held a word. A topic title with every word is a hit of
   * its own (in a line's text a topic word would hit every line under it). Every line is searched, filtered or not:
   * search hides nothing. `names` gives the name each line's row shows: a function (line) -> name, an object keyed by
   * line index `i`, or null for each line's own `speaker`. Per line, never per label: a label's rows can show different
   * names (a moved line, a line the matcher left shows its label with "?"), and one name per label took its last row's.
   */
  /** The name a line's row shows: from `names` (a function or an object by line index) when it gives a string. */
  function shownName(l, names) {
    const n = typeof names === 'function' ? names(l) : names && typeof names === 'object' ? names[l.i] : undefined
    return typeof n === 'string' ? n : l.speaker
  }

  function searchHits(lines, names, topics, query) {
    const words = Fold.queryWords(typeof query === 'string' ? query.slice(0, 200) : '')
    const out = { words, lines: [], topics: [], count: 0 }
    if (!words.length) return out
    for (const l of Array.isArray(lines) ? lines : []) {
      if (!l || typeof l.text !== 'string') continue
      const speaker = shownName(l, names)
      const ranges = Fold.matchText(l.text, typeof speaker === 'string' ? speaker : '', words)
      if (ranges) out.lines.push({ i: l.i, ranges })
    }
    ;(Array.isArray(topics) ? topics : []).forEach((t, k) => {
      if (t && typeof t.title === 'string' && Fold.matchText(t.title, '', words)) out.topics.push(k)
    })
    out.count = out.lines.length + out.topics.length
    return out
  }

  /**
   * The speaker filter: the lines of one shown name, the others folded into runs ("· 6 lines ·"). By shown name, not
   * label: two labels confirmed as the same person are one speaker to the reader. Lines are hidden by the page, never
   * removed (the notes' anchors count every row); `null` shows all. `names` as for searchHits.
   */
  function foldFilter(lines, speaker, names) {
    const out = []
    let run = null
    for (const l of Array.isArray(lines) ? lines : []) {
      if (speaker == null || shownName(l, names) === speaker) {
        run = null
        out.push({ show: l.i })
      } else if (run) {
        run.fold[1] = l.i
        run.n++
      } else {
        run = { fold: [l.i, l.i], n: 1 }
        out.push(run)
      }
    }
    return out
  }

  /** base64 of 16-bit little-endian samples (a host audio part) as Float32 in [-1, 1); empty on anything else. */
  function pcmFloat(b64) {
    let bin
    try {
      bin = atob(String(b64))
    } catch {
      return new Float32Array(0)
    }
    const n = bin.length >> 1
    const out = new Float32Array(n)
    for (let i = 0; i < n; i++) {
      const v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8)
      out[i] = (v >= 0x8000 ? v - 0x10000 : v) / 32768
    }
    return out
  }

  // ---- the host's messages, checked before anything is drawn from them (the host is trusted, a bug in it is not) ----

  const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)
  const isIndex = (x) => Number.isInteger(x) && x >= 0
  const REASONS = ['busy', 'stale', 'rate', 'limit', 'invalid', 'gone', 'desktop']
  const KINDS = ['name', 'forget', 'fix', 'tick', 'reject', 'clip', 'play', 'undo', 'prepare', 'cancel', 'transcribe', 'reveal', 'trash']
  const LINE_KEYS = ['i', 'start', 'end', 'speaker', 'label', 'text', 'fix', 'echo', 'doubt']

  /** A view line or a delta's line (no text there): the known keys only, numbers and strings where they must be. */
  function cleanLine(l, withText) {
    if (!isObj(l) || !isIndex(l.i) || !Number.isFinite(l.start) || !Number.isFinite(l.end)) return null
    if (withText && typeof l.text !== 'string') return null
    const out = {}
    for (const k of LINE_KEYS) if (k in l && (k !== 'text' || withText)) out[k] = l[k]
    return out
  }

  /** The kit state the host sends (lib/window.js), or null when it is not one. Lines indexed by `i`. */
  function checkState(raw) {
    if (!isObj(raw) || !isObj(raw.meeting)) return null
    const s = {
      meeting: raw.meeting,
      busy: raw.busy === true,
      view: null,
      draft: null,
      analysis: isObj(raw.analysis) ? raw.analysis : null,
      prep: isObj(raw.prep) ? raw.prep : { state: 'none' },
      audio: isObj(raw.audio) ? raw.audio : { ok: false },
      notesSent: isObj(raw.notesSent) ? raw.notesSent : null,
      goto: null,
    }
    if (isObj(raw.view) && typeof raw.view.pass === 'string' && Array.isArray(raw.view.lines)) {
      const lines = raw.view.lines.map((l) => cleanLine(l, true))
      if (lines.some((l) => !l)) return null
      s.view = { ...raw.view, lines }
    }
    if (isObj(raw.draft) && Array.isArray(raw.draft.lines)) {
      const lines = raw.draft.lines.map((l) => cleanLine(l, true))
      if (lines.some((l) => !l)) return null
      s.draft = { ...raw.draft, lines }
    }
    s.goto = checkGoto(raw.goto, s)
    return s
  }

  /** The lines a goto's index points into: the view's, else the draft's. */
  const linesOf = (s) => (s && s.view ? s.view.lines : s && s.draft ? s.draft.lines : [])

  /** A goto ({ seq, index, query? }) that names a line of `state`, or null. */
  function checkGoto(g, state) {
    if (!isObj(g) || !isIndex(g.seq) || !isIndex(g.index)) return null
    if (!linesOf(state).some((l) => l.i === g.index)) return null
    const out = { seq: g.seq, index: g.index }
    if (typeof g.query === 'string' && g.query.length <= 200) out.query = g.query
    return out
  }

  /**
   * A delta applied to `state` (the host's listen.delta): each changed line is sent whole without its
   * text and replaces the old one (so a cleared doubt or fix is gone), the text kept from the state; labels, clips,
   * suggested, rejected and known replace whole when present; busy and notesSent may ride along. A delta of another
   * pass, or naming a line the view does not have, changes nothing: { state, changed } or null.
   */
  function mergeDelta(state, d) {
    if (!state || !state.view || !isObj(d) || d.pass !== state.view.pass) return null
    const view = { ...state.view }
    const changed = { pass: d.pass, lines: [], labels: false, clips: false, suggested: false, rejected: false, known: false, busy: false, notesSent: false }
    if (Array.isArray(d.lines)) {
      const at = new Map(view.lines.map((l, k) => [l.i, k]))
      const next = view.lines.slice()
      for (const raw of d.lines) {
        const l = cleanLine(raw, false)
        if (!l || !at.has(l.i)) return null
        const k = at.get(l.i)
        next[k] = { ...l, text: view.lines[k].text }
        changed.lines.push(l.i)
      }
      view.lines = next
    }
    for (const [key, ok] of [['labels', Array.isArray], ['clips', isObj], ['suggested', Array.isArray], ['rejected', Array.isArray], ['known', Array.isArray]]) {
      if (key in d) {
        if (!ok(d[key])) return null
        view[key] = d[key]
        changed[key] = true
      }
    }
    const out = { ...state, view }
    if ('busy' in d) {
      out.busy = d.busy === true
      changed.busy = true
    }
    if ('notesSent' in d) {
      out.notesSent = isObj(d.notesSent) ? d.notesSent : null
      changed.notesSent = true
    }
    return { state: out, changed }
  }

  /** A listen.done as the host sends it ({ req, kind, ok, text, reason?, warn?, undo? }), or null. */
  function checkDone(m) {
    if (!isObj(m) || !isIndex(m.req) || !KINDS.includes(m.kind) || typeof m.ok !== 'boolean') return null
    const out = { req: m.req, kind: m.kind, ok: m.ok, text: typeof m.text === 'string' ? m.text : '' }
    if (!m.ok) out.reason = REASONS.includes(m.reason) ? m.reason : 'invalid'
    if (isObj(m.warn) && typeof m.warn.name === 'string' && Number.isFinite(m.warn.score)) out.warn = { name: m.warn.name, score: m.warn.score }
    if (isObj(m.undo) && (typeof m.undo.op === 'string' || isIndex(m.undo.op))) out.undo = { op: m.undo.op }
    return out
  }

  const api = { lineAt, followState, searchHits, foldFilter, pcmFloat, checkState, checkGoto, mergeDelta, checkDone, linesOf, REASONS, KINDS }
  if (typeof module === 'object' && module.exports) module.exports = api
  else globalThis.ListenPageLogic = api
})()
