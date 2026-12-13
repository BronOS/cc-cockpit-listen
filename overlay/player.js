'use strict'
// The meeting window's player: the mixed recording at 1x through Web Audio (a plugin page cannot load media: its CSP
// has no media-src), in 10 s parts the host reads from me.wav and them.wav (docs/design-window.md §2).
//
// Rules this file keeps:
//  - One AudioContext at the recording's own rate (16 kHz), so the parts are not resampled one by one (0.4.0's default
//    rate context resampled each part on its own and the joins could click). Made and resumed inside play() (a real
//    browser starts sound only inside a gesture, so the drawing code calls play, playLine, playClip and seek straight from the
//    click or key handler, with no await before).
//  - Pull, not push: parts asked by integer index on the fixed 10 s grid, never by float seconds. A play or a seek asks
//    only the part it needs (and the next one when under 3 s of it is left); the parts ahead, up to 20 s, only once a
//    second of sound has played, so a person skipping by keys asks one part per stop and a seek drops every part not
//    yet needed. At most 2 asks awaited. Every ask carries the epoch; a seek, a pause or a stop bumps it, so a late
//    part of an old epoch is dropped instead of playing in the wrong place.
//  - The host refuses past 30 part asks per copy in 10 s; the player keeps its own budget under that, retries
//    included: a burst of 4, then one more every half second (so at most 4 + 20 = 24 in any 10 s, and no rhythm of
//    seeks meets the host's cap). Spread, not a 10 s window: after a burst of taps the next ask waits half a second,
//    not until the burst ages out. A held ask is not awaited: it starts no stall clock.
//  - A recording still being written: the parts are asked on past the end the window was opened with until a part
//    says `last`; a 'range' answer past that end is the end (what is scheduled plays out, then paused). Inside it,
//    'range' is a fault like any other.
//  - Never silence without a word: a part unanswered for 3 s, a failed part or one of the wrong shape stops the player
//    at once ('stopped', "Stopped · Try again"); play() is the Try again. One 'rate' refusal (the host's 30 asks per
//    10 s) is asked again after 1 s, and nothing asks that part before then (a part's end included); a second stops.
//  - Parts are scheduled back to back on the context's clock. A part that comes after its slot (an underrun) plays at
//    once and is counted (`underruns`, mirrored by the page as data-underruns for QA).
//  - The read-along position is the part's start + (currentTime - its scheduled time) - the output latency (Bluetooth
//    headphones are about 0.2 s behind the clock), never before where this play started (the latency would light the
//    line before the one asked for).
//  - A speaker box clip (playClip) pauses the meeting and shares its epoch; the meeting stays paused afterwards.
//
// API (the window's drawing code builds on it; the page loads it as a classic script, globalThis.ListenPlayer):
//   const p = ListenPlayer.create({ session })
//   p.play(at?), p.pause(), p.toggle(), p.seek(t), p.playLine(i), p.playClip(i), p.position(), p.dispose()
//   p.state()  { play: 'none' | 'paused' | 'loading' | 'playing' | 'stopped', clip, message?, underruns }
//   p.on('state' | 'position' | 'error' | 'length', fn) -> off     position: { t, line }   error: { reason, message }
//   p.length()   the recording's length; 'length' { seconds } each time a part shows it longer (the scrubber's end)
//
// Wrapped in a function: the page loads its scripts as classic scripts in one global scope, where two top-level
// `const api` (lib/fold.js has one too) would throw the second script out.
;(() => {
  const Logic = typeof module === 'object' && module.exports ? require('./logic.js') : globalThis.ListenPageLogic

  const PART = 10 // seconds per part: the host's grid (lib/audio.js)
  const AHEAD = 2 // parts asked beyond the one playing, once it has played SETTLE seconds: 20 s of slack
  const MAX_IN_FLIGHT = 2 // a guard: the asks above never await more than two
  const LEAD = 3 // seconds: under this much asked ahead of the position, the next part is asked at once
  const SETTLE = 1 // seconds of sound before the parts ahead are asked (a person skipping never gets that far)
  const ASK_BURST = 4 // part asks at once from a full budget
  const ASK_REFILL_MS = 500 // one more ask per this: ASK_BURST + 20 in any 10 s, under the host's 30 (PLAY_MAX)
  const STALL_MS = 3000
  const RATE_RETRY_MS = 1000
  const SEEK_DEBOUNCE_MS = 150 // a scrubber drag asks once it rests, not per pixel (the host caps asks per copy)
  const TICK_MS = 250
  const START_LEAD = 0.05 // seconds between scheduling the first part and its sound
  const LATE = 0.005 // a part scheduled closer than this to now has missed its slot
  const STOPPED = 'Stopped · Try again'

  const isIndex = (x) => Number.isInteger(x) && x >= 0

  function defaultTimers() {
    return {
      now: () => (typeof performance === 'object' ? performance.now() : Date.now()),
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (id) => clearTimeout(id),
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: (id) => clearInterval(id),
    }
  }

  function create(opts = {}) {
    const session = opts.session
    const AC = opts.AudioContext || globalThis.AudioContext || globalThis.webkitAudioContext
    const timers = opts.timers || defaultTimers()
    const fns = { state: new Set(), position: new Set(), error: new Set(), length: new Set() }
    const emit = (event, x) => {
      for (const fn of [...fns[event]]) {
        try {
          fn(x)
        } catch (e) {
          if (typeof console === 'object') console.error('listen: a player ' + event + ' listener threw', e)
        }
      }
    }

    const audio = () => {
      const a = session.state().audio
      return a && a.ok === true && Number.isFinite(a.seconds) && a.seconds > 0 && Number.isInteger(a.rate) && a.rate > 0 ? a : null
    }
    const partCount = (a) => (isIndex(a.parts) && a.parts > 0 ? a.parts : Math.ceil(a.seconds / PART))
    const lines = () => Logic.linesOf(session.state())

    let st = { play: audio() ? 'paused' : 'none', clip: null, underruns: 0 }
    const setState = (patch) => {
      const next = { ...st, ...patch }
      if (!('message' in patch) && patch.play && patch.play !== 'stopped') delete next.message
      if (Object.keys(next).length === Object.keys(st).length && Object.keys(next).every((k) => next[k] === st[k])) return
      st = next
      emit('state', st)
    }

    let ac = null
    let epoch = 0
    let t0 = 0 // the position while not playing
    let startIndex = 0
    let firstOffset = 0
    let next = 0 // the next part to schedule
    let when = null // the context time the next part starts at
    const pending = new Map() // index -> { samples, rate, last }: arrived, waiting for the part before it
    const inflight = new Map() // index -> { at (ms), req }: the asks of this epoch not answered yet
    const retried = new Set()
    const backoff = new Set() // refused for 'rate': asked again only when its second is up
    let tokens = ASK_BURST // the player's own ask budget, every epoch
    let refilled = null // when tokens was last brought up to date (ms)
    let budgetTimer = null
    let notLast = -1 // the highest part that came saying it is not the last (a recording still being written)
    let lastIndex = null // the last part of this play, once known
    let lastEndT = null // where that part ends, in the recording's seconds
    let knownEnd = 0 // the furthest end any part has shown, every epoch (a recording that grew past its opened end)
    let endedIndex = -1 // the highest part whose sound ended
    let entries = [] // the parts scheduled: { index, when, off, dur }
    let sources = []
    let tick = null
    let seekTimer = null
    let clip = null // { index, epoch, parts: Map, next, when, sources, timer }

    /** The context, made (and resumed) inside the caller's gesture; false when this browser has no Web Audio. */
    function ensure() {
      if (!ac) {
        if (typeof AC !== 'function') return false
        try {
          ac = new AC({ sampleRate: audio().rate })
        } catch {
          // A rate this browser refuses: play at its own rate (each part resampled; a join may click).
          try {
            ac = new AC()
          } catch {
            return false
          }
        }
      }
      try {
        const r = ac.resume()
        if (r && typeof r.catch === 'function') r.catch(() => {})
      } catch {
        // a closed context: the next play makes another
      }
      return true
    }

    function silence(list) {
      for (const s of list) {
        try {
          s.onended = null
          s.stop()
        } catch {
          // never started, or already ended
        }
      }
    }
    function quiet() {
      silence(sources)
      sources = []
      entries = []
    }
    function forgetAsks() {
      inflight.clear()
      pending.clear()
      retried.clear()
      backoff.clear()
      if (seekTimer !== null) timers.clearTimeout(seekTimer)
      seekTimer = null
      if (budgetTimer !== null) timers.clearTimeout(budgetTimer)
      budgetTimer = null
      lastIndex = null
      lastEndT = null
      endedIndex = -1
    }
    function startTick() {
      if (tick === null) tick = timers.setInterval(onTick, TICK_MS)
    }
    function stopTick() {
      if (tick !== null) timers.clearInterval(tick)
      tick = null
    }
    /** Everything of the current epoch stops: sound, asks, the clock. */
    function halt() {
      epoch += 1
      quiet()
      forgetAsks()
      stopTick()
    }

    function position() {
      if (st.play !== 'playing' || !ac) return t0
      const now = ac.currentTime
      let e = null
      for (const x of entries) if (x.when <= now) e = x
      if (!e) return t0
      const lat = Number.isFinite(ac.outputLatency) ? ac.outputLatency : 0
      return Math.max(t0, e.index * PART + e.off + Math.min(e.dur, now - e.when) - lat)
    }
    const emitPosition = () => {
      const t = position()
      emit('position', { t, line: Logic.lineAt(lines(), t) })
    }

    function fail(reason, message) {
      t0 = position()
      halt()
      setState({ play: 'stopped', message: STOPPED })
      emit('error', { reason, message: message || STOPPED })
    }

    /** The last part there is to ask: the opened count, or past it while parts say they are not the last. */
    function maxIndex(a) {
      if (lastIndex !== null) return lastIndex
      // A live recording may have grown past every part seen: the part at its known end is always worth one ask.
      return Math.max(partCount(a) - 1, notLast + 1, live() ? Math.floor(endT(a) / PART) : -1)
    }
    /** Where the recording ends, as far as the player knows. */
    const endT = (a) => Math.max(a.seconds, knownEnd)
    /**
     * A live draft: the meeting is still being recorded, so its end moves. Only while the state says busy: a draft
     * whose recording stopped (not yet transcribed) has a fixed end, and Play there starts again from 0:00.
     */
    const live = () => {
      const s = session.state()
      return !!(s.meeting && s.meeting.kind === 'draft' && s.busy)
    }

    /** One ask, if the guard and the budget allow; false when it has to wait. */
    function ask(index) {
      if (inflight.size >= MAX_IN_FLIGHT) return false
      const now = timers.now()
      if (refilled !== null) tokens = Math.min(ASK_BURST, tokens + (now - refilled) / ASK_REFILL_MS)
      refilled = now
      if (tokens < 1) {
        if (budgetTimer === null) {
          budgetTimer = timers.setTimeout(() => {
            budgetTimer = null
            fill()
          }, Math.ceil((1 - tokens) * ASK_REFILL_MS))
        }
        return false
      }
      tokens -= 1
      const x = { at: now, req: null }
      inflight.set(index, x)
      x.req = session.request('play', { epoch, index })
      return true
    }

    /**
     * Asks what playing from here needs: the part to start from while loading; the one after the parts asked when under
     * LEAD seconds of them are left past the position; the parts up to AHEAD past the one playing once SETTLE seconds
     * of this play have sounded.
     */
    function fill() {
      const a = audio()
      if (!a || (st.play !== 'loading' && st.play !== 'playing')) return
      const p = position()
      const settled = st.play === 'playing' && p - t0 >= SETTLE
      for (;;) {
        let c = next
        while (inflight.has(c) || pending.has(c) || backoff.has(c)) c++
        if (c > maxIndex(a)) return
        const needed = (c === next && st.play === 'loading') || c * PART - p < LEAD || (settled && c <= Math.floor(p / PART) + AHEAD)
        if (!needed || !ask(c)) return
      }
    }

    function play(at) {
      const a = audio()
      if (!a) return
      endClip()
      if (!ensure()) {
        setState({ play: 'stopped', message: "This browser can't play sound here." })
        emit('error', { reason: 'nosound', message: "This browser can't play sound here." })
        return
      }
      const resume = at === undefined || at === null
      let t = resume ? t0 : Number(at)
      if (!Number.isFinite(t) || t < 0) t = 0
      // Play with no time given, at the end, starts again; a time given (a seek to the end) stays there and ends. A live
      // recording's end is where the next sound comes: Play there asks from the end (it plays what came since, or ends
      // again at once), never from 0:00.
      const end = endT(a)
      if (t >= end - 0.05) t = resume ? (live() ? end : 0) : Math.max(0, end - 0.05)
      halt()
      t0 = t
      startIndex = Math.floor(t / PART)
      firstOffset = t - startIndex * PART
      next = startIndex
      when = null
      setState({ play: 'loading' })
      fill()
      startTick()
      emitPosition()
    }

    function pause() {
      endClip()
      if (st.play !== 'playing' && st.play !== 'loading') return
      t0 = position()
      halt()
      setState({ play: 'paused' })
      emitPosition()
    }

    /** The last part ended: paused at the end. */
    function finish() {
      const a = audio()
      // Where the sound ended; nothing scheduled in this play (it started at the end): where it started.
      t0 = lastEndT !== null ? lastEndT : !a ? position() : entries.length ? endT(a) : t0
      halt()
      setState({ play: 'paused' })
      emitPosition()
    }

    function onPart(m) {
      if (m.epoch !== epoch || !inflight.has(m.index)) return
      inflight.delete(m.index)
      const a = audio()
      if (m.error === 'range' && a && m.index >= partCount(a)) return ended(m.index - 1)
      if (m.error) return refused(m.index, typeof m.error === 'string' ? m.error : 'gone', typeof m.message === 'string' ? m.message : '')
      if (!a || m.rate !== a.rate) return fail('range', 'The recording changed: open the meeting again.')
      const samples = Logic.pcmFloat(m.data)
      if (!samples.length) return fail('range', 'The recording has nothing at that time.')
      const last = m.last === true
      if (last) lastIndex = m.index
      else notLast = Math.max(notLast, m.index)
      const length = endT(a)
      knownEnd = Math.max(knownEnd, m.index * PART + samples.length / m.rate)
      if (endT(a) > length) emit('length', { seconds: endT(a) })
      pending.set(m.index, { samples, rate: m.rate, last })
      schedule()
      fill()
    }

    /** Past the end the window was opened with, the recording ends after `index`: play out what is there, then pause. */
    function ended(index) {
      lastIndex = Math.max(index, next - 1)
      for (const k of [...inflight.keys(), ...pending.keys()]) if (k > lastIndex) inflight.delete(k), pending.delete(k)
      // Nothing of this play scheduled (it started past the end), or its last sound already ended: paused now.
      if (endedIndex >= lastIndex || !entries.length) finish()
    }

    /**
     * An ask the host refused, as a part's `error` or a listen.done of its req: one 'rate' refusal per part (the
     * host's cap on asks per copy) is asked again after 1 s; anything else, or a second one, stops the player.
     */
    function refused(index, reason, text) {
      if (reason === 'rate' && !retried.has(index)) {
        retried.add(index)
        backoff.add(index)
        const e = epoch
        timers.setTimeout(() => {
          if (e !== epoch) return
          backoff.delete(index)
          fill()
        }, RATE_RETRY_MS)
        return
      }
      fail(reason, text)
    }

    function schedule() {
      while (pending.has(next)) {
        const p = pending.get(next)
        pending.delete(next)
        const index = next
        next += 1
        const off = index === startIndex ? firstOffset : 0
        const length = p.samples.length / p.rate
        if (off >= length) {
          // A seek past the end of a short last part: nothing left to play.
          if (p.last || index === lastIndex) return finish()
          continue
        }
        const buf = ac.createBuffer(1, p.samples.length, p.rate)
        if (typeof buf.copyToChannel === 'function') buf.copyToChannel(p.samples, 0)
        else buf.getChannelData(0).set(p.samples)
        const src = ac.createBufferSource()
        src.buffer = buf
        src.connect(ac.destination)
        const now = ac.currentTime
        if (when === null) when = now + START_LEAD
        else if (when < now + LATE) {
          when = now + LATE * 4
          setState({ underruns: st.underruns + 1 })
        }
        src.start(when, off)
        const dur = buf.duration - off
        if (p.last) lastEndT = index * PART + off + dur
        entries.push({ index, when, off, dur })
        if (entries.length > AHEAD + 4) entries.shift()
        sources.push(src)
        if (sources.length > AHEAD + 4) sources.shift()
        when += dur
        const e = epoch
        src.onended = () => {
          if (e !== epoch) return
          endedIndex = Math.max(endedIndex, index)
          if (p.last) return finish()
          if (lastIndex !== null && index >= lastIndex) {
            lastEndT = index * PART + off + dur
            return finish()
          }
          fill()
        }
        if (st.play === 'loading') setState({ play: 'playing' })
      }
    }

    function onTick() {
      const now = timers.now()
      for (const ask of inflight.values()) {
        if (now - ask.at > STALL_MS) return fail('stall', 'No answer from Listen for 3 seconds.')
      }
      if (st.play === 'playing') {
        fill()
        emitPosition()
      }
    }

    function seek(t) {
      const a = audio()
      if (!a) return
      t = Math.max(0, Math.min(Number(t) || 0, endT(a)))
      if (st.play === 'playing' || st.play === 'loading') {
        // The sound stops and the position moves at once; the asks wait until the scrubber rests.
        halt()
        t0 = t
        setState({ play: 'loading' })
        seekTimer = timers.setTimeout(() => {
          seekTimer = null
          play(t)
        }, SEEK_DEBOUNCE_MS)
      } else {
        t0 = t
      }
      emitPosition()
    }

    // ---- a speaker box clip: one line alone, in the parts lib/audio.js's clip gives ----

    function endClip() {
      if (!clip) return
      silence(clip.sources)
      if (clip.timer !== null) timers.clearTimeout(clip.timer)
      clip = null
      setState({ clip: null })
    }

    function playClip(index) {
      if (!audio() || !isIndex(index)) return
      pause()
      if (!ensure()) return
      epoch += 1
      const c = { index, epoch, parts: new Map(), next: 0, when: null, sources: [], timer: null }
      clip = c
      c.timer = timers.setTimeout(() => {
        if (clip === c && c.next === 0) {
          endClip()
          emit('error', { reason: 'stall', message: 'No answer from Listen for 3 seconds.' })
        }
      }, STALL_MS)
      setState({ clip: index })
      c.req = session.request('clip', { epoch, index })
    }

    function onClip(m) {
      const c = clip
      if (!c || m.epoch !== c.epoch || m.index !== c.index) return
      if (m.error) {
        endClip()
        return emit('error', { reason: typeof m.error === 'string' ? m.error : 'gone', message: typeof m.message === 'string' ? m.message : 'This clip could not be played.' })
      }
      if (!isIndex(m.part) || !isIndex(m.parts) || m.part >= m.parts || !Number.isInteger(m.rate) || m.rate <= 0) return
      const samples = Logic.pcmFloat(m.data)
      c.parts.set(m.part, { samples, rate: m.rate, last: m.part === m.parts - 1 })
      while (c.parts.has(c.next)) {
        const p = c.parts.get(c.next)
        c.parts.delete(c.next)
        c.next += 1
        if (!p.samples.length) continue
        const buf = ac.createBuffer(1, p.samples.length, p.rate)
        if (typeof buf.copyToChannel === 'function') buf.copyToChannel(p.samples, 0)
        else buf.getChannelData(0).set(p.samples)
        const src = ac.createBufferSource()
        src.buffer = buf
        src.connect(ac.destination)
        const now = ac.currentTime
        if (c.when === null || c.when < now + LATE) c.when = now + START_LEAD
        src.start(c.when, 0)
        c.when += buf.duration
        c.sources.push(src)
        if (p.last) {
          src.onended = () => {
            if (clip === c) endClip()
          }
        }
      }
    }

    // A refused ask (listen.done ok:false) counts only for its own req: a refusal of an ask a seek or a pause already
    // abandoned changes nothing. For a part it is handled as the part's error; for a clip it ends the clip.
    function onDone(d) {
      if (d.ok) return
      if (d.kind === 'play') {
        for (const [index, ask] of inflight) {
          if (ask.req !== d.req) continue
          inflight.delete(index)
          return refused(index, d.reason || 'invalid', d.text)
        }
      } else if (d.kind === 'clip' && clip && clip.req === d.req) {
        endClip()
        emit('error', { reason: d.reason || 'invalid', message: d.text || 'This clip could not be played.' })
      }
    }

    const offs = [
      session.on('part', onPart),
      session.on('clipAudio', onClip),
      session.on('done', onDone),
      session.on('state', () => {
        if (!audio()) {
          endClip()
          halt()
          setState({ play: 'none' })
        } else if (st.play === 'none') setState({ play: 'paused' })
      }),
    ]

    return {
      play,
      pause,
      toggle: () => (st.play === 'playing' || st.play === 'loading' ? pause() : play()),
      seek,
      playLine(i) {
        const l = lines().find((x) => x.i === i)
        if (l) play(l.start)
      },
      playClip,
      position,
      /** The recording's length as far as the player knows: grows past audio.seconds with a recording being written. */
      length: () => {
        const a = audio()
        return a ? endT(a) : 0
      },
      state: () => st,
      on(event, fn) {
        if (!fns[event] || typeof fn !== 'function') throw new TypeError('listen player: no event ' + event)
        fns[event].add(fn)
        return () => fns[event].delete(fn)
      },
      dispose() {
        endClip()
        halt()
        for (const off of offs) if (typeof off === 'function') off()
        if (ac) {
          try {
            const r = ac.close()
            if (r && typeof r.catch === 'function') r.catch(() => {})
          } catch {
            // already closed
          }
        }
        ac = null
      },
    }
  }

  const api = { create, PART, AHEAD, STALL_MS }
  if (typeof module === 'object' && module.exports) module.exports = api
  else globalThis.ListenPlayer = api
})()
