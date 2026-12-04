import FluidAudio
import Foundation

/// The live draft: `live.md` (for people) and `live.jsonl` (one `{start, end, speaker, text}` object
/// per line, for the plugin's panel) grow while the meeting runs. Each stream's speech is cut into regions
/// by streaming VAD and every region is decoded on its own as soon as it closes, with the same
/// Parakeet model and slicing as the final pass (whole-file decoding dropped lines; per-region did
/// not). Lines say "Me" or "Others" only: speaker labels come from the final pass at `stop`, which
/// rewrites everything into transcript.md.
///
/// Recording comes first: `feed` only yields into a bounded stream and never waits, and any failure
/// here turns live off without touching the WAVs.
final class LiveTranscriber: @unchecked Sendable {
    enum Source: String {
        case me = "Me"
        case others = "Others"
    }

    struct Chunk {
        let source: Source
        let position: Int64  // first sample's index at 16 kHz on the shared clock
        let samples: [Float]
    }

    struct Line {
        let source: Source
        let start: Double
        let end: Double
        let words: [WordTiming]
        var text: String { words.map(\.word).joined(separator: " ") }
    }

    static let rate = 16_000.0
    private static let chunk = VadManager.chunkSize  // the streaming VAD takes exactly 4096 samples
    private static let pad = Int(0.15 * rate)
    private static let softCut = Int(6 * rate)  // past 6 s, cut at the first dip in speech probability
    private static let hardCut = Int(10 * rate)  // no pause by then: cut at the quietest of the last 3 s

    private let output: URL
    private let jsonOutput: URL
    private let home: Home
    private let clockStart: Date
    /// What the recorder puts in state.json: read from the main queue while the worker writes it.
    private let statusLock = NSLock()
    private var _ready = false
    private var _labels = false
    private var _lines = 0
    var status: (ready: Bool, labels: Bool, lines: Int) {
        statusLock.lock()
        defer { statusLock.unlock() }
        return (_ready, _labels, _lines)
    }
    private func setStatus(ready: Bool? = nil, labels: Bool? = nil, addLines: Int = 0) {
        statusLock.lock()
        if let ready { _ready = ready }
        if let labels { _labels = labels }
        _lines += addLines
        statusLock.unlock()
    }
    private let continuation: AsyncStream<Chunk>.Continuation
    private let stream: AsyncStream<Chunk>
    private var worker: Task<Void, Never>?
    private let done = DispatchSemaphore(value: 0)

    // Worker-only state (one task touches it).
    private var streams: [Source: StreamState] = [.me: StreamState(), .others: StreamState()]
    private var held: [Line] = []
    private var othersWords: [WordTiming] = []
    private var delays: [Double] = []
    private var vad: VadManager?
    private var asr: AsrManager?
    private var models: AsrModels?
    // Live speaker labels on the others' stream: Nemotron 3's `fast` streaming preset (results ~1 s
    // behind the audio). Nil if it failed to load: lines then say "Others".
    private var diarizer: Nemotron3Diarizer?
    private var timeline = SpeakerTimeline()
    private var lastSlot: Int?

    private struct StreamState {
        var pending: [Float] = []  // samples not yet given to the VAD (under 4096)
        var vadState = VadStreamState.initial()
        var processed: Int64 = 0  // samples the VAD has seen
        var buffer: [Float] = []  // recent samples, from bufferStart, for slicing regions
        var bufferStart: Int64 = 0
        var regionStart: Int64?  // open region, if speaking
        var probabilities: [(end: Int64, p: Float)] = []  // per VAD step of the open region
        var lastWordEnd: Double = 0  // words before this were already decoded (overlapping slices)
        var lastWords: [String] = []  // the previous region's last two words, normalized
        var lastChunkAt = Date()

        /// The earliest time a future line from this stream can start.
        var frontier: Double { Double(regionStart ?? processed) / LiveTranscriber.rate }
    }

    /// `dir` is the meeting folder: live.md and live.jsonl go there.
    init(dir: URL, home: Home, clockStart: Date) {
        self.output = dir.appendingPathComponent("live.md")
        self.jsonOutput = dir.appendingPathComponent("live.jsonl")
        self.home = home
        self.clockStart = clockStart
        // About two and a half minutes of capture buffers; past that new chunks are dropped (their
        // positions keep the times right) rather than memory growing while live falls behind.
        (stream, continuation) = AsyncStream.makeStream(of: Chunk.self, bufferingPolicy: .bufferingOldest(30_000))
        let header = "# Live transcript (draft)\n\nLines appear a few seconds after they are said. After Stop the final transcript.md is written with better speaker labels.\n\n"
        try? header.write(to: output, atomically: true, encoding: .utf8)
        try? Data().write(to: jsonOutput, options: .atomic)
        worker = Task.detached(priority: .userInitiated) { [self] in
            await run()
            done.signal()
        }
    }

