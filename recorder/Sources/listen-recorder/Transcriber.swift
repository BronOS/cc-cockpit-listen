import FluidAudio
import Foundation

/// `listen-recorder transcribe --home <dir> <meeting dir>`: `me.wav` → "Me" words, `them.wav` → words
/// split by speaker (Nemotron 3 Diarization, offline preset), merged on the shared clock into
/// `transcript.md` and `transcript.json`. Everything runs on this Mac, with the models `prepare` put
/// in `<home>/models`. Prints `progress: <step>` lines for the plugin.
enum Transcriber {
    struct Word {
        let text: String
        let start: Double
        let end: Double
        var speaker: String
    }

    struct Utterance: Codable {
        let speaker: String
        let start: Double
        let end: Double
        let text: String
    }

    /// A stretch of one speaker's audio, transcribed on its own.
    struct Region {
        let speaker: String
        let start: Double
        let end: Double
    }

    static func progress(_ step: String) {
        print("progress: \(step)")
        fflush(stdout)
    }

    static func run(dir: URL, home: Home) async throws {
        let meURL = dir.appendingPathComponent("me.wav")
        let themURL = dir.appendingPathComponent("them.wav")
        let clock = Date()
        let converter = AudioConverter()
        let meSamples = FileManager.default.fileExists(atPath: meURL.path) ? try converter.resampleAudioFile(meURL) : []
        let themSamples = FileManager.default.fileExists(atPath: themURL.path) ? try converter.resampleAudioFile(themURL) : []

        // Who spoke when on the others' stream.
        progress("telling speakers apart")
        let speakerOf = try await diarize(themSamples, home: home)
        progress("finding speech")
        // Speech is found by voice activity on both streams; diarization only labels it. Transcribing
        // just the diarizer's segments lost a two-second "Great. Any blockers?" it had skipped.
        let vad = try await VadManager(modelDirectory: home.vad)
        // VAD's default 15 s cap sometimes cuts a long turn mid-word ("profile. file"). 30 s was worse:
        // the same mid-word cuts every 30 s, and an English line right after a Russian one in the same
        // region was dropped again (the whole-file failure above). Kept at 15 s.
        let split = VadSegmentationConfig.default
        let themRegions = themSamples.isEmpty ? [] : try await vad.segmentSpeech(themSamples, config: split).map {
            Region(speaker: "?", start: $0.startTime, end: $0.endTime)
        }
        let meRegions = meSamples.isEmpty ? [] : try await vad.segmentSpeech(meSamples, config: split).map {
            Region(speaker: "Me", start: $0.startTime, end: $0.endTime)
        }
        let splitSeconds = Date().timeIntervalSince(clock)

        // Each region is transcribed alone. Whole-file decoding dropped an English sentence that came
        // right after a Russian one and before a long silence (the synthetic test); short regions
        // also keep one speaker's language from steering the next speaker's words.
        progress("transcribing")
        let models = try await AsrModels.downloadAndLoad(to: home.asr, version: .ultra)
        let asr = AsrManager(config: .default)
        let meWords = try await words(asr, models, meSamples, meRegions)
        var themWords = try await words(asr, models, themSamples, themRegions)
        assign(&themWords, speakerOf)

        // Without headphones the mic hears the call too. My speech and that echo run together into one
        // voice-activity region, so the check is per word: a mic word the system stream says within
        // 1.5 s, next to another such word, is the echo. One matching word alone is kept: people reply
        // with the word they just heard ("Any blockers?" "No blockers").
        let heard = meWords.map { isEcho($0, themWords) }
        let mine = meWords.indices.filter { i in
            !(heard[i] && ((i > 0 && heard[i - 1]) || (i + 1 < heard.count && heard[i + 1])))
        }.map { meWords[$0] }
        let echoDropped = meWords.count - mine.count
        let meUtterances = group(mine)
        let themUtterances = group(themWords)

        let all = (meUtterances + themUtterances).sorted { $0.start < $1.start }
        let others = Set(themWords.map(\.speaker)).sorted { $0.localizedStandardCompare($1) == .orderedAscending }
        try write(all, dir: dir, speakers: ["Me"] + others)

        print(
            String(
                format: "%d lines (%d mine, %d others', %d echo words dropped), %d speakers besides you; "
                    + "split %.1fs, total %.1fs for %.0fs of audio",
                all.count, meUtterances.count, themUtterances.count, echoDropped, others.count,
                splitSeconds, Date().timeIntervalSince(clock), Double(max(meSamples.count, themSamples.count)) / 16_000))
        for (name, samples) in [("them.wav (system audio)", themSamples), ("me.wav (microphone)", meSamples)] {
            let rms = samples.isEmpty ? 0 : sqrt(samples.reduce(0) { $0 + Double($1 * $1) } / Double(samples.count))
            if 20 * log10(max(rms, 1e-9)) < -60 {
                print("warning: \(name) is silent; check System Settings › Privacy & Security for Listen Recorder")
            }
        }
        print(dir.appendingPathComponent("transcript.md").path)
    }

