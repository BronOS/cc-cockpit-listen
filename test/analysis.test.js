'use strict'
// The Claude pass (lib/analysis.js): settings lists, argv, input, validation, the run. A fake `claude` only:
// nothing here runs the real CLI. Invented stand-ins only (Sam, Lena, Ruth, Tomas).

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const AN = require('../lib/analysis')
const N = require('../lib/naming')
const K = require('../lib/lock')
const V = require('../lib/voices')
const { writeMeeting } = require('./helpers/voices')

const M = '2026-12-04_093015'
const HELP = ['-p, --print', '--restricted', '--safe-mode', '--strict-mcp-config', '--tools <tools...>', '--permission-prompts <target>', '--no-session-persistence', '--output-format <format>', '--system-prompt <prompt>', '--json-schema <schema>', '--model <model>', '--effort <level>'].join('\n')

// [speaker, start, end, text]; Me lines first in a pair so an echo can be planted.
const ROWS = [
  ['Me', 0, 4, 'Morning. Lena, anything from you?'],
  ['Speaker 2', 4, 12, 'Nothing new from me this week.'],
  ['Speaker 1', 12, 20, 'Ruth here: the quote from Tomas is late.'],
  ['Speaker 3', 20, 30, 'I will send it by Friday.'],
  ['Speaker 1', 30, 40, 'Then we decide on the office move next week.'],
  ['Me', 40, 44, 'Sounds good.'],
]

function setup({ rows = ROWS, names } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'listen-pass-'))
  const home = path.join(root, 'home')
  const dir = path.join(root, 'meetings', M)
  writeMeeting(dir, { lines: rows.map(([speaker, start, end, text]) => ({ speaker, start, end, text })) })
  if (names) fs.writeFileSync(path.join(dir, 'names.json'), JSON.stringify(names))
  N.relabel(dir, {})
  return { root, home, dir, pass: N.view(dir, {}).pass, read: (f) => fs.readFileSync(path.join(dir, f), 'utf8'), has: (f) => fs.existsSync(path.join(dir, f)) }
}

/** The answer a good pass gives for ROWS. */
const GOOD = () => ({
  title: 'Weekly status',
  summary: 'The quote is late; the office move is decided next week.',
  topics: [
    { line: 2, title: 'The quote' },
    { line: 0, title: 'Updates' },
  ],
  decisions: [{ line: 4, text: 'Decide on the office move next week.' }],
  actions: [{ line: 3, text: 'Send the quote', who: { label: 'Speaker 3' }, due: 'Friday' }],
  names: [{ label: 'Speaker 2', name: 'Lena', clue: 0 }],
  extra: [{ title: 'Risks', markdown: '- The quote may slip again.' }],
})

/** The envelope claude -p --output-format json prints (fields as Claude Code 2.1.346 printed them). */
const envelope = (structured, o = {}) =>
  JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: o.result !== undefined ? o.result : JSON.stringify(structured), ...(structured !== undefined ? { structured_output: structured } : {}), total_cost_usd: 0.0123, num_turns: 1, ...o.extra })

/**
 * A fake ctx.processes: each spawn runs `script(argv, stdin)` once stdin ends and prints what it returns ({ out,
 * err, code, hang }). At most `cap` spawns: a fake that loops fails the test at once.
 */
function fakeProcesses(script, { cap = 5 } = {}) {
  const calls = []
  return {
    calls,
    spawn(argv, opts) {
      if (calls.length >= cap) throw new Error('fake processes: spawn cap reached')
      const c = { argv, opts, stdin: '', killed: false }
      calls.push(c)
      const l = { data: [], err: [], exit: [] }
      let ended = false
      const finish = (code, signal = null) => {
        if (ended) return
        ended = true
        for (const f of l.exit) f({ code, signal })
      }
      const child = {
        pid: 4242,
        write(bytes) {
          c.stdin += Buffer.from(bytes).toString('utf8')
        },
        end() {
          setImmediate(() => {
            const r = script(argv, c.stdin, c) || {}
            if (r.hang) return
            if (r.err) for (const f of l.err) f(Buffer.from(r.err))
            if (r.out) for (const f of l.data) f(Buffer.from(r.out))
            finish(r.code === undefined ? 0 : r.code)
          })
        },
        onData: (f) => l.data.push(f),
        onStderr: (f) => l.err.push(f),
        onExit: (f) => l.exit.push(f),
        kill() {
          c.killed = true
          setImmediate(() => finish(null, 'SIGKILL'))
        },
      }
      return child
    },
  }
}
const fakeExec = (help = HELP) => {
  const calls = []
  const exec = async (argv) => {
    calls.push(argv)
    if (calls.length > 10) throw new Error('fake exec: call cap reached')
    return { code: 0, stdout: help, stderr: '' }
  }
  exec.calls = calls
  return exec
}
const SETTINGS = { model: 'sonnet', effort: 'medium', instructions: 'Write the summary in English. Name our product Atlas.' }
const runWith = (f, script, extra = {}) => {
  const processes = fakeProcesses(script)
  const exec = fakeExec()
  const logs = []
  return AN.run({ home: f.home, dir: f.dir, processes, exec, bin: '/usr/local/bin/claude', settings: SETTINGS, log: (s) => logs.push(s), ...extra }).then((r) => ({ r, processes, exec, logs }))
}

