'use strict'
// The transcript as rows, and the RenderedDocument the overlay kit's notes and selection menu run on.
//
// The kit counts a note's place in a document's text(). Here text() is the words of the rows only, one row after
// another with a virtual "\n" between them (never in the DOM): no times, names or headings, so renaming a speaker or
// a new topic list moves no note. Rows are never virtualised and a filter hides rows, never removes them, so text()
// is the same whatever is shown.
//
// A note's quote is what Claude reads with Discuss, so it says who spoke and when: one line per row,
// "03:12 Ruth: the selected words". The kit's locate() looks for the quote inside text() and would never find such a
// quote, so the page does not hand the kit its document for notes (mountNotes gets no "rendered"): it locates each
// note itself from the anchor's lines (toKitNote) and gives the kit's markNotes a note it can find, the words of
// exactly that place. A note whose lines changed (Transcribe again) does not locate; it still jumps by its time.
//
// Every string goes in as a text node: meeting text never reaches markup.
;(function () {
  const QUOTE_MAX = 4000 // the app refuses a longer quote (it never cuts one)
  const CLICK_MS = 250 // a click on the words plays only when, this long after, it left no selection

  /** "03:12", "1:02:03" from seconds. */
  function mmss(seconds) {
    const t = Math.max(0, Math.floor(Number(seconds) || 0))
    const h = Math.floor(t / 3600)
    const p = (n) => String(n).padStart(2, '0')
    return h ? h + ':' + p(Math.floor((t % 3600) / 60)) + ':' + p(t % 60) : p(Math.floor(t / 60)) + ':' + p(t % 60)
  }

  /**
   * The words as a row shows them: one line (a row's text is one text node; "\n" is the rows' separator). Each
   * whitespace character becomes one space, never collapsed, so offsets into the line's text (search ranges) stay
   * offsets into its words.
   */
  const wordsOf = (text) => String(text == null ? '' : text).replace(/\s/g, ' ')

  /**
   * Where each row's words sit in text(): rows [{ i, words }] in order. starts[k]..ends[k] is row k's words; the
   * virtual "\n" sits at ends[k] (except after the last row).
   */
  function layout(rows) {
    const starts = []
    const ends = []
    let at = 0
    for (let k = 0; k < rows.length; k++) {
      if (k) at += 1
      starts.push(at)
      at += rows[k].words.length
      ends.push(at)
    }
    return { starts, ends, length: at, full: rows.map((r) => r.words).join('\n') }
  }

  /** The row holding an offset (the "\n" after a row belongs to that row), by binary search; -1 with no rows. */
  function rowAt(lay, at) {
    let lo = 0
    let hi = lay.starts.length - 1
    if (hi < 0) return -1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (lay.starts[mid] <= at) lo = mid
      else hi = mid - 1
    }
    return lo
  }

  /**
   * A selection's offsets made tidy: a start on the "\n" after a row moves to the next row's words, an end at a row's
   * very start moves back to the end of the row before, so no row contributes an empty part. Null when nothing is left.
   */
  function tidy(lay, start, end) {
    let s = start
    let e = end
    const ks = rowAt(lay, s)
    if (ks >= 0 && s >= lay.ends[ks] && ks + 1 < lay.starts.length) s = lay.starts[ks + 1]
    const ke = rowAt(lay, e)
    if (ke > 0 && e <= lay.starts[ke]) e = lay.ends[ke - 1]
    if (e > lay.length) e = lay.length
    return e > s ? { start: s, end: e } : null
  }

  /**
   * The quote of text() offsets start..end: "mm:ss Name: words", one line per row, under the app's cap. Past the
   * cap the last rows go and a closing line says how many ("… (3 more lines)"), so a note is never refused for
   * its size. nameOf(row) is the name shown on that row now.
   */
  function quoteOf(rows, lay, start, end, nameOf) {
    const k1 = rowAt(lay, start)
    const k2 = rowAt(lay, Math.max(start, end - 1))
    const lines = []
    for (let k = k1; k <= k2; k++) {
      const from = Math.max(start, lay.starts[k]) - lay.starts[k]
      const to = Math.min(end, lay.ends[k]) - lay.starts[k]
      lines.push(mmss(rows[k].start) + ' ' + nameOf(rows[k]) + ': ' + rows[k].words.slice(from, to))
    }
    let out = lines.join('\n')
    if (out.length <= QUOTE_MAX) return out
    for (let n = lines.length - 1; n > 0; n--) {
      const more = '\n… (' + (lines.length - n) + ' more line' + (lines.length - n > 1 ? 's' : '') + ')'
      out = lines.slice(0, n).join('\n')
      if (out.length + more.length <= QUOTE_MAX) return out + more
    }
    return lines[0].slice(0, QUOTE_MAX - 1) + '…'
  }

  /**
   * Where a note sits in text() now, from its anchor's lines and its quote, or null. Each quote line is
   * "<time> <name>: <part>"; a name may hold ": " itself, so each ": " is tried until the rest fits the row's words as
   * that line's part must (the first line ends the row's words, a middle line is all of them, the last one starts
   * them). A quote cut with "… (N more lines)" locates the lines it kept and its anchor's length covers the rest.
   * Rows that changed (another transcript) locate nothing.
   */
  function locateNote(rows, lay, note) {
    const a = note && note.anchor
    const quote = note && typeof note.quote === 'string' ? note.quote : ''
    if (!a || !quote || !Number.isInteger(a.lineFrom) || !Number.isInteger(a.lineTo) || a.lineTo < a.lineFrom) return null
    const byIndex = new Map(rows.map((r, k) => [r.i, k]))
    const k1 = byIndex.get(a.lineFrom)
    if (k1 === undefined) return null
    const qlines = quote.split('\n').filter((l) => !/^… \(\d+ more lines?\)$/.test(l))
    const n = qlines.length
    if (!n || a.lineFrom + n - 1 > a.lineTo) return null
    let start = null
    let end = null
    for (let j = 0; j < n; j++) {
      const k = byIndex.get(a.lineFrom + j)
      if (k === undefined || k !== k1 + j) return null
      const words = rows[k].words
      const q = qlines[j]
      const first = j === 0
      const last = j === n - 1
      let part = null
      for (let p = q.indexOf(': '); p >= 0; p = q.indexOf(': ', p + 1)) {
        const rest = q.slice(p + 2)
        if (!q.slice(0, p).includes(' ')) continue // "<time> <name>" has a space before the name
        let ok
        if (first && last) ok = rest.length > 0 && words.includes(rest)
        else if (first) ok = words.endsWith(rest)
        else if (last) ok = words.startsWith(rest)
        else ok = rest === words
        if (ok) {
          part = rest
          break
        }
      }
      if (part === null) return null
      // A part inside one line may occur twice there ("yes … yes"): the kit anchor the note was made with says which.
      const within = first && last ? pickOccurrence(words, part, lay.starts[k], a, lay.full) : 0
      if (first) start = lay.starts[k] + (last ? within : words.length - part.length)
      if (last) end = lay.starts[k] + (first ? within + part.length : part.length)
    }
    if (n < a.lineTo - a.lineFrom + 1 && Number.isInteger(a.length) && start + a.length <= lay.length) end = start + a.length
    return end > start ? { start, end } : null
  }

  /**
   * Which occurrence of part in a line's words a note means: the one at the anchor's offset when the text is as it
   * was, else the one its prefix leads into, else the first.
   */
  function pickOccurrence(words, part, base, a, full) {
    const at = []
    for (let p = words.indexOf(part); p >= 0; p = words.indexOf(part, p + 1)) at.push(p)
    if (at.length < 2) return at.length ? at[0] : 0
    if (Number.isInteger(a.at)) {
      const hit = at.find((p) => base + p === a.at)
      if (hit !== undefined) return hit
    }
    if (typeof a.prefix === 'string' && a.prefix) {
      const hit = at.find((p) => full.slice(0, base + p).endsWith(a.prefix))
      if (hit !== undefined) return hit
    }
    return at[0]
  }

  /**
   * What the kit's markNotes gets for a note: the words at the place locateNote found, with a fresh kit anchor, so
   * the kit's own locate finds exactly that place. A note that does not locate goes with an empty quote, which the
   * kit leaves unmarked.
   */
  function toKitNote(kit, rows, lay, note) {
    const at = locateNote(rows, lay, note)
    if (!at) return { id: note.id, quote: '', anchor: null }
    const made = kit.makeAnchor(lay.full, at.start, at.end)
    return { id: note.id, quote: made.quote, anchor: made.anchor }
  }

  /** The words-click rule: play only when the click left no selection (checked CLICK_MS after it). */
  const clickPlays = (selectionText) => !String(selectionText || '').length

  // ---------- the DOM ----------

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
  const hasClass = (e, c) => e && e.nodeType === 1 && (' ' + (e.getAttribute('class') || '') + ' ').includes(' ' + c + ' ')
  const addClass = (e, c) => { if (!hasClass(e, c)) e.setAttribute('class', ((e.getAttribute('class') || '') + ' ' + c).trim()) }
  const dropClass = (e, c) => e.setAttribute('class', (e.getAttribute('class') || '').split(' ').filter((x) => x && x !== c).join(' '))
  const highlightsOf = (doc) => {
    const win = doc.defaultView
    const reg = win && win.CSS && win.CSS.highlights
    return reg && typeof win.Highlight === 'function' ? { reg, Highlight: win.Highlight } : null
  }

  /**
   * The rows in root. opts: { doc, kit, root, nameOf(row) (the name for a quote), on: { play(i), name(i, el),
   * more(i, el), doubt(i, el), clearFilter() }, setTimeout, clearTimeout }.
   * render(rows, { headings, audio }) draws every row: rows [{ i, start, words, label, spk (the speaker filter's key:
   * the shown name, two labels with one confirmed name are one speaker), who, whoClass, gone, goneText, doubt }],
   * headings [{ before: i, title, muted }]. The adapter is .rendered.
   */
  function create(opts) {
    const doc = opts.doc
    const root = opts.root
    const on = opts.on || {}
    const later = opts.setTimeout || setTimeout
    const cancel = opts.clearTimeout || clearTimeout
    let rows = []
    let lay = layout([])
    let rowEls = []
    let textNodes = []
    let filter = null
    let foldEls = []
    let nowK = -1
    let audio = false

    function rowEl(r, k) {
      const words = doc.createTextNode(r.words)
      textNodes[k] = words
      const w = el(doc, 'span', { class: 'w' }, words)
      const tm = el(doc, 'button', { type: 'button', class: 'tm', title: audio ? 'Play from here' : null, 'aria-label': audio ? 'Play from ' + mmss(r.start) : null, disabled: audio ? null : true }, mmss(r.start), audio ? el(doc, 'span', { class: 'pl', 'aria-hidden': 'true' }, ' ▶') : null)
      const who = el(doc, 'button', { type: 'button', class: whoClassOf(r), title: whoTitleOf(r), 'data-label': r.label || null }, r.who)
      const gone = goneEl(r)
      const doubt = doubtEl(r)
      const more = el(doc, 'button', { type: 'button', class: 'more', title: 'Fix or note this line', 'aria-label': 'Line actions' }, '⋯')
      const row = el(doc, 'div', { class: 'ln' + (r.gone ? ' gone' : ''), 'data-i': r.i }, tm, who, w, gone, doubt, more)
      tm.addEventListener('click', () => on.play && on.play(r.i))
      who.addEventListener('click', () => on.name && on.name(r.i, who))
      more.addEventListener('click', () => on.more && on.more(r.i, more))
      let timer = null
      w.addEventListener('click', () => {
        if (!audio) return
        if (timer) cancel(timer)
        timer = later(() => {
          timer = null
          const sel = doc.getSelection ? doc.getSelection() : null
          if (clickPlays(sel && !sel.isCollapsed ? String(sel) : '')) on.play && on.play(r.i)
        }, CLICK_MS)
      })
      w.addEventListener('dblclick', () => {
        if (timer) cancel(timer)
        timer = null
      })
      return row
    }

    const whoClassOf = (r) => ('who ' + (r.whoClass || '') + (Number.isInteger(r.colour) ? ' c' + r.colour : '')).trim()
    const whoTitleOf = (r) => (r.whoClass === 'sg' ? 'Suggested by Claude: not confirmed' : 'Name this speaker')
    const goneEl = (r) => (r.gone ? el(doc, 'span', { class: 'gone-why' }, r.goneText || 'left out') : null)
    function doubtEl(r) {
      if (!r.doubt) return el(doc, 'span', { class: 'doubt-none' })
      const d = el(doc, 'button', { type: 'button', class: 'doubt', title: 'The voice of this line sounds like another speaker', 'aria-label': 'Check the speaker of this line' }, '?')
      d.addEventListener('click', () => on.doubt && on.doubt(r.i, d))
      return d
    }
    const childOf = (e, c) => Array.from(e.childNodes).find((n) => n.nodeType === 1 && hasClass(n, c)) || null

    /**
     * A row changed in place: the name, the left-out mark and reason and the "?" only. The words' text node is never
     * replaced, so a selection in it, the note and search highlights on it and the now row all survive a naming.
     */
    function updateRow(e, r, old) {
      // Only what differs is written: a naming on a 4 h meeting touches hundreds of rows, and every attribute set costs
      // style work in the browser even when the value is the same.
      if (old.who !== r.who || old.whoClass !== r.whoClass || old.colour !== r.colour || old.label !== r.label) {
        const who = childOf(e, 'who')
        if (who) {
          if (old.who !== r.who) who.textContent = r.who
          if (old.whoClass !== r.whoClass || old.colour !== r.colour) who.setAttribute('class', whoClassOf(r))
          if (whoTitleOf(old) !== whoTitleOf(r)) who.setAttribute('title', whoTitleOf(r))
          if (old.label !== r.label) {
            if (r.label) who.setAttribute('data-label', r.label)
            else who.removeAttribute('data-label')
          }
        }
      }
      if (!!old.gone !== !!r.gone) {
        if (r.gone) addClass(e, 'gone')
        else dropClass(e, 'gone')
      }
      if (!!old.gone !== !!r.gone || old.goneText !== r.goneText) {
        const oldGone = childOf(e, 'gone-why')
        if (oldGone) e.removeChild(oldGone)
        const g = goneEl(r)
        if (g) e.insertBefore(g, childOf(e, 'doubt') || childOf(e, 'doubt-none'))
      }
      if (!!old.doubt !== !!r.doubt) {
        const oldDoubt = childOf(e, 'doubt') || childOf(e, 'doubt-none')
        if (oldDoubt) {
          e.insertBefore(doubtEl(r), oldDoubt)
          e.removeChild(oldDoubt)
        }
      }
    }

    function render(next, extra) {
      const x = extra || {}
      audio = !!x.audio
      rows = next.map((r) => Object.assign({}, r, { words: wordsOf(r.words) }))
      lay = layout(rows)
      rowEls = []
      textNodes = []
      nowK = -1
      const before = new Map((x.headings || []).map((h) => [h.before, h]))
      const frag = doc.createDocumentFragment()
      rows.forEach((r, k) => {
        const h = before.get(r.i)
        if (h) frag.appendChild(el(doc, 'div', { class: 'th' + (h.muted ? ' muted' : ''), role: 'heading', 'aria-level': '3' }, h.title))
        const e = rowEl(r, k)
        rowEls.push(e)
        frag.appendChild(e)
      })
      root.replaceChildren(frag)
      foldEls = []
      if (filter) applyFilter()
    }

    /** Replace rows in place (a delta) when their words are unchanged, so offsets and a live selection stay. */
    function patch(changed) {
      const next = []
      // By line index once: a naming sends every row, and a search per row was quadratic on a long meeting.
      const at = new Map(rows.map((r, k) => [r.i, k]))
      for (const r0 of changed) {
        const k = at.has(r0.i) ? at.get(r0.i) : -1
        if (k < 0) return false
        const r = Object.assign({}, r0, { words: wordsOf(r0.words) })
        if (r.words !== rows[k].words || r.start !== rows[k].start) return false // the text changed: the caller redraws everything
        next.push([k, r])
      }
      const same = (a, b) => a.who === b.who && a.whoClass === b.whoClass && a.colour === b.colour && a.gone === b.gone && a.goneText === b.goneText && !!a.doubt === !!b.doubt && a.label === b.label && a.spk === b.spk
      for (const [k, r] of next) {
        const old = rows[k]
        rows[k] = r
        if (!same(old, r)) updateRow(rowEls[k], r, old)
      }
      if (filter) applyFilter()
      return true
    }

    function applyFilter() {
      for (const f of foldEls) f.remove()
      foldEls = []
      let run = 0
      const flush = (k) => {
        if (!run) return
        const n = run
        const f = el(doc, 'button', { type: 'button', class: 'fold', title: 'Show all speakers' }, '· ' + n + ' line' + (n > 1 ? 's' : '') + ' of others ·')
        f.addEventListener('click', () => on.clearFilter && on.clearFilter())
        root.insertBefore(f, k < rowEls.length ? rowEls[k] : null)
        foldEls.push(f)
        run = 0
      }
      rows.forEach((r, k) => {
        const hide = !!filter && r.spk !== filter
        rowEls[k].hidden = hide
        if (hide) run++
        else flush(k)
      })
      flush(rowEls.length)
    }

    function setFilter(label) {
      filter = label || null
      applyFilter()
    }

    function setNow(i) {
      const k = rows.findIndex((r) => r.i === i)
      if (k === nowK) return k >= 0 ? rowEls[k] : null
      if (nowK >= 0 && rowEls[nowK]) dropClass(rowEls[nowK], 'now')
      nowK = k
      if (k >= 0) addClass(rowEls[k], 'now')
      return k >= 0 ? rowEls[k] : null
    }

    /** The text() offset of a DOM boundary point, snapped to the nearest words when it falls on a time or a name. */
    function offsetOf(node, offset) {
      if (!node) return null
      const k = textNodes.indexOf(node)
      if (k >= 0) return lay.starts[k] + Math.min(offset, rows[k].words.length)
      let n = node
      while (n && n !== root && !hasClass(n, 'ln')) n = n.parentNode
      if (n && n !== root) {
        const k2 = rowEls.indexOf(n)
        if (k2 < 0) return null
        const w = textNodes[k2].parentNode
        const kids = n.childNodes
        let before
        if (node === n) before = offset <= kids.indexOf(w)
        else {
          let top = node
          while (top.parentNode !== n) top = top.parentNode
          before = top !== w && kids.indexOf(top) < kids.indexOf(w)
        }
        return before ? lay.starts[k2] : lay.ends[k2]
      }
      if (node === root) {
        const kids = root.childNodes
        for (let c = offset; c < kids.length; c++) {
          const k3 = rowEls.indexOf(kids[c])
          if (k3 >= 0) return lay.starts[k3]
        }
        return lay.length
      }
      return null
    }

    const rendered = {
      root,
      text: () => lay.full,
      selection(given) {
        if (filter) return null // no selection menu while a speaker filter is on: hidden rows would sit in the quote
        const s = given || (doc.getSelection ? doc.getSelection() : null)
        if (!s || !s.rangeCount || s.isCollapsed) return null
        const range = s.getRangeAt(0)
        const a = offsetOf(range.startContainer, range.startOffset)
        const b = offsetOf(range.endContainer, range.endOffset)
        if (a === null || b === null) return null
        const t = tidy(lay, a, b)
        if (!t || !lay.full.slice(t.start, t.end).trim()) return null
        const quote = quoteOf(rows, lay, t.start, t.end, opts.nameOf || ((r) => r.who))
        const made = opts.kit.makeAnchor(lay.full, t.start, t.end)
        const k1 = rowAt(lay, t.start)
        const k2 = rowAt(lay, t.end - 1)
        const anchor = Object.assign({}, made.anchor, { t: rows[k1].start, lineFrom: rows[k1].i, lineTo: rows[k2].i })
        return { start: t.start, end: t.end, text: quote, quote, anchor }
      },
      rangeOf(start, end) {
        if (!rows.length || typeof doc.createRange !== 'function') return null
        const point = (at) => {
          const k = rowAt(lay, at)
          return { node: textNodes[k], offset: Math.min(Math.max(0, at - lay.starts[k]), rows[k].words.length) }
        }
        const a = point(start)
        const b = point(end)
        const r = doc.createRange()
        r.setStart(a.node, a.offset)
        r.setEnd(b.node, b.offset)
        return r
      },
      destroy() {},
    }

    /** Search marks as custom highlights (no element around the text, so a selection survives): hits [{ i, ranges }]. */
    function markHits(hits, current) {
      const hl = highlightsOf(doc)
      if (!hl) return
      const all = new hl.Highlight()
      const cur = new hl.Highlight()
      cur.priority = 1
      const byI = new Map(rows.map((r, k) => [r.i, k]))
      for (const h of hits || []) {
        const k = byI.get(h.i)
        if (k === undefined) continue
        for (const [a, b] of h.ranges || []) {
          const range = rendered.rangeOf(lay.starts[k] + a, lay.starts[k] + b)
          if (range) (h.i === current ? cur : all).add(range)
        }
      }
      hl.reg.set('listen-hit', all)
      hl.reg.set('listen-hit-cur', cur)
    }

    return {
      rendered,
      render,
      patch,
      setFilter,
      filter: () => filter,
      setNow,
      markHits,
      rowOf: (i) => rowEls[rows.findIndex((r) => r.i === i)] || null,
      rows: () => rows,
      layout: () => lay,
      toKitNote: (note) => toKitNote(opts.kit, rows, lay, note),
      locate: (note) => locateNote(rows, lay, note),
    }
  }

  const api = { QUOTE_MAX, CLICK_MS, mmss, wordsOf, layout, rowAt, tidy, quoteOf, locateNote, toKitNote, clickPlays, create }
  if (typeof module === 'object' && module.exports) module.exports = api
  else globalThis.ListenRows = api
})()
