'use strict'
// The speaker box: a popover at the speaker clicked, to name a speaker by ear. The name for every line of the label
// or for this line only, the label's clips to listen to, tick as voice samples or move to someone else, and the
// name's source. Everything applies on click with Undo in a toast: Esc closes the whole window before the page sees
// it, so there is no Save step to lose.
//
// The decisions are DOM-free functions (tested on their own); the host checks every action again (the pass, the
// line, the name, the 5 s, the cap), so nothing here is a permission.
;(function () {
  const MIN_SAMPLE_S = 5 // a clip shorter than this names too few later lines to be worth a sample
  const MAX_TICKS = 3 // samples per person per meeting
  const SHOWN_CLIPS = 8 // and every ticked clip past them, so a tick can always be taken back

  const mmss = (s) => {
    const t = Math.max(0, Math.floor(Number(s) || 0))
    const h = Math.floor(t / 3600)
    const p = (n) => String(n).padStart(2, '0')
    return h ? h + ':' + p(Math.floor((t % 3600) / 60)) + ':' + p(t % 60) : p(Math.floor(t / 60)) + ':' + p(t % 60)
  }
  const labelRow = (view, label) => ((view && view.labels) || []).find((l) => l.label === label) || null
  const suggestionOf = (view, label) => ((view && view.suggested) || []).find((s) => s.label === label) || null

  /** The name shown for a label: its name, "Lena?" for an unconfirmed suggestion, else the label. */
  function shownName(view, label) {
    if (label === 'Me') return 'Me'
    const l = labelRow(view, label)
    if (l && l.name) return l.name
    const s = suggestionOf(view, label)
    return s ? s.name + '?' : label
  }

  /** The footer's source words. */
  function sourceText(view, label) {
    const l = labelRow(view, label)
    if (l && l.name && l.source === 'voice') return 'Recognised by voice' + (typeof l.match === 'number' ? ' (' + l.match.toFixed(2) + ')' : '')
    if (l && l.name) return 'Named by you'
    if (suggestionOf(view, label)) return 'Suggested by Claude: not a name until you confirm it'
    return 'Not named'
  }

  /**
   * The label a line is under now: 'Me' for a Me line or one kept as the person's, the label a moved line went to
   * (found by the name it shows now), else its own; null for a line moved to a name with no label in this meeting.
   */
  function currentLabel(view, line) {
    if (!line) return null
    if (line.label === 'Me' || line.fix === 'me') return 'Me'
    if (line.fix !== 'moved') return line.label || null
    const rows = (view && view.labels) || []
    const to = rows.find((l) => l.label === line.speaker) || rows.find((l) => l.name && line.speaker && l.name.toLowerCase() === line.speaker.toLowerCase())
    return to ? to.label : null
  }

  /** The samples picked for the person a label names, over every label with that name (two labels, one person). */
  function pickedFor(view, label) {
    const l = labelRow(view, label)
    const key = l && l.name ? l.name.toLowerCase() : null
    let n = 0
    for (const row of (view && view.labels) || []) {
      if (row.label !== label && !(key && row.name && row.name.toLowerCase() === key)) continue
      n += ((view.clips && view.clips[row.label]) || []).filter((c) => c.ticked).length
    }
    return n
  }

  /** The clips' head line: why there are no ticks, or how many are picked. */
  function clipsHead(view, label) {
    if (!view.audio) return 'No audio: clips cannot be played.'
    if (!view.recognise) return 'Clips to listen to. Voices are not kept (Settings › This Project › Listen › Recognise voices).'
    if (!view.measured) return 'Clips to listen to. This meeting has no voiceprints: Transcribe again to pick voice samples.'
    const l = labelRow(view, label)
    // A suggestion is not a name: say it once here rather than beside every clip.
    if (!l || !l.name) return 'Clips, longest first. Name this speaker to pick clean ones as voice samples.'
    const picked = pickedFor(view, label)
    return 'Clips, longest first. Tick up to ' + MAX_TICKS + ' clean ones as ' + (l && l.name ? l.name + '\'s' : 'this voice\'s') + ' samples · ' + picked + ' of ' + MAX_TICKS + ' picked' + (picked ? '' : ' (none ticked: the whole speaker is used)')
  }

  /**
   * Whether a clip's Use as sample can be ticked: { show, can, why }. show false: no checkbox at all (voices off, no
   * voiceprints, no audio). A clip under 5 s says so instead of a box; an unnamed speaker has no person to learn; a
   * fourth tick waits for an untick.
   */
  function tickState(view, label, clip) {
    if (!view.audio || !view.recognise || !view.measured) return { show: false }
    if (clip.ticked) return { show: true, can: true }
    // The host's rule, in milliseconds: 5.1 − 0.1 is 4.999… in floating point, and a 5 s clip is long enough.
    const ms = Math.round((clip.end - clip.start) * 1000)
    if (!(ms >= MIN_SAMPLE_S * 1000)) return { show: true, can: false, short: true, why: Math.floor(ms / 1000) + ' s · too short', title: 'Under 5 s: too short to be a clean sample. Play it, or move it to the right speaker.' }
    if (clip.measured === false) return { show: true, can: false, why: 'no voiceprint', title: 'This line has no voiceprint.' }
    const l = labelRow(view, label)
    if (!l || !l.name) return { show: true, can: false, why: 'Name this speaker first', title: 'A sample belongs to a person: name this speaker first.' }
    const picked = pickedFor(view, label)
    if (picked >= MAX_TICKS) return { show: true, can: false, title: 'Untick one to pick another' }
    return { show: true, can: true }
  }

  /**
   * "This line was…": Me first (the person's correction: Me in every re-assign menu), then the meeting's other
   * labels by their shown name, then known names not on a label, then New name…. Each { label, to } where to is
   * what session.fix takes.
   */
  function reassignChoices(view, line) {
    // From where the line is now: a line moved to a name with no label of its own is under none, so every label is
    // offered (its old one too) and only that name is left out.
    const own = currentLabel(view, line)
    const movedTo = line.fix === 'moved' && !own && line.speaker ? line.speaker : null
    const out = []
    if (own !== 'Me' && line.fix !== 'me') out.push({ label: 'Me', to: 'me' })
    const onLabels = new Set()
    for (const l of (view && view.labels) || []) {
      if (l.label === own || l.label === 'Me') continue
      out.push({ label: shownName(view, l.label), to: { label: l.label } })
      if (l.name) onLabels.add(l.name.toLowerCase())
    }
    const ownName = (labelRow(view, own) || {}).name
    const known = ((view && view.known) || []).filter((n) => !onLabels.has(n.toLowerCase()) && n !== ownName && n !== movedTo)
    if (known.length) out.push({ sep: true })
    for (const n of known) out.push({ label: n, to: { name: n } })
    out.push({ sep: true }, { label: 'New name…', newName: true })
    return out
  }

  /** The clips listed: the host's (longest first, at most 8), with each line's first words. */
  function clipRows(view, label) {
    const byI = new Map(((view && view.lines) || []).map((l) => [l.i, l]))
    const all = (view.clips && view.clips[label]) || []
    return all.filter((c, k) => k < SHOWN_CLIPS || c.ticked).map((c) => Object.assign({}, c, { text: (byI.get(c.i) || {}).text || '' }))
  }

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
  const btn = (doc, label, cls, fn, attrs) => {
    const b = el(doc, 'button', Object.assign({ type: 'button', class: cls || null }, attrs || {}), label)
    b.addEventListener('click', fn)
    return b
  }

  /** The anchor's box, or null when it has none: gone from the page (a redrawn rail, a closed menu) measures 0 × 0. */
  function rectOf(anchor) {
    const r = anchor && typeof anchor.getBoundingClientRect === 'function' ? anchor.getBoundingClientRect() : null
    return r && (r.width > 0 || r.height > 0) ? r : null
  }

  /**
   * Puts a popover under (or above) the element clicked, inside the window. An anchor that left the page has no place
   * to go by: the popover is centred, never pinned to the frame's top-left corner over the player.
   */
  function place(doc, pop, anchor) {
    doc.body.appendChild(pop)
    const win = doc.defaultView || {}
    const w = pop.offsetWidth || 420
    const h = pop.offsetHeight || 300
    const vw = win.innerWidth || 1000
    const vh = win.innerHeight || 800
    const r = rectOf(anchor)
    if (!r) {
      pop.style.left = Math.max(8, Math.round((vw - w) / 2)) + 'px'
      pop.style.top = Math.max(8, Math.round((vh - h) / 3)) + 'px'
      return
    }
    pop.style.left = Math.max(8, Math.min(vw - w - 8, r.left)) + 'px'
    pop.style.top = (r.bottom + h + 8 < vh ? r.bottom + 6 : Math.max(8, r.top - h - 6)) + 'px'
  }

  /** Every element under n, in document order. */
  function* walk(n) {
    for (const c of Array.from(n.childNodes || [])) {
      if (c.nodeType !== 1) continue
      yield c
      yield* walk(c)
    }
  }
  /** What a control in the box is, across a redraw: its clip row, its tag and its text or type. */
  function controlKey(e, top) {
    let row = e
    while (row && row !== top && !(row.getAttribute && row.getAttribute('data-i') !== null)) row = row.parentNode
    const i = row && row !== top && row.getAttribute ? row.getAttribute('data-i') : ''
    const tag = String(e.tagName || '').toUpperCase()
    return i + '|' + tag + '|' + (tag === 'INPUT' ? e.getAttribute('type') : e.textContent)
  }

  /**
   * The box. opts: { doc, on: { name(x), fix(x), tick(x), forget(x), playClip(i), toast(text) }, pass() }.
   * open(view, label, lineIndex | null, anchor, { playing }) draws it (Me has no box: a toast says why);
   * menu(view, line, anchor) is the row's "This line was…" list. close() removes both. pass() is the transcript shown
   * now: a box or menu opened on another one sends nothing (its line numbers name other lines there).
   */
  function create(opts) {
    const doc = opts.doc
    const on = opts.on || {}
    const passNow = typeof opts.pass === 'function' ? opts.pass : () => undefined
    // The view as it is now: a "Not this speaker…" list stays open across a redraw, so what it opens next reads this.
    const viewNow = typeof opts.view === 'function' ? opts.view : () => null
    let pop = null
    let menuEl = null
    let current = null

    function close() {
      if (pop) pop.remove()
      if (menuEl) menuEl.remove()
      pop = null
      menuEl = null
      current = null
    }

    /** A click on a box or menu opened on another transcript: nothing is sent, and the person is told why. */
    function stale(pass) {
      if (typeof opts.pass !== 'function' || pass === passNow()) return false
      close()
      on.toast && on.toast('The transcript changed since this opened: open it again.')
      return true
    }

    function menu(view, line, anchor, after) {
      if (menuEl) menuEl.remove()
      const pass = view && view.pass
      const m = el(doc, 'div', { class: 'menu', role: 'menu', 'aria-label': 'This line was' }, el(doc, 'div', { class: 'lbl' }, 'This line was…'))
      for (const c of reassignChoices(view, line)) {
        if (c.sep) {
          m.appendChild(el(doc, 'div', { class: 'sep', role: 'separator' }))
          continue
        }
        m.appendChild(btn(doc, c.label, '', () => {
          if (stale(pass)) return
          close()
          if (c.newName) {
            // From the speaker the line is under now; a line moved to a name with no speaker here is named alone.
            const v = viewNow() || view
            const ln = ((v && v.lines) || []).find((l) => l.i === line.i) || line
            const own = currentLabel(v, ln)
            if (own) open(v, own, ln.i, anchor, { newName: true })
            else openLine(v, ln, anchor)
          } else on.fix && on.fix({ index: line.i, to: c.to })
          if (after) after()
        }, { role: 'menuitem' }))
      }
      menuEl = m
      place(doc, m, anchor)
      return m
    }

    /** New name… for a line under no speaker of this meeting (moved to a name alone): it names that line only. */
    function openLine(view, line, anchor) {
      close()
      const pass = view && view.pass
      const box = el(doc, 'div', { class: 'pop box', role: 'dialog', 'aria-label': 'Name this line' })
      box.appendChild(el(doc, 'h3', {}, 'This line', el(doc, 'span', { class: 'subtle' }, '  · now ' + String(line.speaker || ''))))
      const input = el(doc, 'input', { type: 'text', placeholder: 'Name, e.g. Tomas', 'aria-label': 'Name', maxlength: '80' })
      const err = el(doc, 'p', { class: 'cc-error-line', role: 'alert', hidden: true })
      const apply = () => {
        if (stale(pass)) return
        const name = String(input.value || '').trim()
        if (!name) {
          err.textContent = 'Type a name first.'
          err.hidden = false
          input.focus()
          return
        }
        close()
        on.name && on.name({ index: line.i, name })
      }
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          apply()
        }
      })
      box.appendChild(el(doc, 'div', { class: 'nm' }, input))
      box.appendChild(el(doc, 'div', { class: 'apply' }, btn(doc, 'This line only', 'cc-primary', apply)))
      box.appendChild(err)
      box.appendChild(el(doc, 'div', { class: 'foot' }, el(doc, 'span', { class: 'grow' }), btn(doc, 'Close', 'cc-ghost', close)))
      pop = box
      current = { label: null, lineIndex: line.i, anchor, o: {}, typed: null, input, list: null, pass }
      place(doc, box, anchor)
      input.focus()
      return box
    }

    /** The box's content for one speaker; sets `current`. */
    function build(view, label, lineIndex, anchor, x) {
      const pass = view && view.pass
      current = { label, lineIndex, anchor, o: x, typed: typeof x.value === 'string' ? x.value : null, input: null, list: null, pass }
      const l = labelRow(view, label)
      const shown = shownName(view, label)
      const sug = suggestionOf(view, label)
      const count = ((view && view.lines) || []).filter((ln) => ln.label === label && !ln.fix).length
      const box = el(doc, 'div', { class: 'pop box', role: 'dialog', 'aria-label': 'Speaker ' + shown })
      box.appendChild(el(doc, 'h3', {}, shown, shown !== label ? el(doc, 'span', { class: 'subtle' }, '  · ' + label) : null))
      box.appendChild(el(doc, 'div', { class: 'src' }, sourceText(view, label)))
      const listId = 'known-names'
      const input = el(doc, 'input', { type: 'text', list: listId, placeholder: 'Name, e.g. Tomas', 'aria-label': 'Name', maxlength: '80' })
      input.value = typeof x.value === 'string' ? x.value : x.newName ? '' : l && l.name ? l.name : sug ? sug.name : ''
      input.addEventListener('input', () => {
        if (current) current.typed = input.value
      })
      const known = el(doc, 'datalist', { id: listId }, ...((view && view.known) || []).map((n) => el(doc, 'option', { value: n })))
      box.appendChild(el(doc, 'div', { class: 'nm' }, input, known))
      current.input = input
      const err = el(doc, 'p', { class: 'cc-error-line', role: 'alert', hidden: true })
      const apply = (every) => {
        if (stale(pass)) return
        const name = String(input.value || '').trim()
        if (!name) {
          err.textContent = 'Type a name first.'
          err.hidden = false
          input.focus()
          return
        }
        close()
        if (every) on.name && on.name({ label, name })
        else on.name && on.name({ index: lineIndex, name })
      }
      const every = btn(doc, 'Every line of ' + label + ' (' + count + ')', x.newName ? '' : 'cc-primary', () => apply(true))
      const only = lineIndex !== null && lineIndex !== undefined ? btn(doc, 'This line only', x.newName ? 'cc-primary' : '', () => apply(false)) : null
      box.appendChild(el(doc, 'div', { class: 'apply' }, every, only))
      box.appendChild(err)
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          apply(!(x.newName && only))
        }
      })
      if (view.audio) {
        box.appendChild(el(doc, 'div', { class: 'subtle small head' }, clipsHead(view, label)))
        const list = el(doc, 'div', { class: 'clips' })
        for (const c of clipRows(view, label)) {
          const ts = tickState(view, label, c)
          let tick = null
          if (ts.show && ts.short) tick = el(doc, 'span', { class: 'short', title: ts.title }, ts.why)
          else if (ts.show) {
            const cb = el(doc, 'input', { type: 'checkbox', disabled: ts.can ? null : true })
            cb.checked = !!c.ticked
            cb.addEventListener('change', () => {
              if (stale(pass)) return
              on.tick && on.tick({ index: c.i, on: !!cb.checked })
            })
            tick = el(doc, 'label', { title: ts.title || null }, cb, ts.why === 'no voiceprint' && !c.ticked ? ts.why : 'Use as sample')
          }
          const row = el(doc, 'div', { class: 'clip' + (x.playing === c.i ? ' playing' : ''), 'data-i': c.i },
            btn(doc, '▶', 'cc-icon', () => on.playClip && on.playClip(c.i), { title: 'Play this clip (pauses the meeting)', 'aria-label': 'Play the clip at ' + mmss(c.start) }),
            el(doc, 'span', { class: 'subtle' }, mmss(c.start)),
            el(doc, 'span', { class: 'cw', title: c.text }, c.text),
            tick || el(doc, 'span'),
            null)
          const not = btn(doc, 'Not this speaker…', '', () => {
            const line = ((view && view.lines) || []).find((ln) => ln.i === c.i)
            if (line) menu(view, line, not, null)
          })
          row.appendChild(not)
          list.appendChild(row)
        }
        box.appendChild(list)
        current.list = list
      }
      box.appendChild(el(doc, 'div', { class: 'foot' },
        el(doc, 'span', { class: 'grow subtle small' }, 'Everything here applies on click; Undo is in the toast.'),
        l && l.name ? btn(doc, 'Forget this name', 'cc-danger', () => {
          if (stale(pass)) return
          close()
          on.forget && on.forget({ label })
        }) : null,
        btn(doc, 'Close', 'cc-ghost', close)))
      return box
    }

    function open(view, label, lineIndex, anchor, o) {
      close()
      const x = o || {}
      if (label === 'Me') {
        on.toast && on.toast('“Me” is your microphone. A wrong line: its ⋯ › Not me: the call\'s echo')
        return null
      }
      const box = build(view, label, lineIndex, anchor, x)
      pop = box
      place(doc, box, anchor)
      if (!current.input.value || x.newName) current.input.focus()
      return box
    }

    /**
     * The view changed (a name held, a tick landed or was refused, another window named someone): the open box is drawn
     * again from it in place. The same element stays where it is with what the person typed, its clip list's scroll,
     * the control that had the focus, and a "Not this speaker…" list open beside it.
     */
    function refresh(view, extra) {
      if (!pop || !current || current.label === null) return null
      const c = current
      const active = doc.activeElement
      let key = null
      for (const e of walk(pop)) if (e === active) key = controlKey(e, pop)
      const scroll = c.list ? c.list.scrollTop : 0
      const o = Object.assign({}, c.o, extra || {})
      if (typeof c.typed === 'string') o.value = c.typed
      else delete o.value
      const fresh = build(view, c.label, c.lineIndex, c.anchor, o)
      pop.setAttribute('aria-label', fresh.getAttribute('aria-label'))
      pop.replaceChildren(...Array.from(fresh.childNodes))
      if (current.list) current.list.scrollTop = scroll
      if (key) for (const e of walk(pop)) if (controlKey(e, pop) === key) {
        e.focus()
        break
      }
      return pop
    }

    /** The clip playing changed (the player's clip): mark its row. */
    function playing(i) {
      if (!pop) return
      for (const c of walk(pop)) {
        const cls = c.getAttribute('class') || ''
        if (/(^| )clip( |$)/.test(cls)) c.setAttribute('class', 'clip' + (String(i) === c.getAttribute('data-i') ? ' playing' : ''))
      }
    }

    return { open, menu, close, refresh, playing, isOpen: () => !!pop || !!menuEl, current: () => current }
  }

  const api = { MIN_SAMPLE_S, MAX_TICKS, shownName, currentLabel, pickedFor, sourceText, clipsHead, tickState, reassignChoices, clipRows, create }
  if (typeof module === 'object' && module.exports) module.exports = api
  else globalThis.ListenBox = api
})()
