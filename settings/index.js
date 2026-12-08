'use strict'
// Listen's settings page (Settings › Plugins › Listen): Install, Remove and the recorder's state. The host answers
// with its state ({ type: 'state' }) on ready and after every change, and once a second while an install runs (in
// this window or another); a refused action comes back as { type: 'refused', reason }. Every string goes in through
// textContent. Decisions are in logic.js (ListenSettings).
//
// Page messages: ready, install, remove, forgetPerson { person }, forgetVoices. The host also sends { type: 'voices' }
// (this window's project's known voices: names and sample counts) on ready and after every change.

const S = globalThis.ListenSettings
const page = { st: null, voices: null, confirmRemove: false, confirmForget: null, refused: null, posted: null }
const $ = (id) => document.getElementById(id)

function el(tag, props, ...children) {
  const n = document.createElement(tag)
  for (const [k, v] of Object.entries(props || {})) {
    if (k === 'class') n.className = v
    else if (k === 'text') n.textContent = v
    else if (k === 'disabled') n.disabled = v === true
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v)
    else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v === true ? '' : String(v))
  }
  for (const c of children.flat(Infinity)) if (c !== null && c !== undefined && c !== false) n.append(c)
  return n
}
const btn = (label, onclick, cls, disabled) => el('button', { type: 'button', class: cls, disabled, onclick }, label)

function group(title, desc, ...rows) {
  return el(
    'section',
    { class: 'cc-settings-group' },
    el('div', { class: 'cc-settings-head' }, el('h3', { text: title }), desc ? el('p', { class: 'cc-settings-desc', text: desc }) : null),
    el('div', { class: 'cc-settings-card' }, ...rows)
  )
}

function row(label, help, control) {
  return el(
    'div',
    { class: 'cc-settings-row' },
    el('div', { class: 'cc-settings-row-text' }, label instanceof Node ? label : el('span', { class: 'cc-settings-label', text: label }), help ? el('span', { class: 'cc-settings-help', text: help }) : null),
    el('div', { class: 'cc-settings-control' }, control)
  )
}

function send(type) {
  page.refused = null
  page.confirmRemove = false
  ccPanel.post({ type })
  render()
}

// Forget asks first, in place (the style guide: a destructive action asks first); there is no undo for a voiceprint.
function forgetControl(key, label, msg) {
  if (page.confirmForget === key)
    return el('div', { class: 'row-inline' }, btn('Forget', () => ((page.confirmForget = null), (page.refused = null), ccPanel.post(msg), render()), 'cc-danger'), btn('Cancel', () => ((page.confirmForget = null), render()), 'cc-ghost'))
  return btn(label, () => ((page.confirmForget = key), render()), 'cc-ghost')
}

function voicesRows(v) {
  if (v.mode === 'loading') return [row('Known voices', null, el('span', { class: 'cc-spinner' }))]
  if (v.mode === 'error') return [row('Known voices', v.text, null)]
  const rows = [row('Known voices', v.text, null)]
  if (v.mode === 'people') {
    rows.push(
      el(
        'ul',
        { class: 'cc-settings-grid', style: '--cc-settings-cols: minmax(0, 1fr) auto auto' },
        v.people.map((p) => el('li', { class: 'cc-settings-item' }, el('span', { class: 'cc-settings-label', text: p.name }), el('span', { class: 'cc-settings-help', text: p.text }), forgetControl('person:' + p.name, 'Forget', { type: 'forgetPerson', person: p.name })))
      )
    )
  }
  if (v.forgetAll) rows.push(row('Forget all voices', 'Deletes voices.json. Names already in transcripts stay.', forgetControl('*', 'Forget all voices', { type: 'forgetVoices' })))
  return rows
}

function recorderRows(v) {
  if (v.mode === 'loading') return [row('Recorder', null, el('span', { class: 'cc-spinner' }))]
  if (v.mode === 'unsupported') return [row('Not supported on this computer', v.text, null)]
  if (v.mode === 'server' || v.mode === 'placeholder') return [row('Recorder', v.text, null)]
  if (v.mode === 'installing') {
    const text = el(
      'div',
      { class: 'cc-settings-row-text' },
      el('span', { class: 'cc-settings-label', text: 'Installing' }),
      el('ul', { class: 'steps' }, v.steps.map((s) => el('li', { class: s.state, text: s.label }))),
      el('span', { class: 'cc-settings-help', text: v.help })
    )
    const bar = el('div', { class: 'progress' }, el('div', { style: 'width:' + (v.percent === null ? 100 : v.percent) + '%' }))
    return [el('div', { class: 'cc-settings-row' }, text, el('div', { class: 'cc-settings-control column' }, v.percent === null ? el('span', { class: 'cc-spinner' }) : bar))]
  }
  if (v.mode === 'installed') {
    const control = page.confirmRemove
      ? el('div', { class: 'row-inline' }, el('span', { class: 'cc-settings-help', text: 'Remove the recorder and its models?' }), btn('Remove', () => send('remove'), 'cc-danger'), btn('Cancel', () => ((page.confirmRemove = false), render()), 'cc-ghost'))
      : btn('Remove…', () => ((page.confirmRemove = true), render()), 'cc-danger', v.recording)
    return [row('Recorder', v.text + (v.recording ? ' A recording is running: Remove waits for it to end.' : ' Your meetings stay where they are.'), control)]
  }
  const rows = [row('Recorder', v.text, btn(v.error ? 'Install again' : 'Install', () => send('install'), 'cc-primary'))]
  if (v.error) rows.push(el('div', { class: 'cc-settings-row' }, el('div', { class: 'cc-error-line', text: 'The install did not finish. ' + v.error })))
  return rows
}

function render() {
  const v = S.view(page.st)
  const main = $('main')
  main.replaceChildren(
    page.refused ? el('div', { id: 'error' }, el('div', { class: 'cc-error-line', text: page.refused })) : el('div', { id: 'error' }),
    group('Recorder', 'Records the call\'s audio (everything the Mac plays) and your microphone, and transcribes them on this Mac. macOS on Apple silicon only.', ...recorderRows(v)),
    group(
      'Permissions',
      null,
      row('Microphone and system audio', 'macOS asks for both for "Listen Recorder" the first time you record. If you said no, allow it in System Settings › Privacy & Security › Microphone, and › Screen & System Audio Recording. The recorder is ad-hoc signed and not notarized: a Mac managed by an organisation may refuse to run it, and the install says at which step.', null),
      row('Headphones', 'Wear them: without, your microphone hears the call too. Those echoed words are dropped, and live lines lag 4 to 12 seconds.', null)
    ),
    group('Recognise voices', 'Speakers named by their voice in this project\'s meetings. Turn it on or off per project with Recognise voices above (or in Settings › This Project).', ...voicesRows(S.voicesView(page.voices)))
  )
}

ccPanel.onMessage((m) => {
  if (!m || typeof m !== 'object') return
  if (m.type === 'state') {
    page.st = m
    if (!m.installed) page.confirmRemove = false
    render()
  } else if (m.type === 'voices') {
    page.voices = m
    render()
  } else if (m.type === 'refused') {
    page.refused = String(m.reason || 'Refused')
    render()
  }
})
ccPanel.onConnect(() => ccPanel.post({ type: 'ready' }))
render()
