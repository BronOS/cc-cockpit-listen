'use strict'
// `ccc listen`: start | stop | status | help. The texts here are what the person pastes back when something is
// wrong (design.md "Diagnostics"), so status says everything at once, in plain lines.

const HELP = [
  'ccc listen: record a meeting on this Mac, with a live transcript (the Listen panel).',
  '',
  '  ccc listen status   versions, install state, the current recording and the last lines of its log',
  '  ccc listen start    start recording into this project\'s meetings folder (not from a Claude tab)',
  '  ccc listen stop     stop the current recording (from anywhere)',
  '  ccc listen names <meeting> -',
  '                      propose names for a meeting\'s speakers: JSON on stdin,',
  '                      [{"label": "Speaker 4", "name": "Lena", "quote": "Lena, anything from you?", "time": 76}]',
  '                      (time: seconds from the start). Stored as proposals only: you confirm them in the',
  '                      meeting window. <meeting> is the meeting folder\'s name (2026-12-04_093015).',
  '  ccc listen help     this text',
  '',
  'Install the recorder in Settings › Plugins › Listen. Tell the people in the meeting that you are recording.',
  '',
].join('\n')

function parse(argv) {
  const a = Array.isArray(argv) ? argv : []
  if (a.length === 0) return { cmd: 'status' }
  // names <meeting> -: the `-` is what makes the app read stdin (stdinDash in plugin.json), so status, start and
  // stop never wait on a script's open, silent stdin.
  if (a[0] === 'names') {
    if (a.length === 2 && (a[1] === '--help' || a[1] === '-h')) return { cmd: 'help' }
    if (a.length !== 3 || a[2] !== '-') return { error: 'usage: ccc listen names <meeting> -   (the proposals as JSON on stdin)' }
    return { cmd: 'names', meeting: String(a[1]) }
  }
  if (a.length > 1 && !(a.length === 2 && (a[1] === '--help' || a[1] === '-h'))) return { error: `ccc listen ${a[0]}: takes no arguments` }
  if (a.length === 2) return { cmd: 'help' }
  if (['status', 'start', 'stop'].includes(a[0])) return { cmd: a[0] }
  if (a[0] === 'help' || a[0] === '--help' || a[0] === '-h') return { cmd: 'help' }
  return { error: `ccc listen: unknown command "${String(a[0]).slice(0, 40)}" (try ccc listen help)` }
}

const mmss = (s) => {
  const t = Math.max(0, Math.round(Number(s) || 0))
  const h = Math.floor(t / 3600)
  const m = Math.floor((t % 3600) / 60)
  const p = (n) => String(n).padStart(2, '0')
  return h ? `${h}:${p(m)}:${p(t % 60)}` : `${m}:${p(t % 60)}`
}
const db = (v) => (typeof v === 'number' ? `${v.toFixed(1)} dBFS` : 'n/a')

/** The status text. f: { pluginVersion, pinned, unsupported, installed, installing, lastError, cur, log, logFrom, serverMode }. */
function statusText(f) {
  const out = []
  out.push(`Listen ${f.pluginVersion}, recorder ${f.pinned} pinned`)
  if (f.serverMode) out.push('Server mode: Listen records on the desktop app only.')
  if (f.unsupported) out.push(`Not supported here: ${f.unsupported}`)
  else if (f.installing) out.push(`Install: running (${f.installing.step}${f.installing.detail ? ': ' + f.installing.detail : ''})`)
  else if (f.installed) out.push(`Install: recorder ${f.installed.recorder} installed`)
  else out.push('Install: not installed (the Install button in the Listen panel)')
  if (f.lastError) out.push(`Last error: ${f.lastError}`)
  const c = f.cur
  if (!c) out.push('Recording: none')
  else if (c.live) {
    const s = c.state
    out.push(`Recording: ${s.state}, ${mmss(s.seconds)} into ${c.out}`)
    out.push(`  levels: them ${db(s.levels.them)}, me ${db(s.levels.me)}; live transcript ${s.live.ready ? 'ready' : 'loading'}`)
    out.push(`  heartbeat ${(c.ageMs / 1000).toFixed(1)} s ago`)
  } else {
    const age = typeof c.ageMs === 'number' ? `${Math.round(c.ageMs / 1000)} s ago` : 'none'
    out.push(`Recording: none (a stale recording.json${c.out ? ' for ' + c.out : ''}${c.state ? ', state ' + c.state.state : ''}, heartbeat ${age})`)
  }
  if (f.log && f.log.length) {
    out.push(`Last lines of ${f.logFrom}:`)
    for (const l of f.log) out.push('  ' + l)
  }
  return out.join('\n') + '\n'
}

module.exports = { HELP, parse, statusText, mmss }
