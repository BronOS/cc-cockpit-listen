'use strict'
// The Listen settings page's decisions, free of the DOM so node:test can check them (test/settings-page.test.js
// requires this file; the page loads it as a classic script before index.js, where it is globalThis.ListenSettings).
// index.js only turns them into elements, every string through textContent.

const STEPS = ['download', 'unpack', 'check', 'models']
const STEP_LABELS = { download: 'Download the recorder', unpack: 'Unpack it', check: 'Check that macOS runs it', models: 'Download and prepare the speech models' }

/** "12 of 48 MB" for byte counts. */
function amountText(done, total) {
  return Math.round(done / 1e6) + ' of ' + Math.max(1, Math.round(total / 1e6)) + ' MB'
}

/**
 * What the page draws, from the host's state: mode 'loading' | 'unsupported' | 'server' | 'placeholder' |
 * 'installing' | 'installed' | 'missing', with the texts and the install's steps.
 */
function view(st) {
  if (!st) return { mode: 'loading' }
  if (st.unsupported) return { mode: 'unsupported', text: String(st.unsupported) }
  if (st.installing) {
    const i = st.installing
    const at = Math.max(0, STEPS.indexOf(i.step))
    const steps = STEPS.map((s, n) => {
      let label = STEP_LABELS[s]
      if (n === at && s === 'download' && Number(i.total) > 0) label += ': ' + amountText(Number(i.done) || 0, Number(i.total))
      if (n === at && s === 'models' && i.detail) label += ': ' + String(i.detail)
      return { label, state: n < at ? 'done' : n === at ? 'now' : 'later' }
    })
    const percent = i.step === 'download' && Number(i.total) > 0 ? Math.max(0, Math.min(100, Math.round(((Number(i.done) || 0) / Number(i.total)) * 100))) : null
    return {
      mode: 'installing',
      steps,
      percent,
      help: i.here ? 'Closing this window stops the install; Install again picks up where it stopped.' : 'Running in another window.',
    }
  }
  if (st.installed) return { mode: 'installed', text: 'Listen Recorder ' + st.installed.recorder + ' and its speech models are installed.', recording: !!st.recording }
  if (st.serverMode) return { mode: 'server', text: 'Listen records on the desktop app only: in server mode there is no microphone or screen at this computer.' }
  if (st.placeholder) return { mode: 'placeholder', text: 'This build of Listen has no recorder pinned yet, so there is nothing to install.' }
  return {
    mode: 'missing',
    text: 'Listen Recorder ' + st.pinned + ': a small app that records the call and your microphone, and about 1 GB of speech models. All of it goes into the plugin\'s own folder, nothing into your system. The first recording makes macOS ask for the microphone and for system audio recording.',
    error: st.error ? String(st.error) : null,
  }
}

/**
 * The Known voices group, from the host's `voices` message ({ on, file, exists, people: [{ name, samples }], error }):
 * mode 'loading' | 'error' | 'off' | 'empty' | 'people', with its text. Forget all shows whenever voices.json exists,
 * even with the setting off: deleting the person's data never needs the setting.
 */
function voicesView(v) {
  if (!v) return { mode: 'loading' }
  if (v.error) return { mode: 'error', text: String(v.error), forgetAll: false }
  const where = 'voices.json in this project\'s meetings folder' + (v.file ? ' (' + String(v.file) + ')' : '')
  if (!v.on) return { mode: 'off', text: 'Recognise voices is off for this project (the setting above): no voices are stored or compared.' + (v.exists ? ' Voices stored earlier are still in ' + where + '.' : ''), forgetAll: !!v.exists }
  const people = Array.isArray(v.people) ? v.people.map((p) => ({ name: String(p.name), samples: Number(p.samples) || 0, text: (Number(p.samples) || 0) + ((Number(p.samples) || 0) === 1 ? ' sample' : ' samples') })) : []
  if (!people.length) return { mode: 'empty', text: 'No known voices yet. Confirm a speaker\'s name in a transcript (the Listen panel) and their voiceprint is kept in ' + where + '.', forgetAll: !!v.exists }
  return { mode: 'people', text: 'Voiceprints (no audio) kept in ' + where + ', the newest 10 per person. They never leave this Mac.', people, forgetAll: true }
}

const api = { view, voicesView, amountText, STEPS, STEP_LABELS }
if (typeof module === 'object' && module.exports) module.exports = api
else globalThis.ListenSettings = api
