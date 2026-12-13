'use strict'
// lib/voices.js with synthetic voiceprints: the matching rules of design-voices.md §3 (labels, threshold and margin
// edges, splits, merges, confirmed names), relabelling that can be repeated, the transcript.md text, and files that
// do not check out.

const test = require('node:test')
const assert = require('node:assert/strict')
const V = require('../lib/voices')
const { voices, DIM } = require('./helpers/voices')

const { of, print } = voices(['sam', 'tomas', 'lena', 'ruth'])
const person = (name, ...prints) => ({ name, samples: prints.map((vp, i) => ({ meeting: '2026-12-01_090000', label: 'Speaker ' + (i + 1), seconds: 10, voiceprint: vp, at: i })) })
const PEOPLE = [person('Sam', of.sam), person('Tomas', of.tomas), person('Lena', of.lena)]

/** Lines and prints from [label, seconds, print|null]; "Me" lines have no print. */
function meeting(rows) {
  const lines = []
  const prints = new Map()
  let t = 0
  rows.forEach(([label, secs, vp], i) => {
    lines.push({ speaker: label, start: t, end: t + secs, text: `line ${i}`, label })
    if (vp) prints.set(i, { seconds: Math.min(secs, 10), voiceprint: vp })
    t += secs
  })
  return { lines, prints }
}
const run = (rows, people = PEOPLE, confirmed = {}) => {
  const m = meeting(rows)
  return { ...m, r: V.match({ lines: m.lines, prints: m.prints, people, confirmed }) }
}
// Built from codes, so the bad-name cases stay visible in an editor.
const RLO = String.fromCharCode(0x202e) // right-to-left override
const ZWSP = String.fromCharCode(0x200b) // zero-width space
const row = (r, label) => r.labels.find((x) => x.label === label)

test('cosine and the seconds-weighted mean', () => {
  assert.ok(Math.abs(V.cosine(print({ sam: 0.7 }), of.sam) - 0.7) < 1e-9)
  assert.ok(Math.abs(V.cosine(of.sam, of.tomas)) < 1e-9)
  assert.equal(V.cosine([1, 0], [0, 0]), 0)
  const m = V.meanPrint([
    { seconds: 3, voiceprint: of.sam },
    { seconds: 1, voiceprint: of.tomas },
  ])
  assert.equal(m.seconds, 4)
  assert.ok(V.cosine(m.voiceprint, of.sam) > V.cosine(m.voiceprint, of.tomas), 'weighted by seconds')
  assert.equal(V.meanPrint([]), null)
})

test('a label takes a person at 0.55 or more with a 0.15 margin; just under either stays a label', () => {
  // Just over each edge (doubles: 0.70 - 0.55 is under 0.15, so never test exactly on it).
  assert.equal(row(run([['Speaker 1', 5, print({ sam: 0.56, tomas: 0.4 })]]).r, 'Speaker 1').name, 'Sam')
  assert.equal(row(run([['Speaker 1', 5, print({ sam: 0.54, tomas: 0.2 })]]).r, 'Speaker 1').name, null, 'under 0.55')
  assert.equal(row(run([['Speaker 1', 5, print({ sam: 0.7, tomas: 0.56 })]]).r, 'Speaker 1').name, null, 'margin 0.14')
  const ok = row(run([['Speaker 1', 5, print({ sam: 0.7, tomas: 0.54 })]]).r, 'Speaker 1')
  assert.deepEqual([ok.name, ok.source, ok.match], ['Sam', 'voice', 0.7])
  // One known person: no next best to keep a margin over, the threshold alone.
  assert.equal(row(run([['Speaker 1', 5, print({ sam: 0.56 })]], [PEOPLE[0]]).r, 'Speaker 1').name, 'Sam')
  // A person's score is the best of their samples.
  assert.equal(row(run([['Speaker 1', 5, print({ ruth: 0.9 })]], [person('Ruth', print({ sam: 0.9 }), of.ruth)]).r, 'Speaker 1').name, 'Ruth')
})

test('a newcomer is never given a known name; short lines and Me lines keep their label', () => {
  const { r, lines } = run([
    ['Me', 4, null],
    ['Speaker 5', 6, print({ sam: 0.26, lena: 0.2 })],
    ['Speaker 1', 6, print({ sam: 0.9 })],
    ['Speaker 1', 1, null],
  ])
  assert.equal(row(r, 'Speaker 5').name, null)
  assert.deepEqual(r.lines, [null, null, { name: 'Sam', match: 0.9 }, { name: 'Sam', match: 0.9 }])
  const out = V.relabel(lines, r)
  assert.deepEqual(out.map((l) => [l.speaker, l.label]), [['Me', undefined], ['Speaker 5', 'Speaker 5'], ['Sam', 'Speaker 1'], ['Sam', 'Speaker 1']])
})

test('split: one label covering two people (the Speaker 7 case) goes line by line', () => {
  // As a whole Speaker 7 is close to both (fails the margin); its lines are each clearly one of them.
  const { r } = run([
    ['Speaker 7', 5, print({ tomas: 0.67, sam: 0.25 })],
    ['Speaker 7', 5, print({ sam: 0.56, tomas: 0.2 })],
    ['Speaker 7', 5, print({ tomas: 0.69, sam: 0.3 })],
    ['Speaker 7', 5, print({ tomas: 0.48, sam: 0.38 })], // ambiguous: keeps the label
    ['Speaker 7', 1, null],
  ])
  assert.equal(row(r, 'Speaker 7').name, null)
  assert.deepEqual(r.lines.map((l) => l && l.name), ['Tomas', 'Sam', 'Tomas', null, null])
  assert.deepEqual(row(r, 'Speaker 7').split, { Tomas: 2, Sam: 1 })
  // A named label: a line of someone else moves; a line that is the label's own person stays.
  const b = run([
    ['Speaker 1', 8, print({ sam: 0.9 })],
    ['Speaker 1', 8, print({ sam: 0.9 })],
    ['Speaker 1', 3, print({ tomas: 0.66, sam: 0.3 })],
  ]).r
  assert.equal(row(b, 'Speaker 1').name, 'Sam')
  assert.deepEqual(b.lines.map((l) => l.name), ['Sam', 'Sam', 'Tomas'])
  assert.equal(b.lines[2].split, true)
})

