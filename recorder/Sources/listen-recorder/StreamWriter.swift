import AVFoundation
import CoreAudio

/// Writes one capture stream to a 16 kHz mono 16-bit WAV, placed on a clock shared with the other
/// stream: every buffer's host time says where its samples belong, and a gap (a device hiccup, a
/// stream that starts late) is filled with silence, so `me.wav` and `them.wav` line up sample for
/// sample without an offset to remember.
final class StreamWriter {
    static let rate: Double = 16_000

    let name: String
    private let file: AVAudioFile
    private let outFormat: AVAudioFormat
    private var converter: AVAudioConverter?
    private var converterInput: AVAudioFormat?
    private let startHostTime: UInt64
    private let queue: DispatchQueue
    private var written: Int64 = 0  // frames at 16 kHz
    private(set) var buffers = 0
    private(set) var gapFilled: Int64 = 0
    /// Every 16 kHz sample written (gap silence included), with its position: the live transcriber's
    /// feed. Called on this writer's queue; it must not block.
    var onSamples: ((Int64, [Float]) -> Void)?
    // Level over the current report window, so the log shows a silent stream (no permission) early.
    private var sumSquares: Double = 0
    private var levelFrames: Int64 = 0
    private var peak: Float = 0

    init(name: String, url: URL, startHostTime: UInt64) throws {
        self.name = name
        self.startHostTime = startHostTime
        queue = DispatchQueue(label: "mlisten.writer.\(name)")
        outFormat = AVAudioFormat(
            commonFormat: .pcmFormatFloat32, sampleRate: Self.rate, channels: 1, interleaved: false)!
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVSampleRateKey: Self.rate,
            AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 16,
            AVLinearPCMIsFloatKey: false,
            AVLinearPCMIsBigEndianKey: false,
        ]
        file = try AVAudioFile(
            forWriting: url, settings: settings, commonFormat: .pcmFormatFloat32, interleaved: false)
    }

    /// Called on the capture thread. The buffer may point at Core Audio's memory that is only valid
    /// during the callback (the tap's `bufferListNoCopy`), so it is copied before leaving.
    func append(_ buffer: AVAudioPCMBuffer, hostTime: UInt64) {
        guard let copy = Self.copy(buffer) else { return }
        queue.async { self.write(copy, hostTime: hostTime) }
    }

    private func write(_ buffer: AVAudioPCMBuffer, hostTime: UInt64) {
        buffers += 1
        // A format change mid-run (an output device switch) gets a fresh converter instead of garbage.
        if converter == nil || converterInput != buffer.format {
            converter = AVAudioConverter(from: buffer.format, to: outFormat)
            converter?.downmix = true
            converterInput = buffer.format
        }
        guard let converter else { return }

        if hostTime > startHostTime {
            let seconds = Double(AudioConvertHostTimeToNanos(hostTime - startHostTime)) / 1e9
            let expected = Int64(seconds * Self.rate)
            // Only fill real gaps (over 100 ms): resampler latency and jitter are smaller than that.
            if expected - written > Int64(Self.rate / 10) {
                writeSilence(frames: expected - written)
            }
        }

        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * Self.rate / buffer.format.sampleRate) + 64
        guard let out = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: capacity) else { return }
        var given = false
        var error: NSError?
        let status = converter.convert(to: out, error: &error) { _, inputStatus in
            if given {
                inputStatus.pointee = .noDataNow
                return nil
            }
            given = true
            inputStatus.pointee = .haveData
            return buffer
        }
        if status == .error {
            note("\(name): convert failed: \(error?.localizedDescription ?? "?")")
            return
        }
        guard out.frameLength > 0 else { return }
        measure(out)
        if let onSamples, let data = out.floatChannelData?[0] {
            onSamples(written, Array(UnsafeBufferPointer(start: data, count: Int(out.frameLength))))
        }
        do {
            try file.write(from: out)
            written += Int64(out.frameLength)
        } catch {
            note("\(name): write failed: \(error.localizedDescription)")
        }
    }

    private func writeSilence(frames: Int64) {
        var left = frames
        while left > 0 {
            let n = AVAudioFrameCount(min(left, Int64(Self.rate)))
            guard let zeros = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: n) else { return }
            zeros.frameLength = n  // AVAudioPCMBuffer memory starts zeroed
            onSamples?(written, [Float](repeating: 0, count: Int(n)))
            try? file.write(from: zeros)
            written += Int64(n)
            left -= Int64(n)
        }
        gapFilled += frames
    }

    private func measure(_ buffer: AVAudioPCMBuffer) {
        guard let data = buffer.floatChannelData?[0] else { return }
        for i in 0..<Int(buffer.frameLength) {
            let v = data[i]
            sumSquares += Double(v * v)
            peak = max(peak, abs(v))
        }
        levelFrames += Int64(buffer.frameLength)
    }

    /// RMS and peak in dBFS since the last call; -inf-ish values mean the stream is silent.
    /// The level since the last call: a log line and the RMS in dBFS (state.json's meter).
    func takeLevel(_ done: @escaping (String, Double) -> Void) {
        queue.async {
            let rms = self.levelFrames > 0 ? sqrt(self.sumSquares / Double(self.levelFrames)) : 0
            let db = 20 * log10(max(rms, 1e-9))
            let line = String(
                format: "%@: rms %.1f dBFS, peak %.1f dBFS, %.1f s written",
                self.name, db, 20 * log10(max(Double(self.peak), 1e-9)),
                Double(self.written) / Self.rate)
            self.sumSquares = 0
            self.levelFrames = 0
            self.peak = 0
            done(line, db)
        }
    }

    var seconds: Double { queue.sync { Double(written) / Self.rate } }

    /// Waits for queued buffers, then closes the file so the WAV header carries the final length.
    func finish() {
        queue.sync {
            if #available(macOS 15.0, *) { file.close() }
        }
    }

    private static func copy(_ src: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        guard let dst = AVAudioPCMBuffer(pcmFormat: src.format, frameCapacity: src.frameLength) else {
            return nil
        }
        dst.frameLength = src.frameLength
        let srcList = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: src.audioBufferList))
        let dstList = UnsafeMutableAudioBufferListPointer(dst.mutableAudioBufferList)
        for (s, d) in zip(srcList, dstList) {
            guard let sp = s.mData, let dp = d.mData else { continue }
            memcpy(dp, sp, Int(min(s.mDataByteSize, d.mDataByteSize)))
        }
        return dst
    }
}

func note(_ message: String) {
    let stamp = ISO8601DateFormatter().string(from: Date())
    FileHandle.standardError.write("\(stamp) \(message)\n".data(using: .utf8)!)
}
