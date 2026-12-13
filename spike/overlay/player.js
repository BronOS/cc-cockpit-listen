'use strict'
// Spike only: design §2's player in two modes, with numbers. Pull, not push: parts asked by integer index with an
// epoch (a seek bumps it, late parts are dropped), at most 3 in flight, 2 parts (20 s) ahead of the one playing,
// unanswered for 3 s -> stopped. The AudioContext runs at the recording's own rate (16 kHz), so no part is resampled
// on its own.
;(() => {
  const PART = 10
  const STALL_MS = 3000
  const AHEAD = 2
  const $ = (id) => document.getElementById(id)
  const panel = window.ccPanel
  const S = {
    info: null, ac: null, mode: 'buffers', epoch: 0, playing: false, t0: 0,
    inflight: new Map(), pending: new Map(), next: 0, when: null, firstOffset: 0, entries: [], sources: [],
    lastIndex: -1, ended: false, node: null, workletOk: null, startIndex: 0, clickAt: 0, worklet: { played: 0, buffered: 0, underruns: 0 },
    seekTimer: null,
  }
  const C = { parts: 0, lateDrops: 0, underruns: 0, gapMs: 0, stalls: 0, errors: 0, leadMin: Infinity, leadSum: 0, decodeMax: 0, firstSoundMs: [], seeks: 0 }

  const mmss = (s) => { s = Math.max(0, Math.floor(s)); return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0') }
  const logLines = []
  function log(line, toHost = true, bad = false) {
    const t = new Date().toISOString().slice(11, 23)
    logLines.push({ t, line, bad })
    if (logLines.length > 300) logLines.shift()
    const el = $('log')
    const d = document.createElement('div')
    d.textContent = t + ' ' + line
    if (bad) d.className = 'bad'
    el.appendChild(d)
    while (el.childNodes.length > 300) el.removeChild(el.firstChild)
    el.scrollTop = el.scrollHeight
    if (toHost) try { panel.post({ type: 'spike.log', line }) } catch {}
  }

  function stats() {
    const rows = [
      ['mode', S.mode + (S.mode === 'worklet' ? ' (worklet ' + (S.workletOk === null ? 'not tried' : S.workletOk ? 'loaded' : 'FAILED') + ')' : '')],
      ['context', S.ac ? S.ac.state + ', ' + S.ac.sampleRate + ' Hz, base ' + (S.ac.baseLatency * 1000).toFixed(1) + ' ms, output ' + ((S.ac.outputLatency || 0) * 1000).toFixed(1) + ' ms' : 'not made yet (first ▶)'],
      ['page', 'secure ' + window.isSecureContext + ', origin ' + location.origin + ', hidden ' + document.hidden],
      ['parts played', C.parts + ', late (old epoch) dropped ' + C.lateDrops],
      ['lead time', C.parts ? 'min ' + (C.leadMin * 1000).toFixed(0) + ' ms, mean ' + ((C.leadSum / C.parts) * 1000).toFixed(0) + ' ms' : '-'],
      ['underruns', C.underruns + (C.gapMs ? ' (gaps ' + C.gapMs.toFixed(0) + ' ms)' : '')],
      ['stalls (3 s)', C.stalls + ', errors ' + C.errors],
      ['decode max', C.decodeMax.toFixed(1) + ' ms per part'],
      ['first sound', C.firstSoundMs.length ? 'last ' + C.firstSoundMs[C.firstSoundMs.length - 1] + ' ms, max ' + Math.max(...C.firstSoundMs) + ' ms over ' + C.firstSoundMs.length + ' starts' : '-'],
      ['seeks', String(C.seeks)],
      ['in flight', [...S.inflight.keys()].join(', ') || '-'],
    ]
    const tb = $('stats')
    tb.textContent = ''
    for (const [k, v] of rows) {
      const tr = document.createElement('tr')
      const a = document.createElement('td'); a.textContent = k
      const b = document.createElement('td'); b.textContent = v
      tr.append(a, b); tb.appendChild(tr)
    }
  }

  function position() {
    if (!S.playing || !S.ac) return S.t0
    const lat = S.ac.outputLatency || 0
    if (S.mode === 'worklet') return S.startIndex * PART + S.firstOffset + S.worklet.played / S.ac.sampleRate - lat
    const now = S.ac.currentTime
    let e = null
    for (const x of S.entries) if (x.when <= now) e = x
    if (!e) return S.t0
    return e.index * PART + e.off + Math.min(e.dur, now - e.when) - lat
  }

  function ensureContext() {
    if (S.ac) { S.ac.resume().catch(() => {}); return true }
    const C0 = window.AudioContext || window.webkitAudioContext
    if (!C0) { log('no AudioContext here', true, true); return false }
    try {
      S.ac = new C0({ sampleRate: S.info.rate })
    } catch (e) {
      log('AudioContext at ' + S.info.rate + ' Hz refused (' + (e && e.message) + '); default rate', true, true)
      S.ac = new C0()
    }
    S.ac.resume().catch(() => {})
    S.out = S.ac.createGain()
    S.out.gain.value = Number($('vol').value)
    S.out.connect(S.ac.destination)
    log('context ' + S.ac.sampleRate + ' Hz, base latency ' + (S.ac.baseLatency * 1000).toFixed(1) + ' ms, output ' + ((S.ac.outputLatency || 0) * 1000).toFixed(1) + ' ms; secure ' + window.isSecureContext + ', origin ' + location.origin)
    if (!S.ac.audioWorklet) { S.workletOk = false; log('worklet: no audioWorklet in this context (not a secure context?)', true, true) }
    else {
      S.ac.audioWorklet.addModule('worklet.js').then(
        () => { S.workletOk = true; log('worklet: addModule ok') },
        (e) => { S.workletOk = false; log('worklet: addModule FAILED: ' + (e && e.name) + ' ' + (e && e.message), true, true) }
      )
    }
    return true
  }

  function want(index) {
    if (!S.info || index >= S.info.parts || index < 0) return
    if (S.inflight.has(index) || S.pending.has(index) || index < S.next) return
    if (S.inflight.size >= 3) return
    S.inflight.set(index, performance.now())
    panel.post({ type: 'spike.play', epoch: S.epoch, index })
  }

  function stopSound() {
    for (const s of S.sources) { try { s.onended = null; s.stop() } catch {} }
    S.sources = []
    S.entries = []
    if (S.node) { S.node.port.postMessage({ type: 'reset' }) }
  }

  function stop(why) {
    const at = position()
    S.epoch += 1
    stopSound()
    S.inflight.clear(); S.pending.clear()
    S.playing = false
    S.t0 = at
    document.documentElement.dataset.play = 'paused'
    $('play').textContent = '▶ Play'
    if (why) log('stopped: ' + why, true, why !== 'pause' && why !== 'end')
  }

  function play(at) {
    if (!S.info || !S.info.ok) return
    if (!ensureContext()) return
    stopSound()
    S.epoch += 1
    S.inflight.clear(); S.pending.clear()
    at = Math.max(0, Math.min(at, S.info.seconds - 0.05))
    S.t0 = at
    S.startIndex = Math.floor(at / PART)
    S.firstOffset = at - S.startIndex * PART
    S.next = S.startIndex
    S.when = null
    S.ended = false
    S.playing = true
    S.clickAt = performance.now()
    S.worklet = { played: 0, buffered: 0, underruns: S.worklet.underruns }
    document.documentElement.dataset.play = 'loading'
    $('play').textContent = '❚❚ Pause'
    if (S.mode === 'worklet') {
      if (!S.workletOk) { log('worklet mode: the module is not loaded (' + (S.workletOk === false ? 'failed' : 'still loading') + ')', true, true); stop(); return }
      if (!S.node) {
        S.node = new AudioWorkletNode(S.ac, 'ring-player', { numberOfInputs: 0, outputChannelCount: [1] })
        S.node.connect(S.out)
        S.node.port.onmessage = (e) => onWorklet(e.data)
      }
      S.node.port.postMessage({ type: 'reset' })
    }
    for (let i = 0; i <= AHEAD; i++) want(S.startIndex + i)
  }

  function decode(m) {
    const t = performance.now()
    const bin = atob(m.data)
    const n = bin.length >> 1
    const f = new Float32Array(n)
    for (let i = 0; i < n; i++) {
      let v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8)
      if (v & 0x8000) v -= 0x10000
      f[i] = v / 32768
    }
    C.decodeMax = Math.max(C.decodeMax, performance.now() - t)
    return f
  }

  function onPart(m) {
    if (m.epoch !== S.epoch) { C.lateDrops++; return }
    const asked = S.inflight.get(m.index)
    S.inflight.delete(m.index)
    if (m.error) { C.errors++; stop('part ' + m.index + ': ' + m.error); return }
    if (m.rate !== S.ac.sampleRate) { C.errors++; stop('part rate ' + m.rate + ' != context ' + S.ac.sampleRate); return }
    const samples = decode(m)
    S.pending.set(m.index, { samples, last: !!m.last, rtt: asked ? performance.now() - asked : 0 })
    schedule()
  }

  function schedule() {
    while (S.pending.has(S.next)) {
      const p = S.pending.get(S.next)
      S.pending.delete(S.next)
      const index = S.next
      S.next += 1
      const off = index === S.startIndex ? S.firstOffset : 0
      if (S.mode === 'worklet') {
        const startAt = Math.floor(off * S.ac.sampleRate)
        const chunk = startAt ? p.samples.slice(startAt) : p.samples
        const lead = S.worklet.buffered / S.ac.sampleRate
        noteLead(index, lead, p.rtt)
        S.node.port.postMessage({ type: 'push', samples: chunk, last: p.last }, [chunk.buffer])
        if (index === S.startIndex) firstSound()
      } else {
        const buf = S.ac.createBuffer(1, p.samples.length, S.ac.sampleRate)
        buf.copyToChannel(p.samples, 0)
        const src = S.ac.createBufferSource()
        src.buffer = buf
        src.connect(S.out)
        const now = S.ac.currentTime
        if (S.when === null) S.when = now + 0.05
        else if (S.when < now + 0.005) {
          const gap = (now + 0.02 - S.when) * 1000
          C.underruns++; C.gapMs += gap
          log('UNDERRUN before part ' + index + ': ' + gap.toFixed(0) + ' ms of silence', true, true)
          S.when = now + 0.02
        }
        const lead = S.when - now
        noteLead(index, lead, p.rtt)
        src.start(S.when, off)
        const dur = buf.duration - off
        const entry = { index, when: S.when, off, dur }
        S.entries.push(entry)
        if (S.entries.length > 6) S.entries.shift()
        S.sources.push(src)
        if (S.sources.length > 6) S.sources.shift()
        S.when += dur
        const epoch = S.epoch
        src.onended = () => {
          if (epoch !== S.epoch) return
          if (p.last) { stop('end'); return }
          want(index + AHEAD + 1)
          if (S.next === index + 1 && !S.pending.has(S.next)) log('starved after part ' + index + ' (next not here yet)', true, true)
        }
        if (index === S.startIndex) firstSound()
      }
      if (p.last) S.ended = true
    }
  }

  function firstSound() {
    const ms = Math.round(performance.now() - S.clickAt)
    C.firstSoundMs.push(ms)
    if (C.firstSoundMs.length > 200) C.firstSoundMs.shift()
    document.documentElement.dataset.play = 'playing'
  }

  function noteLead(index, lead, rtt) {
    C.parts++
    C.leadSum += lead
    C.leadMin = Math.min(C.leadMin, lead)
    log('part ' + index + ' epoch ' + S.epoch + ': lead ' + (lead * 1000).toFixed(0) + ' ms, answered in ' + rtt.toFixed(0) + ' ms', index % 6 === 0 || lead < 1)
  }

  function onWorklet(m) {
    if (m.type === 'report') {
      S.worklet.played = m.played; S.worklet.buffered = m.buffered
      if (!S.playing) return
      const cur = S.startIndex + Math.floor((S.firstOffset * S.ac.sampleRate + m.played) / (PART * S.ac.sampleRate))
      for (let i = 1; i <= AHEAD; i++) want(cur + i)
    } else if (m.type === 'underrun') {
      if (!S.playing) return
      C.underruns++
      log('UNDERRUN (worklet ring empty) at ' + mmss(position()), true, true)
    } else if (m.type === 'ended') {
      if (S.playing) stop('end')
    }
  }

  // The 3 s stall: a request unanswered that long stops the player ("Stopped · Try again"), never silence.
  setInterval(() => {
    const now = performance.now()
    for (const [index, at] of S.inflight) {
      if (now - at > STALL_MS) { C.stalls++; stop('part ' + index + ' unanswered for 3 s'); break }
    }
  }, 250)

  setInterval(() => {
    if (!S.info || !S.info.ok) return
    const pos = position()
    $('time').textContent = mmss(pos) + ' / ' + mmss(S.info.seconds)
    if (!scrubbing) $('scrub').value = String(Math.floor(pos))
    stats()
  }, 250)

  setInterval(() => {
    if (!S.playing && !C.parts) return
    log('summary: parts ' + C.parts + ', lead min ' + (C.parts ? (C.leadMin * 1000).toFixed(0) : '-') + ' ms, underruns ' + C.underruns + ', stalls ' + C.stalls + ', late drops ' + C.lateDrops + ', hidden ' + document.hidden + ', mode ' + S.mode)
  }, 60000)

  let scrubbing = false
  let seekDebounce = null
  $('scrub').addEventListener('input', () => {
    scrubbing = true
    clearTimeout(seekDebounce)
    seekDebounce = setTimeout(() => {
      scrubbing = false
      C.seeks++
      const t = Number($('scrub').value)
      if (S.playing) play(t)
      else S.t0 = t
    }, 150)
  })
  $('play').addEventListener('click', () => (S.playing ? stop('pause') : play(S.t0)))
  $('vol').addEventListener('input', () => { if (S.out) S.out.gain.value = Number($('vol').value) })
  $('joins').addEventListener('click', () => play(5))
  $('reset').addEventListener('click', () => {
    Object.assign(C, { parts: 0, lateDrops: 0, underruns: 0, gapMs: 0, stalls: 0, errors: 0, leadMin: Infinity, leadSum: 0, decodeMax: 0, firstSoundMs: [], seeks: 0 })
    log('counters reset')
  })
  $('seek-test').addEventListener('click', () => {
    if (S.seekTimer) { clearInterval(S.seekTimer); S.seekTimer = null; $('seek-test').textContent = 'Seek test (every 5 s for 2 min)'; log('seek test stopped'); return }
    const end = performance.now() + 120000
    log('seek test: every 5 s for 2 min')
    play(Math.random() * Math.max(0, S.info.seconds - 30))
    $('seek-test').textContent = 'Stop seek test'
    S.seekTimer = setInterval(() => {
      if (performance.now() > end) { clearInterval(S.seekTimer); S.seekTimer = null; $('seek-test').textContent = 'Seek test (every 5 s for 2 min)'; log('seek test done: seeks ' + C.seeks + ', underruns ' + C.underruns + ', stalls ' + C.stalls + ', late drops ' + C.lateDrops + ', first sound max ' + Math.max(0, ...C.firstSoundMs) + ' ms'); return }
      C.seeks++
      play(Math.random() * Math.max(0, S.info.seconds - 30))
    }, 5000)
  })
  for (const r of document.querySelectorAll('input[name=mode]')) {
    r.addEventListener('change', () => {
      if (!r.checked) return
      const was = S.playing ? position() : null
      if (S.playing) stop()
      S.mode = r.value
      log('mode ' + S.mode)
      if (was !== null) play(was)
    })
  }
  document.addEventListener('keydown', (e) => {
    if (e.key === ' ' && e.target === document.body) { e.preventDefault(); S.playing ? stop('pause') : play(S.t0) }
  })
  document.addEventListener('visibilitychange', () => log('page ' + (document.hidden ? 'hidden' : 'visible') + ' at ' + mmss(position())))

  panel.onMessage((m) => {
    if (!m || typeof m !== 'object') return
    if (m.type === 'spike.info') {
      S.info = m
      if (!m.ok) { log('no audio: ' + (m.message || '') + ' (' + m.folder + ')', true, true); return }
      $('scrub').max = String(Math.floor(m.seconds))
      log('folder ' + m.folder + ': ' + m.tracks.join(' + ') + ', ' + m.rate + ' Hz, ' + mmss(m.seconds) + ', ' + m.parts + ' parts, gain ' + m.gain.toFixed(2), false)
      stats()
    } else if (m.type === 'spike.part') onPart(m)
  })
  panel.post({ type: 'spike.hello' })
  document.documentElement.dataset.play = 'paused'
  stats()
})()
