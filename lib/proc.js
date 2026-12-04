'use strict'
// Runs a child on ctx.processes to its end, line by line. ctx.exec is not used for the recorder's long steps
// (prepare downloads about 1 GB of models, transcribe decodes an hour of audio): exec stops at 10 minutes and gives
// no output until the end, while these print `progress: <step>` lines the pages show as they come.

const path = require('node:path')
const { oneLine } = require('./files')

const MAX_LINE = 4096 // a line longer than this is cut (a runaway print must not grow memory)

class StepError extends Error {}

/**
 * Runs argv; resolves { code, signal, timedOut, lastOut, lastErr } once it exits. `onLine(line)` hears each stdout
 * line (made plain, cut at 300). Killed when no output came for `idleMs` (a hung step), or on `signal`'s abort.
 * Rejects a StepError only when the child cannot be started at all.
 */
function runLines(processes, argv, { cwd, onLine, idleMs = 30 * 60 * 1000, signal } = {}) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = processes.spawn(argv, cwd ? { cwd } : {})
    } catch (e) {
      return reject(new StepError(`cannot run ${path.basename(argv[0])} (${(e && e.message) || e})`))
    }
    let pending = ''
    let lastOut = ''
    let errTail = ''
    let timedOut = false
    let timer = null
    const arm = () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        timedOut = true
        child.kill()
      }, idleMs)
      if (timer.unref) timer.unref()
    }
    const line = (raw) => {
      const l = oneLine(raw, 300)
      if (!l) return
      lastOut = l
      if (onLine) {
        try {
          onLine(l)
        } catch {}
      }
    }
    child.onData((bytes) => {
      arm()
      pending += Buffer.from(bytes).toString('utf8')
      let i
      while ((i = pending.indexOf('\n')) >= 0) {
        line(pending.slice(0, i))
        pending = pending.slice(i + 1)
      }
      if (pending.length > MAX_LINE) {
        line(pending.slice(0, MAX_LINE))
        pending = ''
      }
    })
    child.onStderr((bytes) => {
      arm()
      errTail = (errTail + Buffer.from(bytes).toString('utf8')).slice(-8192)
    })
    try {
      child.end()
    } catch {}
    arm()
    // An abort settles at once: when the plugin stops (the host's dispose aborts), no onExit listener is called any
    // more, and a promise left waiting for it kept its lock forever.
    let settled = false
    const onAbort = () => {
      try {
        child.kill()
      } catch {}
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code: null, signal: 'aborted', timedOut: false, lastOut, lastErr: 'cancelled' })
    }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    child.onExit(({ code, signal: sig }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      if (pending) line(pending)
      const errLines = errTail.split(/\r?\n/).map((l) => oneLine(l, 200)).filter(Boolean)
      resolve({ code, signal: sig || null, timedOut, lastOut, lastErr: errLines[errLines.length - 1] || '' })
    })
  })
}

/** A plain reason for a failed run: "exit 3: <last stderr line>", "killed by SIGKILL", "no output for 30 min". */
function failure(r, idleMs) {
  if (r.timedOut) return `no output for ${Math.round(idleMs / 60000)} min`
  const tail = r.lastErr || r.lastOut
  // SIGKILL right at start on a Mac is how the system refuses code it will not run (a code signature it rejects).
  if (r.signal) return `killed by ${r.signal}${r.signal === 'SIGKILL' ? ' (macOS may have refused to run it)' : ''}${tail ? ': ' + tail : ''}`
  return `exit ${r.code}${tail ? ': ' + tail : ''}`
}

module.exports = { runLines, failure, StepError }
