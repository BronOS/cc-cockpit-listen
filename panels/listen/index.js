// The Listen panel. Everything shown comes from the host's messages; every string goes in through textContent,
// never as markup (live lines and transcripts are other people's words, file contents and recorder output).
// The host checks every action (who, which view, which meeting); the page only asks.
//
// Host messages: state { serverMode, unsupported, installed, folder, rec, starting, transcribing, lastError },
// lines { reset, lines }, meetings { list }, text { name, date, kind, text, truncated, speakers }, notice { text,
// error }, diagnostics { text }, guest.
// Page messages: hello, record, stop, meetings, view { name }, ask { name }, reveal { name }, transcribe { name },
// diagnostics (answered with diagnostics { text }), confirm { name, label, person } (Confirm a proposal or a voice
// match, Rename), forget { name, label } (Forget this name), fixLine { name, index, text, to }, play { name, id,
// start, end } (answered with audio { id, part, parts, rate, data } or audio { id, error }).
;(function () {
  'use strict'
  const L = globalThis.ListenLogic
  const $ = (id) => document.getElementById(id)
  const page = { st: null, guest: false, lines: [], meetings: [], viewing: null, stick: true, mode: null, topKey: null, listJson: null, renaming: null, fixing: null }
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
    const mode = view === 'ready' ? (page.viewing ? 'viewer' : 'ready') : view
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
      else if (mode === 'viewer') buildViewer(main)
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
    main.appendChild(el('div', { class: 'section' }, el('span', { class: 'grow', text: 'Live transcript' })))
    const lines = el('div', { id: 'lines', 'aria-live': 'off' })
    lines.addEventListener('scroll', () => (page.stick = L.atBottom(lines.scrollTop, lines.clientHeight, lines.scrollHeight)))
    main.appendChild(lines)
    for (const l of page.lines) lines.appendChild(lineEl(l))
    lines.scrollTop = lines.scrollHeight
    page.stick = true
    main.appendChild(el('div', { id: 'transcribing', class: 'small', style: 'padding: 0 var(--cc-space-3)' }))
    main.appendChild(el('div', { class: 'section' }, el('span', { class: 'grow', text: 'Meetings' }), button('Refresh', () => post({ type: 'meetings' }), 'cc-ghost', 'Read the meetings folder again')))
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
    tr.replaceChildren(...(st.transcribing || []).map((t) => el('div', {}, el('span', { class: 'cc-spinner', style: 'width:10px;height:10px;margin-right:6px' }), 'Transcribing ' + t.name + ': ' + t.step)))
    drawMeetings()
  }

  // ---- the live transcript ----

  function lineEl(l) {
    return el('p', {}, el('span', { class: 't', text: L.stamp(l.start) }), el('span', { class: 's' + (l.speaker === 'Me' ? ' me' : ''), text: l.speaker + ':' }), l.text)
  }

  function addLines(m) {
    if (m.reset) page.lines = []
    const add = Array.isArray(m.lines) ? m.lines : []
    page.lines = page.lines.concat(add).slice(-MAX_LINES)
    const box = $('lines')
    if (!box || page.mode !== 'ready') return
    if (m.reset) box.replaceChildren()
    for (const l of add) box.appendChild(lineEl(l))
    while (box.childElementCount > MAX_LINES) box.firstElementChild.remove()
    if (page.stick) box.scrollTop = box.scrollHeight
  }

  // ---- past meetings ----

  function drawMeetings() {
    const box = $('meetings')
    if (!box) return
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
      list.appendChild(el('li', { class: 'cc-row', tabindex: '0' }, el('div', { class: 'cc-row-main' }, el('span', { class: 'cc-row-title', text: m.date }), el('span', { class: 'cc-row-meta', text: L.meetingMeta(m) }))))
      if (acts.length) list.appendChild(el('li', { class: 'acts' }, acts.map((a) => (a === 'trash' ? trashButton(m) : button(L.ACTION_LABELS[a], () => act(a, m), a === 'ask' ? '' : 'cc-ghost')))))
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
    if (a === 'view') {
      page.viewing = { name: m.name, date: m.date, loading: true }
      render()
    }
    post({ type: a === 'retranscribe' ? 'transcribe' : a, name: m.name })
  }

  // ---- the transcript viewer ----

  function buildViewer(main) {
    const v = page.viewing
    const head = el('div', { class: 'section' }, button('Back', () => (stopAudio(true), (page.viewing = null), (page.renaming = null), render()), 'cc-ghost', 'Back to the meetings'), el('span', { class: 'grow', text: (v.kind === 'draft' ? 'Live draft · ' : 'Transcript · ') + v.date }))
    if (v.kind === 'transcript') head.appendChild(button('Ask Claude', () => post({ type: 'ask', name: v.name }), '', 'Open a Claude tab that summarises this meeting into notes.md'))
    main.appendChild(head)
    if (v.loading) return main.appendChild(el('div', { class: 'cc-empty' }, el('span', { class: 'cc-spinner' })))
    if (v.truncated) main.appendChild(el('div', { class: 'small', style: 'padding: 0 var(--cc-space-3)', text: 'Only the beginning is shown here; the whole file is in the meeting\'s folder.' }))
    if (v.kind === 'transcript' && v.speakers && v.speakers.labels && v.speakers.labels.length) main.appendChild(speakersBox(v))
    if (v.kind === 'transcript' && v.speakers && Array.isArray(v.speakers.lines) && v.speakers.lines.length) return main.appendChild(linesView(v))
    main.appendChild(el('pre', { id: 'viewer', text: v.text || '(empty)' }))
  }

  // ---- the transcript's lines, each one fixable: Not me (the call's echo), This was…, Undo ----

  function linesView(v) {
    const box = el('div', { id: 'viewer', class: 'fixable' })
    const head = L.headerText(v.text)
    if (head) box.appendChild(el('div', { class: 'head', text: head }))
    for (const l of v.speakers.lines) {
      const me = l.label === 'Me'
      const note = L.lineNote(v.speakers, l)
      const playing = audio.line === l.i && audio.name === v.name
      const row = el(
        'p',
        { class: L.lineGone(l) ? 'gone' : null },
        el('span', { class: 't', text: L.stamp(l.start) }),
        el('span', { class: 's' + (me ? ' me' : ''), text: l.speaker + ':' }),
        l.text,
        note ? el('span', { class: 'small', text: ' (' + note + ')' }) : null,
        v.speakers.audio && typeof l.end === 'number'
          ? el('button', { type: 'button', class: 'cc-ghost fix' + (playing ? ' on' : ''), title: playing ? 'Stop' : 'Play this moment of the recording', 'aria-label': (playing ? 'Stop playing' : 'Play') + ' the line at ' + L.stamp(l.start), on: { click: () => (playing ? stopAudio() : play(v, l)) } }, playing ? '■' : '▶')
          : null,
        l.label ? el('button', { type: 'button', class: 'cc-ghost fix', title: 'Fix this line', 'aria-label': 'Fix the line at ' + L.stamp(l.start), on: { click: () => ((page.fixing = page.fixing === l.i ? null : l.i), rebuild()) } }, '⋯') : null
      )
      box.appendChild(row)
      if (page.fixing === l.i) box.appendChild(fixActs(v, l))
    }
    return box
  }

  function fixActs(v, l) {
    const fix = (to) => send({ type: 'fixLine', name: v.name, index: l.i, text: l.text, to })
    const acts = []
    if (l.fix) acts.push(button('Undo', () => fix(null), 'cc-ghost', l.fix === 'echo' ? 'Put this line back' : l.fix === 'me' ? 'Leave it out again, as the voice check did' : 'Give this line back to ' + l.label))
    if (l.label === 'Me') {
      if (!l.fix && l.echo) acts.push(button('It was me', () => fix('me'), 'cc-ghost', 'The voice check took this line for someone on the call. Keeps it as yours (Undo leaves it out again).'))
      else if (!l.fix) acts.push(button('Not me: the call\'s echo', () => fix('echo'), 'cc-ghost', 'The microphone heard the speakers: these words are already in the transcript under the person who said them. Removes the line (Undo puts it back).'))
    } else {
      const choices = L.moveChoices(v.speakers, l)
      if (choices.length) {
        const sel = el('select', { 'aria-label': 'Who said this line' }, el('option', { value: '', text: 'This was…' }), choices.map((c) => el('option', { value: c.value, text: c.text })))
        sel.addEventListener('change', () => {
          const c = choices.find((x) => x.value === sel.value)
          if (c) fix(c.to)
        })
        acts.push(sel)
      }
    }
    acts.push(button('Cancel', () => ((page.fixing = null), rebuild()), 'cc-ghost'))
    return el('div', { class: 'acts' }, acts)
  }

  // ---- playing a line: the host sends the recording's samples (the page's CSP loads no media), Web Audio plays ----

  const audio = { ctx: null, id: 0, want: null, name: null, line: null, at: 0, sources: [] }

  function play(v, l) {
    stopAudio(true)
    const C = window.AudioContext || window.webkitAudioContext
    if (!C) return notice('This browser cannot play sound here.', true)
    try {
      // Made and resumed inside the click: a browser lets a page start sound only from a gesture.
      if (!audio.ctx) audio.ctx = new C()
      audio.ctx.resume().catch(() => {})
    } catch {
      return notice('This browser cannot play sound here.', true)
    }
    audio.id += 1
    Object.assign(audio, { want: audio.id, name: v.name, line: l.i, at: 0, sources: [] })
    post({ type: 'play', name: v.name, id: audio.id, start: l.start, end: l.end })
    rebuild()
  }

  function stopAudio(quiet) {
    for (const s of audio.sources) {
      try {
        s.onended = null
        s.stop()
      } catch {}
    }
    const was = audio.line !== null
    Object.assign(audio, { want: null, name: null, line: null, at: 0, sources: [] })
    if (was && !quiet) rebuild()
  }

  /** One part of a clip (in order: one port, posted in order), played right after the part before it. */
  function audioPart(m) {
    if (m.id !== audio.want || !audio.ctx) return
    if (m.error) return stopAudio()
    const ints = L.pcm16(String(m.data || ''))
    if (!ints.length || !(m.rate >= 3000 && m.rate <= 96000)) return stopAudio()
    const buf = audio.ctx.createBuffer(1, ints.length, m.rate)
    const ch = buf.getChannelData(0)
    for (let i = 0; i < ints.length; i++) ch[i] = ints[i] / 32768
    const src = audio.ctx.createBufferSource()
    src.buffer = buf
    src.connect(audio.ctx.destination)
    const at = Math.max(audio.ctx.currentTime + 0.05, audio.at)
    src.start(at)
    audio.at = at + buf.duration
    audio.sources.push(src)
    if (m.part === m.parts - 1) {
      const id = m.id
      src.onended = () => {
        if (audio.want === id) stopAudio()
      }
    }
  }

  // ---- the speakers of the transcript: names, proposals, Confirm / Rename / Forget this name ----

  function speakersBox(v) {
    const sp = v.speakers
    const list = el('ul', { class: 'cc-list' })
    for (const r of L.speakerRows(sp)) {
      const acts = []
      if (page.renaming === r.label) acts.push(renameField(v, r))
      else {
        if (r.confirm) acts.push(button('Confirm', () => send({ type: 'confirm', name: v.name, label: r.label, person: r.name }), 'cc-ghost', 'Confirm this name: the voice is kept to recognise them later (with Recognise voices on)'))
        acts.push(button(r.forget ? 'Rename…' : 'Name…', () => ((page.renaming = r.label), rebuild()), 'cc-ghost', 'Give this speaker a name'))
        if (r.forget) acts.push(button('Forget name', () => send({ type: 'forget', name: v.name, label: r.label }), 'cc-ghost', 'Back to ' + r.label + ': no name, and no voice kept from this meeting'))
      }
      list.appendChild(el('li', { class: 'cc-row' }, el('div', { class: 'cc-row-main' }, el('span', { class: 'cc-row-title', text: r.title }), el('span', { class: 'cc-row-meta', text: r.meta }))))
      for (const s of r.suggestions) {
        list.appendChild(
          el(
            'li',
            { class: 'acts' },
            el('span', { class: 'small', style: 'flex: 1 1 100%' }, s.name + '? ', el('span', { text: '"' + s.quote + '" ' + s.stamp })),
            button('Confirm ' + s.name, () => send({ type: 'confirm', name: v.name, label: r.label, person: s.name }), 'cc-ghost', 'Name ' + r.label + ' ' + s.name)
          )
        )
      }
      list.appendChild(el('li', { class: 'acts' }, acts))
    }
    return el('details', { class: 'cc-group', id: 'speakers', open: true }, el('summary', { class: 'cc-group-title', text: 'Speakers' }), el('div', { class: 'small', style: 'padding: 0 var(--cc-space-3) var(--cc-space-1)', text: L.speakersNote(sp) }), list)
  }

  function renameField(v, r) {
    const choices = L.nameChoices(v.speakers, r.label)
    const input = el('input', { type: 'text', list: 'speaker-names', maxlength: '60', placeholder: 'Name', 'aria-label': 'Name for ' + r.label, style: 'flex: 1; min-width: 8em' })
    const err = el('span', { class: 'cc-error', role: 'alert' })
    const save = () => {
      const e = L.nameError(input.value)
      if (e) return (err.textContent = e)
      send({ type: 'confirm', name: v.name, label: r.label, person: input.value.trim() })
    }
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') save()
      else if (e.key === 'Escape') (page.renaming = null), rebuild()
    })
    setTimeout(() => input.focus(), 0)
    return [input, el('datalist', { id: 'speaker-names' }, choices.map((n) => el('option', { value: n }))), button('Save', save, 'cc-primary'), button('Cancel', () => ((page.renaming = null), rebuild()), 'cc-ghost'), err]
  }

  function send(m) {
    page.renaming = null
    page.fixing = null
    post(m)
  }

  /** The viewer drawn again (same meeting), keeping where the transcript was scrolled. */
  function rebuild() {
    const pre = $('viewer')
    const top = pre ? pre.scrollTop : 0
    page.mode = null
    render()
    const again = $('viewer')
    if (again) again.scrollTop = top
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
    if (m.type === 'audio') return audioPart(m)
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
    if (m.type === 'text') {
      if (!page.viewing || page.viewing.name !== m.name) return
      const same = !page.viewing.loading
      page.viewing = { name: m.name, date: String(m.date || m.name), kind: m.kind === 'draft' ? 'draft' : 'transcript', text: String(m.text || ''), truncated: !!m.truncated, speakers: m.speakers && typeof m.speakers === 'object' ? m.speakers : null }
      if (same) return rebuild() // a rename or new proposals: the same meeting again
      stopAudio(true)
      page.renaming = null
      page.fixing = null
      page.mode = null
      return render()
    }
    if (m.type === 'notice') {
      if (m.error && page.viewing && page.viewing.loading) {
        page.viewing = null
        render()
      }
      return notice(String(m.text || ''), !!m.error)
    }
  })

  // Every connection (the first load, the host restarting) starts with hello: the host answers with the state,
  // the live lines so far and the meetings.
  ccPanel.onConnect(() => post({ type: 'hello' }))
  render()
})()