    /// Called from a capture writer's queue; never blocks.
    func feed(_ source: Source, position: Int64, samples: [Float]) {
        continuation.yield(Chunk(source: source, position: position, samples: samples))
    }

    /// Ends the input and waits up to `timeout` for the last regions to be written.
    func finish(timeout: TimeInterval) {
        continuation.finish()
        if done.wait(timeout: .now() + timeout) == .timedOut {
            note("live: still decoding at stop; the final transcript covers it")
        }
    }

    private func run() async {
        do {
            let started = Date()
            vad = try await VadManager(modelDirectory: home.vad)
            models = try await AsrModels.downloadAndLoad(to: home.asr, version: .ultra)
            asr = AsrManager(config: .default)
            do {
                let config = Nemotron3Config.fast
                diarizer = Nemotron3Diarizer(
                    config: config, models: try await Nemotron3Models.loadFromHuggingFace(config: config, cacheDirectory: home.nemotron))
                setStatus(labels: true)
            } catch {
                note("live: no speaker labels (\(error))")
            }
            setStatus(ready: true)
            note(String(format: "live: models ready in %.1fs", Date().timeIntervalSince(started)))
        } catch {
            note("live off: \(error)")
            for await _ in stream {}  // drain so capture never notices
            return
        }
        for await chunk in stream {
            do {
                try await consume(chunk)
            } catch {
                note("live: \(error)")
            }
        }
        // Input ended: give the VAD what is left, close open regions, write everything held.
        for source in [Source.me, .others] {
            do {
                try await close(source)
            } catch {
                note("live: \(error)")
            }
        }
        emit(final: true)
        if !delays.isEmpty {
            let sorted = delays.sorted()
            note(String(format: "live: %d lines, delay median %.1fs, max %.1fs", sorted.count, sorted[sorted.count / 2], sorted.last!))
        }
    }

    private func consume(_ chunk: Chunk) async throws {
        var s = streams[chunk.source]!
        s.lastChunkAt = Date()
        let expected = s.processed + Int64(s.pending.count)
        var samples = chunk.samples
        if chunk.position > expected {
            // Chunks were dropped (live fell behind): silence keeps positions on the shared clock.
            samples = [Float](repeating: 0, count: Int(chunk.position - expected)) + samples
        } else if chunk.position < expected {
            let skip = Int(expected - chunk.position)
            guard skip < samples.count else { return }
            samples.removeFirst(skip)
        }
        s.pending += samples
        s.buffer += samples
        streams[chunk.source] = s
        if chunk.source == .others, let diarizer {
            do {
                diarizer.appendAudio(samples)
                for result in try diarizer.processBufferedAudio() { timeline.append(result.probabilities) }
            } catch {
                note("live: speaker labels off (\(error))")
                self.diarizer = nil
                setStatus(labels: false)
            }
        }
        while streams[chunk.source]!.pending.count >= Self.chunk {
            try await step(chunk.source)
        }
        emit(final: false)
    }

    /// One 4096-sample VAD step: opens, cuts and closes regions.
    private func step(_ source: Source, padded: [Float]? = nil) async throws {
        var s = streams[source]!
        let piece = padded ?? Array(s.pending.prefix(Self.chunk))
        if padded == nil { s.pending.removeFirst(Self.chunk) } else { s.pending.removeAll() }
        let result = try await vad!.processStreamingChunk(piece, state: s.vadState)
        s.vadState = result.state
        s.processed += Int64(Self.chunk)
        var closed: (Int64, Int64, cutStart: Bool, cutEnd: Bool)?
        if let event = result.event {
            if event.isStart, s.regionStart == nil {
                s.regionStart = Int64(event.sampleIndex)
                s.probabilities = []
            } else if event.isEnd, let start = s.regionStart {
                closed = (start, max(start, Int64(event.sampleIndex)), false, false)
                s.regionStart = nil
            }
        }
        // The streaming VAD has no length cap of its own: cut long turns here, at a pause if one comes
        // after 6 s, else at 10 s at the quietest step of the last 3 s. (Cutting at the mark itself split
        // words, "which / which"; searching back to 6 s from a 15 s cap cut near 6 s and showed a
        // monologue 9 s late.)
        if closed == nil, let start = s.regionStart {
            s.probabilities.append((s.processed, result.probability))
            let length = s.processed - start
            var cut: Int64?
            if length > Int64(Self.softCut) && result.probability < 0.5 {
                cut = s.processed - Int64(Self.chunk / 2)
            } else if length >= Int64(Self.hardCut) {
                let late = s.probabilities.filter { s.processed - $0.end < Int64(3 * Self.rate) }
                if let quiet = late.min(by: { $0.p < $1.p }) { cut = quiet.end - Int64(Self.chunk / 2) }
                else { cut = s.processed - Int64(Self.chunk / 2) }
            }
            if let cut {
                closed = (start, cut, false, true)
                s.regionStart = cut
                s.probabilities.removeAll { $0.end <= cut }
            }
        }
        streams[source] = s
        if let closed {
            try await decode(source, from: closed.0, to: closed.1)
        }
        trim(source)
    }

