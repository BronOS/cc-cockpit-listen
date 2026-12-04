import Accelerate
import Foundation

/// Tells the person's own voice on the microphone from the call heard through the speakers.
///
/// Without headphones the mic hears the call about 50 ms after it plays (measured on a real meeting:
/// 46-58 ms, correlation up to 0.54). Transcribed as it is, every echoed fragment became a "Me" line
/// (a 25-minute meeting: 104 "Me" lines, most of them the others' words). The call's own audio is in
/// `them.wav`, so the echo is predictable: an adaptive filter learns the path from the speakers to
/// the mic and subtracts it. What the filter could not explain is the person.
///
/// The cancelled audio is never transcribed. About 10 dB of suppression leaves the echo audible to
/// voice activity and the recogniser, and transcribing it made 184 "Me" lines of garbage. The filter
/// is a detector only: per 8 ms frame it says how much of the mic's energy was left after the echo was
/// taken out, and a mic word survives when most of its frames kept most of their energy.
///
/// The filter: per frequency bin of a 512-point STFT (hop 128 at 16 kHz), a 12-tap NLMS over the last
/// 12 reference frames (96 ms, the delay plus the room). Adaptation slows twentyfold in a bin where the
/// residual is far louder than the prediction (both talking), so the person's voice does not train it.
/// Each frame looks back only, but the recording is gone through twice (see the passes below).
struct EchoGate {
    static let rate = 16_000.0
    static let size = 512
    static let hop = 128
    static let taps = 12
    static var frameSeconds: Double { Double(hop) / rate }

    /// Per frame: mic energy, and what was left after the predicted echo was subtracted.
    private(set) var mic: [Float] = []
    private(set) var residual: [Float] = []
    /// Below this the frame is room noise, not speech (3x the 20th percentile of mic energy).
    private(set) var floor: Float = 0

    init(me: [Float], them: [Float]) {
        let n = min(me.count, them.count)
        guard n >= Self.size else { return }
        let bins = Self.size / 2  // DC to just below Nyquist; Nyquist is dropped
        let frames = (n - Self.size) / Self.hop + 1
        let fft = Spectrum(size: Self.size)
        // Filter state, one row of `bins` per tap; the reference history is a ring of `taps` rows.
        var wr = [Float](repeating: 0, count: Self.taps * bins), wi = wr
        var xr = [Float](repeating: 0, count: Self.taps * bins), xi = xr
        var power = [Float](repeating: 1e-6, count: bins)
        var mr = [Float](repeating: 0, count: bins), mi = mr, rr = mr, ri = mr
        mic = [Float](repeating: 0, count: frames)
        residual = [Float](repeating: 0, count: frames)
        let mu: Float = 0.3
        // Two passes over the whole recording: the filter starts knowing nothing, and in the first pass
        // the call's opening half minute came out as "Me" while it learned the path. The second pass
        // starts from what the first learned and is the one recorded. The path barely moves in a
        // meeting (the laptop stays put), so what the end taught holds at the start.
        for pass in 0..<2 {
        for f in 0..<frames {
            let at = f * Self.hop
            let slot = f % Self.taps
            me.withUnsafeBufferPointer { fft.forward($0.baseAddress! + at, &mr, &mi) }
            them.withUnsafeBufferPointer { fft.forward($0.baseAddress! + at, &rr, &ri) }
            for b in 0..<bins {
                xr[slot * bins + b] = rr[b]
                xi[slot * bins + b] = ri[b]
            }
            var pm: Float = 0, pe: Float = 0
            for b in 0..<bins {
                // Prediction y = sum over taps of w_k * x_(f-k), tap k reading ring row (f-k) mod taps.
                var yr: Float = 0, yi: Float = 0, px: Float = 0
                for k in 0..<Self.taps {
                    let row = ((f - k) % Self.taps + Self.taps) % Self.taps
                    let w = k * bins + b, x = row * bins + b
                    yr += wr[w] * xr[x] - wi[w] * xi[x]
                    yi += wr[w] * xi[x] + wi[w] * xr[x]
                    px += xr[x] * xr[x] + xi[x] * xi[x]
                }
                let er = mr[b] - yr, ei = mi[b] - yi
                let e2 = er * er + ei * ei, y2 = yr * yr + yi * yi
                pm += mr[b] * mr[b] + mi[b] * mi[b]
                pe += e2
                power[b] = 0.9 * power[b] + 0.1 * px
                let both = e2 > 4 * (y2 + 1e-8)
                let g = (both ? 0.05 : 1) * mu / (power[b] * Float(Self.taps) + 1e-6)
                // w_k += g * e * conj(x_(f-k))
                for k in 0..<Self.taps {
                    let row = ((f - k) % Self.taps + Self.taps) % Self.taps
                    let w = k * bins + b, x = row * bins + b
                    wr[w] += g * (er * xr[x] + ei * xi[x])
                    wi[w] += g * (ei * xr[x] - er * xi[x])
                }
            }
            if pass == 1 {
                mic[f] = pm
                residual[f] = pe
            }
        }
        }
        let sorted = mic.sorted()
        floor = 3 * sorted[sorted.count / 5]
    }

    /// The share of a span's speech frames whose energy mostly survived echo removal: near 1 for the
    /// person, near 0 for the call heard through the speakers. nil when the span has no speech frame
    /// (nothing to judge; the caller keeps the word).
    func mine(start: Double, end: Double) -> Double? {
        guard !mic.isEmpty else { return nil }
        let a = max(0, Int(start / Self.frameSeconds)), b = min(mic.count, Int(end / Self.frameSeconds) + 1)
        guard b > a else { return nil }
        var speech = 0, kept = 0
        for f in a..<b where mic[f] > floor {
            speech += 1
            if residual[f] > 0.5 * mic[f] { kept += 1 }
        }
        return speech == 0 ? nil : Double(kept) / Double(speech)
    }
}

/// A Hann-windowed real FFT giving bins 0..<size/2, scaled like scipy's `stft` (the filter's small
/// constants were tuned on that scale).
private final class Spectrum {
    let size: Int
    private let setup: vDSP_DFT_Setup
    private let window: [Float]
    private let scale: Float
    private var even: [Float], odd: [Float]

    init(size: Int) {
        self.size = size
        setup = vDSP_DFT_zrop_CreateSetup(nil, vDSP_Length(size), .FORWARD)!
        // Periodic Hann, as scipy's default.
        window = (0..<size).map { 0.5 - 0.5 * cos(2 * Float.pi * Float($0) / Float(size)) }
        // vDSP's real DFT is twice the plain sum; scipy divides by the window's sum.
        scale = 1 / (2 * window.reduce(0, +))
        even = [Float](repeating: 0, count: size / 2)
        odd = even
    }

    deinit { vDSP_DFT_DestroySetup(setup) }

    func forward(_ samples: UnsafePointer<Float>, _ re: inout [Float], _ im: inout [Float]) {
        let half = size / 2
        for i in 0..<half {
            even[i] = samples[2 * i] * window[2 * i]
            odd[i] = samples[2 * i + 1] * window[2 * i + 1]
        }
        vDSP_DFT_Execute(setup, even, odd, &re, &im)
        // Packed output: im[0] holds the Nyquist bin's real part; DC has no imaginary part.
        im[0] = 0
        for i in 0..<half {
            re[i] *= scale
            im[i] *= scale
        }
    }
}
