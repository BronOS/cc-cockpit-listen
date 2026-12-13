'use strict'
// The meeting window's page: it mounts the bar (player, search, speaker filter, Notes, Ask, ⋯), the rail, the
// Summary card, the rows and the kit's drawer, selection menu, notes and Ask, and wires them to the session (the one
// module that talks to the host) and the player. It never posts to the host itself.
//
// Rules kept here: the person's scroll stops the read-along until Back to or the next play; search hides nothing;
// keys (Space, the arrows, Cmd+F or /, Enter and Shift+Enter in the search) act only outside fields, buttons and
// popovers, and Esc is the app's (it closes the window before the page sees it, so there is no Save step anywhere:
// naming applies on click, with Undo in a toast). Sound starts only from the person's click or key, called inside
// that handler (a browser starts audio only in a gesture).
;(function () {
  const TOAST_MS = 4000
  const UNDO_MS = 8000
  const FLASH_MS = 1200
  const STEP_S = 5

  const mmss = (s) => {
    const t = Math.max(0, Math.floor(Number(s) || 0))
    const h = Math.floor(t / 3600)
    const p = (n) => String(n).padStart(2, '0')
    return h ? h + ':' + p(Math.floor((t % 3600) / 60)) + ':' + p(t % 60) : p(Math.floor(t / 60)) + ':' + p(t % 60)
  }

  /**
   * What a key does in the window, or null to leave it alone: 'search' (Cmd/Ctrl+F anywhere, / outside a field),
   * 'toggle' (Space), 'back5' / 'fwd5' (the arrows), 'prevLine' / 'nextLine' (Shift+arrows). ctx: { field (focus in an
   * input, textarea, select or contenteditable), control (a button, checkbox or link has focus), popup (a popover,
   * menu or the drawer has focus), selection (a live text selection) }.
   */
  function keyAction(e, ctx) {
    const k = e.key
    if ((e.metaKey || e.ctrlKey) && !e.altKey && (k === 'f' || k === 'F')) return 'search'
    if (e.metaKey || e.ctrlKey || e.altKey) return null
    if (ctx.field || ctx.popup) return null
    if (k === '/') return 'search'
    if (ctx.control) return null // Space and arrows on a focused button are the button's
    if (k === ' ' || k === 'Spacebar') return e.shiftKey ? null : 'toggle'
    if (k === 'ArrowLeft' || k === 'ArrowRight') {
      if (e.shiftKey) return ctx.selection ? null : k === 'ArrowLeft' ? 'prevLine' : 'nextLine' // with a selection, Shift+arrow extends it
      return k === 'ArrowLeft' ? 'back5' : 'fwd5'
    }
    return null
  }

  /** The naming actions: their answers carry an Undo when they changed something. */
  const NAMING_KINDS = ['name', 'forget', 'fix', 'tick', 'reject']

  /** The search count line. */
  function countText(query, count, at, hidden) {
    if (!String(query || '').trim()) return ''
    // Every hit is under other speakers: the speaker filter hides them, the query is fine.
    if (!count && hidden > 0) return hidden + (hidden === 1 ? ' hit' : ' hits') + ' hidden by the filter'
    if (!count) return 'No line has all of: ' + String(query).trim()
    return (at >= 0 ? at + 1 : 0) + ' of ' + count
  }

  /** A row as the rows draw it, from a view or draft line. */
  function rowOf(line, view, shownName, isGone, colourOf, labelOf) {
    const draft = !view
    let who
    let cls = ''
    // A line the voice check left out of a voice-named label keeps "Speaker N" in the transcript while its label's other
    // lines carry the name. That needs no fresh match (the host's doubt does, so it is gone with Recognise voices off or
    // after Forget all): the line's own speaker is its label while the label shows a name.
    const labelName = !draft && line.label ? shownName(line.label) : ''
    const left = !draft && !line.fix && line.label !== 'Me' && ((line.doubt && line.doubt.why === 'left') || (line.speaker === line.label && !!labelName && labelName !== line.label && !/\?$/.test(labelName)))
    if (draft) who = line.speaker || ''
    else if (line.label === 'Me' || line.fix === 'me') who = 'Me'
    else if (left) {
      // It is the label's, as the transcript says, with its "?".
      who = /^Speaker \d+$/.test(String(line.speaker || '')) ? line.speaker : line.label
      cls = 'un'
    } else if (line.speaker && line.speaker !== line.label) who = line.speaker
    else {
      who = shownName(line.label)
      if (/\?$/.test(who)) cls = 'sg'
      else if (who === line.label) cls = 'un'
    }
    const gone = !draft && isGone(line)
    const as = gone && line.echo && line.echo.as ? shownName(line.echo.as) : ''
    return {
      i: line.i,
      start: line.start,
      words: line.text,
      label: line.label || null,
      spk: cls === 'sg' ? line.label : who,
      who,
      whoClass: cls,
      gone,
      goneText: gone ? 'left out: the call\'s echo' + (as && as !== 'Me' ? ' (' + as.replace(/\?$/, '') + '\'s voice)' : '') : '',
      doubt: !draft && (!!line.doubt || left) && !gone,
      colour: !draft && colourOf ? colourOf(view, (labelOf ? labelOf(view, line) : line.fix === 'me' ? 'Me' : null) || line.label) : null,
    }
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
  const btn = (doc, label, cls, fn, attrs) => {
    const b = el(doc, 'button', Object.assign({ type: 'button', class: cls || null }, attrs || {}), label)
    b.addEventListener('click', fn)
    return b
  }
  const setClass = (e, cls, on) => {
    const list = (e.getAttribute('class') || '').split(' ').filter((c) => c && c !== cls)
    if (on) list.push(cls)
    e.setAttribute('class', list.join(' '))
  }

  /**
   * Mounts the window. deps: { doc, win, panel, kit, session, player, logic, Rows, Box, Summary, Rail, setTimeout,
   * clearTimeout }. Returns the parts, for tests.
   */
  function mount(deps) {
    const { doc, panel, kit, session, player, logic, Rows, Box, Summary, Rail } = deps
    const win = deps.win || doc.defaultView || {}
    const later = deps.setTimeout || setTimeout
    const cancel = deps.clearTimeout || clearTimeout

    // ---------- the frame ----------
    const root = el(doc, 'div', { class: 'lw', 'data-play': 'none', 'data-underruns': '0' })
    const playBtn = btn(doc, '▶', 'cc-icon play', () => togglePlay(), { title: 'Play (Space)', 'aria-label': 'Play' })
    const timeEl = el(doc, 'span', { class: 'time' }, '00:00')
    const fill = el(doc, 'div', { class: 'fill' })
    const knob = el(doc, 'div', { class: 'knob' })
    const ticks = el(doc, 'div', { class: 'ticks', 'aria-hidden': 'true' })
    const scrub = el(doc, 'div', { class: 'scrub', role: 'slider', tabindex: '0', 'aria-label': 'Position', 'aria-valuemin': '0', 'aria-valuenow': '0' }, el(doc, 'div', { class: 'track' }, fill, knob), ticks)
    const player_ = el(doc, 'div', { class: 'player' }, playBtn, timeEl, scrub)
    const q = el(doc, 'input', { type: 'search', class: 'q', placeholder: 'Search this meeting', 'aria-label': 'Search this meeting', maxlength: '200' })
    const cnt = el(doc, 'span', { class: 'cnt', role: 'status' })
    const prev = btn(doc, '˄', 'cc-icon', () => step(-1), { title: 'Previous hit (Shift+Enter)', 'aria-label': 'Previous hit' })
    const next = btn(doc, '˅', 'cc-icon', () => step(1), { title: 'Next hit (Enter)', 'aria-label': 'Next hit' })
    const qx = btn(doc, '✕', 'cc-icon', () => clearSearch(), { title: 'Clear the search', 'aria-label': 'Clear the search' })
    const spk = el(doc, 'select', { class: 'spk', 'aria-label': 'Speaker filter' })
    const topicsBtn = btn(doc, 'Topics ▾', 'narrow-only', (e) => narrowMenu('topics', topicsBtn))
    const speakersBtn = btn(doc, 'Speakers ▾', 'narrow-only', (e) => narrowMenu('speakers', speakersBtn))
    const notesBtn = btn(doc, 'Notes', '', () => toggleDrawer('notes'), { 'aria-pressed': 'false' })
    const askBtn = btn(doc, 'Ask', '', () => toggleDrawer('ask'), { 'aria-pressed': 'false' })
    const moreBtn = btn(doc, '⋯', 'cc-icon', () => moreMenu(), { title: 'More', 'aria-label': 'More actions', 'aria-haspopup': 'menu' })
    const bar = el(doc, 'div', { class: 'bar' }, player_, el(doc, 'div', { class: 'search' }, q, cnt, prev, next, qx), spk, topicsBtn, speakersBtn, el(doc, 'span', { class: 'grow' }), notesBtn, askBtn, moreBtn)
    const notice = el(doc, 'div', { class: 'banner noaudio', hidden: true }, 'No audio: me.wav and them.wav are not in the meeting\'s folder. Reading, naming and Claude still work.')
    const stopped = el(doc, 'div', { class: 'banner err', role: 'alert', hidden: true })
    const status = el(doc, 'div', { class: 'status' })
    const rail = el(doc, 'nav', { class: 'rail', 'aria-label': 'Topics and speakers' })
    const card = el(doc, 'div', { class: 'card-host' })
    const col = el(doc, 'div', { class: 'col', role: 'document', 'aria-label': 'Transcript' })
    const pill = btn(doc, '↓ Back to 00:00', 'pill cc-primary', () => back(), { hidden: true })
    const main = el(doc, 'main', { class: 'main' }, el(doc, 'div', { class: 'inner' }, card, col))
    const drawerHost = el(doc, 'div', { class: 'drawer-host' })
    root.appendChild(bar)
    root.appendChild(notice)
    root.appendChild(stopped)
    root.appendChild(status)
    root.appendChild(el(doc, 'div', { class: 'body' }, rail, main, pill))
    root.appendChild(drawerHost)
    doc.body.appendChild(root)

    // ---------- state ----------
    let st = null // session.state()
    let fstate = logic.followState(undefined, { type: 'tick' })
    let hits = { lines: [], topics: [], count: 0 }
    let hitList = [] // [{ i } | { topic }] in time order
    let hitAt = -1
    let topics = []
    let notesState = null
    let canWrite = false
    let drawer = null
    let notes = null
    let ask = null
    let menu = null
    let pendingConfirm = new Map() // req -> { label, anchor }: Confirm opens the box once the name holds
    let pos = 0

    const view = () => (st && st.view) || null
    const sessionPass = () => {
      const s = session.state()
      return s && s.view ? s.view.pass : undefined
    }
    const draft = () => !!(st && st.meeting && st.meeting.kind === 'draft')
    const lines = () => (view() ? view().lines : st && st.draft ? st.draft.lines : [])
    const shownName = (label) => Box.shownName(view(), label)
    const hasAudio = () => !!(st && st.audio && st.audio.ok !== false) && player.state().play !== 'none'

    // ---------- toasts (Undo lives here) ----------
    let toastEl = null
    let toastTimer = null
    function toast(text, o) {
      const x = o || {}
      if (toastEl) toastEl.remove()
      if (toastTimer) cancel(toastTimer)
      toastEl = el(doc, 'div', { class: 'toast' + (x.error ? ' err' : ''), role: x.error ? 'alert' : 'status' }, el(doc, 'span', {}, text), x.undo ? btn(doc, 'Undo', 'cc-ghost', () => {
        hideToast()
        x.undo()
      }) : null)
      doc.body.appendChild(toastEl)
      toastTimer = later(hideToast, x.undo ? UNDO_MS : TOAST_MS)
    }
    function hideToast() {
      if (toastEl) toastEl.remove()
      toastEl = null
    }

    // ---------- rows, card, rail, box ----------
    const rows = Rows.create({
      doc,
      kit,
      root: col,
      nameOf: (r) => r.who.replace(/\?$/, ''),
      setTimeout: later,
      clearTimeout: cancel,
      on: {
        play: (i) => playLine(i),
        name: (i, anchor) => openBox(i, anchor),
        doubt: (i, anchor) => openBox(i, anchor),
        more: (i, anchor) => lineMenu(i, anchor),
        clearFilter: () => setFilter(''),
      },
    })
    const sum = Summary.create({
      doc,
      kit,
      root: card,
      nameOfLabel: (l) => shownName(l).replace(/\?$/, ''),
      on: {
        seek: (t) => playAt(t),
        prepare: () => session.prepare(),
        cancel: () => session.cancel(),
        note: (quote, anchor) => addNote(quote, anchor),
      },
    })
    const railer = Rail.create({
      doc,
      shownName,
      on: {
        topic: (t) => playAt(t),
        speaker: (label, anchor) => box.open(view(), label, null, anchor, { playing: player.state().clip }),
        confirm: (s, anchor) => pendingConfirm.set(session.name({ label: s.label, name: s.name }), { label: s.label, anchor }),
        reject: (s) => session.reject({ label: s.label, name: s.name }),
        clue: (i) => playLine(i),
      },
    })
    const box = Box.create({
      doc,
      // The transcript the session sends with now (its state, which may be ahead of what the page drew).
      pass: () => sessionPass(),
      view: () => view(),
      on: {
        name: (x) => session.name(x),
        fix: (x) => session.fix(x),
        tick: (x) => session.tick(x),
        forget: (x) => session.forget(x),
        playClip: (i) => player.playClip(i),
        toast: (t) => toast(t),
      },
    })

    function openBox(i, anchor) {
      if (draft() || !view() || !canWrite) return
      const line = view().lines.find((l) => l.i === i)
      if (!line) return
      const label = Box.currentLabel(view(), line)
      if (!label) return toast('This line was moved to ' + line.speaker + ', who has no speaker of their own here: ⋯ › Undo the fix to change it.')
      box.open(view(), label, i, anchor, { playing: player.state().clip })
    }

    function drawRows() {
      const v = view()
      topics = Rail.placeTopics(st && st.analysis, lines(), logic.lineAt)
      rows.render(lines().map((l) => rowOf(l, v, shownName, Rail.isGone, Rail.colourOf, Box.currentLabel)), { audio: hasAudio(), headings: topics })
      topicsBtn.hidden = !topics.length // no analysis yet: the rail's narrow menu would be empty
      if (st && st.draft && !v) setClass(col, 'draft', true)
      markNotes()
      runSearch(false)
    }

    function drawRail() {
      railer.render(rail, { topics, now: pos, view: view(), audio: hasAudio() })
      rail.hidden = !rail.childNodes.length
    }

    function drawCard() {
      sum.render({ kind: st && st.meeting ? st.meeting.kind : 'transcript', prep: st && st.prep, analysis: st && st.analysis, notes: notesState ? notesState.notes : [] })
    }

    function drawFilter() {
      const keep = spk.value
      const names = []
      const seen = new Set()
      for (const r of rows.rows()) if (r.spk && !seen.has(r.spk)) seen.add(r.spk), names.push({ value: r.spk, text: r.who })
      spk.replaceChildren(el(doc, 'option', { value: '' }, 'All speakers'), ...names.map((n) => el(doc, 'option', { value: n.value }, n.text)))
      spk.value = seen.has(keep) ? keep : ''
      if (spk.value !== keep) setFilter('')
    }

    function drawBar() {
      const p = player.state()
      const none = !hasAudio()
      player_.hidden = none
      notice.hidden = !(st && st.audio && st.audio.ok === false)
      playBtn.textContent = p.play === 'playing' || p.play === 'loading' ? '❚❚' : '▶'
      playBtn.setAttribute('aria-label', p.play === 'playing' ? 'Pause' : 'Play')
      root.setAttribute('data-play', p.play)
      root.setAttribute('data-underruns', String(p.underruns || 0))
      stopped.replaceChildren()
      stopped.hidden = p.play !== 'stopped'
      if (p.play === 'stopped') {
        stopped.appendChild(el(doc, 'span', { class: 'grow' }, p.message || 'Stopped'))
        stopped.appendChild(btn(doc, 'Try again', '', () => player.play()))
      }
      drawTicks()
    }

    /** The recording's length: the player's, which grows past the state's with a recording still being written. */
    function length() {
      const p = typeof player.length === 'function' ? player.length() : 0
      return (Number.isFinite(p) && p > 0 ? p : 0) || (st && st.meeting && st.meeting.seconds) || (st && st.audio && st.audio.seconds) || 0
    }
    function drawTicks() {
      const dur = length()
      ticks.replaceChildren()
      if (!dur) return
      for (const tp of topics) ticks.appendChild(el(doc, 'span', { class: 'tt', style: 'left:' + ((100 * tp.t) / dur).toFixed(3) + '%', title: tp.title }))
      const byI = new Map(lines().map((l) => [l.i, l]))
      for (const h of hits.lines) {
        const l = byI.get(h.i)
        if (l) ticks.appendChild(el(doc, 'span', { class: 'hit', style: 'left:' + ((100 * l.start) / dur).toFixed(3) + '%' }))
      }
    }

    function drawPosition(t) {
      pos = t
      const dur = length()
      timeEl.textContent = mmss(t) + (dur ? ' / ' + mmss(dur) : '')
      const pct = dur ? Math.min(100, (100 * t) / dur) : 0
      fill.style.width = pct + '%'
      knob.style.left = pct + '%'
      scrub.setAttribute('aria-valuenow', String(Math.floor(t)))
      scrub.setAttribute('aria-valuetext', mmss(t))
      pill.textContent = '↓ Back to ' + mmss(t)
    }

    function drawAll() {
      drawRows()
      drawFilter()
      drawRail()
      drawCard()
      drawBar()
      drawPosition(pos)
      moreBtn.hidden = false
    }

    // ---------- notes ----------
    function markNotes() {
      if (!notesState) return
      kit.markNotes(rows.rendered, notesState.notes.map((n) => rows.toKitNote(n)))
    }
    function addNote(quote, anchor) {
      if (!panel.notes) return
      Promise.resolve(panel.notes.add({ quote, anchor, text: '' })).then(() => toast('Note added · it goes to Claude with Discuss, then leaves the list'), (e) => toast(String((e && e.message) || 'The note was not added.'), { error: true }))
    }
    /** A row the speaker filter hides is shown again (the filter cleared) before a jump to it. */
    function unhide(i) {
      const f = rows.filter()
      if (!f) return
      const r = rows.rows().find((x) => x.i === i)
      if (r && r.spk !== f) setFilter('')
    }
    function focusNote(note) {
      const at = rows.locate(note)
      if (at) {
        const hit = rows.rows()[Rows.rowAt(rows.layout(), at.start)]
        if (hit) unhide(hit.i)
        // The kit flashes the marked words and scrolls to them; the row flashes too, so a click always shows where.
        kit.focusNote(rows.rendered, note.id)
        const r = rows.rows()[Rows.rowAt(rows.layout(), at.start)]
        if (r) flash(r.i)
        return
      }
      // A note whose lines changed (Transcribe again): it still jumps by its time.
      const t = note && note.anchor && Number.isFinite(note.anchor.t) ? note.anchor.t : null
      if (t === null) return
      const k = logic.lineAt(lines(), t)
      if (k < 0) return
      unhide(lines()[k].i)
      flash(lines()[k].i)
    }
    function flash(i) {
      const r = rows.rowOf(i)
      if (!r) return
      if (typeof r.scrollIntoView === 'function') r.scrollIntoView({ block: 'center' })
      setClass(r, 'flash', true)
      later(() => setClass(r, 'flash', false), FLASH_MS)
    }

    // ---------- playing and following ----------
    function follow(type, extra) {
      fstate = logic.followState(fstate, Object.assign({ type }, extra || {}))
      pill.hidden = !fstate.pill
    }
    function togglePlay() {
      const p = player.state().play
      if (p === 'playing' || p === 'loading') {
        player.pause()
        follow('pause')
      } else {
        player.play()
        follow('play')
      }
    }
    function playLine(i) {
      if (!hasAudio()) return toast('No audio for this meeting')
      player.playLine(i)
      follow('play')
    }
    function playAt(t) {
      if (!hasAudio()) {
        const k = logic.lineAt(lines(), t)
        if (k >= 0) flash(lines()[k].i)
        return
      }
      player.play(t)
      follow('play')
    }
    function seekBy(d) {
      player.seek(Math.max(0, player.position() + d))
      follow('seek')
    }
    function stepLine(d) {
      const ls = lines()
      if (!ls.length) return
      const k = Math.max(0, Math.min(ls.length - 1, logic.lineAt(ls, player.position()) + d))
      // A seek either way: while playing the player plays from there after its 150 ms debounce, so a held Shift+arrow
      // moves the position line by line and asks for sound once, never a part per key repeat.
      player.seek(ls[k].start)
      follow('seek')
    }
    function back() {
      follow('back')
      const r = rows.rowOf(lines()[Math.max(0, logic.lineAt(lines(), player.position()))]?.i)
      if (r && typeof r.scrollIntoView === 'function') r.scrollIntoView({ block: 'center' })
    }
    function onPosition(x) {
      drawPosition(x.t)
      const k = x.line
      const i = k >= 0 && lines()[k] ? lines()[k].i : -1
      const row = rows.setNow(i)
      const sel = doc.getSelection ? doc.getSelection() : null
      const selecting = sel && !sel.isCollapsed && String(sel).length > 0
      if (row && fstate.follow && !selecting && !box.isOpen() && typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'center', behavior: 'smooth' })
      const cur = Rail.currentTopic(topics, x.t)
      if (cur !== lastTopic) {
        lastTopic = cur
        drawRail()
      }
    }
    let lastTopic = -1
    // The person's own scrolling stops the read-along; scroll events are not used (our scrollIntoView fires them).
    const userScroll = () => follow('userScroll')
    main.addEventListener('wheel', userScroll, { passive: true })
    main.addEventListener('touchmove', userScroll, { passive: true })
    main.addEventListener('pointerdown', (e) => {
      if (e.target === main) userScroll() // a press on the scrollbar lands on the scroller itself
    })
    scrub.addEventListener('click', (e) => {
      const dur = length()
      const r = typeof scrub.getBoundingClientRect === 'function' ? scrub.getBoundingClientRect() : null
      if (!dur || !r || !r.width) return
      player.seek(Math.max(0, Math.min(dur, ((e.clientX - r.left) / r.width) * dur)))
      follow('seek')
    })

    // ---------- search and filter ----------
    function runSearch(jump) {
      const query = String(q.value || '')
      // Each line is matched by exactly the name its row shows (a moved line shows its new person, a left line its
      // label), never by line.speaker, which can hold the recognised name of a line the voice check left out.
      const drawn = rows.rows()
      const whoOf = new Map(drawn.map((r) => [r.i, r.who]))
      const shown = drawn.map((r) => ({ i: r.i, text: r.words, label: r.label }))
      const keepAt = hitList[hitAt]
      hits = query.trim() ? logic.searchHits(shown, (l) => whoOf.get(l.i) || '', topics.map((t) => ({ title: t.title, t: t.t })), query) : { lines: [], topics: [], count: 0 }
      const byI = new Map(lines().map((l) => [l.i, l]))
      hitList = hits.lines.map((h) => ({ i: h.i, t: (byI.get(h.i) || {}).start || 0 })).concat(hits.topics.map((k) => ({ topic: k, i: topics[k] ? topics[k].before : -1, t: topics[k] ? topics[k].t : 0 })))
      hitList.sort((a, b) => a.t - b.t)
      if (jump || !keepAt) hitAt = firstVisible(0, 1)
      else {
        // A redraw (a naming, a new state) keeps the hit the person was on.
        const same = hitList.findIndex((h) => h.i === keepAt.i && h.topic === keepAt.topic)
        hitAt = same >= 0 ? same : firstVisible(Math.min(hitAt, hitList.length - 1), 1)
      }
      rows.markHits(hits.lines, hitList[hitAt] && hitList[hitAt].topic === undefined ? hitList[hitAt].i : -1)
      drawCount()
      drawTicks()
      if (jump) showHit()
    }
    /** "2 of 5": the hits the speaker filter shows, and the one the person is on among them. */
    function drawCount() {
      const shown = hitList.filter(visible)
      cnt.textContent = countText(q.value, shown.length, hitList[hitAt] ? shown.indexOf(hitList[hitAt]) : -1, hitList.length - shown.length)
    }
    function showHit() {
      const h = hitList[hitAt]
      if (!h) return
      const r = rows.rowOf(h.i)
      if (r && typeof r.scrollIntoView === 'function') r.scrollIntoView({ block: 'center' })
    }
    /** A hit the speaker filter shows (a topic heading always shows). */
    function visible(h) {
      const f = rows.filter()
      if (!f || h.topic !== undefined) return true
      const r = rows.rows().find((x) => x.i === h.i)
      return !!r && r.spk === f
    }
    /** From k on in direction d, the first hit that shows; -1 when none does. */
    function firstVisible(k, d) {
      const n = hitList.length
      if (!n) return -1
      for (let j = 0; j < n; j++) {
        const at = (((k + d * j) % n) + n) % n
        if (visible(hitList[at])) return at
      }
      return -1
    }
    function step(d) {
      if (!hitList.length) return
      const next = firstVisible(hitAt + d, d)
      if (next < 0) return
      hitAt = next
      rows.markHits(hits.lines, hitList[hitAt].topic === undefined ? hitList[hitAt].i : -1)
      drawCount()
      showHit()
    }
    let wasQuery = false
    function onQuery() {
      const on = !!String(q.value || '').trim()
      // Every change of a query stops following (refining one included); clearing it does not resume.
      if (on || wasQuery) follow('query', { on })
      wasQuery = on
      hitAt = 0
      runSearch(true)
    }
    function clearSearch() {
      q.value = ''
      onQuery()
    }
    q.addEventListener('input', onQuery)
    q.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        step(e.shiftKey ? -1 : 1)
      }
    })
    function setFilter(v) {
      spk.value = v
      rows.setFilter(v || null)
      // The count and the hit the person is on follow what shows.
      // When no hit showed (hitAt -1), clearing the filter finds the first one again instead of "0 of 2".
      if (hitList.length && !(hitList[hitAt] && visible(hitList[hitAt]))) hitAt = firstVisible(Math.max(hitAt, 0), 1)
      if (hitList.length) rows.markHits(hits.lines, hitList[hitAt] && hitList[hitAt].topic === undefined ? hitList[hitAt].i : -1)
      drawCount()
    }
    spk.addEventListener('change', () => setFilter(spk.value))

    // ---------- menus ----------
    function closeMenus() {
      if (menu) menu.remove()
      menu = null
      box.close()
    }
    function popMenu(items, anchor, label) {
      closeMenus()
      const m = el(doc, 'div', { class: 'menu', role: 'menu', 'aria-label': label || 'Actions' })
      for (const it of items) {
        if (it.sep) m.appendChild(el(doc, 'div', { class: 'sep', role: 'separator' }))
        else m.appendChild(btn(doc, it.label, it.danger ? 'cc-danger' : '', () => {
          closeMenus()
          it.run()
        }, { role: 'menuitem' }))
      }
      menu = m
      doc.body.appendChild(m)
      placeMenu(m, anchor)
      return m
    }
    function placeMenu(m, anchor) {
      const r = anchor && typeof anchor.getBoundingClientRect === 'function' ? anchor.getBoundingClientRect() : null
      if (r) {
        // Below the anchor, or above it when the menu would leave the window (a line near the bottom).
        const h = m.offsetHeight || 0
        const vh = win.innerHeight || 800
        m.style.left = Math.max(8, Math.min((win.innerWidth || 1000) - 240, r.left)) + 'px'
        m.style.top = (r.bottom + 4 + h + 8 <= vh ? r.bottom + 4 : Math.max(8, r.top - h - 4)) + 'px'
      }
    }
    /** A question asked in the page (the sandbox has no confirm()): no default button, Cancel first. */
    function ask_(text, yes, run, anchor) {
      closeMenus()
      const m = el(doc, 'div', { class: 'pop confirm', role: 'alertdialog', 'aria-label': yes }, el(doc, 'p', {}, text), el(doc, 'div', { class: 'row' }, btn(doc, 'Cancel', 'cc-ghost', closeMenus), btn(doc, yes, yes === 'Move to Trash' ? 'cc-danger' : '', () => {
        closeMenus()
        run()
      })))
      menu = m
      doc.body.appendChild(m)
      return m
    }
    function moreMenu() {
      const items = []
      const busy = st && st.busy
      if (!draft() && st && st.analysis && st.analysis.analysis && !(st.prep && st.prep.state === 'running')) items.push({ label: 'Prepare again', run: () => session.prepare() })
      if (st && st.audio && st.audio.ok !== false && !busy) items.push({ label: 'Transcribe again…', run: () => {
        const n = notesState ? notesState.notes.length : 0
        if (!n) return session.transcribe()
        ask_('This meeting has ' + n + ' note' + (n > 1 ? 's' : '') + '. Transcribing again changes the lines: a note that no longer matches keeps its time and its quote.', 'Transcribe again', () => session.transcribe())
      } })
      if (panel.view && !panel.view.remote) items.push({ label: 'Reveal in Finder', run: () => session.reveal() })
      items.push({ sep: true }, { label: 'Move to Trash…', danger: true, run: () => ask_('Move this meeting\'s folder to the Trash? Its recording, transcript and notes go with it.', 'Move to Trash', () => session.trash()) })
      return popMenu(items, moreBtn, 'More actions')
    }
    function lineMenu(i, anchor) {
      const line = lines().find((l) => l.i === i)
      if (!line) return null
      const opened = sessionPass()
      const items = []
      if (!draft() && view() && canWrite) {
        const gone = Rail.isGone(line)
        if (line.label === 'Me' && !gone) items.push({ label: 'Not me: the call\'s echo', run: () => session.fix({ index: i, to: 'echo' }) })
        if (gone) items.push({ label: 'It was me', run: () => session.fix({ index: i, to: line.fix === 'echo' ? null : 'me' }) })
        if (line.label !== 'Me' && line.fix !== 'me') items.push({ label: 'This was…', run: () => box.menu(view(), line, anchor) })
        if (line.fix && line.fix !== 'echo') items.push({ label: 'Undo the fix', run: () => session.fix({ index: i, to: null }) })
      }
      if (canWrite && panel.notes) {
        if (items.length) items.push({ sep: true })
        items.push({ label: 'Note this line', run: () => noteLine(i, anchor) })
      }
      // Line numbers name other lines in another transcript: an item picked after one arrived sends nothing.
      for (const it of items) if (it.run) {
        const run = it.run
        it.run = () => (sessionPass() === opened ? run() : toast('The transcript changed since this opened: open it again.'))
      }
      return items.length ? popMenu(items, anchor, 'Line actions') : null
    }
    /**
     * Where a box opened by the page (not by a click on a row) goes: the label's row in the rail when it shows, else the
     * label's transcript row nearest the middle of the window, else nowhere (the box centres itself).
     */
    function labelAnchor(label) {
      const shown = (e) => {
        const r = e && typeof e.getBoundingClientRect === 'function' ? e.getBoundingClientRect() : null
        return r && (r.width > 0 || r.height > 0) && r.bottom > 0 && r.top < (win.innerHeight || 800) ? r : null
      }
      for (const b of Array.from(rail.childNodes || [])) if (b.getAttribute && b.getAttribute('data-label') === label && shown(b)) return b
      const v = view()
      const mid = (win.innerHeight || 800) / 2
      let best = null
      let gap = Infinity
      for (const l of (v && v.lines) || []) {
        if (Box.currentLabel(v, l) !== label) continue
        const e = rows.rowOf(l.i)
        const r = e && !e.hidden ? shown(e) : null
        if (r && Math.abs((r.top + r.bottom) / 2 - mid) < gap) {
          gap = Math.abs((r.top + r.bottom) / 2 - mid)
          best = e
        }
      }
      return best
    }
    function noteLine(i, anchor) {
      const lay = rows.layout()
      const k = rows.rows().findIndex((r) => r.i === i)
      if (k < 0 || !notes) return
      const r = rows.rows()[k]
      const quote = Rows.quoteOf(rows.rows(), lay, lay.starts[k], lay.ends[k], (x) => x.who.replace(/\?$/, ''))
      const made = kit.makeAnchor(lay.full, lay.starts[k], lay.ends[k])
      const sel = { start: lay.starts[k], end: lay.ends[k], text: quote, quote, anchor: Object.assign({}, made.anchor, { t: r.start, lineFrom: i, lineTo: i }) }
      notes.noteAt(sel, anchor && typeof anchor.getBoundingClientRect === 'function' ? anchor.getBoundingClientRect() : undefined)
    }
    function narrowMenu(which, anchor) {
      closeMenus()
      const m = el(doc, 'div', { class: 'menu railmenu', role: 'dialog', 'aria-label': which === 'topics' ? 'Topics' : 'Speakers' })
      if (which === 'topics') railer.topics(m, topics, pos)
      else {
        railer.speakers(m, view())
        railer.suggestions(m, view(), hasAudio())
      }
      if (!m.childNodes.length) m.appendChild(el(doc, 'p', { class: 'subtle small' }, which === 'topics' ? 'No topics yet: Prepare with Claude makes them.' : 'No speakers.'))
      menu = m
      doc.body.appendChild(m)
      placeMenu(m, anchor)
      m.addEventListener('click', (e) => {
        // Only the menu goes: a speaker picked there opened the box, which stays.
        if (e.target && e.target.closest && e.target.closest('button')) later(() => {
          if (menu !== m) return
          m.remove()
          menu = null
        }, 0)
      })
      return m
    }
    doc.addEventListener('mousedown', (e) => {
      const t = e.target
      if (t && t.closest && t.closest('.menu,.pop,.toast,.cc-kit-selmenu')) return
      closeMenus()
    })

    // ---------- the drawer: the kit's Notes and Ask ----------
    function toggleDrawer(tab) {
      if (!drawer) return
      if (drawer.isOpen() && drawer.selected() === tab) drawer.close()
      else drawer.open(tab)
      pressed()
    }
    function pressed() {
      const open = !!drawer && drawer.isOpen()
      notesBtn.setAttribute('aria-pressed', String(open && drawer.selected() === 'notes'))
      askBtn.setAttribute('aria-pressed', String(open && drawer.selected() === 'ask'))
    }
    function mountKit(init) {
      if (drawer) return
      canWrite = init.access === 'owner'
      const notesPanel = el(doc, 'div', { class: 'notes-tab' }, el(doc, 'p', { class: 'hint' }, 'Notes go to Claude with Discuss, then leave this list. Keep something by asking Claude to put it where it belongs (Jira, memory).'))
      const notesBody = el(doc, 'div', { class: 'notes-body' })
      notesPanel.appendChild(notesBody)
      const askPanel = el(doc, 'div', { class: 'ask-tab' })
      // No "rendered" for the notes: the kit could not find a quote that carries times and names (rows.js says why);
      // the page marks the notes itself and jumps by time to one that no longer locates.
      notes = kit.mountNotes(notesBody, { canWrite, word: 'meeting', access: init.access, person: init.person, doc, panel, onFocus: (n) => focusNote(n), onCount: (n) => {
        notesBtn.textContent = kit.notesLabel(n)
        if (drawer) drawer.setLabel('notes', kit.notesLabel(n))
      } })
      ask = kit.mountAsk(askPanel, { word: 'meeting', doc, panel })
      drawer = kit.mountSideTabs(drawerHost, { tabs: [{ id: 'notes', label: 'Notes', panel: notesPanel }, { id: 'ask', label: 'Ask', panel: askPanel }], selected: init.tab === 'ask' ? 'ask' : 'notes', drawer: true, doc, panel, onSelect: pressed, onOpenChange: pressed })
      kit.mountSelectionMenu(rows.rendered, { canWrite, ask, drawer, notes, doc, panel })
      askBtn.hidden = !ask || !ask.el
      notesBtn.hidden = !notes || !notes.el
      if (panel.notes) {
        panel.notes.onChange((s) => {
          notesState = s
          markNotes()
          drawCard()
        })
        Promise.resolve(panel.notes.list()).then((s) => {
          notesState = s
          markNotes()
          drawCard()
        }, () => {})
      }
    }

    // ---------- the keys ----------
    doc.addEventListener('keydown', (e) => {
      const a = doc.activeElement
      const tag = a && a.tagName ? String(a.tagName).toUpperCase() : ''
      const type = a && a.getAttribute ? String(a.getAttribute('type') || '') : ''
      const ctx = {
        field: tag === 'TEXTAREA' || tag === 'SELECT' || (tag === 'INPUT' && type !== 'checkbox' && type !== 'radio') || !!(a && a.isContentEditable),
        control: tag === 'BUTTON' || tag === 'A' || (tag === 'INPUT' && (type === 'checkbox' || type === 'radio')),
        popup: !!(a && a.closest && a.closest('.menu,.pop,.drawer-host,.cc-kit-drawer')) || box.isOpen() || !!menu,
        selection: (() => {
          const s = doc.getSelection ? doc.getSelection() : null
          return !!(s && !s.isCollapsed && String(s).length)
        })(),
      }
      // Paging through the transcript by keys is the person's own scrolling too (the browser does the scroll).
      if (!ctx.field && !ctx.popup && ['PageUp', 'PageDown', 'Home', 'End'].includes(e.key)) userScroll()
      const act = keyAction(e, ctx)
      if (!act) return
      if (act !== 'search' && !hasAudio()) return
      e.preventDefault()
      if (act === 'search') q.focus()
      else if (act === 'toggle') togglePlay()
      else if (act === 'back5') seekBy(-STEP_S)
      else if (act === 'fwd5') seekBy(STEP_S)
      else if (act === 'prevLine') stepLine(-1)
      else if (act === 'nextLine') stepLine(1)
    })

    // ---------- the session and the player ----------
    session.on('init', (x) => mountKit(x))
    session.on('drawer', (d) => {
      if (!drawer) return
      if (d.toggle) drawer.toggle()
      else drawer.open(d.tab)
      pressed()
    })
    session.on('status', (s) => {
      status.replaceChildren()
      if (s.status === 'loading') status.appendChild(el(doc, 'div', { class: 'cc-empty' }, el(doc, 'span', { class: 'cc-spinner', 'aria-label': 'Loading' })))
      if (s.status === 'failed') kit.mountError(status, { message: s.message || 'This meeting could not be loaded.', retry: s.retry !== false, onRetry: () => session.retry(), doc, panel })
    })
    let shownPass
    session.on('state', (m) => {
      st = m
      // A menu or box opened on another transcript names its lines by number: it closes when a new one arrives.
      const p = view() ? view().pass : undefined
      if (shownPass !== undefined && p !== shownPass) closeMenus()
      shownPass = p
      drawAll()
    })
    // Whether the view changed since the last answer: an answer that changed nothing and brings no Undo leaves the toast
    // standing (Enter in a box already holding the name, a second "Not ‹name›" that beat the redraw), so a standing Undo
    // is not taken away by a toast about nothing.
    let changedSince = false
    session.on('delta', (d) => {
      if (d.labels || d.clips || d.suggested || d.rejected || d.known || (d.lines && d.lines.length)) changedSince = true
      st = session.state()
      const v = view()
      let redrawn = false
      if (v && (d.labels || d.suggested)) {
        // A naming touches every row of a label: patched in place (selection, now row and search position stay).
        redrawn = !rows.patch(v.lines.map((l) => rowOf(l, v, shownName, Rail.isGone, Rail.colourOf, Box.currentLabel)))
      } else if (d.lines && d.lines.length && v) {
        const changed = d.lines.map((i) => v.lines.find((l) => l.i === i)).filter(Boolean)
        redrawn = !rows.patch(changed.map((l) => rowOf(l, v, shownName, Rail.isGone, Rail.colourOf, Box.currentLabel)))
      }
      if (redrawn) drawRows()
      else {
        markNotes()
        if (d.labels || d.suggested || (d.lines && d.lines.length)) runSearch(false)
      }
      // The box shows names, ticks and counts from the view: drawn again on any change that may touch them.
      if (box.isOpen() && v && (d.labels || d.clips || d.suggested || d.known || (d.lines && d.lines.length))) box.refresh(v, { playing: player.state().clip })
      if (d.labels || d.suggested || d.rejected || d.known || (d.lines && d.lines.length)) {
        drawFilter()
        drawRail()
        drawCard()
      }
      if (d.busy) drawBar()
    })
    session.on('prep', () => {
      st = session.state()
      drawRows()
      drawRail()
      drawCard()
    })
    session.on('done', (d) => {
      const confirm = pendingConfirm.get(d.req)
      pendingConfirm.delete(d.req)
      // Sound requests are the player's: it reports its own failures, and a clip abandoned for a newer one must not
      // replace an Undo with an error.
      if (d.kind === 'clip' || d.kind === 'play') return
      const changed = changedSince
      changedSince = false
      if (!d.ok) {
        // A refused tick leaves the box as the view says (the box unchecks it).
        if (d.kind === 'tick' && box.isOpen() && view()) box.refresh(view(), { playing: player.state().clip })
        return toast(d.text || 'That did not work.', { error: true })
      }
      const warn = d.warn && d.warn.name ? ' · sounds like ' + d.warn.name + (Number.isFinite(d.warn.score) ? ' (' + d.warn.score.toFixed(2) + ')' : '') : ''
      const nothing = NAMING_KINDS.includes(d.kind) && !d.undo && !warn && !changed
      if ((d.text || warn) && !nothing) toast((d.text || '') + warn, d.undo ? { undo: () => session.undo(d.undo.op) } : {})
      // Confirm applies at once, then opens the box on the speaker's clips to pick samples, placed by the label's row as
      // it is now: the Confirm button clicked left the page when the delta redrew the rail (or closed the narrow menu).
      if (confirm && view()) box.open(session.state().view, confirm.label, null, labelAnchor(confirm.label), { playing: player.state().clip })
    })
    session.on('goto', (g) => {
      if (typeof g.query === 'string' && g.query) {
        q.value = g.query.slice(0, 200)
        onQuery()
      }
      const ls = lines()
      if (Number.isInteger(g.index) && ls.some((l) => l.i === g.index)) flash(g.index) // never plays
    })
    let lastPlay = player.state().play
    player.on('state', (p) => {
      // Following starts and stops with the sound (a clip in the box plays without moving the transcript).
      const playing = p.play === 'playing' || p.play === 'loading'
      const was = lastPlay === 'playing' || lastPlay === 'loading'
      lastPlay = p.play
      if (!p.clip && playing && !was) follow('play')
      else if (!playing && was) follow('pause')
      drawBar()
      if (box.isOpen()) box.playing(p.clip)
    })
    player.on('position', onPosition)
    player.on('length', () => {
      drawPosition(pos)
      drawTicks()
    })
    player.on('error', (x) => {
      if (x && x.message) toast(x.message, { error: true })
    })
    if (typeof win.addEventListener === 'function') win.addEventListener('pagehide', () => player.dispose())

    return { root, bar, rows, box, summary: sum, rail, col, q, cnt, spk, pill, notesBtn, askBtn, moreBtn, playBtn, main, toast, step, keyAction, state: () => st, follow: () => fstate, drawer: () => drawer, notes: () => notes, lineMenu, moreMenu, noteLine }
  }

  const api = { keyAction, countText, rowOf, mount }
  if (typeof module === 'object' && module.exports) module.exports = api
  else {
    globalThis.ListenMeeting = api
    // The page: everything comes from the session module, started once the scripts have loaded.
    if (typeof document !== 'undefined' && globalThis.ListenSession && globalThis.ListenPlayer) {
      const session = globalThis.ListenSession.create({ panel: globalThis.ccPanel, kit: globalThis.ccKit })
      const player = globalThis.ListenPlayer.create({ session })
      mount({ doc: document, win: globalThis, panel: globalThis.ccPanel, kit: globalThis.ccKit, session, player, logic: globalThis.ListenPageLogic, Rows: globalThis.ListenRows, Box: globalThis.ListenBox, Summary: globalThis.ListenSummary, Rail: globalThis.ListenRail })
    }
  }
})()