test('a voice-named label names a line only where a line of its own voice confirmed it (D5: no wrong names)', () => {
  // The 2026-12-04 case: Lena's short fragments filed under Sam's label must not read "Sam".
  const { r } = run([
    ['Speaker 7', 10, print({ sam: 0.95 })], // 0-10: confirms Sam
    ['Speaker 7', 1, null], // 10-11: short, 0 s after a confirmed line: Sam
    ['Speaker 3', 20, print({ ruth: 0.9 })], // 11-31
    ['Speaker 7', 1, null], // 31-32: short, 2 s before line 5, which its voice confirms: Sam
    ['Speaker 7', 2, print({ lena: 0.45, sam: 0.4 })], // 32-34: its own voice ranks Lena first: not Sam
    ['Speaker 7', 2, print({ sam: 0.42, lena: 0.1 })], // 34-36: Sam first at 0.42 (one line scores lower): Sam
    ['Speaker 7', 2, print({ sam: 0.3, lena: 0.1 })], // 36-38: Sam first but weak, 0 s after a confirmed line: Sam
    ['Speaker 3', 30, print({ ruth: 0.9 })], // 38-68
    ['Speaker 7', 2, print({ sam: 0.3, lena: 0.1 })], // 68-70: weak, 32 s from a confirmed line: the label
    ['Speaker 7', 1, null], // 70-71: short, 20 s or more from any confirmed line: the label
    ['Speaker 3', 20, print({ ruth: 0.9 })], // 71-91
    ['Speaker 7', 10, print({ sam: 0.95 })], // 91-101: confirms Sam (keeps the label's mean clearly his)
  ])
  assert.equal(row(r, 'Speaker 7').name, 'Sam')
  const names = r.lines.map((l) => l && l.name)
  assert.deepEqual(
    [0, 1, 3, 4, 5, 6, 8, 9].map((i) => names[i]),
    ['Sam', 'Sam', 'Sam', null, 'Sam', 'Sam', null, null]
  )
  // A name the person confirmed covers every line of the label: their word, not a voice.
  const c = run([['Speaker 7', 6, print({ sam: 0.86 })], ['Speaker 3', 30, print({ ruth: 0.9 })], ['Speaker 7', 1, null]], PEOPLE, { 'Speaker 7': 'Sam' })
  assert.equal(c.r.lines[2].name, 'Sam')
})

test('a partly named label says so: lines left as the label in the header, Speakers line and sample', () => {
  const { r, lines } = run([
    ['Speaker 7', 10, print({ sam: 0.95 })],
    ['Speaker 3', 40, print({ ruth: 0.9 })],
    ['Speaker 7', 1, null], // short, far from a confirmed line: stays Speaker 7
    ['Speaker 7', 3, print({ lena: 0.45, sam: 0.3 })], // its own voice ranks Lena first: stays Speaker 7
    ['Speaker 3', 40, print({ ruth: 0.9 })],
    ['Speaker 7', 10, print({ sam: 0.95 })],
  ])
  assert.equal(row(r, 'Speaker 7').name, 'Sam')
  assert.equal(row(r, 'Speaker 7').left, 2)
  const md = V.renderMarkdown({ lines: V.relabel(lines, r), result: r, session: null })
  assert.match(md, /^Speakers: Me, Speaker 3, Sam, Speaker 7$/m)
  assert.match(md, /Sam \(Speaker 7, voice 0\.\d\d; 2 lines left as Speaker 7\)/)
  // Confirming Sam: the line whose voice ranks Lena first is not in Sam's sample.
  const prints = new Map([...meeting([
    ['Speaker 7', 10, print({ sam: 0.95 })],
    ['Speaker 7', 10, print({ lena: 0.9 })],
  ]).prints])
  const two = meeting([['Speaker 7', 10, null], ['Speaker 7', 10, null]]).lines
  const res = V.match({ lines: two, prints, people: PEOPLE, confirmed: { 'Speaker 7': 'Sam' } })
  const sample = V.labelSample(two, prints, res, 'Speaker 7', PEOPLE, 'Sam')
  assert.ok(V.cosine(sample.voiceprint, of.lena) < 0.01 && V.cosine(sample.voiceprint, of.sam) > 0.9)
  // Every line ranking someone else first is the person correcting a wrong match: the whole label is the sample.
  const all = new Map([[0, { seconds: 10, voiceprint: print({ lena: 0.9 }) }], [1, { seconds: 10, voiceprint: print({ lena: 0.8 }) }]])
  const fix = V.labelSample(two, all, V.match({ lines: two, prints: all, people: PEOPLE, confirmed: { 'Speaker 7': 'Sam' } }), 'Speaker 7', PEOPLE, 'Sam')
  assert.ok(fix && V.cosine(fix.voiceprint, of.lena) > 0.8)
})

