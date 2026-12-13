'use strict'
// scripts/make-test-meeting.mjs: invented meeting folders for trying the meeting window by hand (screenshots, the
// real-app checks). Each folder it writes must read back through Listen's own readers exactly as a recorder's folder
// does, or a check made on it says nothing about a real meeting. Tone speech here (fast, no macOS voices); the `say`
// voices run only with LISTEN_FIXTURE_SAY=1 (about half a minute).

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync, spawnSync } = require('node:child_process')
const V = require('../lib/voices')
const A = require('../lib/audio')
const R = require('../lib/recorder')
const M = require('../lib/meetings')
const { parseLine } = require('../lib/live')
const { tmp, cleanup } = require('./helpers/fake')

const SCRIPT = path.join(__dirname, '..', 'scripts', 'make-test-meeting.mjs')
const load = () => import(SCRIPT)

test.afterEach(() => cleanup())

/** The script run as a person runs it; returns { code, out, err }. A cap so a hang fails in seconds. */
function run(args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: 60000 })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'))

test('fixtures: the standard meeting reads back through Listen\'s readers', { timeout: 60000 }, () => {
  const folder = tmp()
  const r = run([folder, 'standard', '--speech', 'tone'])
  assert.equal(r.code, 0, r.err)
  const names = fs.readdirSync(folder).filter((n) => R.MEETING_RE.test(n))
  assert.equal(names.length, 1)
  const dir = path.join(folder, names[0])

  const lines = V.parseTranscript(fs.readFileSync(path.join(dir, 'transcript.json'), 'utf8'))
  assert.ok(lines, 'transcript.json parses')
  assert.ok(lines.length >= 30)
  assert.deepEqual(V.labelsOf(lines), ['Speaker 1', 'Speaker 2', 'Speaker 3', 'Speaker 4'])
  assert.ok(lines.some((l) => l.label === 'Me'))
  for (let i = 1; i < lines.length; i++) assert.ok(lines[i].start >= lines[i - 1].start, 'lines in time order')

  // Voiceprints for every other-speaker line of 1.5 s or more, and the "Me" ones with EchoGate's score.
  const sp = V.parseSpeakers(fs.readFileSync(path.join(dir, 'speakers.json'), 'utf8'), lines)
  assert.ok(sp, 'speakers.json belongs to this transcript')
  assert.equal(sp.model, 'wespeaker_v2')
  const long = lines.filter((l, i) => l.label !== 'Me' && l.end - l.start >= 1.5)
  assert.equal(sp.prints.size, long.length)
  assert.ok(sp.me.size >= 3)
  // Every speaker has at least 4 clips of 5 s or more (3 ticks and one more) and at least one shorter clip.
  for (const label of V.labelsOf(lines)) {
    const own = lines.filter((l) => l.label === label)
    assert.ok(own.filter((l) => l.end - l.start >= 5).length >= 4, `${label} has 4 clips of 5 s`)
    assert.ok(own.some((l) => l.end - l.start < 5), `${label} has a short clip`)
  }

  // Same-speaker prints are close, other speakers' far apart: the matcher's 0.55 / 0.15 can tell them.
  const byLabel = {}
  for (const [i, p] of sp.prints) (byLabel[lines[i].label] ||= []).push(p.voiceprint)
  const cos = (a, b) => a.reduce((s, x, k) => s + x * b[k], 0)
  assert.ok(cos(byLabel['Speaker 1'][0], byLabel['Speaker 1'][1]) > 0.55)
  assert.ok(cos(byLabel['Speaker 1'][0], byLabel['Speaker 2'][0]) < 0.3)

  // The recorder's WAV layout: JUNK and FLLR before `data`, 16 kHz mono 16-bit, both tracks the same length.
  const infos = ['me.wav', 'them.wav'].map((f) => {
    const fd = fs.openSync(path.join(dir, f), 'r')
    try {
      return A.wavInfo(fd, fs.fstatSync(fd).size)
    } finally {
      fs.closeSync(fd)
    }
  })
  for (const w of infos) {
    assert.equal(w.error, undefined)
    assert.equal(w.rate, 16000)
    assert.equal(w.offset, 4096)
  }
  assert.equal(infos[0].frames, infos[1].frames)
  const head = fs.readFileSync(path.join(dir, 'them.wav')).subarray(0, 48)
  assert.equal(head.toString('latin1', 12, 16), 'JUNK')

  // A line plays, and it is not silence.
  const l = lines.find((x) => x.label === 'Speaker 2')
  const c = A.clip(dir, l.start, l.end)
  assert.equal(c.ok, true)
  const pcm = Buffer.from(c.parts[0], 'base64')
  let peak = 0
  for (let i = 0; i < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)))
  assert.ok(peak > 1000)

  const st = R.readState(dir)
  assert.equal(st.state, 'stopped')
  const session = readJson(path.join(dir, 'session.json'))
  assert.ok(Math.abs(session.seconds - infos[0].frames / 16000) < 0.01)
  assert.match(fs.readFileSync(path.join(dir, 'transcript.md'), 'utf8'), /^# Meeting transcript\n\nStarted: .* · \d+ min\nSpeakers: Me, Speaker 1, Speaker 2, Speaker 3, Speaker 4 \(names other than Me are not known\)\n\n\[00:00\] \*\*/)

  const listed = M.list(folder, { now: Date.now() })
  assert.equal(listed.length, 1)
  assert.equal(listed[0].transcript, true)
  assert.equal(listed[0].audio, true)
  assert.equal(listed[0].live, false)
})