    private func close(_ source: Source) async throws {
        if source == .others, let diarizer {
            for result in (try? diarizer.finishStream()) ?? [] { timeline.append(result.probabilities) }
        }
        let s = streams[source]!
        if !s.pending.isEmpty {
            try await step(source, padded: s.pending + [Float](repeating: 0, count: Self.chunk - s.pending.count))
        }
        if let start = streams[source]!.regionStart {
            streams[source]!.regionStart = nil
            try await decode(source, from: start, to: streams[source]!.processed)
        }
    }

    /// Keeps only what a region still needs: from its start (less padding), or the last second.
    private func trim(_ source: Source) {
        var s = streams[source]!
        let keepFrom = (s.regionStart ?? (s.processed - Int64(Self.rate))) - Int64(Self.pad)
        let drop = Int(keepFrom - s.bufferStart)
        if drop > 0 {
            s.buffer.removeFirst(min(drop, s.buffer.count))
            s.bufferStart += Int64(drop)
        }
        streams[source] = s
    }

    private func decode(_ source: Source, from start: Int64, to end: Int64) async throws {
        guard end > start, let asr, let models else { return }
        let s = streams[source]!
        let lo = max(s.bufferStart, start - Int64(Self.pad))
        let hi = min(s.bufferStart + Int64(s.buffer.count), end + Int64(Self.pad))
        guard hi > lo else { return }
        var slice = Array(s.buffer[Int(lo - s.bufferStart)..<Int(hi - s.bufferStart)])
        if slice.count < Int(Self.rate) { slice += [Float](repeating: 0, count: Int(Self.rate) - slice.count) }
        // One worker decodes both streams, so loadModels and transcribe never interleave on the manager.
        try await asr.loadModels(models)
        var state = TdtDecoderState.make(decoderLayers: await asr.decoderLayerCount)
        let result = try await asr.transcribe(slice, decoderState: &state)
        let offset = Double(lo) / Self.rate
        // Slices overlap by the padding, so a word on a cut can be decoded twice: the earlier region keeps
        // it. Timings alone missed some ("everyone. / everyone": the first copy's timing was squeezed),
        // so a leading word equal to one of the previous region's last two, right after it, goes too.
        var words = buildWordTimings(from: result.tokenTimings ?? []).map {
            WordTiming(word: $0.word, startTime: $0.startTime + offset, endTime: $0.endTime + offset)
        }.filter { $0.startTime >= s.lastWordEnd - 0.05 }
        while let first = words.first, first.startTime < s.lastWordEnd + 0.8, s.lastWords.contains(Self.norm(first.word)) {
            words.removeFirst()
        }
        guard let last = words.last else { return }
        streams[source]!.lastWordEnd = last.endTime
        streams[source]!.lastWords = words.suffix(2).map { Self.norm($0.word) }
        if source == .others { othersWords += words }
        held.append(Line(source: source, start: words.first!.startTime, end: words.last!.endTime, words: words))
        if ProcessInfo.processInfo.environment["MLISTEN_DEBUG"] != nil {
            note(String(format: "debug %@ region %.1f-%.1f decoded at %.1f (audio fed to %.1f)", source.rawValue,
                Double(start) / Self.rate, Double(end) / Self.rate, Date().timeIntervalSince(clockStart),
                Double(streams[source]!.processed) / Self.rate))
        }
    }