test('merge: two labels of one voice both show the name; the Speakers line lists it once', () => {
  const { r, lines } = run([
    ['Speaker 2', 6, print({ lena: 0.88 })],
    ['Speaker 5', 6, print({ lena: 0.8, sam: 0.1 })],
    ['Speaker 3', 6, print({ ruth: 0.9 })],
  ])
  assert.equal(row(r, 'Speaker 2').name, 'Lena')
  assert.equal(row(r, 'Speaker 5').name, 'Lena')
  const md = V.renderMarkdown({ lines: V.relabel(lines, r), result: r, session: { startedAt: 'S', seconds: 61 } })
  assert.match(md, /^Speakers: Me, Lena, Speaker 3\n/m)
  assert.match(md, /^Recognised: Lena \(Speaker 2, voice 0\.88\), Speaker 3 \(not recognised\), Lena \(Speaker 5, voice 0\.80\)\n\n/m)
})

test('confirmed names win over voices on every line; a cleared label stays a label and is not split', () => {
  const rows = [
    ['Speaker 1', 6, print({ sam: 0.9 })],
    ['Speaker 2', 6, print({ tomas: 0.9 })],
    ['Speaker 2', 6, print({ lena: 0.8 })],
  ]
  const { r } = run(rows, PEOPLE, { 'Speaker 1': 'Ruth', 'Speaker 2': null })
  assert.deepEqual([row(r, 'Speaker 1').name, row(r, 'Speaker 1').source, row(r, 'Speaker 1').match], ['Ruth', 'confirmed', undefined])
  assert.deepEqual([row(r, 'Speaker 2').name, row(r, 'Speaker 2').source], [null, 'cleared'])
  assert.deepEqual(r.lines.map((l) => l && l.name), ['Ruth', null, null], 'the person\'s word, not the voice')
  // With no voices (Recognise voices off), confirmed names still apply and nothing is matched.
  const off = run(rows, [], { 'Speaker 1': 'Ruth' }).r
  assert.equal(off.matched, false)
  assert.deepEqual(off.lines.map((l) => l && l.name), ['Ruth', null, null])
})

test('relabelling is repeatable: the labels come back from `label`, the text is the same twice', () => {
  const { lines, prints, r } = run([
    ['Me', 3, null],
    ['Speaker 1', 6, print({ sam: 0.9 })],
    ['Speaker 7', 5, print({ tomas: 0.67, sam: 0.25 })],
    ['Speaker 7', 5, print({ sam: 0.56, tomas: 0.2 })],
  ])
  const once = V.relabel(lines, r)
  const again = V.parseTranscript(JSON.stringify(once))
  assert.deepEqual(again.map((l) => l.label), ['Me', 'Speaker 1', 'Speaker 7', 'Speaker 7'])
  const r2 = V.match({ lines: again, prints, people: PEOPLE, confirmed: {} })
  assert.deepEqual(V.relabel(again, r2), once)
  const session = { startedAt: '2026-12-04T09:30:15Z', seconds: 1500 }
  assert.equal(V.renderMarkdown({ lines: once, result: r, session }), V.renderMarkdown({ lines: V.relabel(again, r2), result: r2, session }))
})

test('with no name anywhere transcript.md is the recorder\'s text; stamps as the recorder writes them', () => {
  const lines = V.parseTranscript(
    JSON.stringify([
      { speaker: 'Me', start: 0.4, end: 2, text: 'Hi.' },
      { speaker: 'Speaker 2', start: 59.9, end: 62, text: 'Hello.' },
      { speaker: 'Speaker 10', start: 3725, end: 3730, text: 'Late.' },
    ])
  )
  const r = V.match({ lines, prints: null, people: [], confirmed: {} })
  const md = V.renderMarkdown({ lines: V.relabel(lines, r), result: r, session: { startedAt: '2026-12-04T09:30:15Z', seconds: 3730 } })
  assert.equal(
    md,
    '# Meeting transcript\n\nStarted: 2026-12-04T09:30:15Z · 63 min\nSpeakers: Me, Speaker 2, Speaker 10 (names other than Me are not known)\n\n' +
      '[00:00] **Me:** Hi.\n\n[00:59] **Speaker 2:** Hello.\n\n[1:02:05] **Speaker 10:** Late.\n\n'
  )
  assert.match(V.renderMarkdown({ lines, result: r, session: null }), /Started: unknown · 63 min/)
})

test('names: one short plain line, never a label; proposals checked', () => {
  assert.deepEqual(V.checkName('  Sam '), { name: 'Sam' })
  for (const bad of ['', '   ', 'Me', 'me', 'Speaker 3', 'speaker3', 'Others', 'x'.repeat(61), 'Sa\nm', 'Sam' + RLO, 'Sa' + ZWSP + 'm', 'Sam\u0007', 42, null]) assert.ok(V.checkName(bad).error, JSON.stringify(bad))
  assert.equal(V.checkName('Аня Ü').name, 'Аня Ü')
  assert.deepEqual(V.checkSuggestion({ label: 'Speaker 4', name: 'Lena', quote: ' Lena,\n anything' + RLO + '  from you? ', time: 76.04 }).value, { label: 'Speaker 4', name: 'Lena', quote: 'Lena, anything from you?', time: 76, line: null })
  assert.equal(V.checkSuggestion({ label: 'Speaker 4', name: 'Lena', time: 1, line: 12 }).value.line, 12)
  assert.equal(V.checkSuggestion({ label: 'Speaker 4', name: 'Lena', time: 1, line: -1 }).value.line, null)
  assert.equal(V.checkSuggestion({ label: 'Speaker 4', name: 'Lena', time: 1, line: 1.5 }).value.line, null)
  assert.equal(V.checkSuggestion({ label: 'Speaker 4', name: 'Lena', quote: 'q'.repeat(500), time: 1 }).value.quote.length, V.QUOTE_MAX)
  for (const bad of [{ label: 'Me', name: 'Lena', time: 1 }, { label: 'Speaker 4', name: 'Me', time: 1 }, { label: 'Speaker 4', name: 'Lena', time: '01:16' }, { label: 'Speaker 4', name: 'Lena', time: -1 }, { label: 'Speaker 4', name: 'Lena', quote: 5, time: 1 }, []]) {
    assert.ok(V.checkSuggestion(bad).error, JSON.stringify(bad))
  }
})

