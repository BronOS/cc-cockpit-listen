'use strict'
// The rail at the left of the meeting window: Topics (a click goes there and plays), Speakers (name, talk time, a
// tick when the person named them; a click opens the speaker box) and Claude's suggested names, each with its clue
// line, Confirm and "Not Lena". Under 1100 px the same sections open from Topics ▾ and Speakers ▾ in the bar.
;(function () {
  const mmss = (s) => {
    const t = Math.max(0, Math.floor(Number(s) || 0))
    const h = Math.floor(t / 3600)
    const p = (n) => String(n).padStart(2, '0')
    return h ? h + ':' + p(Math.floor((t % 3600) / 60)) + ':' + p(t % 60) : p(Math.floor(t / 60)) + ':' + p(t % 60)
  }
  const COLOURS = 8 // speaker colours, from the theme (meeting.css .c0 .. .c7)

  /** A line the window leaves out (the call's echo in the microphone): it counts for nobody's talk time. */
  const isGone = (l) => l.fix === 'echo' || (l.label === 'Me' && !!l.echo && l.fix !== 'me')

  /** Seconds each label talks: [{ label, seconds }] in the order labels are listed, the silent ones left out. */
  function talkTimes(view) {
    const sum = new Map()
    for (const l of (view && view.lines) || []) if (l.label && !isGone(l)) sum.set(l.label, (sum.get(l.label) || 0) + Math.max(0, (l.end || 0) - (l.start || 0)))
    return ((view && view.labels) || []).filter((l) => sum.get(l.label)).map((l) => ({ label: l.label, seconds: sum.get(l.label) }))
  }

  /** A stable colour slot per label (its place in the label list). */
  const colourOf = (view, label) => Math.max(0, ((view && view.labels) || []).findIndex((l) => l.label === label)) % COLOURS

  /**
   * The topics where the rows show them: [{ t, before: i, title, muted }]. A current analysis places each by its
   * line; one from an earlier transcript (stale) by its time, the line at or before it.
   */
  function placeTopics(read, lines, lineAt) {
    const a = read && read.analysis
    if (!a || !Array.isArray(a.topics)) return []
    const byI = new Set((lines || []).map((l) => l.i))
    const out = []
    for (const tp of a.topics) {
      let i = !read.stale && Number.isInteger(tp.line) && byI.has(tp.line) ? tp.line : -1
      if (i < 0) {
        const k = lineAt(lines || [], Number(tp.t) || 0)
        i = k >= 0 ? lines[k].i : lines && lines[0] ? lines[0].i : -1
      }
      if (i >= 0) out.push({ t: Number(tp.t) || 0, before: i, title: String(tp.title || ''), muted: !!read.stale })
    }
    // One heading per row: a second topic placed on the same row (a stale re-split) keeps the first.
    const seen = new Set()
    return out.filter((x) => (seen.has(x.before) ? false : (seen.add(x.before), true)))
  }

  /** The topic under time t (the last that started), or -1. */
  function currentTopic(topics, t) {
    let k = -1
    topics.forEach((tp, j) => {
      if (tp.t <= t) k = j
    })
    return k
  }

  /** Claude's suggestions still open: the label not named, the pair not rejected. */
  function openSuggestions(view) {
    const key = (label, name) => label + '|' + String(name).toLowerCase()
    const named = new Set(((view && view.labels) || []).filter((l) => l.name).map((l) => l.label))
    const rejected = new Set(((view && view.rejected) || []).map((r) => key(r.label, r.name)))
    return ((view && view.suggested) || []).filter((s) => !named.has(s.label) && !rejected.has(key(s.label, s.name)))
  }

  function el(doc, tag, attrs, ...kids) {
    const e = doc.createElement(tag)
    for (const k of Object.keys(attrs || {})) {
      const v = attrs[k]
      if (v === undefined || v === null || v === false) continue
      e.setAttribute(k, v === true ? '' : String(v))
    }
    for (const c of kids) if (c !== null && c !== undefined && c !== false) e.appendChild(typeof c === 'string' ? doc.createTextNode(c) : c)
    return e
  }
  const btn = (doc, cls, fn, attrs, ...kids) => {
    const b = el(doc, 'button', Object.assign({ type: 'button', class: cls || null }, attrs || {}), ...kids)
    b.addEventListener('click', fn)
    return b
  }

  /**
   * opts: { doc, on: { topic(t), speaker(label, el), confirm(s, el), reject(s), clue(line) }, shownName(label) }.
   * render(container, { topics, now, view, audio }) draws the sections; each is also drawn alone (the narrow bar's
   * Topics ▾ and Speakers ▾).
   */
  function create(opts) {
    const doc = opts.doc
    const on = opts.on || {}
    const shown = opts.shownName || ((l) => l)

    function topics(c, list, now) {
      if (!list.length) return
      c.appendChild(el(doc, 'div', { class: 'rh' }, 'Topics'))
      const cur = currentTopic(list, now || 0)
      list.forEach((tp, k) => c.appendChild(btn(doc, 'ri' + (k === cur ? ' cur' : '') + (tp.muted ? ' muted' : ''), () => on.topic && on.topic(tp.t), { title: 'Go there and play' }, el(doc, 'span', { class: 'g' }, tp.title), el(doc, 'span', { class: 'n' }, mmss(tp.t)))))
    }

    function speakers(c, view) {
      const times = talkTimes(view)
      if (!times.length) return
      c.appendChild(el(doc, 'div', { class: 'rh' }, 'Speakers'))
      for (const x of times) {
        const l = view.labels.find((y) => y.label === x.label)
        const name = shown(x.label)
        const b = btn(doc, 'ri', () => on.speaker && on.speaker(x.label, b), { title: x.label === 'Me' ? 'Your microphone' : 'Name this speaker', 'data-label': x.label },
          el(doc, 'span', { class: 'dot c' + colourOf(view, x.label), 'aria-hidden': 'true' }),
          el(doc, 'span', { class: 'g' + (/\?$/.test(name) ? ' sg' : '') }, name),
          el(doc, 'span', { class: 'n' }, mmss(x.seconds) + (l && l.name && l.source === 'confirmed' ? ' ✓' : '')))
        c.appendChild(b)
      }
    }

    function suggestions(c, view, audio) {
      const list = openSuggestions(view)
      if (!list.length) return
      c.appendChild(el(doc, 'div', { class: 'rh' }, 'Suggested by Claude'))
      for (const s of list) {
        const confirm = btn(doc, 'cc-primary', () => on.confirm && on.confirm(s, confirm), {}, 'Confirm')
        c.appendChild(el(doc, 'div', { class: 'sugg' },
          el(doc, 'div', {}, s.label + ' → ', el(doc, 'b', {}, s.name + '?')),
          s.quote ? el(doc, 'div', { class: 'q' },
            audio && Number.isInteger(s.line) ? btn(doc, 'cc-icon clue', () => on.clue && on.clue(s.line), { title: 'Play the clue', 'aria-label': 'Play the clue line' }, '▶') : null,
            ' “' + s.quote + '” ',
            Number.isFinite(s.time) ? el(doc, 'span', { class: 'subtle' }, mmss(s.time)) : null) : null,
          el(doc, 'div', { class: 'row' }, confirm, btn(doc, '', () => on.reject && on.reject(s), {}, 'Not ' + s.name))))
      }
    }

    function render(c, x) {
      c.replaceChildren()
      topics(c, x.topics || [], x.now)
      if (x.view) speakers(c, x.view)
      if (x.view) suggestions(c, x.view, x.audio)
    }

    return { render, topics, speakers, suggestions }
  }

  const api = { COLOURS, isGone, talkTimes, colourOf, placeTopics, currentTopic, openSuggestions, create }
  if (typeof module === 'object' && module.exports) module.exports = api
  else globalThis.ListenRail = api
})()
