import FluidAudio
import Foundation

/// The recorder's version: the plugin pins it (lib/pins.js) and checks it after Install.
let recorderVersion = "0.3.0"

/// Where every model lives: `<home>/models`, `<home>` being the plugin's own data folder. Never
/// FluidAudio's default (~/Library/Application Support/FluidAudio): Remove in the plugin must be
/// able to delete everything Install made.
struct Home {
    let url: URL
    var models: URL { url.appendingPathComponent("models") }
    /// AsrModels wants the model's own folder.
    var asr: URL { models.appendingPathComponent("parakeet-ultra") }
    /// VadManager appends "Models/" to what it is given.
    var vad: URL { models.appendingPathComponent("vad") }
    /// Nemotron3Models takes the cache base and adds the repo folder.
    var nemotron: URL { models }
    /// DiarizerModels.download drops the last component and adds its own "speaker-diarization" folder, so naming
    /// that folder here lands the models in <home>/models/speaker-diarization.
    var diarizer: URL { models.appendingPathComponent("speaker-diarization") }
    var lock: URL { url.appendingPathComponent("recording.lock") }
    var current: URL { url.appendingPathComponent("recording.json") }
}

@main
struct Main {
    static func main() {
        var args = Array(CommandLine.arguments.dropFirst())
        guard let command = args.first else { usage() }
        args.removeFirst()
        func option(_ name: String) -> String? {
            guard let i = args.firstIndex(of: name), i + 1 < args.count else { return nil }
            let value = args[i + 1]
            args.removeSubrange(i...(i + 1))
            return value
        }
        func path(_ p: String) -> URL { URL(fileURLWithPath: (p as NSString).expandingTildeInPath) }

        switch command {
        case "version":
            print(recorderVersion)
            exit(0)
        case "record":
            guard let home = option("--home"), let out = option("--out") else { usage() }
            let maxMinutes = option("--max-minutes").flatMap(Double.init) ?? 240
            // Synchronous on purpose: the recorder parks the main thread in dispatchMain() and stops
            // from a signal source or the stop-file poll on the main queue.
            Recorder(home: Home(url: path(home)), dir: path(out), maxSeconds: maxMinutes * 60).run()
        case "transcribe":
            guard let home = option("--home"), let dir = args.first else { usage() }
            runAsync { try await Transcriber.run(dir: path(dir), home: Home(url: path(home))) }
        case "prepare":
            guard let home = option("--home") else { usage() }
            runAsync { try await Prepare.run(Home(url: path(home))) }
        case "live-replay":
            // Feeds a recorded folder's me.wav / them.wav through the live path at real speed (or
            // --fast) and writes live.md / live.jsonl: tests the live draft without speakers.
            guard let home = option("--home"), let dir = args.first else { usage() }
            let fast = args.contains("--fast")
            runAsync { try await LiveReplay.run(dir: path(dir), home: Home(url: path(home)), fast: fast) }
        default:
            usage()
        }
    }

    /// Runs async work and exits with its result. The main thread is handed to dispatchMain(), never
    /// parked on a semaphore: a closure formed in this @main type's main() is main-actor isolated, so
    /// it needs the main thread free (with a semaphore wait, prepare hung at 0% CPU).
    static func runAsync(_ work: @escaping () async throws -> Void) -> Never {
        Task {
            do {
                try await work()
                exit(0)
            } catch {
                FileHandle.standardError.write("error: \(error)\n".data(using: .utf8)!)
                exit(1)
            }
        }
        dispatchMain()
    }

    static func usage() -> Never {
        FileHandle.standardError.write(
            """
            usage: listen-recorder record --home <dir> --out <dir> [--max-minutes N]
                   listen-recorder transcribe --home <dir> <meeting dir>
                   listen-recorder prepare --home <dir>
                   listen-recorder live-replay --home <dir> <meeting dir> [--fast]
                   listen-recorder version

            """.data(using: .utf8)!)
        exit(2)
    }
}

enum Prepare {
    /// `prepare`: downloads and compiles every model the recorder uses, so the first meeting does not
    /// wait on a gigabyte of downloads and the Neural Engine compile (Nemotron's first load took 22 s).
    /// Idempotent: FluidAudio skips what is already there and complete.
    static func run(_ home: Home) async throws {
        try FileManager.default.createDirectory(at: home.models, withIntermediateDirectories: true)
        func step(_ name: String, _ work: () async throws -> Void) async throws {
            print("progress: \(name)")
            fflush(stdout)
            let started = Date()
            try await work()
            print(String(format: "progress: %@ ready (%.0fs)", name, Date().timeIntervalSince(started)))
            fflush(stdout)
        }
        try await step("voice activity model") { _ = try await VadManager(modelDirectory: home.vad) }
        try await step("speech recognition model (Parakeet Ultra)") {
            _ = try await AsrModels.downloadAndLoad(to: home.asr, version: .ultra)
        }
        try await step("speaker model for the final transcript (Nemotron 3 offline)") {
            _ = try await Nemotron3Models.loadFromHuggingFace(config: .offline, cacheDirectory: home.nemotron)
        }
        // The voiceprint model (WeSpeaker v2, with pyannote's segmentation model it is built around; 13 MB):
        // speakers.json for naming speakers (docs/design-voices.md).
        try await step("voice model for naming speakers (WeSpeaker)") {
            _ = try await DiarizerModels.download(to: home.diarizer)
        }
        print("ready")
    }
}