test('malformed files never throw: a bad transcript is unusable, a stale speakers.json is ignored, bad entries dropped', () => {
  for (const t of [null, '', 'x', '{}', '[1]', JSON.stringify([{ speaker: 'Me', start: 'a', end: 1, text: '' }])]) assert.equal(V.parseTranscript(t), null)
  const lines = V.parseTranscript(JSON.stringify([{ speaker: 'Me', start: 0, end: 5, text: 'a' }, { speaker: 'Speaker 1', start: 5, end: 9, text: 'b' }, { speaker: 'Speaker 1', start: 9, end: 10, text: 'c' }]))
  const sp = (entries, model = 'wespeaker_v2') => JSON.stringify({ model, lines: entries })
  const good = { index: 1, seconds: 4, voiceprint: of.sam }
  assert.equal(V.parseSpeakers(sp([good]), lines).prints.size, 1)
  assert.equal(V.parseSpeakers(sp([{ ...good, index: 0 }]), lines), null, 'a Me line: another pass')
  assert.equal(V.parseSpeakers(sp([{ ...good, index: 2 }]), lines), null, 'a 1 s line: another pass')
  assert.equal(V.parseSpeakers(sp([{ ...good, index: 7 }]), lines), null, 'out of range')
  assert.equal(V.parseSpeakers(sp([good, good]), lines), null, 'twice')
  assert.equal(V.parseSpeakers(sp([{ ...good, voiceprint: of.sam.slice(1) }]), lines).prints.size, 0, 'short voiceprint dropped')
  assert.equal(V.parseSpeakers(sp([{ ...good, voiceprint: new Array(DIM).fill(0) }]), lines).prints.size, 0)
  assert.equal(V.parseSpeakers(sp([good], 'bad model!'), lines), null)
  assert.equal(V.parseSpeakers('nope', lines), null)

  assert.deepEqual(V.parseVoices('nope'), { model: null, people: [] })
  const vs = V.parseVoices(
    JSON.stringify({
      model: 'wespeaker_v2',
      people: [
        { name: 'Sam', samples: [{ meeting: '2026-12-04_093015', label: 'Speaker 1', seconds: 5, at: 2, voiceprint: of.sam }, { meeting: 'x', seconds: 5, at: 1, voiceprint: of.sam }] },
        { name: 'sam', samples: Array.from({ length: 12 }, (_, i) => ({ meeting: '2026-12-05_093015', seconds: 5, at: 10 + i, voiceprint: of.sam })) },
        { name: 'Me', samples: [{ meeting: '2026-12-04_093015', seconds: 5, at: 1, voiceprint: of.lena }] },
        { name: 'Nobody', samples: [] },
        'junk',
      ],
    })
  )
  assert.deepEqual(vs.people.map((p) => [p.name, p.samples.length]), [['Sam', 13]], 'one person per name, bad ones dropped')
  // Newest meeting first, then the newest click.
  assert.deepEqual([vs.people[0].samples[0].meeting, vs.people[0].samples[0].at], ['2026-12-05_093015', 21])

  const n = V.parseNames(JSON.stringify({ suggested: [{ label: 'Speaker 1', name: 'Sam', quote: 'q', time: 3 }, { label: 'Speaker 9', name: 'X', time: 1 }, { label: 'Speaker 1', name: 'Me', time: 1 }], confirmed: { 'Speaker 1': 'Sam', 'Speaker 2': null, 'Speaker 3': 'Speaker 4', Me: 'X' } }), ['Speaker 1', 'Speaker 2', 'Speaker 3'])
  assert.deepEqual(n.suggested.map((s) => s.name), ['Sam'])
  assert.deepEqual(n.confirmed, { 'Speaker 1': 'Sam', 'Speaker 2': null })
  assert.deepEqual(V.parseNames('[]'), { suggested: [], confirmed: {}, applied: null, lines: {}, rejected: [] })
})

test('samples: a meeting\'s label gives one sample, taken back from whoever had it; at most 30 per person', () => {
  let v = { model: null, people: [] }
  const s = { seconds: 5, voiceprint: of.sam }
  v = V.withSample(v, 'Sam', s, { meeting: '2026-12-04_093015', label: 'Speaker 1', at: 1, model: 'wespeaker_v2' })
  assert.equal(v.model, 'wespeaker_v2')
  // Renamed: the same meeting and label now belong to Tomas only.
  v = V.withSample(v, 'Tomas', s, { meeting: '2026-12-04_093015', label: 'Speaker 1', at: 2, model: 'wespeaker_v2' })
  assert.deepEqual(v.people.map((p) => [p.name, p.samples.length]), [['Tomas', 1]])
  for (let i = 0; i < 32; i++) v = V.withSample(v, 'tomas', s, { meeting: '2026-12-04_093015', label: 'Speaker ' + (i + 2), at: 10 + i, model: 'wespeaker_v2' })
  assert.deepEqual(v.people.map((p) => [p.name, p.samples.length, p.samples[0].at]), [['tomas', 30, 41]])
  assert.equal(V.withoutSample(v, '2026-12-04_093015', 'Speaker 33').people[0].samples.length, 29)
  assert.deepEqual(V.withoutPerson(v, 'TOMAS').people, [])
  const text = V.voicesText(v)
  assert.deepEqual(V.parseVoices(text).people[0].samples.length, 30, 'voicesText reads back')
})

