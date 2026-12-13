// Spike only: a ring of Float32 chunks played in order; counts underruns (the ring empty while armed).
class RingPlayer extends AudioWorkletProcessor {
  constructor() {
    super()
    this.queue = []
    this.head = 0
    this.armed = false
    this.played = 0
    this.buffered = 0
    this.underruns = 0
    this.inGap = false
    this.ended = false
    this.last = false
    this.tick = 0
    this.port.onmessage = (e) => {
      const m = e.data
      if (m.type === 'reset') {
        this.queue = []; this.head = 0; this.armed = false; this.played = 0; this.buffered = 0; this.inGap = false; this.ended = false; this.last = false
      } else if (m.type === 'push') {
        this.queue.push(m.samples); this.buffered += m.samples.length; this.armed = true; if (m.last) this.last = true
      } else if (m.type === 'stop') {
        this.armed = false
      }
    }
  }
  process(inputs, outputs) {
    const out = outputs[0][0]
    let i = 0
    if (this.armed) {
      while (i < out.length && this.queue.length) {
        const q = this.queue[0]
        const n = Math.min(out.length - i, q.length - this.head)
        out.set(q.subarray(this.head, this.head + n), i)
        i += n; this.head += n; this.played += n; this.buffered -= n
        if (this.head >= q.length) { this.queue.shift(); this.head = 0 }
      }
      if (i < out.length) {
        if (this.last) {
          if (!this.ended) { this.ended = true; this.port.postMessage({ type: 'ended', played: this.played }) }
        } else if (!this.inGap) {
          this.inGap = true; this.underruns++
          this.port.postMessage({ type: 'underrun', played: this.played, underruns: this.underruns })
        }
      } else this.inGap = false
    }
    for (; i < out.length; i++) out[i] = 0
    if (++this.tick % 32 === 0) this.port.postMessage({ type: 'report', played: this.played, buffered: this.buffered, underruns: this.underruns })
    return true
  }
}
registerProcessor('ring-player', RingPlayer)
