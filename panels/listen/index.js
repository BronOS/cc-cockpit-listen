// The Listen panel. Everything shown comes from the host's messages; every string goes in through textContent,
// never as markup (live lines, titles, names and search snippets are other people's words, file contents and
// recorder output). The host checks every action (who, which view, which meeting); the page only asks.
//
// A meeting opens in its own window (the meeting overlay): the panel keeps Record, Stop, the levels, the live lines
// and the meetings list, with Claude's title and the speakers' names per meeting, Prepare with Claude, and a search
// across every meeting of the folder.
//
// Host messages: state { serverMode, unsupported, installed, folder, rec, starting, transcribing, lastError },
// lines { reset, lines }, meetings { list } (each { name, date, seconds, state, transcript, draft, audio, live,
// transcribing, title, names: [{ name, suggested }], prepared, notesSent: { count, at } }), hits { seq, hits } (the
// search's answer: [{ meeting, date, title, names, count, rows: [{ i, t, speaker, text, marks }] }]), notice { text,
// error }, diagnostics { text }, guest.
// Page messages: hello, record, stop, meetings, open { name, index?, query? }, prepare { name }, search { seq, q },
// reveal { name }, transcribe { name }, trash { name }, diagnostics.
;(function () {
  'use strict'
  const L = globalThis.ListenLogic
  const $ = (id) => document.getElementById(id)
  const page = { st: null, guest: false, lines: [], meetings: [], stick: true, mode: null, topKey: null, listJson: null, q: '', seq: 0, hits: null }
  const SEARCH_MS = 300 // the query is sent this long after the last key
  const SHOWN_ROWS = 5 // hit rows shown under each meeting
  const MAX_LINES = 1000

  function el(tag, attrs, ...children) {
    const e = document.createElement(tag)
    for (const k of Object.keys(attrs || {})) {
      const v = attrs[k]
      if (v === undefined || v === null || v === false) continue
      if (k === 'text') e.textContent = v
      else if (k === 'class') e.className = v
      else if (k === 'on') for (const ev of Object.keys(v)) e.addEventListener(ev, v[ev])
      else e.setAttribute(k, v === true ? '' : String(v))
    }
    for (const c of children.flat(Infinity)) if (c !== null && c !== undefined && c !== false) e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c)
    return e
  }
  const button = (label, onClick, cls, title) => el('button', { type: 'button', class: cls, title, on: { click: onClick } }, label)
  const post = (m) => ccPanel.post(m)

  // ---- notices: the host's answer to an action ----

  let noticeTimer = null
  function notice(text, error) {
    const n = $('notice')
    n.replaceChildren()
    clearTimeout(noticeTimer)
    if (!text) return
    n.appendChild(el('div', { class: error ? 'cc-error-line' : 'ok-line', text }))
    noticeTimer = setTimeout(() => n.replaceChildren(), error ? 15000 : 6000)
  }

  // ---- the frame: one per mode, patched in place after ----

  function render() {
    const view = L.mainView(page.st, page.guest)
    const mode = view
    if (mode !== page.mode) {
      page.mode = mode
      page.topKey = null
      page.listJson = null
      const main = $('main')
      main.replaceChildren()
      if (mode === 'loading') main.appendChild(el('div', { class: 'cc-empty' }, el('span', { class: 'cc-spinner' })))
      else if (mode === 'guest') main.appendChild(empty('Listen is the owner\'s: recordings are not shown to guests.'))
      else if (mode === 'server') main.appendChild(empty('Listen records on the desktop app only: in server mode the microphone would be the server\'s.'))
      else if (mode === 'unsupported') main.appendChild(empty(page.st.unsupported))
      else if (mode === 'install') main.appendChild(el('div', { class: 'cc-empty', id: 'install' }))
      else buildReady(main)
    }
    if (mode === 'ready') patchReady()
    if (mode === 'install') patchInstall()
  }

  // Install from the panel: a button, then the steps as they run (the host sends them in its state).
  function patchInstall() {
    const box = $('install')
    if (!box) return
    const st = page.st || {}
    const p = st.installing
    const key = JSON.stringify([p, st.installError, !!ccPanel.view.remote])
    if (box.dataset.key === key) return
    box.dataset.key = key
    const parts = [el('p', { text: 'Listen needs its recorder: a small app and about 1 GB of speech models, downloaded once into the plugin\'s own folder. Everything runs on this Mac.' })]
    if (p) {
      const names = { download: 'Downloading the recorder', unpack: 'Unpacking', check: 'Checking that it runs', models: 'Downloading speech models' }
      let line = names[p.step] || p.step
      if (p.step === 'download' && p.total) line += ' ' + Math.floor((100 * (p.done || 0)) / p.total) + '%'
      if (p.detail) line += ': ' + p.detail
      parts.push(el('p', {}, el('span', { class: 'cc-spinner', style: 'width:10px;height:10px;margin-right:6px' }), line))
    } else {
      if (st.installError) parts.push(el('div', { class: 'cc-error-line', text: st.installError }))
      if (ccPanel.view.remote) parts.push(el('p', { text: 'Install from the desktop window.' }))
      else parts.push(button(st.installError ? 'Try again' : 'Install', () => post({ type: 'install' }), 'cc-primary'))
    }
    box.replaceChildren(...parts)
  }

  const empty = (text) => el('div', { class: 'cc-empty' }, el('p', { text }))

  function buildReady(main) {
    main.appendChild(el('div', { class: 'top', id: 'top' }))
    main.appendChild(el('div', { class: 'section', id: 'liveHead' }, el('span', { class: 'grow', text: 'Live transcript' })))
    const lines = el('div', { id: 'lines', 'aria-live': 'off' })
    lines.addEventListener('scroll', () => (page.stick = L.atBottom(lines.scrollTop, lines.clientHeight, lines.scrollHeight)))
    main.appendChild(lines)
    for (const l of page.lines) lines.appendChild(lineEl(l))
    lines.scrollTop = lines.scrollHeight
    page.stick = true
    main.appendChild(el('div', { id: 'transcribing', class: 'small', style: 'padding: 0 var(--cc-space-3)' }))
    main.appendChild(el('div', { class: 'section' }, el('span', { class: 'grow', text: 'Meetings' }), button('Refresh', () => post({ type: 'meetings' }), 'cc-ghost', 'Read the meetings folder again')))
    const q = el('input', { type: 'search', id: 'gq', placeholder: 'Search all meetings: a word, a name, a topic', 'aria-label': 'Search all meetings', maxlength: '200' })
    q.value = page.q
    q.addEventListener('input', () => search(q.value))
    main.appendChild(el('div', { class: 'gsearch' }, q))
    main.appendChild(el('div', { id: 'meetings' }))
    // Diagnostics (the same text as `ccc listen status`), asked for when opened, for the person to paste back.
    const diag = el('details', { class: 'cc-group' }, el('summary', { class: 'cc-group-title', text: 'Diagnostics' }), el('pre', { id: 'diag', class: 'small', style: 'margin: 0; padding: 0 var(--cc-space-3) var(--cc-space-2); white-space: pre-wrap; user-select: text' }))
    diag.addEventListener('toggle', () => {
      if (diag.open) post({ type: 'diagnostics' })
    })
    main.appendChild(diag)
  }

  function topKey(st) {
    return JSON.stringify([!!st.rec, st.rec && st.rec.out, st.starting, st.installed, st.folder && st.folder.dir, st.folder && st.folder.error, st.folder && st.folder.git])
  }

  function buildTop(st) {
    const top = $('top')
    top.replaceChildren()
    const rec = st.rec
    if (rec) {
      top.appendChild(el('div', { class: 'rec-head' }, el('span', { class: 'rec-dot' }), el('span', { class: 'rec-line', id: 'recLine' }), button('Stop', () => post({ type: 'stop' }), 'cc-primary', 'Stop recording')))
      top.appendChild(el('div', { class: 'small', text: rec.here ? 'Saving to ' + rec.out : 'Recording for another project, into ' + rec.out }))
      top.appendChild(meter('Them', 'them'))
      top.appendChild(meter('Me', 'me'))
      top.appendChild(el('div', { id: 'warnings' }))
    } else {
      const canRecord = !ccPanel.view.remote && st.installed && !st.starting && !(st.folder && st.folder.error)
      top.appendChild(
        el(
          'div',
          { class: 'rec-head' },
          el('span', { class: 'rec-dot idle' }),
          el('span', { class: 'rec-line', text: st.starting ? 'Starting the recorder…' : 'Not recording' }),
          st.starting ? el('span', { class: 'cc-spinner' }) : null,
          ccPanel.view.remote ? null : recordButton(canRecord)
        )
      )
      if (!canRecord && ccPanel.view.remote) top.appendChild(el('div', { class: 'small', text: 'Record from the desktop window: the microphone is that Mac\'s.' }))
      top.appendChild(el('div', { class: 'small', text: 'Tell people you\'re recording. Wear headphones: without them your microphone hears the call too, and live lines lag behind.' }))
      if (st.folder && st.folder.error) top.appendChild(el('div', { class: 'cc-error-line', text: st.folder.error }))
      else if (st.folder) top.appendChild(el('div', { class: 'small', text: 'Saves to ' + st.folder.dir }))
    }
    if (st.folder && st.folder.git) top.appendChild(el('div', { class: 'warn', text: 'This folder is inside the git repository ' + st.folder.git + ': the audio could get committed. Ignore it in .gitignore, or pick a folder outside it (Settings › This Project › Listen).' }))
    top.appendChild(el('div', { id: 'lastError' }))
  }

  function recordButton(enabled) {
    const b = button('Record', () => post({ type: 'record' }), 'cc-primary', 'Record this meeting: the call\'s audio and your microphone')
    b.disabled = !enabled
    return b
  }

  function meter(label, key) {
    return el('div', { class: 'meter' }, el('span', { text: label }), el('div', { class: 'bar' }, el('i', { id: 'bar-' + key })), el('span', { class: 'val', id: 'val-' + key }))
  }

  function patchReady() {
    const st = page.st
    const key = topKey(st)
    if (key !== page.topKey) {
      page.topKey = key
      buildTop(st)
    }
    const rec = st.rec
    if (rec) {
      $('recLine').textContent = L.recordingLine(rec)
      for (const k of ['them', 'me']) {
        $('bar-' + k).style.width = L.meterPercent(rec.levels[k]) + '%'
        $('val-' + k).textContent = L.levelText(rec.levels[k])
      }
      const w = $('warnings')
      const texts = L.warningTexts(rec)
      if (w.dataset.k !== texts.join('|')) {
        w.dataset.k = texts.join('|')
        w.replaceChildren(...texts.map((t) => el('div', { class: 'warn', text: t })))
      }
    }
    const le = $('lastError')
    if (le) le.replaceChildren(...(st.lastError ? [el('div', { class: 'cc-error-line', text: st.lastError })] : []))
    const tr = $('transcribing')
    liveShown()
    tr.replaceChildren(...(st.transcribing || []).map((t) => el('div', {}, el('span', { class: 'cc-spinner', style: 'width:10px;height:10px;margin-right:6px' }), 'Transcribing ' + t.name + ': ' + t.step)))
    drawMeetings()
  }

  // ---- the live transcript ----

  function lineEl(l) {
    return el('p', {}, el('span', { class: 't', text: L.stamp(l.start) }), el('span', { class: 's' + (l.speaker === 'Me' ? ' me' : ''), text: l.speaker + ':' }), l.text)
  }

  function addLines(m) {
    if (m.reset) page.lines = []
    const add = L.liveLines(m.lines)
    page.lines = page.lines.concat(add).slice(-MAX_LINES)
    const box = $('lines')
    if (!box || page.mode !== 'ready') return
    if (m.reset) box.replaceChildren()
    for (const l of add) box.appendChild(lineEl(l))
    while (box.childElementCount > MAX_LINES) box.firstElementChild.remove()
    if (page.stick) box.scrollTop = box.scrollHeight
    liveShown()
  }

  // The live lines take room only while recording or when a recording left lines: the meetings get it otherwise.
  function liveShown() {
    const hide = !(page.st && page.st.rec) && !page.lines.length
    for (const id of ['liveHead', 'lines']) {
      const e = $(id)
      if (e) e.hidden = hide
    }
  }


  // ---- past meetings: a click opens the meeting window ----

  function drawMeetings() {
    const box = $('meetings')
    if (!box) return
    if (page.q.trim()) return drawHits()
    const busy = !!(page.st && page.st.transcribing && page.st.transcribing.length)
    const json = JSON.stringify([page.meetings, busy, ccPanel.view.remote])
    if (json === page.listJson) return
    page.listJson = json
    if (!page.meetings.length) {
      box.replaceChildren(empty('No meetings in this folder yet. Press Record when one starts.'))
      return
    }
    const list = el('ul', { class: 'cc-list' })
    for (const m of page.meetings) {
      const acts = L.meetingActions(m, { remote: ccPanel.view.remote, busy })
      const chip = L.meetingChip(m)
      const names = L.namesText(m)
      const sent = L.notesSentText(m)
      const openable = !!(m.transcript || m.draft)
      list.appendChild(el('li', { class: 'cc-row mrow' + (openable ? ' open' : ''), tabindex: openable ? '0' : null, role: openable ? 'button' : null, title: openable ? 'Open this meeting' : null, on: openable ? { click: () => open(m.name), keydown: (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), open(m.name)) } : null },
        el('div', { class: 'cc-row-main' },
          el('span', { class: 'mtitle' }, el('span', { class: 'cc-row-title', text: L.meetingTitle(m) }), el('span', { class: 'chip ' + chip[1], text: chip[0] })),
          el('span', { class: 'cc-row-meta', text: [m.title ? m.date : null, L.meetingMeta(m), names || null].filter(Boolean).join(' · ') }),
          sent ? el('span', { class: 'sent', text: sent }) : null)))
      if (acts.length) list.appendChild(el('li', { class: 'acts' }, acts.map((a) => (a === 'trash' ? trashButton(m) : a === 'retranscribe' ? retranscribeButton(m) : button(L.ACTION_LABELS[a], () => act(a, m), 'cc-ghost')))))
    }
    box.replaceChildren(list)
  }

  // Move to Trash asks first, in place: the first click turns the button into "Confirm: Move to Trash" for 4 s, the
  // second sends it (the style guide: a destructive action asks first). The Trash itself is the undo.
  function trashButton(m) {
    let armed = null
    const b = button(L.ACTION_LABELS.trash, () => {
      if (armed) {
        clearTimeout(armed)
        armed = null
        b.disabled = true
        return post({ type: 'trash', name: m.name })
      }
      b.textContent = 'Confirm: Move to Trash'
      b.className = 'cc-danger'
      armed = setTimeout(() => {
        armed = null
        b.textContent = L.ACTION_LABELS.trash
        b.className = 'cc-ghost'
      }, 4000)
    }, 'cc-ghost', 'Move this meeting\'s folder (audio and transcripts) to the Trash')
    return b
  }

  function act(a, m) {
    post({ type: a === 'retranscribe' ? 'transcribe' : a, name: m.name })
  }

  // Transcribe again asks first, in place like Move to Trash: it changes the lines, and a note that no longer
  // matches keeps only its time and its quote. The list does not say how many notes a meeting has, so it always asks.
  const RETRANSCRIBE_WARNING = 'Its lines change: a note that no longer matches keeps only its time and its quote.'
  function retranscribeButton(m) {
    let armed = null
    let warn = null
    const disarm = () => {
      armed = null
      if (warn) warn.remove()
      warn = null
      b.textContent = L.ACTION_LABELS.retranscribe
      b.className = 'cc-ghost'
    }
    const b = button(L.ACTION_LABELS.retranscribe, () => {
      if (armed) {
        clearTimeout(armed)
        disarm()
        b.disabled = true
        return act('retranscribe', m)
      }
      b.textContent = 'Confirm: Transcribe again'
      b.className = 'cc-primary'
      warn = el('span', { class: 'small arm-warning', role: 'status', text: RETRANSCRIBE_WARNING })
      if (b.parentNode) b.parentNode.appendChild(warn)
      armed = setTimeout(disarm, 6000)
    }, 'cc-ghost', 'Transcribe this meeting again: ' + RETRANSCRIBE_WARNING)
    return b
  }

  function open(name, extra) {
    post(Object.assign({ type: 'open', name }, extra || {}))
  }

  // ---- search across meetings: the host searches (words, names, topics, actions); the page asks and draws ----

  let searchTimer = null
  function search(text) {
    page.q = String(text || '').slice(0, 200)
    clearTimeout(searchTimer)
    if (!page.q.trim()) {
      page.hits = null
      page.listJson = null
      return drawMeetings()
    }
    searchTimer = setTimeout(() => {
      page.seq++
      post({ type: 'search', seq: page.seq, q: page.q })
    }, SEARCH_MS)
  }

  function drawHits() {
    const box = $('meetings')
    if (!box) return
    // Every state message redraws the meetings; the hit list is built again only when the hits or the query changed
    // (a rebuild would drop the focus and the scroll inside it).
    const json = 'hits:' + JSON.stringify([page.hits, page.q])
    if (json === page.listJson) return
    page.listJson = json
    if (!page.hits) return box.replaceChildren(el('div', { class: 'cc-empty' }, el('span', { class: 'cc-spinner', 'aria-label': 'Searching' })))
    if (!page.hits.length) return box.replaceChildren(el('p', { class: 'small', style: 'padding: var(--cc-space-3)', text: L.noHitsText(page.q) }))
    const list = el('ul', { class: 'cc-list' })
    for (const h of page.hits) {
      const names = L.namesText(h)
      const rows = Array.isArray(h.rows) ? h.rows : []
      list.appendChild(el('li', { class: 'cc-row mrow open', tabindex: '0', role: 'button', on: { click: () => open(h.meeting, rows[0] && Number.isInteger(rows[0].i) ? { index: rows[0].i, query: page.q } : { query: page.q }) } },
        el('div', { class: 'cc-row-main' },
          el('span', { class: 'mtitle' }, el('span', { class: 'cc-row-title', text: h.title || h.date || h.meeting })),
          el('span', { class: 'cc-row-meta', text: [h.title ? h.date : null, names || null, h.count + (h.count === 1 ? ' hit' : ' hits')].filter(Boolean).join(' · ') }))))
      for (const r of rows.slice(0, SHOWN_ROWS)) {
        const tx = el('span', { class: 'tx' })
        for (const p of L.markParts(r.text, r.marks)) tx.appendChild(p.mark ? el('mark', { text: p.text }) : document.createTextNode(p.text))
        list.appendChild(el('li', { class: 'hitrow', tabindex: '0', role: 'button', title: 'Open the meeting at this line', on: { click: () => post(L.openMessage(h, r, page.q)), keydown: (e) => e.key === 'Enter' && post(L.openMessage(h, r, page.q)) } },
          el('span', { class: 'tm', text: Number.isFinite(r.t) ? L.clock(r.t) : '' }), el('span', { class: 'who', text: r.speaker || '' }), tx))
      }
    }
    box.replaceChildren(list)
  }

  ccPanel.onMessage((m) => {
    if (!m || typeof m !== 'object') return
    if (m.type === 'guest') {
      page.guest = true
      return render()
    }
    if (m.type === 'state') {
      page.st = m
      return render()
    }
    if (m.type === 'lines') return addLines(m)
    if (m.type === 'diagnostics') {
      const d = $('diag')
      if (d) d.textContent = String(m.text || '')
      return
    }
    if (m.type === 'meetings') {
      page.meetings = Array.isArray(m.list) ? m.list : []
      if (page.mode === 'ready') drawMeetings()
      return
    }
    if (m.type === 'hits') {
      if (m.seq !== page.seq || !page.q.trim()) return // an older query's answer
      page.hits = Array.isArray(m.hits) ? m.hits : []
      if (page.mode === 'ready') drawHits()
      return
    }
    if (m.type === 'notice') return notice(String(m.text || ''), !!m.error)
  })

  // Every connection (the first load, the host restarting) starts with hello: the host answers with the state,
  // the live lines so far and the meetings.
  ccPanel.onConnect(() => post({ type: 'hello' }))
  render()
})()