// ---------- "Me" lines by voice (design-voices.md §7) ----------

/** A meeting with Me lines measured on the mic: rows [label, seconds, print, mine?]. */
function meMeeting(rows) {
  const lines = []
  const prints = new Map()
  const me = new Map()
  let t = 0
  rows.forEach(([label, secs, vp, mine], i) => {
    lines.push({ speaker: label, start: t, end: t + secs, text: `line ${i}`, label })
    if (vp && label === 'Me') me.set(i, { seconds: Math.min(secs, 10), voiceprint: vp, mine: mine === undefined ? null : mine })
    else if (vp) prints.set(i, { seconds: Math.min(secs, 10), voiceprint: vp })
    t += secs
  })
  return { lines, prints, me }
}

test('Me by voice: a Me line in the voice of someone on the call is left out; the person\'s own lines never', () => {
  // The person (ruth here) on the mic, clearly theirs; Speaker 1 (sam) and Speaker 2 (tomas) on the call.
  const m = meMeeting([
    ['Me', 6, print({ ruth: 0.95 }), 0.95],
    ['Speaker 1', 8, print({ sam: 0.95 })],
    ['Me', 4, print({ ruth: 0.93 }), 0.9],
    ['Me', 5, print({ sam: 0.9, ruth: 0.1 }), 0.15], // the call heard by the mic: sam's voice
    ['Speaker 2', 6, print({ tomas: 0.95 })],
    ['Me', 3, print({ ruth: 0.6, sam: 0.3 }), 0.5], // the person over a loud call: still theirs
    ['Me', 4, print({ lena: 0.9 }), 0.1], // a voice nobody on the call has: kept (not shown to be echo)
    ['Me', 4, print({ tomas: 0.5, ruth: 0.42 }), 0.2], // close to the person's voice too: kept
  ])
  const e = V.echoLines(m)
  assert.deepEqual([...e.keys()], [3])
  assert.equal(e.get(3).as, 'Speaker 1')
  const r = V.match({ ...m, people: [], confirmed: {} })
  assert.deepEqual(r.lines[3], { hidden: true, voice: true, as: 'Speaker 1', match: e.get(3).match })
  const out = V.relabel(m.lines, r)
  assert.deepEqual(out[3], { echoOf: 'Speaker 1', end: 23, hidden: 'echo', match: e.get(3).match, speaker: 'Me', start: 18, text: 'line 3' })
  const md = V.renderMarkdown({ lines: out, result: r, session: null })
  assert.match(md, /^Left out: 1 "Me" line in the voice of someone on the call \(the call heard by your microphone\)$/m)
  assert.doesNotMatch(md, /line 3/)
  assert.doesNotMatch(md, /Corrected by hand/)
})

test('Me by voice: too little of the person\'s voice judges nothing; few clear lines fall back to the Me lines\' mean', () => {
  const echo = print({ sam: 0.7 })
  // One clear line of 3 s: under ME_PROFILE_SECONDS, and two Me lines are too few for the fallback.
  let m = meMeeting([['Me', 3, print({ ruth: 0.9 }), 0.9], ['Speaker 1', 8, print({ sam: 0.9 })], ['Me', 5, echo, 0.1]])
  assert.equal(V.echoLines(m).size, 0)
  // No EchoGate scores (null) but most Me lines are the person's: the mean of the Me lines finds them.
  m = meMeeting([
    ['Me', 6, print({ ruth: 0.9 })],
    ['Me', 6, print({ ruth: 0.88 })],
    ['Me', 6, print({ ruth: 0.92 })],
    ['Speaker 1', 8, print({ sam: 0.9 })],
    ['Me', 5, echo],
  ])
  assert.deepEqual([...V.echoLines(m).keys()], [4])
  // No call voices measured (an older speakers.json, or no them lines): nothing.
  assert.equal(V.echoLines({ ...m, prints: new Map() }).size, 0)
  assert.equal(V.echoLines({ ...m, me: undefined }).size, 0)
})