    private static func words(_ asr: AsrManager, _ models: AsrModels, _ samples: [Float], _ regions: [Region]) async throws -> [Word] {
        let rate = 16_000.0
        var out: [Word] = []
        for (i, region) in regions.enumerated() {
            // A little context either side, never into the neighbouring region (an overlap decoded the
            // same word twice: "мне нужно... Нужно"), and at least a second of audio for the model.
            let lo = i > 0 ? max(regions[i - 1].end, region.start - 0.15) : region.start - 0.15
            let hi = i + 1 < regions.count ? min(regions[i + 1].start, region.end + 0.15) : region.end + 0.15
            let start = max(0, Int(lo * rate))
            let end = min(samples.count, Int(hi * rate))
            guard end > start else { continue }
            var slice = Array(samples[start..<end])
            if slice.count < Int(rate) { slice += [Float](repeating: 0, count: Int(rate) - slice.count) }
            // The manager drops its model references after each call; loading them again is cheap.
            try await asr.loadModels(models)
            var state = TdtDecoderState.make(decoderLayers: await asr.decoderLayerCount)
            let result = try await asr.transcribe(slice, decoderState: &state)
            let offset = Double(start) / rate
            out += buildWordTimings(from: result.tokenTimings ?? []).map {
                Word(text: $0.word, start: $0.startTime + offset, end: $0.endTime + offset, speaker: region.speaker)
            }
        }
        return out
    }

    /// Who spoke when on the others' stream, as a word span → speaker label lookup. Nemotron 3
    /// Diarization by default: on the 4-voice test it told all four apart where pyannote merged two.
    /// It has 8 speaker slots; a bigger meeting reuses a slot (two people under one label), words
    /// are unaffected. (The spike's pyannote option is gone: its models would land outside <home>.)
    private static func diarize(_ samples: [Float], home: Home) async throws -> (Double, Double) -> String? {
        guard !samples.isEmpty else { return { _, _ in nil } }
        // The offline preset: whole-recording context, the most accurate of the presets.
        let config = Nemotron3Config.offline
        let models = try await Nemotron3Models.loadFromHuggingFace(config: config, cacheDirectory: home.nemotron)
        let diarizer = Nemotron3Diarizer(config: config, models: models)
        let timeline = SpeakerTimeline(probabilities: try diarizer.processComplete(samples).probabilities)
        return { start, end in timeline.speaker(start: start, end: end).map(SpeakerTimeline.label) }
    }

    /// Each word takes the diarizer's speaker for its span, else the previous word's speaker.
    private static func assign(_ words: inout [Word], _ speakerOf: (Double, Double) -> String?) {
        var previous = "Someone"
        for i in words.indices {
            let speaker = speakerOf(words[i].start, words[i].end) ?? previous
            words[i].speaker = speaker
            previous = speaker
        }
    }

    /// Consecutive words of one speaker become a line; a pause over 1.2 s or 30 s of talk starts a new one.
    private static func group(_ words: [Word]) -> [Utterance] {
        var out: [Utterance] = []
        var current: [Word] = []
        func flush() {
            guard let first = current.first, let last = current.last else { return }
            out.append(
                Utterance(
                    speaker: first.speaker, start: first.start, end: last.end,
                    text: current.map(\.text).joined(separator: " ")))
            current = []
        }
        for word in words {
            if let last = current.last,
                word.speaker != last.speaker || word.start - last.end > 1.2 || word.end - current[0].start > 30
            {
                flush()
            }
            current.append(word)
        }
        flush()
        return out
    }

    private static func isEcho(_ word: Word, _ others: [Word]) -> Bool {
        let w = normalize(Substring(word.text))
        guard !w.isEmpty else { return false }
        return others.contains { abs($0.start - word.start) < 1.5 && normalize(Substring($0.text)) == w }
    }

    private static func normalize(_ word: Substring) -> String {
        word.lowercased().filter { $0.isLetter || $0.isNumber }
    }

    private static func write(_ lines: [Utterance], dir: URL, speakers: [String]) throws {
        var session: [String: Any] = [:]
        if let data = try? Data(contentsOf: dir.appendingPathComponent("session.json")),
            let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        {
            session = json
        }
        let started = (session["startedAt"] as? String) ?? "unknown"
        let minutes = ((session["seconds"] as? Double) ?? (lines.last?.end ?? 0)) / 60

        var md = "# Meeting transcript\n\n"
        md += "Started: \(started) · \(String(format: "%.0f", minutes.rounded(.up))) min\n"
        md += "Speakers: \(speakers.joined(separator: ", ")) (names other than Me are not known)\n\n"
        for line in lines {
            md += "[\(stamp(line.start))] **\(line.speaker):** \(line.text)\n\n"
        }
        try md.write(to: dir.appendingPathComponent("transcript.md"), atomically: true, encoding: .utf8)

        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        try encoder.encode(lines).write(to: dir.appendingPathComponent("transcript.json"))
    }

    private static func stamp(_ seconds: Double) -> String {
        let s = Int(seconds)
        return s >= 3600
            ? String(format: "%d:%02d:%02d", s / 3600, s / 60 % 60, s % 60)
            : String(format: "%02d:%02d", s / 60, s % 60)
    }
}