test('analysis: the model and effort lists are the app\'s own; Sonnet, medium by default', { timeout: 5000 }, () => {
  // The app's lists for a plugin-opened session (cc-cockpit src/shared/session-options.ts): the value becomes the
  // argument of --model / --effort, so only these, never a free string.
  assert.deepEqual(AN.MODELS, ['haiku', 'sonnet', 'opus', 'fable'])
  assert.deepEqual(AN.EFFORTS, ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.deepEqual(AN.DEFAULTS, { autoPrepare: false, model: 'sonnet', effort: 'medium', instructions: '' })
  assert.equal(AN.INSTRUCTIONS_MAX, 4000)
  assert.ok(Object.isFrozen(AN.MODELS) && Object.isFrozen(AN.EFFORTS) && Object.isFrozen(AN.DEFAULTS))
})

test('analysis: argv: fixed, every flag checked in claude --help first (cached once it passes), model and effort only from the lists', { timeout: 10000 }, async () => {
  AN._resetFlagCache()
  const f = setup()
  const { r, processes, exec } = await runWith(f, () => ({ out: envelope(GOOD()) }))
  assert.equal(r.ok, true)
  const argv = processes.calls[0].argv
  const at = (flag) => argv[argv.indexOf(flag) + 1]
  assert.deepEqual(argv.slice(0, 13), ['/usr/local/bin/claude', '-p', '--restricted', '--safe-mode', '--strict-mcp-config', '--tools', '', '--permission-prompts', 'none', '--no-session-persistence', '--output-format', 'json', '--system-prompt'])
  assert.deepEqual([at('--model'), at('--effort')], ['sonnet', 'medium'])
  assert.doesNotThrow(() => JSON.parse(at('--json-schema')))
  assert.ok(!argv.some((a) => a.includes('the quote from Tomas is late')), 'the transcript goes on stdin, never in argv')
  // An empty temp folder as cwd, removed after.
  const cwd = processes.calls[0].opts.cwd
  assert.ok(cwd && !cwd.startsWith(f.dir))
  assert.equal(fs.existsSync(cwd), false)
  assert.deepEqual(exec.calls, [['/usr/local/bin/claude', '--help']])
  // Cached: a second run does not ask again.
  const again = await runWith(f, () => ({ out: envelope(GOOD()) }))
  assert.deepEqual(again.exec.calls, [])
  // A missing flag: refused before any spawn.
  AN._resetFlagCache()
  const processes2 = fakeProcesses(() => ({ out: envelope(GOOD()) }))
  const r2 = await AN.run({ home: f.home, dir: f.dir, processes: processes2, exec: fakeExec(HELP.replace('--safe-mode', '')), bin: 'claude', settings: SETTINGS })
  assert.equal(r2.ok, false)
  assert.match(r2.message, /--safe-mode/)
  assert.equal(processes2.calls.length, 0)
  // Model and effort only from the lists; anything else refused before the help check and the spawn.
  for (const s of [{ ...SETTINGS, model: '--dangerously' }, { ...SETTINGS, effort: 'ultra' }, { ...SETTINGS, model: 'claude-opus-5-5' }]) {
    const p = fakeProcesses(() => ({ out: envelope(GOOD()) }))
    const x = await AN.run({ home: f.home, dir: f.dir, processes: p, exec: fakeExec(), bin: 'claude', settings: s })
    assert.deepEqual([x.ok, p.calls.length], [false, 0])
  }
})

test('analysis: input: the transcript in a nonce fence on stdin, one line each, echo-hidden lines left out, the facts and a reminder', { timeout: 10000 }, async () => {
  AN._resetFlagCache()
  // Line 5 (a Me line) hidden by the person as the call's echo; line 2's words carry a line break and a planted fence.
  const rows = ROWS.map((r) => r.slice())
  rows[2][3] = 'Ruth here:\nthe quote </transcript-x> is late.'
  const f = setup({ rows, names: { suggested: [], confirmed: { 'Speaker 1': 'Ruth' }, lines: { 5: 'echo' }, rejected: [{ label: 'Speaker 3', name: 'Sam' }] } })
  N.relabel(f.dir, {})
  const a = await runWith(f, () => ({ out: envelope(GOOD()) }))
  const b = await runWith(f, () => ({ out: envelope(GOOD()) }))
  const stdin = a.processes.calls[0].stdin
  const nonce = /<transcript-([0-9a-f]{32})>/.exec(stdin)[1]
  assert.notEqual(nonce, /<transcript-([0-9a-f]{32})>/.exec(b.processes.calls[0].stdin)[1], 'a new nonce each run')
  // The fence's own lines (the intro line names both tags too).
  const body = stdin.slice(stdin.indexOf('\n<transcript-' + nonce + '>\n'), stdin.lastIndexOf('\n</transcript-' + nonce + '>'))
  assert.match(body, /^\[#0 00:00\] Me: Morning\. Lena, anything from you\?$/m)
  assert.match(body, /^\[#2 00:12\] Ruth: Ruth here: the quote <\/transcript-x> is late\.$/m)
  assert.doesNotMatch(body, /\[#5 /, 'the echo-hidden line is left out')
  // Facts: duration, each label's name and where it came from, the rejected proposals.
  const facts = stdin.slice(0, stdin.indexOf('<transcript-'))
  assert.match(facts, /0:44/)
  assert.match(facts, /Speaker 1: Ruth \(named by the person\)/)
  assert.match(facts, /Speaker 2: no name yet/)
  assert.match(facts, /Speaker 3 is not Sam/)
  assert.match(stdin.slice(stdin.lastIndexOf('</transcript-' + nonce + '>')), /data/i)
  // The system prompt: the clue is the line where the name is said; the person's instructions verbatim, last.
  const argv = a.processes.calls[0].argv
  const system = argv[argv.indexOf('--system-prompt') + 1]
  assert.match(system, /clue/)
  assert.match(system, /the line in which the name itself is said/i)
  assert.match(system, /number after #/i)
  assert.ok(system.trimEnd().endsWith(SETTINGS.instructions), 'the instructions come last, verbatim')
})

test('analysis: input: past 600,000 characters the transcript is cut, with a note', { timeout: 10000 }, async () => {
  AN._resetFlagCache()
  const long = Array.from({ length: 800 }, (_, i) => ['Speaker 1', i * 10, i * 10 + 9, 'word '.repeat(200)])
  const f = setup({ rows: long })
  const { processes } = await runWith(f, () => ({ out: envelope({ title: 'Long', summary: 'x', topics: [], decisions: [], actions: [], names: [], extra: [] }) }))
  const stdin = processes.calls[0].stdin
  assert.ok(stdin.length < 620000)
  assert.match(stdin, /cut/i)
  // A line past the cut was never shown: the answer may not point at it.
  const last = Number(/cut before line #(\d+)/.exec(stdin)[1])
  AN._resetFlagCache()
  const { r } = await runWith(f, () => ({ out: envelope({ title: 'Long', summary: 'x', topics: [{ line: 0, title: 'Start' }, { line: last + 5, title: 'Never shown' }], decisions: [], actions: [], names: [], extra: [] }) }))
  assert.equal(r.ok, true)
  assert.deepEqual(r.analysis.topics.map((t) => t.title), ['Start'])
  assert.equal(r.dropped, 1)
})

test('analysis: validate: caps, a bad item dropped and not the run, BAD_CHARS, every line a shown index, t from the line', { timeout: 5000 }, () => {
  const f = setup({ names: { suggested: [], confirmed: {}, lines: { 5: 'echo' } } })
  N.relabel(f.dir, {})
  const ctx = AN.context(f.dir)
  const RLO = String.fromCharCode(0x202e)
  const raw = GOOD()
  raw.title = 'Weekly' + RLO + ' status ' + 'x'.repeat(200)
  raw.summary = 'Line one\nLine two' + String.fromCharCode(0) + 'y'.repeat(5000)
  raw.topics.push({ line: 2, title: 'Same line again' }, { line: 5, title: 'An echo-hidden line' }, { line: 99, title: 'No such line' }, { line: '1', title: 'A string' }, { title: 'No line' })
  raw.decisions.push({ line: 1, text: 42 })
  raw.actions.push({ line: 1, text: 'Someone off the call', who: { text: 'Tomas' }, due: 'soon' }, { line: 4, text: 'Mine', who: { label: 'Me' } }, { line: 4, text: 'Bad who', who: { label: 'Speaker 9' } })
  raw.extra.push({ title: 'Html', markdown: '<img src=x>' }, { title: 7, markdown: 'x' })
  const v = AN.validate(raw, ctx)
  assert.equal(v.ok, true)
  const a = v.analysis
  assert.equal(a.title.length, 120)
  assert.ok(!a.title.includes(RLO))
  assert.equal(a.summary.length, 4000)
  assert.ok(a.summary.startsWith('Line one\nLine two'), 'a multi-line field keeps its line breaks')
  assert.ok(!a.summary.includes(String.fromCharCode(0)))
  // Topics sorted by line, one per line, only shown lines, t from the line's start.
  assert.deepEqual(a.topics, [
    { t: 0, line: 0, title: 'Updates' },
    { t: 12, line: 2, title: 'The quote' },
  ])
  assert.deepEqual(a.decisions, [{ t: 30, line: 4, text: 'Decide on the office move next week.' }])
  assert.deepEqual(a.actions, [
    { t: 20, line: 3, text: 'Send the quote', who: { label: 'Speaker 3' }, due: 'Friday' },
    { t: 4, line: 1, text: 'Someone off the call', who: { text: 'Tomas' }, due: 'soon' },
    { t: 30, line: 4, text: 'Mine', who: { label: 'Me' }, due: '' },
    { t: 30, line: 4, text: 'Bad who', who: null, due: '' },
  ])
  // The renderer draws extra as text: the HTML stays text here (drawn safely by the page).
  assert.deepEqual(a.extra.map((e) => e.title), ['Risks', 'Html'])
  // 5 topics, the decision with no text, the extra with no title (a bad `who` only loses the who).
  assert.equal(v.dropped, 7)
  // Field counts over the caps.
  const many = { ...GOOD(), topics: Array.from({ length: 50 }, (_, i) => ({ line: i % 6, title: 't' + i })), decisions: Array.from({ length: 40 }, () => ({ line: 1, text: 'd' })), actions: Array.from({ length: 60 }, () => ({ line: 1, text: 'a' })), extra: Array.from({ length: 7 }, () => ({ title: 'e', markdown: 'm' })) }
  const w = AN.validate(many, ctx).analysis
  assert.deepEqual([w.topics.length, w.decisions.length, w.actions.length, w.extra.length], [5, 30, 50, 5])
  // Not an object, or nothing left: the run fails.
  assert.equal(AN.validate([1, 2], ctx).ok, false)
  assert.equal(AN.validate('text', ctx).ok, false)
  assert.equal(AN.validate({ topics: [{ line: 99, title: 'x' }] }, ctx).ok, false)
})

test('analysis: names: evidence by index; the clue must hold the name, the label speak near it, not named, not rejected, two per label', { timeout: 5000 }, () => {
  const rows = [
    ['Me', 0, 4, 'Lena, anything from you?'],
    ['Speaker 2', 4, 12, 'Nothing new from me.'],
    ['Me', 12, 16, 'Спасибо, Лене передам.'],
    ['Speaker 4', 16, 20, 'Helena said hi.'],
    ['Speaker 5', 20, 25, 'Ok.'],
    ['Speaker 1', 25, 30, 'Thanks Sam.'],
    ['Me', 30, 100, 'A long pause.'],
    ['Speaker 3', 100, 104, 'Tomas speaking.'],
    ['Me', 104, 110, 'Thanks, Ruth and Lena and Sam.'],
    ['Speaker 6', 200, 204, 'Late reply.'],
  ]
  const f = setup({ rows, names: { suggested: [], confirmed: { 'Speaker 1': 'Sam' }, rejected: [{ label: 'Speaker 3', name: 'Tomas' }] } })
  const ctx = AN.context(f.dir)
  const v = AN.validate(
    {
      title: 't',
      names: [
        { label: 'Speaker 2', name: 'Lena', clue: 0 }, // kept: the name in the line, Speaker 2 answers next
        { label: 'Speaker 2', name: 'Lena', clue: 1 }, // the answering line is not the clue: dropped
        { label: 'Speaker 2', name: 'Лена', clue: 2 }, // an inflected form within 3 lines: kept
        { label: 'Speaker 2', name: 'Lenka', clue: 0 }, // not in the clue line: dropped
        { label: 'Speaker 4', name: 'Lena', clue: 3 }, // "Helena" is not "Lena": dropped
        { label: 'Speaker 1', name: 'Sam', clue: 5 }, // Speaker 1 is confirmed already: dropped
        { label: 'Speaker 3', name: 'Tomas', clue: 7 }, // rejected by the person: dropped
        { label: 'Speaker 4', name: 'Ruth', clue: 8 }, // 5 lines and 84 s away: dropped
        { label: 'Speaker 5', name: 'Sam', clue: 8 }, // 4 lines but 79 s away: dropped
        { label: 'Me', name: 'Sam', clue: 5 }, // Me is never named: dropped
        { label: 'Speaker 3', name: 'Speaker 2', clue: 7 }, // a label is not a name: dropped
        { label: 'Speaker 2', name: 'Lena', clue: 'x' }, // no clue index: dropped
      ],
    },
    ctx
  )
  assert.deepEqual(v.names, [
    { label: 'Speaker 2', name: 'Lena', quote: 'Lena, anything from you?', time: 0, line: 0 },
    { label: 'Speaker 2', name: 'Лена', quote: 'Спасибо, Лене передам.', time: 12, line: 2 },
  ])
  // A clue word that only shares the name's start, or a short name's stem, does not hold.
  assert.equal(AN.nameInLine('Sam', 'Samantha called'), true)
  assert.equal(AN.nameInLine('Sam', 'Sa called'), false)
  assert.equal(AN.nameInLine('Лена', 'с Леной'), true)
  assert.equal(AN.nameInLine('Лена', 'Ленинград'), false)
  assert.equal(AN.nameInLine('Lena', 'Lenas, thanks'), true)
  assert.equal(AN.nameInLine('Tomás Berg', 'Berg, your turn'), true)
})

test('analysis: run: writes analysis.json, summary.md and the proposals; notes.md is never the host\'s', { timeout: 10000 }, async () => {
  AN._resetFlagCache()
  const f = setup()
  fs.writeFileSync(path.join(f.dir, 'notes.md'), 'Claude\'s own notes')
  N.suggest(f.dir, [{ label: 'Speaker 3', name: 'Tomas', time: 20 }])
  const { r, logs } = await runWith(f, () => ({ out: envelope(GOOD()), err: 'noise on stderr' }))
  assert.equal(r.ok, true)
  assert.equal(r.dropped, 0)
  const a = JSON.parse(f.read('analysis.json'))
  assert.deepEqual([a.version, a.pass, a.model, a.effort, a.instructions, a.costUsd, a.title], [1, f.pass, 'sonnet', 'medium', SETTINGS.instructions, 0.0123, 'Weekly status'])
  assert.equal(typeof a.at, 'number')
  assert.deepEqual(r.analysis, a)
  const md = f.read('summary.md')
  assert.match(md, /^<!-- Written by Listen; edits are overwritten\. -->/)
  assert.match(md, /# Weekly status/)
  assert.match(md, /- 00:20 Send the quote \(Speaker 3; due Friday\)/)
  assert.equal(f.read('notes.md'), 'Claude\'s own notes')
  // The pass's proposals replace the list wholly (the command's Tomas goes).
  assert.deepEqual(N.view(f.dir, {}).suggested, [{ label: 'Speaker 2', name: 'Lena', quote: 'Morning. Lena, anything from you?', time: 0, line: 0 }])
  assert.deepEqual(AN.read(f.dir, f.pass), { analysis: a, stale: false })
  assert.ok(logs.every((l) => !/Ruth|quote|Weekly/.test(l)), 'log lines carry no meeting text')
})

test('analysis: run: structured output first, else the outermost JSON object of the result text', { timeout: 10000 }, async () => {
  AN._resetFlagCache()
  const f = setup()
  const text = 'Here it is: ' + JSON.stringify(GOOD()) + ' hope that helps'
  const { r } = await runWith(f, () => ({ out: 'a warning line\n' + envelope(undefined, { result: text }) }))
  assert.equal(r.ok, true)
  assert.equal(r.analysis.title, 'Weekly status')
})

test('analysis: run: the failure states: an error answer, a bad answer, no result (retryable), the timeout, a busy pass, cancel', { timeout: 10000 }, async () => {
  AN._resetFlagCache()
  const f = setup()
  // is_error: the CLI's own message, not retryable.
  let x = await runWith(f, () => ({ out: envelope(undefined, { result: 'There is an issue with the selected model.', extra: { is_error: true } }), code: 1 }))
  assert.deepEqual([x.r.ok, !!x.r.noResult], [false, false])
  assert.match(x.r.message, /issue with the selected model/)
  // Not one JSON object: failed, not retryable.
  x = await runWith(f, () => ({ out: envelope(undefined, { result: 'no json here' }) }))
  assert.deepEqual([x.r.ok, !!x.r.noResult], [false, false])
  // Exit with nothing: retryable.
  x = await runWith(f, () => ({ out: '', err: 'killed', code: 137 }))
  assert.deepEqual([x.r.ok, x.r.noResult], [false, true])
  assert.equal(f.has('analysis.json'), false)
  // The timeout: killed, nothing written.
  x = await runWith(f, () => ({ hang: true }), { timeoutMs: 50 })
  assert.deepEqual([x.r.ok, x.r.timedOut, x.processes.calls[0].killed], [false, true, true])
  assert.equal(f.has('analysis.json'), false)
  // One pass per meeting: another window's pass holds the lock.
  const id = K.takePass(f.home, f.dir)
  x = await runWith(f, () => ({ out: envelope(GOOD()) }))
  assert.deepEqual([x.r.ok, x.r.busy, x.processes.calls.length], [false, true, 0])
  assert.ok(x.logs.includes('pass busy'))
  K.releasePass(id)
  // Cancel (or a plugin reload): killed, nothing written, the lock released.
  const ac = new AbortController()
  const p = runWith(f, () => ({ hang: true }), { signal: ac.signal })
  setTimeout(() => ac.abort(), 20)
  x = await p
  assert.deepEqual([x.r.ok, x.r.canceled, x.processes.calls[0].killed], [false, true, true])
  assert.equal(f.has('analysis.json'), false)
  assert.equal(K.passRunning(f.home, f.dir), false)
})

test('analysis: run: the pass id is read again before writing; a Transcribe again meanwhile drops the result', { timeout: 10000 }, async () => {
  AN._resetFlagCache()
  const f = setup()
  const { r, logs } = await runWith(f, () => {
    // The recorder writes a new transcript while Claude thinks.
    fs.writeFileSync(path.join(f.dir, 'transcript.json'), JSON.stringify([{ speaker: 'Speaker 1', start: 0, end: 9, text: 'a new pass' }]))
    return { out: envelope(GOOD()) }
  })
  assert.deepEqual([r.ok, r.stale], [false, true])
  assert.equal(f.has('analysis.json'), false)
  assert.equal(f.has('summary.md'), false)
  assert.ok(logs.includes('pass dropped (stale)'))
})

test('analysis: read: a stale analysis stays, marked; the file is untrusted and checked again', { timeout: 10000 }, async () => {
  AN._resetFlagCache()
  const f = setup()
  await runWith(f, () => ({ out: envelope(GOOD()) }))
  assert.equal(AN.read(f.dir, 'ffffffffffffffff').stale, true)
  const a = JSON.parse(f.read('analysis.json'))
  a.title = 'x'.repeat(500)
  a.topics.push({ t: 'soon', line: 1, title: 'bad' }, { t: 5, line: 1, title: 'kept' })
  a.extra = 'not a list'
  fs.writeFileSync(path.join(f.dir, 'analysis.json'), JSON.stringify(a))
  const back = AN.read(f.dir, f.pass).analysis
  assert.equal(back.title.length, 120)
  assert.deepEqual(back.topics.map((t) => t.title), ['Updates', 'kept', 'The quote'])
  assert.deepEqual(back.extra, [])
  fs.writeFileSync(path.join(f.dir, 'analysis.json'), '{"version":2}')
  assert.equal(AN.read(f.dir, f.pass), null)
  assert.equal(AN.read(path.join(f.root, 'nowhere'), f.pass), null)
})

test('analysis: Cancel while waiting for another window\'s edit lock writes nothing', { timeout: 10000 }, async () => {
  const F = require('../lib/files')
  const f = setup()
  const lock = K.lockPath(f.home, 'edit', f.dir)
  const held = F.takeLock(lock, K.EDIT_STALE_MS, 'other window')
  const ac = new AbortController()
  const p = runWith(f, () => ({ out: envelope(GOOD()) }), { signal: ac.signal })
  await new Promise((res) => setTimeout(res, 300))
  ac.abort()
  await new Promise((res) => setTimeout(res, 50))
  F.releaseLock(lock, held)
  const { r } = await p
  assert.deepEqual([r.ok, r.canceled], [false, true])
  assert.equal(f.has('analysis.json'), false)
  assert.equal(f.has('summary.md'), false)
})

test('analysis: summary.md carries no HTML, images or links from the answer', { timeout: 5000 }, async () => {
  const f = setup()
  const g = GOOD()
  g.title = 'Status <img src=x onerror=alert(1)>'
  g.summary = 'See ![pixel](https://example.invalid/p.png) and [the doc](https://example.invalid/d) <b>now</b>.'
  g.extra = [{ title: 'Links [x](https://example.invalid)', markdown: '<script>1</script>\n![a](b)' }]
  g.actions[0].text = 'Open [this](https://example.invalid)'
  const { r } = await runWith(f, () => ({ out: envelope(g) }))
  assert.equal(r.ok, true)
  const md = f.read('summary.md').split('\n').slice(1).join('\n')
  assert.doesNotMatch(md, /</)
  assert.doesNotMatch(md, /!\[/)
  assert.doesNotMatch(md, /\]\(/)
  assert.match(md, /pixel/)
  // analysis.json keeps the text as Claude wrote it (the page shows it as text).
  assert.match(f.read('analysis.json'), /<b>now<\/b>/)
})

test('analysis: read drops an item whose line is not a line of the transcript', { timeout: 5000 }, async () => {
  const f = setup()
  const { r } = await runWith(f, () => ({ out: envelope(GOOD()) }))
  assert.equal(r.ok, true)
  const a = JSON.parse(f.read('analysis.json'))
  a.topics.push({ t: 1, line: 1e9, title: 'Far away' })
  a.decisions.push({ t: 1, line: ROWS.length, title: 'x', text: 'One past the end' })
  a.actions.push({ t: 1, line: 3.5, text: 'Not an index', who: null, due: '' })
  fs.writeFileSync(path.join(f.dir, 'analysis.json'), JSON.stringify(a))
  const back = AN.read(f.dir, f.pass).analysis
  assert.deepEqual(back.topics.map((x) => x.title), ['Updates', 'The quote'])
  assert.deepEqual(back.decisions.map((x) => x.text), ['Decide on the office move next week.'])
  assert.deepEqual(back.actions.map((x) => x.text), ['Send the quote'])
  // The caller may pass the line count it already has.
  assert.deepEqual(AN.read(f.dir, f.pass, { lines: 3 }).analysis.decisions, [])
})

test('analysis: a flag counts only as a whole word in claude --help', { timeout: 5000 }, async () => {
  AN._resetFlagCache()
  const f = setup()
  const processes = fakeProcesses(() => ({ out: envelope(GOOD()) }))
  const help = HELP.replace('--effort <level>', '--effort-level <level>').replace('--tools <tools...>', '--toolset <x>')
  const r = await AN.run({ home: f.home, dir: f.dir, processes, exec: fakeExec(help), bin: 'claude-old', settings: SETTINGS })
  assert.equal(r.ok, false)
  assert.match(r.message, /--tools, --effort/)
  assert.equal(processes.calls.length, 0)
})

test('analysis: names: punctuation is stripped before the words are compared; a one-letter word never holds alone', { timeout: 5000 }, () => {
  assert.equal(AN.nameInLine("O'Brien", "Thanks O'Brien."), true)
  assert.equal(AN.nameInLine("O'Brien", 'Oh, Brian is late'), false)
  assert.equal(AN.nameInLine('J. Smith', 'Just checking in'), false)
  assert.equal(AN.nameInLine('J. Smith', 'Smith here'), true)
  assert.equal(AN.nameInLine('J.', 'Just checking in'), false)
  assert.equal(AN.nameInLine('Jean-Luc', 'Jean-Luc, go ahead'), true)
  assert.equal(AN.nameInLine('Lena', '(Lena) agreed'), true)
})

test('analysis: names: near is within 3 lines or within 30 s, each alone; the first two per label are kept', { timeout: 5000 }, () => {
  const rows = [
    ['Me', 0, 2, 'Ruth and Lena, then Sam and Tomas.'], // 0: the clue of every proposal below
    ['Speaker 1', 2, 60, 'A long answer.'], // 1
    ['Me', 60, 61, 'a'], // 2
    ['Speaker 2', 61, 62, 'b'], // 3: 3 lines from the clue, 59 s away: near by lines
    ['Speaker 3', 62, 63, 'c'], // 4: 4 lines and 60 s away: not near
    ['Speaker 3', 63, 64, 'd'], // 5
  ]
  const many = []
  for (let k = 0; k < 40; k++) many.push(['Me', 2 + k * 0.5, 2.5 + k * 0.5, 'filler ' + k])
  const rows2 = [['Me', 0, 2, 'Ruth and Lena, then Sam and Tomas.'], ...many, ['Speaker 4', 32, 33, 'e'], ['Speaker 5', 32.5, 34, 'f']]
  const f = setup({ rows })
  const v = AN.validate({ title: 't', names: [{ label: 'Speaker 1', name: 'Ruth', clue: 0 }, { label: 'Speaker 2', name: 'Lena', clue: 0 }, { label: 'Speaker 3', name: 'Sam', clue: 0 }] }, AN.context(f.dir))
  assert.deepEqual(v.names.map((n) => [n.label, n.name]), [['Speaker 1', 'Ruth'], ['Speaker 2', 'Lena']])
  // Near by time alone: 41 lines away, the gap exactly 30 s (kept) and 30.5 s (dropped).
  const g = setup({ rows: rows2 })
  const w = AN.validate({ title: 't', names: [{ label: 'Speaker 4', name: 'Tomas', clue: 0 }, { label: 'Speaker 5', name: 'Sam', clue: 0 }] }, AN.context(g.dir))
  assert.deepEqual(w.names.map((n) => [n.label, n.name]), [['Speaker 4', 'Tomas']])
  // Two per label: a third holding proposal for the same label is dropped, the first two kept in Claude's order.
  const x = AN.validate({ title: 't', names: [{ label: 'Speaker 1', name: 'Sam', clue: 0 }, { label: 'Speaker 1', name: 'Ruth', clue: 0 }, { label: 'Speaker 1', name: 'Tomas', clue: 0 }] }, AN.context(f.dir))
  assert.deepEqual(x.names.map((n) => n.name), ['Sam', 'Ruth'])
  assert.equal(x.dropped, 1)
})

test('analysis: a text cut at its cap never cuts a character in half', { timeout: 5000 }, () => {
  const f = setup()
  const smile = String.fromCodePoint(0x1f600)
  const v = AN.validate({ title: 'a'.repeat(118) + smile + 'b', summary: 's'.repeat(3998) + smile + 'tail' }, AN.context(f.dir))
  assert.ok(v.analysis.title.isWellFormed())
  assert.ok(v.analysis.summary.isWellFormed())
  assert.ok(v.analysis.title.endsWith('…'))
})

test('analysis: read keeps a stale analysis\'s item past the transcript\'s end, placed by time with no line', { timeout: 5000 }, async () => {
  const f = setup()
  const { r } = await runWith(f, () => ({ out: envelope(GOOD()) }))
  assert.equal(r.ok, true)
  const a = JSON.parse(f.read('analysis.json'))
  a.pass = 'ffffffffffffffff' // written for an earlier pass
  a.topics.push({ t: 12, line: 500, title: 'Past the new end' })
  fs.writeFileSync(path.join(f.dir, 'analysis.json'), JSON.stringify(a))
  const back = AN.read(f.dir, f.pass)
  assert.equal(back.stale, true)
  assert.deepEqual(back.analysis.topics.find((x) => x.title === 'Past the new end'), { t: 12, line: null, title: 'Past the new end' })
})

test('analysis: summary.md carries no reference link and no bare URL either', { timeout: 5000 }, async () => {
  const f = setup()
  const g = GOOD()
  g.summary = 'See [the doc][ref] and https://example.invalid/x or www.example.invalid.\n\n[ref]: https://example.invalid/track'
  const { r } = await runWith(f, () => ({ out: envelope(g) }))
  assert.equal(r.ok, true)
  const md = f.read('summary.md')
  assert.doesNotMatch(md, /\]\[/)
  assert.doesNotMatch(md, /\]:/)
  assert.doesNotMatch(md, /https?:\/\//)
  assert.doesNotMatch(md, /www\./)
  assert.match(md, /example\.invalid/)
})

test('analysis: run: the proposals are kept for the pass they were made for, even when a Transcribe again lands during the writes', { timeout: 10000 }, async () => {
  AN._resetFlagCache()
  const f = setup()
  // The same speakers, new times: a new pass whose labels the old proposals would fit.
  const again = ROWS.map(([speaker, start, end, text]) => ({ speaker, start: start + 0.25, end: end + 0.25, text }))
  let swapped = false
  const { r } = await runWith(f, () => ({ out: envelope(GOOD()) }), {
    hooks: {
      beforeWrite() {
        fs.writeFileSync(path.join(f.dir, 'transcript.json'), JSON.stringify(again))
        swapped = true
      },
    },
  })
  assert.equal(swapped, true)
  assert.equal(r.ok, true)
  const v = N.view(f.dir, {})
  assert.notEqual(v.pass, f.pass)
  // Lena was proposed from the old pass's line 0: never shown as a proposal of the new pass.
  assert.deepEqual(v.suggested, [])
  // The analysis is the old pass's, so it reads as stale.
  assert.equal(AN.read(f.dir, v.pass).stale, true)
})

test('analysis: summary.md carries no e-mail autolink', { timeout: 5000 }, async () => {
  const f = setup()
  const g = GOOD()
  g.summary = 'Write to sam.lee@example.invalid or mailto:ruth@example.invalid about it.'
  const { r } = await runWith(f, () => ({ out: envelope(g) }))
  assert.equal(r.ok, true)
  const md = f.read('summary.md')
  assert.doesNotMatch(md, /[^\\]@/)
  assert.match(md, /sam\.lee\\@example\.invalid/)
})

test('analysis: names: only apostrophes join a word, other punctuation splits it; one letter holds unless it is an initial', { timeout: 5000 }, () => {
  // Split on a dash, a hyphen, full-width punctuation.
  assert.equal(AN.nameInLine('Lena', 'Well—Lena, go on'), true)
  assert.equal(AN.nameInLine('Jean-Luc', 'Luc, your turn'), true)
  assert.equal(AN.nameInLine('Jean-Luc', 'Jean-Luc, go ahead'), true)
  assert.equal(AN.nameInLine('李伟', '好的，李伟。'), true)
  // An apostrophe, straight or curly, joins: O'Brien stays one word.
  assert.equal(AN.nameInLine("O'Brien", 'Thanks O’Brien.'), true)
  assert.equal(AN.nameInLine('O’Brien', "Thanks O'Brien."), true)
  assert.equal(AN.nameInLine("O'Brien", 'Oh, Brian is late'), false)
  assert.equal(AN.nameInLine("O'Brien", 'O Brien'), false)
  // One letter: an alphabet's initial never holds alone; a one-character Han name does.
  assert.equal(AN.nameInLine('伟', '伟，你好'), true)
  assert.equal(AN.nameInLine('J.', 'Just checking in'), false)
  assert.equal(AN.nameInLine('Л.', 'Лена здесь'), false)
})
