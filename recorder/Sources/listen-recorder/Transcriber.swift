import FluidAudio
import Foundation

/// `listen-recorder transcribe --home <dir> <meeting dir>`: `me.wav` → "Me" words (the call heard through the speakers taken out by EchoGate), `them.wav` → words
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

        // Without headphones the mic hears the call too (a real meeting on laptop speakers: about 50 ms
        // late, and 104 "Me" lines of which most were the others' words). EchoGate subtracts the call,
        // known from them.wav, and a mic word stays only when most of its speech survived that. The
        // word's span is widened by 0.3 s for the judgement: a short word alone has few frames, and in
        // that meeting its own frames lost 35 of 633 of the person's words at 0.5, the widened span 17
        // at 0.4 (several of those were someone talking over them), with none of 145 echoed words kept.
        // It replaced a text match (a mic word the system stream also said within 1.5 s), which missed
        // most echo: the recogniser hears the echoed copy differently.
        progress("separating your voice from the speakers")
        let gate = EchoGate(me: meSamples, them: themSamples)
        let scores = meWords.map { gate.mine(start: $0.start - 0.3, end: $0.end + 0.3) }
        if let dump = ProcessInfo.processInfo.environment["LISTEN_ECHO_DUMP"] {
            // Calibration only: each mic word with its score (-1: no speech frame to judge).
            let rows = meWords.indices.map { i -> [String: Any] in
                ["text": meWords[i].text, "start": meWords[i].start, "end": meWords[i].end, "mine": scores[i] ?? -1]
            }
            try JSONSerialization.data(withJSONObject: rows).write(to: URL(fileURLWithPath: dump))
        }
        // Clear cases go by the score alone. In between (0.4 to 0.8) were mostly loud moments where the
        // filter's ~10 dB was not enough ("soul.", "change. No,", "work." echoing the speaker that
        // second). Such a word goes when the call said the same word within 1.5 s; otherwise it stays
        // only next to the person's clear speech (within 2 s of a word scoring 0.7) or at 0.6 and up.
        // The leftovers that rule took out were the call heard differently ("En hier?" for "And uh you
        // win here?", "Andre,", "crit"); the person's own short replies scored higher ("Okay." 0.8) or
        // came right before their own turn ("Yeah," 0.46). Dropping an echoed word loses nothing: it is
        // in the transcript under the person who said it.
        let clear = meWords.indices.filter { (scores[$0] ?? 0) >= 0.7 }.map { meWords[$0].start }
        let mine = meWords.indices.filter { i in
            guard let score = scores[i] else { return true }
            if score < 0.4 { return false }
            if score < 0.8 && isEcho(meWords[i], themWords) { return false }
            if score >= 0.6 { return true }
            let t = meWords[i].start
            return clear.contains { $0 != t && abs($0 - t) <= 2 }
        }.map { meWords[$0] }
        let echoDropped = meWords.count - mine.count
        let meUtterances = group(mine)
        let themUtterances = group(themWords)

        let all = (meUtterances + themUtterances).sorted { $0.start < $1.start }
        let others = Set(themWords.map(\.speaker)).sorted { $0.localizedStandardCompare($1) == .orderedAscending }
        try write(all, dir: dir, speakers: ["Me"] + others)
        // Voiceprints for naming speakers. The transcript is already safe on disk: a failure here only
        // means no speakers.json (the plugin then names speakers only by hand).
        progress("measuring voices")
        // An older speakers.json would describe another run's lines (indexes into an older transcript.json).
        try? FileManager.default.removeItem(at: dir.appendingPathComponent("speakers.json"))
        do {
            try await writeVoiceprints(all, me: meSamples, them: themSamples, gate: gate, dir: dir, home: home)
        } catch {
            print("warning: no voiceprints (\(error))")
        }

        print(
            String(
                format: "%d lines (%d mine, %d others', %d mic words were the call), %d speakers besides you; "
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

    /// The call said this word within 1.5 s (the echo arrives ~50 ms late; the recogniser's timings
    /// of the two copies differ by more).
    private static func isEcho(_ word: Word, _ others: [Word]) -> Bool {
        let w = normalize(word.text)
        guard !w.isEmpty else { return false }
        return others.contains { abs($0.start - word.start) < 1.5 && normalize($0.text) == w }
    }

    private static func normalize(_ word: String) -> String {
        word.lowercased().filter { $0.isLetter || $0.isNumber }
    }

    /// `speakers.json`: a voiceprint (WeSpeaker v2, 256 numbers, L2-normalised) for each line of 1.5 s or more, from
    /// its middle 10 s at most (the model's window). `index` is the line's position in transcript.json, which is
    /// written from the same array. The plugin matches them against the project's known voices and relabels the
    /// transcript (docs/design-voices.md); the recorder only measures. On the 2026-12-04 meeting: 122 lines in about
    /// 10 s; shorter lines gave too little voice to tell people apart.
    ///
    /// `lines` are the others' lines, measured on them.wav. `me` are the "Me" lines, measured on me.wav (the mic as
    /// recorded, echo included), each with `mine`, EchoGate's share of the line's speech that survived taking the call
    /// out (null: no speech frame to judge): the plugin learns the person's own voice from the clearly-theirs lines
    /// and hides a "Me" line whose voice is someone on the call (the echo EchoGate's word rule kept). A separate key,
    /// because an older plugin refuses a whole file whose `lines` name a "Me" line.
    private static func writeVoiceprints(
        _ lines: [Utterance], me: [Float], them: [Float], gate: EchoGate, dir: URL, home: Home
    ) async throws {
        let rate = 16_000.0
        let models = try await DiarizerModels.download(to: home.diarizer)
        let diarizer = DiarizerManager()
        diarizer.initialize(models: models)
        func measure(_ line: Utterance, _ samples: [Float]) throws -> [String: Any]? {
            guard line.end - line.start >= 1.5 else { return nil }
            let mid = (line.start + line.end) / 2, half = min(5, (line.end - line.start) / 2)
            let a = max(0, Int((mid - half) * rate)), b = min(samples.count, Int((mid + half) * rate))
            guard b - a >= Int(rate) else { return nil }
            let voice = try diarizer.extractSpeakerEmbedding(from: Array(samples[a..<b]))
            return [
                "seconds": (Double(b - a) / rate * 100).rounded() / 100,
                "voiceprint": voice.map { (Double($0) * 1e5).rounded() / 1e5 },
            ]
        }
        var rows: [[String: Any]] = [], mine: [[String: Any]] = []
        for (index, line) in lines.enumerated() {
            let isMe = line.speaker == "Me"
            guard var row = try measure(line, isMe ? me : them) else { continue }
            row["index"] = index
            if isMe {
                row["mine"] = gate.mine(start: line.start, end: line.end).map { ($0 * 1000).rounded() / 1000 } ?? NSNull()
                mine.append(row)
            } else {
                rows.append(row)
            }
        }
        let body: [String: Any] = ["model": "wespeaker_v2", "lines": rows, "me": mine]
        try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])
            .write(to: dir.appendingPathComponent("speakers.json"), options: .atomic)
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