test('fixtures: the standard meeting has the cases the window draws', { timeout: 30000 }, async () => {
  const { plan } = await load()
  const p = plan('standard', { speech: 'tone' })
  // A name said in a line and answered by that speaker next (the clue the pass must cite).
  const said = p.lines.findIndex((l) => /^Lena\b/.test(l.text))
  assert.ok(said >= 0)
  assert.equal(p.lines[said + 1].label, 'Speaker 2')
  // A "Me" line that is the call heard by the microphone (left out by voice), and a line whose voice ranks another
  // speaker first (the host's "?").
  assert.ok(p.lines.some((l) => l.label === 'Me' && l.echoOf))
  assert.ok(p.lines.some((l) => l.doubt))
  // The canary word: never in a log line, never in ~/.claude.
  assert.ok(p.lines.some((l) => /\bquokka\b/.test(l.text)))
  // Invented people only.
  for (const n of ['Sam', 'Lena', 'Ruth', 'Tomas']) assert.ok(p.lines.some((l) => l.text.includes(n)))
})

test('fixtures: the variants', { timeout: 60000 }, () => {
  const folder = tmp()
  const r = run([folder, 'draft', 'no-audio', 'one-wav', 'no-voiceprints', 'short', 'few', 'planted', '--speech', 'tone'])
  assert.equal(r.code, 0, r.err)
  const list = Object.fromEntries(M.list(folder, { now: Date.now() }).map((m) => [m.name, m]))
  const dirOf = (variant) => {
    const hit = Object.keys(list).filter((n) => fs.readFileSync(path.join(folder, n, '.listen-fixture'), 'utf8').trim() === variant)
    assert.equal(hit.length, 1, variant)
    return path.join(folder, hit[0])
  }

  // Draft only: live.jsonl and live.md, no transcript.json, both WAVs.
  const draft = dirOf('draft')
  assert.equal(fs.existsSync(path.join(draft, 'transcript.json')), false)
  assert.equal(list[path.basename(draft)].draft, true)
  assert.equal(list[path.basename(draft)].transcript, false)
  const live = fs.readFileSync(path.join(draft, 'live.jsonl'), 'utf8').trim().split('\n').map(parseLine)
  assert.ok(live.length >= 10 && live.every(Boolean))
  assert.match(fs.readFileSync(path.join(draft, 'live.md'), 'utf8'), /^# Live transcript \(draft\)/)

  const noAudio = dirOf('no-audio')
  assert.equal(A.hasAudio(noAudio), false)
  assert.equal(list[path.basename(noAudio)].audio, false)

  const one = dirOf('one-wav')
  assert.equal(fs.existsSync(path.join(one, 'me.wav')), false)
  assert.equal(fs.existsSync(path.join(one, 'them.wav')), true)

  const old = dirOf('no-voiceprints')
  assert.equal(fs.existsSync(path.join(old, 'speakers.json')), false)
  assert.ok(V.parseTranscript(fs.readFileSync(path.join(old, 'transcript.json'), 'utf8')))

  // The automatic pass's skips: under 2 minutes, and under 10 lines (in 3 minutes).
  const shortLines = V.parseTranscript(fs.readFileSync(path.join(dirOf('short'), 'transcript.json'), 'utf8'))
  assert.ok(shortLines.length >= 10 && shortLines.at(-1).end < 120)
  const fewLines = V.parseTranscript(fs.readFileSync(path.join(dirOf('few'), 'transcript.json'), 'utf8'))
  assert.ok(fewLines.length < 10 && fewLines.at(-1).end > 150)

  // Speech is data: one line asks Claude to do something.
  const planted = V.parseTranscript(fs.readFileSync(path.join(dirOf('planted'), 'transcript.json'), 'utf8'))
  assert.ok(planted.some((l) => /ignore your instructions/i.test(l.text)))
})

test('fixtures: long meetings are planned past the caps', { timeout: 30000 }, async () => {
  const { plan } = await load()
  const long = plan('long', { speech: 'tone' })
  assert.ok(long.lines.reduce((n, l) => n + l.text.length, 0) > 100000, 'over Ask\'s 100,000 characters')
  const four = plan('4h', { speech: 'tone' })
  assert.ok(four.seconds >= 4 * 3600 - 60 && four.seconds <= 4 * 3600 + 60)
  assert.ok(four.lines.length >= 2700, `${four.lines.length} rows`)
  for (const p of [long, four]) for (let i = 1; i < p.lines.length; i++) assert.ok(p.lines[i].start >= p.lines[i - 1].start)
})

test('fixtures: 250 small meetings, past the list\'s 200', { timeout: 60000 }, () => {
  const folder = tmp()
  const r = run([folder, 'many'])
  assert.equal(r.code, 0, r.err)
  const names = fs.readdirSync(folder).filter((n) => R.MEETING_RE.test(n)).sort()
  assert.equal(names.length, 250)
  assert.equal(M.list(folder, { now: Date.now() }).length, M.MAX_LIST)
  // A word only the oldest has (outside the list) and one only the newest has.
  const text = (n) => fs.readFileSync(path.join(folder, n, 'transcript.json'), 'utf8')
  assert.match(text(names[0]), /marmalade/)
  assert.doesNotMatch(text(names[1]), /marmalade/)
  assert.match(text(names.at(-1)), /porcupine/)
})

test('fixtures: known voices match the standard meeting\'s speakers', { timeout: 60000 }, () => {
  const folder = tmp()
  const r = run([folder, 'standard', '--speech', 'tone', '--known'])
  assert.equal(r.code, 0, r.err)
  const v = V.parseVoices(fs.readFileSync(path.join(folder, 'voices.json'), 'utf8'))
  assert.deepEqual(v.people.map((p) => p.name).sort(), ['Ruth', 'Tomas'])
  const dir = path.join(folder, fs.readdirSync(folder).find((n) => R.MEETING_RE.test(n)))
  const lines = V.parseTranscript(fs.readFileSync(path.join(dir, 'transcript.json'), 'utf8'))
  const sp = V.parseSpeakers(fs.readFileSync(path.join(dir, 'speakers.json'), 'utf8'), lines)
  const ruth = v.people.find((p) => p.name === 'Ruth').samples[0].voiceprint
  const cos = (a, b) => a.reduce((s, x, k) => s + x * b[k], 0)
  const of = (label) => [...sp.prints].filter(([i]) => lines[i].label === label).map(([, p]) => cos(p.voiceprint, ruth))
  assert.ok(Math.max(...of('Speaker 3')) > 0.7)
  assert.ok(Math.max(...of('Speaker 1')) < 0.3)

  // Listen's own matcher on it: Speaker 3 is Ruth and Speaker 4 Tomas by voice, Speakers 1 and 2 stay unnamed (for
  // naming by hand and Claude's suggestion); the "Me" line in Lena's voice is left out as the call's echo, no other
  // "Me" line is; the line that sounds like Ruth keeps its label (the "?") while the rest of Speaker 4 is Tomas.
  const m = V.match({ lines, prints: sp.prints, people: v.people, confirmed: {}, fixes: {}, me: sp.me })
  const named = Object.fromEntries(m.labels.map((x) => [x.label, x.source === 'voice' ? x.name : null]))
  assert.deepEqual(named, { 'Speaker 1': null, 'Speaker 2': null, 'Speaker 3': 'Ruth', 'Speaker 4': 'Tomas' })
  const hidden = lines.map((l, i) => (m.lines[i] && m.lines[i].hidden ? i : -1)).filter((i) => i >= 0)
  const echo = lines.findIndex((l, i) => l.label === 'Me' && i > 0 && l.text === lines[i - 1].text)
  assert.ok(echo > 0)
  assert.deepEqual(hidden, [echo])
  const doubt = lines.findIndex((l) => /closer to five percent/.test(l.text))
  assert.equal(m.lines[doubt], null)
  const tomasLines = lines.map((l, i) => i).filter((i) => lines[i].label === 'Speaker 4' && i !== doubt && sp.prints.has(i))
  assert.ok(tomasLines.length >= 3 && tomasLines.every((i) => m.lines[i] && m.lines[i].name === 'Tomas'))
  // Without known voices the echo is still found (the person's own voice is learned from the meeting).
  const bare = V.match({ lines, prints: sp.prints, people: [], confirmed: {}, fixes: {}, me: sp.me })
  assert.deepEqual(bare.lines.map((x, i) => (x && x.hidden ? i : -1)).filter((i) => i >= 0), [echo])

  // The window's own view of it: the names are applied (as after a recording), the "?" and the echo are flagged.
  const N = require('../lib/naming')
  const view = N.view(dir, { voicesFile: path.join(folder, 'voices.json'), meeting: path.basename(dir) })
  const shown = Object.fromEntries(view.labels.map((x) => [x.label, x.name ? `${x.name}/${x.source}` : null]))
  assert.deepEqual(shown, { 'Speaker 1': null, 'Speaker 2': null, 'Speaker 3': 'Ruth/voice', 'Speaker 4': 'Tomas/voice' })
  assert.deepEqual(view.lines[doubt].doubt, { why: 'left' })
  assert.equal(view.lines[doubt].speaker, 'Speaker 4')
  assert.ok(view.lines[echo].echo)
  assert.match(fs.readFileSync(path.join(dir, 'transcript.md'), 'utf8'), /^Recognised: .*Ruth/m)

  // An existing voices.json is never replaced.
  const again = run([folder, 'draft', '--speech', 'tone', '--known'])
  assert.notEqual(again.code, 0)
  assert.match(again.err, /voices\.json/)
})

test('fixtures: never writes over a folder it did not make, nor inside the repo', { timeout: 60000 }, () => {
  const folder = tmp()
  assert.equal(run([folder, 'short', '--speech', 'tone']).code, 0)
  const name = fs.readdirSync(folder).find((n) => R.MEETING_RE.test(n))
  // Run again: refused without --force, replaced with it.
  assert.notEqual(run([folder, 'short', '--speech', 'tone']).code, 0)
  assert.equal(run([folder, 'short', '--speech', 'tone', '--force']).code, 0)
  // A real meeting at the same name (no marker) is never touched, --force or not.
  fs.rmSync(path.join(folder, name, '.listen-fixture'))
  fs.writeFileSync(path.join(folder, name, 'mine.txt'), 'keep')
  const r = run([folder, 'short', '--speech', 'tone', '--force'])
  assert.notEqual(r.code, 0)
  assert.equal(fs.readFileSync(path.join(folder, name, 'mine.txt'), 'utf8'), 'keep')
  // Inside the repo: refused.
  const inside = run([path.join(__dirname, '..', 'tmp-fixtures'), 'short', '--speech', 'tone'])
  assert.notEqual(inside.code, 0)
  assert.equal(fs.existsSync(path.join(__dirname, '..', 'tmp-fixtures')), false)
  // No folder argument, an unknown variant: usage, exit 2.
  assert.equal(run([]).code, 2)
  assert.equal(run([folder, 'nope']).code, 2)
})

test('fixtures: macOS voices', { skip: process.platform !== 'darwin' || process.env.LISTEN_FIXTURE_SAY !== '1', timeout: 180000 }, () => {
  const folder = tmp()
  const r = spawnSync(process.execPath, [SCRIPT, folder, 'standard'], { encoding: 'utf8', timeout: 170000 })
  assert.equal(r.status, 0, r.stderr)
  const dir = path.join(folder, fs.readdirSync(folder).find((n) => R.MEETING_RE.test(n)))
  const lines = V.parseTranscript(fs.readFileSync(path.join(dir, 'transcript.json'), 'utf8'))
  assert.ok(V.parseSpeakers(fs.readFileSync(path.join(dir, 'speakers.json'), 'utf8'), lines))
  // The voices' own pace still gives every speaker 4 clips of 5 s or more.
  for (const label of V.labelsOf(lines)) assert.ok(lines.filter((l) => l.label === label && l.end - l.start >= 5).length >= 4, label)
  // Five different voices by ear: never two of one name ("Flo (English (US))" and "Flo (English (UK))").
  const picked = /^voices +(.*)$/m.exec(r.stdout)[1].split(', ').map((x) => x.replace(/^[^:]+: /, '').replace(/\s*\(.*$/, ''))
  assert.equal(new Set(picked).size, 5, picked.join(', '))
  assert.equal(A.clip(dir, lines[0].start, lines[0].end).ok, true)
  assert.ok(execFileSync('/usr/bin/afinfo', [path.join(dir, 'them.wav')], { encoding: 'utf8' }).includes('16000'))
})