test('Me by voice: the person\'s fixes win: "me" keeps a voice-hidden line, "echo" hides any Me line', () => {
  const m = meMeeting([
    ['Me', 6, print({ ruth: 0.9 }), 0.95],
    ['Me', 6, print({ ruth: 0.9 }), 0.95],
    ['Speaker 1', 8, print({ sam: 0.9 })],
    ['Me', 5, print({ sam: 0.6 }), 0.1],
  ])
  let r = V.match({ ...m, people: [], confirmed: {}, fixes: { 3: 'me' } })
  assert.equal(r.lines[3], null)
  r = V.match({ ...m, people: [], confirmed: {}, fixes: { 0: 'echo', 2: 'me' } })
  assert.deepEqual(r.lines[0], { hidden: true, fixed: true })
  // The person's correction: Me is in every re-assign menu, so 'me' on another speaker's line moves it to Me.
  assert.deepEqual(r.lines[2], { name: 'Me', fixed: true })
  const md = V.renderMarkdown({ lines: V.relabel(m.lines, r), result: r, session: null })
  assert.match(md, /^Left out: 1 "Me" line in the voice/m)
  assert.match(md, /^Corrected by hand: 1 line moved to another speaker, 1 "Me" line removed as the call's echo$/m)
  assert.match(md, /^\[00:12\] \*\*Me:\*\* line 2$/m)
})

test('speakers.json `me`: read with the EchoGate score; an entry on a line that is not Me means another pass', () => {
  const lines = V.parseTranscript(JSON.stringify([
    { speaker: 'Me', start: 0, end: 4, text: 'a' },
    { speaker: 'Speaker 1', start: 4, end: 9, text: 'b' },
  ]))
  const vp = Array.from(print({ ruth: 0.9 }))
  const p = V.parseSpeakers(JSON.stringify({ model: 'wespeaker_v2', lines: [], me: [{ index: 0, seconds: 4, voiceprint: vp, mine: 1.7 }] }), lines)
  assert.equal(p.me.get(0).mine, 1)
  assert.equal(V.parseSpeakers(JSON.stringify({ model: 'wespeaker_v2', lines: [], me: [{ index: 0, seconds: 4, voiceprint: vp, mine: null }] }), lines).me.get(0).mine, null)
  assert.equal(V.parseSpeakers(JSON.stringify({ model: 'wespeaker_v2', lines: [], me: [{ index: 1, seconds: 4, voiceprint: vp }] }), lines), null)
  assert.equal(V.parseSpeakers(JSON.stringify({ model: 'wespeaker_v2', lines: [] }), lines).me.size, 0, 'an older recorder: no me')
})

test('names.json: a line moved to a label reads back (0.3.1 threw on it), and the "me" fix', () => {
  const n = V.parseNames(JSON.stringify({ lines: { 3: { label: 'Speaker 2' }, 4: { label: 'Speaker 9' }, 5: 'me', 6: 'mine' } }), ['Speaker 1', 'Speaker 2'])
  assert.deepEqual(n.lines, { 3: { label: 'Speaker 2' }, 5: 'me' })
})

test('Me by voice: echo EchoGate scored as clear never becomes the person\'s voice, however much of it there is', () => {
  // Four of the person's lines and six echo lines of Sam that EchoGate kept as clearly the mic's (mine 0.9).
  const rows = [['Speaker 1', 8, print({ sam: 0.95 })]]
  for (let k = 0; k < 4; k++) rows.push(['Me', 4, print({ ruth: 0.93 }), 0.9])
  for (let k = 0; k < 6; k++) rows.push(['Me', 4, print({ sam: 0.9, ruth: 0.1 }), 0.9])
  const e = V.echoLines(meMeeting(rows))
  assert.deepEqual([...e.keys()], [5, 6, 7, 8, 9, 10])
})

// ---------- 0.5: clip samples ----------

const M1 = '2026-12-01_090000'
const M2 = '2026-12-04_093015'
const M3 = '2026-12-08_100000'
const PA = 'aaaaaaaaaaaaaaaa'
const PB = 'bbbbbbbbbbbbbbbb'

test('voices: clip samples: a tick is its own sample keyed by meeting, pass and clip times; it reads back', () => {
  let v = { model: null, people: [] }
  v = V.withSample(v, 'Ruth', { seconds: 20, voiceprint: of.ruth }, { meeting: M2, pass: PA, label: 'Speaker 2', at: 1, model: 'wespeaker_v2' })
  v = V.withTick(v, 'Ruth', { seconds: 6, voiceprint: of.ruth }, { meeting: M2, pass: PA, label: 'Speaker 2', start: 10, end: 16.5, at: 2, model: 'wespeaker_v2' })
  // A tick replaces the person's automatic mean in that meeting's pass.
  assert.deepEqual(v.people[0].samples.map((s) => [s.start, s.end]), [[10, 16.5]])
  const back = V.parseVoices(V.voicesText(v))
  assert.deepEqual(back.people[0].samples.map((s) => [s.meeting, s.pass, s.label, s.start, s.end, s.seconds]), [[M2, PA, 'Speaker 2', 10, 16.5, 6]])
  assert.deepEqual(V.ticksOf(back, M2, PA), [{ name: 'Ruth', label: 'Speaker 2', start: 10, end: 16.5 }])
  // The same clip ticked again is one sample, not two.
  v = V.withTick(v, 'Ruth', { seconds: 6, voiceprint: of.ruth }, { meeting: M2, pass: PA, label: 'Speaker 2', start: 10, end: 16.5, at: 3, model: 'wespeaker_v2' })
  assert.equal(v.people[0].samples.length, 1)
  // Unticked: the clip is gone, other ticks stay; the mean does not come back by itself (the caller adds it).
  v = V.withTick(v, 'Ruth', { seconds: 7, voiceprint: of.ruth }, { meeting: M2, pass: PA, label: 'Speaker 2', start: 30, end: 37, at: 4, model: 'wespeaker_v2' })
  const off = V.withoutTick(v, M2, PA, 10, 16.5)
  assert.equal(off.name, 'Ruth')
  assert.deepEqual(off.voices.people[0].samples.map((s) => s.start), [30])
  assert.equal(V.withoutTick(v, M2, PA, 99, 100).name, null)
})

test('voices: clip samples: no automatic mean while the person has ticks in that pass; a mean replaces only its own label', () => {
  let v = { model: 'wespeaker_v2', people: [] }
  v = V.withTick(v, 'Ruth', { seconds: 6, voiceprint: of.ruth }, { meeting: M2, pass: PA, label: 'Speaker 2', start: 10, end: 16, at: 1, model: 'wespeaker_v2' })
  assert.equal(V.hasTicks(v, 'ruth', M2, PA), true)
  assert.equal(V.hasTicks(v, 'Ruth', M2, PB), false)
  // withSample is the mean: it never sits beside ticks of the same person and pass (the caller checks hasTicks), and
  // a mean never takes a tick away.
  v = V.withSample(v, 'Ruth', { seconds: 20, voiceprint: of.ruth }, { meeting: M2, pass: PA, label: 'Speaker 2', at: 2, model: 'wespeaker_v2' })
  assert.deepEqual(v.people[0].samples.map((s) => s.start === undefined ? 'mean' : 'tick').sort(), ['mean', 'tick'])
  v = V.withoutSample(v, M2, 'Speaker 2', PA)
  assert.deepEqual(v.people[0].samples.map((s) => s.start), [10], 'the mean goes, the tick stays')
  v = V.withoutTicksOf(v, M2, PA, (t) => t.start === 10)
  assert.deepEqual(v.people, [])
})

test('voices: clip samples: at most 3 per meeting and person in a pass are counted; 30 per person, oldest by meeting date', () => {
  let v = { model: 'wespeaker_v2', people: [] }
  for (let i = 0; i < 3; i++) v = V.withTick(v, 'Lena', { seconds: 6, voiceprint: of.lena }, { meeting: M2, pass: PA, label: 'Speaker 4', start: i * 10, end: i * 10 + 6, at: i, model: 'wespeaker_v2' })
  assert.equal(V.ticksOf(v, M2, PA).filter((t) => t.name === 'Lena').length, 3)
  assert.equal(V.MAX_TICKS, 3)
  assert.equal(V.MAX_SAMPLES, 30)
  // 30 by meeting date: samples of a newer meeting clicked long ago outlive an old meeting ticked today.
  let w = { model: 'wespeaker_v2', people: [] }
  for (let i = 0; i < 30; i++) w = V.withSample(w, 'Sam', { seconds: 5, voiceprint: of.sam }, { meeting: M2, pass: PA, label: 'Speaker ' + (i + 1), at: i, model: 'wespeaker_v2' })
  w = V.withTick(w, 'Sam', { seconds: 6, voiceprint: of.sam }, { meeting: M1, pass: PB, label: 'Speaker 1', start: 1, end: 7, at: 1000, model: 'wespeaker_v2' })
  assert.equal(w.people[0].samples.length, 30)
  assert.ok(w.people[0].samples.every((s) => s.meeting === M2), 'the older meeting\'s tick is the one dropped')
  w = V.withTick(w, 'Sam', { seconds: 6, voiceprint: of.sam }, { meeting: M3, pass: PB, label: 'Speaker 1', start: 1, end: 7, at: -5, model: 'wespeaker_v2' })
  assert.equal(w.people[0].samples.length, 30)
  assert.equal(w.people[0].samples[0].meeting, M3, 'the newest meeting first')
  assert.equal(w.people[0].samples.filter((s) => s.meeting === M2).length, 29, 'within one meeting the oldest click goes')
  assert.ok(!w.people[0].samples.some((s) => s.meeting === M2 && s.at === 0))
})

test('voices: old pass kept: take-back matches (meeting, pass, label); a sample from before passes matches any pass of its meeting', () => {
  let v = { model: 'wespeaker_v2', people: [] }
  v = V.withSample(v, 'Sam', { seconds: 5, voiceprint: of.sam }, { meeting: M2, pass: PA, label: 'Speaker 2', at: 1, model: 'wespeaker_v2' })
  // Transcribe again made pass B, where Speaker 2 may be someone else: confirming it takes back only pass B's.
  v = V.withSample(v, 'Tomas', { seconds: 5, voiceprint: of.tomas }, { meeting: M2, pass: PB, label: 'Speaker 2', at: 2, model: 'wespeaker_v2' })
  assert.deepEqual(v.people.map((p) => [p.name, p.samples.map((s) => s.pass)]), [['Sam', [PA]], ['Tomas', [PB]]])
  // A 0.4 sample has no pass: any pass of its meeting takes it back.
  const old = V.parseVoices(JSON.stringify({ model: 'wespeaker_v2', people: [{ name: 'Ruth', samples: [{ meeting: M2, label: 'Speaker 3', seconds: 5, at: 1, voiceprint: of.ruth }] }] }))
  assert.equal(old.people[0].samples[0].pass, undefined)
  assert.deepEqual(V.withoutSample(old, M2, 'Speaker 3', PB).people, [])
  // Ticks of the old pass stay through a new pass's take-back of the label.
  let t = V.withTick({ model: 'wespeaker_v2', people: [] }, 'Lena', { seconds: 6, voiceprint: of.lena }, { meeting: M2, pass: PA, label: 'Speaker 4', start: 1, end: 7, at: 1, model: 'wespeaker_v2' })
  t = V.withoutSample(t, M2, 'Speaker 4', PB)
  t = V.withoutTicksOf(t, M2, PB, () => true)
  assert.equal(t.people[0].samples.length, 1)
})

test('voices: parseVoices: bad pass and clip times are dropped, never trusted', () => {
  const s = (o) => ({ meeting: M2, label: 'Speaker 1', seconds: 6, at: 1, voiceprint: of.sam, ...o })
  const v = V.parseVoices(JSON.stringify({ model: 'wespeaker_v2', people: [{ name: 'Sam', samples: [s({ pass: 'not-hex' }), s({ pass: PA, start: 5, end: 2 }), s({ pass: PA, start: -1, end: 4 }), s({ pass: PA, start: 1, end: 7 })] }] }))
  assert.deepEqual(v.people[0].samples.map((x) => [x.pass, x.start, x.end]), [[undefined, undefined, undefined], [PA, undefined, undefined], [PA, undefined, undefined], [PA, 1, 7]])
})

test('voices: read limit: 200 people with 30 samples each read back whole', () => {
  const people = []
  for (let p = 0; p < 200; p++) people.push({ name: 'Person ' + p, samples: Array.from({ length: 30 }, (_, i) => ({ meeting: M2, pass: PA, label: 'Speaker 1', start: i * 10, end: i * 10 + 6, seconds: 6, at: i, voiceprint: of.sam })) })
  const text = V.voicesText({ model: 'wespeaker_v2', people: people.map((p) => ({ ...p, samples: p.samples.map((s) => ({ ...s, voiceprint: s.voiceprint })) })) })
  assert.ok(text.length < 32 * 1024 * 1024)
  const v = V.parseVoices(text)
  assert.equal(v.people.length, 200)
  assert.ok(v.people.every((p) => p.samples.length === 30))
})

test('passId: the recorder\'s start, end and label per line; a relabel, a fix or a hand edit of the words keeps it, a new pass changes it', () => {
  const lines = [
    { speaker: 'Speaker 1', start: 0, end: 4, text: 'Hello all', label: 'Speaker 1' },
    { speaker: 'Me', start: 4, end: 6, text: 'Hi', label: 'Me' },
  ]
  const id = V.passId(lines)
  assert.match(id, /^[0-9a-f]{16}$/)
  assert.equal(V.passId(lines.map((l) => ({ ...l, speaker: 'Ruth' }))), id, 'a name is not the pass')
  // The words are not the pass: a hand fix of a misheard word keeps the person's names (a new transcription moves the
  // times, the labels or the number of lines).
  assert.equal(V.passId([{ ...lines[0], text: 'Hello everyone' }, lines[1]]), id, 'the words are not the pass')
  assert.notEqual(V.passId([{ ...lines[0], label: 'Speaker 2' }, lines[1]]), id)
  assert.notEqual(V.passId([{ ...lines[0], end: 4.1 }, { ...lines[1], start: 4.1 }]), id)
  assert.notEqual(V.passId([lines[0]]), id)
})

test('the single-clip measurement script: numbers only, clean synthetic voices all named right', { timeout: 10000 }, () => {
  const fs = require('node:fs')
  const os = require('node:os')
  const path = require('node:path')
  const { writeMeeting } = require('./helpers/voices')
  const { measure } = require('../scripts/clip-measure')
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'listen-measure-')), '2026-12-04_093015')
  const voicesOf = ['sam', 'lena', 'ruth']
  const lines = []
  const prints = []
  let t = 0
  for (let i = 0; i < 60; i++) {
    const v = voicesOf[i % 3]
    const secs = i % 2 ? 6 : 2
    lines.push({ speaker: 'Speaker ' + ((i % 3) + 1), start: t, end: t + secs, text: 'w' })
    prints.push({ index: i, seconds: secs, voiceprint: print({ [v]: 0.9 }) })
    t += secs
  }
  writeMeeting(dir, { lines, prints })
  const m = measure(dir, { seeds: 3 })
  assert.equal(m.labels, 3)
  assert.equal(m.lines, 30)
  assert.deepEqual([m.mean.right, m.mean.wrong, m.every.wrong, m.long.right, m.short.wrong], [30, 0, 0, 1, 0])
  assert.doesNotMatch(JSON.stringify(m), /[A-Za-z]{4,}\s/, 'numbers, not text')
})