    /// Writes held lines in time order once nothing earlier can still come from the other stream.
    /// A "Me" line also waits until the system audio around it is decoded, for the echo check.
    private func emit(final: Bool) {
        let now = Date()
        func frontier(_ source: Source) -> Double {
            let s = streams[source]!
            // A stream that stopped delivering (a dead tap) must not hold the other one forever.
            if now.timeIntervalSince(s.lastChunkAt) > 20 { return .infinity }
            return s.frontier
        }
        // Only the leading run of ready lines goes out, so live.md stays in time order: an "Others" line
        // waits behind an earlier "Me" line that still waits for its echo check.
        held.sort { $0.start < $1.start }
        var count = 0
        for line in held {
            let other: Source = line.source == .me ? .others : .me
            // Echo reaches both streams at once, so a "Me" line only needs the system audio decoded up to
            // its end: an echo word would sit in a region that starts before then. (With 1.5 s, and even
            // 0.3 s against the next region's padded start, a short reply waited for the next speaker's
            // whole turn.)
            let need = line.source == .me ? line.end : line.start
            guard final || frontier(other) >= need else { break }
            // An "Others" line also waits for the diarizer to reach its end (~1 s behind the audio).
            if !final, line.source == .others, diarizer != nil, timeline.seconds < line.end { break }
            count += 1
        }
        guard count > 0 else { return }
        let ready = Array(held.prefix(count))
        held.removeFirst(count)
        var text = ""
        var json = Data()
        var written = 0
        for var line in ready {
            if line.source == .me {
                let kept = withoutEcho(line.words)
                guard let first = kept.first, let last = kept.last else { continue }
                line = Line(source: .me, start: first.startTime, end: last.endTime, words: kept)
            }
            for (label, words) in labelled(line) {
                let said = words.map(\.word).joined(separator: " ")
                text += "[\(stamp(words[0].startTime))] **\(label):** \(said)\n\n"
                let object: [String: Any] = [
                    "start": (words[0].startTime * 100).rounded() / 100, "end": (words.last!.endTime * 100).rounded() / 100,
                    "speaker": label, "text": said,
                ]
                if let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) {
                    json.append(data)
                    json.append(0x0A)
                    written += 1
                }
            }
            delays.append(now.timeIntervalSince(clockStart) - line.end)
            if ProcessInfo.processInfo.environment["MLISTEN_DEBUG"] != nil {
                note(String(format: "debug wrote %@ %.1f-%.1f, delay %.1f", line.source.rawValue, line.start, line.end, delays.last!))
            }
        }
        // The JSON lines go out in one write each batch, so the plugin's tail sees whole lines (it
        // also keeps a partial last line for the next read).
        for (url, data) in [(output, text.data(using: .utf8)!), (jsonOutput, json)] where !data.isEmpty {
            if let handle = try? FileHandle(forWritingTo: url) {
                handle.seekToEndOfFile()
                handle.write(data)
                try? handle.close()
            }
        }
        setStatus(addLines: written)
        othersWords.removeAll { $0.endTime < (ready.map(\.start).min() ?? 0) - 30 }
    }

    /// Same rule as the final pass: a mic word the system audio says within 1.5 s, next to another
    /// such word, is the call heard through the speakers.
    /// A line split where the speaker changes; "Me" lines and unlabelled ones stay whole.
    private func labelled(_ line: Line) -> [(String, [WordTiming])] {
        guard line.source == .others, diarizer != nil || timeline.frameCount > 0 else {
            return [(line.source.rawValue, line.words)]
        }
        var runs: [(String, [WordTiming])] = []
        for word in line.words {
            let slot = timeline.speaker(start: word.startTime, end: word.endTime) ?? lastSlot
            lastSlot = slot
            let label = slot.map(SpeakerTimeline.label) ?? Source.others.rawValue
            if let last = runs.last, last.0 == label {
                runs[runs.count - 1].1.append(word)
            } else {
                runs.append((label, [word]))
            }
        }
        return runs
    }

    static func norm(_ w: String) -> String { w.lowercased().filter { $0.isLetter || $0.isNumber } }

    private func withoutEcho(_ words: [WordTiming]) -> [WordTiming] {
        let norm = Self.norm
        let heard = words.map { word -> Bool in
            let w = norm(word.word)
            return !w.isEmpty && othersWords.contains { abs($0.startTime - word.startTime) < 1.5 && norm($0.word) == w }
        }
        return words.indices.filter { i in
            !(heard[i] && ((i > 0 && heard[i - 1]) || (i + 1 < heard.count && heard[i + 1])))
        }.map { words[$0] }
    }

    private func stamp(_ seconds: Double) -> String {
        let s = Int(seconds)
        return s >= 3600
            ? String(format: "%d:%02d:%02d", s / 3600, s / 60 % 60, s % 60)
            : String(format: "%02d:%02d", s / 60, s % 60)
    }
}
