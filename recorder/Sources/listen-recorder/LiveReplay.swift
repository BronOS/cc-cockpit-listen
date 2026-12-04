import FluidAudio
import Foundation

/// `listen-recorder live-replay --home <dir> <meeting dir> [--fast]`: plays a recorded meeting's two WAVs into the live transcriber
/// as the recorder would (100 ms chunks, both streams interleaved, at real speed unless --fast), so
/// live.md can be compared with transcript.md and the delays measured without a live call.
enum LiveReplay {
    static func run(dir: URL, home: Home, fast: Bool) async throws {
        let converter = AudioConverter()
        func load(_ name: String) throws -> [Float] {
            let url = dir.appendingPathComponent(name)
            return FileManager.default.fileExists(atPath: url.path) ? try converter.resampleAudioFile(url) : []
        }
        let me = try load("me.wav")
        let others = try load("them.wav")
        let start = Date()
        let live = LiveTranscriber(dir: dir, home: home, clockStart: start)
        let step = 1_600
        var position = 0
        while position < max(me.count, others.count) {
            for (source, samples) in [(LiveTranscriber.Source.me, me), (.others, others)] where position < samples.count {
                let end = min(position + step, samples.count)
                live.feed(source, position: Int64(position), samples: Array(samples[position..<end]))
            }
            position += step
            if !fast {
                // Pace against the wall clock, not by sleeping a fixed step, so the timing does not drift.
                let due = start.addingTimeInterval(Double(position) / LiveTranscriber.rate)
                let wait = due.timeIntervalSinceNow
                if wait > 0 { try await Task.sleep(nanoseconds: UInt64(wait * 1e9)) }
            }
        }
        live.finish(timeout: fast ? 300 : 10)
        print(dir.appendingPathComponent("live.md").path)
    }
}