test('samples: at the 200-people cap the person whose newest sample is oldest goes, never one used lately', { timeout: 5000 }, () => {
  const s = { seconds: 5, voiceprint: of.sam }
  // 200 people; the first named was used again lately (a newer sample), the sixth was used longest ago.
  const people = Array.from({ length: 200 }, (_, i) => ({ name: 'Person ' + i, samples: [{ meeting: '2026-11-01_090000', label: 'Speaker 1', seconds: 5, voiceprint: of.sam, at: 100 + i }] }))
  people[0].samples.unshift({ meeting: '2026-12-04_093015', label: 'Speaker 2', seconds: 5, voiceprint: of.sam, at: 5000 })
  people[5].samples[0].at = 1
  const base = { model: 'wespeaker_v2', people }
  const expect = (v, who) => {
    assert.equal(v.people.length, 200)
    const names = v.people.map((p) => p.name)
    assert.ok(names.includes('Person 0'), 'the first named, used lately, stays')
    assert.ok(!names.includes('Person 5'), 'the one used longest ago goes')
    assert.equal(names[names.length - 1], who, 'the new person is kept')
    // Everyone else keeps their place.
    assert.deepEqual(names.slice(0, 5), ['Person 0', 'Person 1', 'Person 2', 'Person 3', 'Person 4'])
  }
  expect(V.withSample(base, 'Newcomer', s, { meeting: '2026-12-10_100000', label: 'Speaker 3', at: 6000, model: 'wespeaker_v2' }), 'Newcomer')
  expect(V.withTick(base, 'Ticked', s, { meeting: '2026-12-10_100000', pass: 'a'.repeat(16), label: 'Speaker 3', start: 1, end: 7, at: 6000, model: 'wespeaker_v2' }), 'Ticked')
  // A sample with no time (written before times were kept) counts as the oldest.
  const untimed = { model: 'wespeaker_v2', people: people.map((p, i) => (i === 7 ? { ...p, samples: p.samples.map(({ at, ...x }) => x) } : p)) }
  const v = V.withSample(untimed, 'Newcomer', s, { meeting: '2026-12-10_100000', label: 'Speaker 3', at: 6000, model: 'wespeaker_v2' })
  assert.deepEqual([v.people.length, v.people.some((p) => p.name === 'Person 7'), v.people.some((p) => p.name === 'Person 5')], [200, false, true])
  // The person just given a sample never goes, even with no time on it.
  expect(V.withSample(base, 'Late', s, { meeting: '2026-12-10_100000', label: 'Speaker 3', model: 'wespeaker_v2' }), 'Late')
})
