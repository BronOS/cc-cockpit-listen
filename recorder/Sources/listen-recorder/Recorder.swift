import AVFoundation
import AudioToolbox
import CoreAudio
import Foundation

/// `listen-recorder record --home <home> --out <dir>`: system audio (everything the Mac plays, through a
/// Core Audio process tap) to `them.wav` and the default microphone to `me.wav`, until the plugin
/// creates `<dir>/stop` (or SIGINT / SIGTERM, or the maximum duration).
///
/// It runs inside "Listen Recorder.app", started with `open`, so macOS asks for "System Audio
/// Recording" and microphone access for this app and not for the cockpit. A tap without permission
/// delivers silence rather than an error, so state.json carries both levels for the panel to warn.
///
/// The files the plugin reads (docs/design.md, "The recorder"):
/// - `<home>/recording.lock`: flock'd for the process's life; one recording per Mac.
/// - `<home>/recording.json`: `{pid, out, startedAt}` while recording, how every window finds it.
/// - `<dir>/state.json`: replaced every 2 s with a heartbeat, so a crashed recorder reads as gone.
final class Recorder {
    let home: Home
    let dir: URL
    let maxSeconds: Double
    private var tapID = AudioObjectID(kAudioObjectUnknown)
    private var aggregateID = AudioObjectID(kAudioObjectUnknown)
    private var ioProcID: AudioDeviceIOProcID?
    private let engine = AVAudioEngine()
    private var them: StreamWriter!
    private var me: StreamWriter!
    private let startedAt = Date()
    private var signalSources: [DispatchSourceSignal] = []
    private var levelTimer: DispatchSourceTimer?
    private var stopPoll: DispatchSourceTimer?
    private var tapFormatText = ""
    private var micFormatText = ""
    private var live: LiveTranscriber?
    private var stopping = false

    // state.json: owned by stateQueue, whose own timer keeps the heartbeat going even while the main
    // thread waits on the microphone prompt or on the live draft's last regions at stop.
    private let stateQueue = DispatchQueue(label: "listen.state")
    private var stateTimer: DispatchSourceTimer?
    private var state = "starting"
    private var reason: String?
    private var errorText: String?
    private var levels: [String: Double] = [:]
    private var recordingSince: Date?

    init(home: Home, dir: URL, maxSeconds: Double) {
        self.home = home
        self.dir = dir
        self.maxSeconds = max(60, maxSeconds)
    }

    func run() -> Never {
        do {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            redirectLog()
            note("listen-recorder \(recorderVersion): recording to \(dir.path), pid \(getpid())")
            startStateTimer()
            try FileManager.default.createDirectory(at: home.url, withIntermediateDirectories: true)
            if let holder = takeLock() {
                finishWith("refused", error: "another recording is running" + (holder.map { " (\($0))" } ?? ""), code: 1)
            }
            try requestMic()
            let start = mach_absolute_time()
            them = try StreamWriter(name: "them", url: dir.appendingPathComponent("them.wav"), startHostTime: start)
            me = try StreamWriter(name: "me", url: dir.appendingPathComponent("me.wav"), startHostTime: start)
            // Live draft; its models load while capture already runs (chunks wait in its stream).
            let live = LiveTranscriber(dir: dir, home: home, clockStart: Date())
            them.onSamples = { live.feed(.others, position: $0, samples: $1) }
            me.onSamples = { live.feed(.me, position: $0, samples: $1) }
            self.live = live
            try startTap()
            try startMic()
            installSignals()
            startLevels()
            startStopPoll()
            // Only once both streams run: the plugin waits for "recording", so nothing said while
            // macOS's permission prompts are up is counted as recorded.
            let current: [String: Any] = [
                "pid": Int(getpid()), "out": dir.path, "startedAt": ISO8601DateFormatter().string(from: startedAt),
            ]
            try JSONSerialization.data(withJSONObject: current, options: [.sortedKeys]).write(to: home.current, options: .atomic)
            stateQueue.sync {
                state = "recording"
                recordingSince = Date()
            }
            writeState()
            note("recording; create \(dir.appendingPathComponent("stop").path) to stop")
        } catch {
            note("error: \(error)")
            cleanup()
            finishWith("failed", error: "\(error)", code: 1)
        }
        dispatchMain()
    }

    /// One recording per Mac: an exclusive flock on `<home>/recording.lock`, kept (never closed) for
    /// the process's life, so a crash frees it. nil when taken; else the other recording's folder,
    /// if recording.json names one.
    private func takeLock() -> String?? {
        let fd = open(home.lock.path, O_RDWR | O_CREAT, 0o600)
        guard fd >= 0 else { return .some("cannot open \(home.lock.path): errno \(errno)") }
        if flock(fd, LOCK_EX | LOCK_NB) == 0 { return nil }
        close(fd)
        let other = (try? Data(contentsOf: home.current))
            .flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }?["out"] as? String
        return .some(other)
    }

    // MARK: state.json

    private func startStateTimer() {
        let timer = DispatchSource.makeTimerSource(queue: stateQueue)
        timer.schedule(deadline: .now(), repeating: 2)
        timer.setEventHandler { [weak self] in self?.writeStateLocked() }
        timer.resume()
        stateTimer = timer
    }

    private func writeState() { stateQueue.sync { writeStateLocked() } }

    /// On stateQueue only.
    private func writeStateLocked() {
        let now = Date()
        let status = live?.status
        var object: [String: Any] = [
            "version": recorderVersion,
            "state": state,
            "pid": Int(getpid()),
            "startedAt": ISO8601DateFormatter().string(from: startedAt),
            "heartbeat": ISO8601DateFormatter().string(from: now),
            "heartbeatMs": Int(now.timeIntervalSince1970 * 1000),
            "seconds": recordingSince.map { (now.timeIntervalSince($0) * 10).rounded() / 10 } ?? 0,
            "maxSeconds": maxSeconds,
            "levels": levels,
            "live": ["ready": status?.ready ?? false, "labels": status?.labels ?? false, "lines": status?.lines ?? 0],
        ]
        if let reason { object["reason"] = reason }
        if let errorText { object["error"] = errorText }
        if let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .prettyPrinted]) {
            try? data.write(to: dir.appendingPathComponent("state.json"), options: .atomic)
        }
    }

    /// Ends the process with a final state (refused, failed or stopped).
    private func finishWith(_ final: String, error: String? = nil, reason: String? = nil, code: Int32) -> Never {
        stateQueue.sync {
            stateTimer?.cancel()
            state = final
            errorText = error
            if let reason { self.reason = reason }
            writeStateLocked()
        }
        if let error { note("\(final): \(error)") }
        exit(code)
    }

    // MARK: system audio

    private func startTap() throws {
        // A global tap: Chrome plays a call from a helper process, Teams and Zoom from their own, so a
        // tap on one app's main pid would often be silent. Mono, so the converter has nothing to drop.
        let description = CATapDescription(monoGlobalTapButExcludeProcesses: [])
        description.uuid = UUID()
        description.name = "Listen"
        description.isPrivate = true
        description.muteBehavior = .unmuted
        try check(AudioHardwareCreateProcessTap(description, &tapID), "create process tap")

        var asbd = AudioStreamBasicDescription()
        try getProperty(tapID, kAudioTapPropertyFormat, &asbd)
        guard let format = AVAudioFormat(streamDescription: &asbd) else {
            throw RecordError("tap format unreadable")
        }
        tapFormatText = "\(format)"
        note("tap format: \(format)")

        let outputUID = try defaultOutputUID()
        let aggregate: [String: Any] = [
            kAudioAggregateDeviceNameKey: "Listen tap",
            kAudioAggregateDeviceUIDKey: UUID().uuidString,
            kAudioAggregateDeviceMainSubDeviceKey: outputUID,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceTapAutoStartKey: true,
            kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: outputUID]],
            kAudioAggregateDeviceTapListKey: [
                [kAudioSubTapDriftCompensationKey: true, kAudioSubTapUIDKey: description.uuid.uuidString]
            ],
        ]
        try check(AudioHardwareCreateAggregateDevice(aggregate as CFDictionary, &aggregateID), "create aggregate device")

        let writer = them!
        let queue = DispatchQueue(label: "listen.tap", qos: .userInitiated)
        try check(
            AudioDeviceCreateIOProcIDWithBlock(&ioProcID, aggregateID, queue) { _, input, inputTime, _, _ in
                guard let buffer = AVAudioPCMBuffer(pcmFormat: format, bufferListNoCopy: input, deallocator: nil),
                    buffer.frameLength > 0
                else { return }
                writer.append(buffer, hostTime: inputTime.pointee.mHostTime)
            }, "create IO proc")
        try check(AudioDeviceStart(aggregateID, ioProcID), "start aggregate device")
    }

    // MARK: microphone

    private func requestMic() throws {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized: return
        case .notDetermined:
            let done = DispatchSemaphore(value: 0)
            var granted = false
            AVCaptureDevice.requestAccess(for: .audio) { ok in
                granted = ok
                done.signal()
            }
            done.wait()
            if !granted { throw RecordError("microphone access denied") }
        default:
            throw RecordError("microphone access denied (System Settings › Privacy & Security › Microphone)")
        }
    }

    private func startMic() throws {
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        micFormatText = "\(format)"
        note("mic format: \(format)")
        let writer = me!
        input.installTap(onBus: 0, bufferSize: 4096, format: format) { buffer, when in
            writer.append(buffer, hostTime: when.isHostTimeValid ? when.hostTime : mach_absolute_time())
        }
        try engine.start()
    }

    // MARK: lifecycle

    private func installSignals() {
        for sig in [SIGINT, SIGTERM] {
            signal(sig, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
            source.setEventHandler { [weak self] in self?.stop(reason: "signal") }
            source.resume()
            signalSources.append(source)
        }
    }

    /// The plugin stops a recording by creating `<dir>/stop`: it never signals a pid it read from a
    /// file (a stale pid could be someone else's process). Also the maximum duration, so a recording
    /// forgotten after the cockpit quit does not keep the microphone on for days.
    private func startStopPoll() {
        let stopFile = dir.appendingPathComponent("stop").path
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now() + 0.5, repeating: 0.5)
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            if FileManager.default.fileExists(atPath: stopFile) {
                self.stop(reason: "stop")
            } else if Date().timeIntervalSince(self.startedAt) > self.maxSeconds {
                note("maximum duration reached")
                self.stop(reason: "max-duration")
            }
        }
        timer.resume()
        stopPoll = timer
    }

    private func startLevels() {
        // Every 2 s for the panel's meters; the log gets one line per stream every 10 s.
        var tick = 0
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now() + 2, repeating: 2)
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            tick += 1
            let log = tick % 5 == 0
            for writer in [self.them!, self.me!] {
                let name = writer.name
                writer.takeLevel { line, db in
                    if log { note(line) }
                    self.stateQueue.async { self.levels[name] = (db * 10).rounded() / 10 }
                }
            }
        }
        timer.resume()
        levelTimer = timer
    }

    private func stop(reason: String) {
        guard !stopping else { return }
        stopping = true
        note("stopping (\(reason))")
        stateQueue.sync {
            state = "stopping"
            self.reason = reason
        }
        writeState()
        stopPoll?.cancel()
        cleanup()
        them?.finish()
        me?.finish()
        let stoppedAt = Date()
        let session: [String: Any] = [
            "recorder": recorderVersion,
            "startedAt": ISO8601DateFormatter().string(from: startedAt),
            "stoppedAt": ISO8601DateFormatter().string(from: stoppedAt),
            "seconds": stoppedAt.timeIntervalSince(startedAt),
            "reason": reason,
            "them": ["format": tapFormatText, "seconds": them?.seconds ?? 0, "gapFilledSeconds": Double(them?.gapFilled ?? 0) / StreamWriter.rate],
            "me": ["format": micFormatText, "seconds": me?.seconds ?? 0, "gapFilledSeconds": Double(me?.gapFilled ?? 0) / StreamWriter.rate],
        ]
        if let data = try? JSONSerialization.data(withJSONObject: session, options: [.prettyPrinted, .sortedKeys]) {
            try? data.write(to: dir.appendingPathComponent("session.json"))
        }
        // The WAVs and session.json are safe on disk first; then a few seconds for the live draft's
        // last regions (the heartbeat keeps going meanwhile, state "stopping").
        live?.finish(timeout: 6)
        try? FileManager.default.removeItem(at: home.current)
        try? FileManager.default.removeItem(at: dir.appendingPathComponent("stop"))
        note("stopped")
        finishWith("stopped", code: 0)
    }

    private func cleanup() {
        levelTimer?.cancel()
        stopPoll?.cancel()
        if engine.isRunning {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
        }
        if aggregateID != kAudioObjectUnknown {
            if let ioProcID {
                AudioDeviceStop(aggregateID, ioProcID)
                AudioDeviceDestroyIOProcID(aggregateID, ioProcID)
            }
            AudioHardwareDestroyAggregateDevice(aggregateID)
            aggregateID = AudioObjectID(kAudioObjectUnknown)
        }
        if tapID != kAudioObjectUnknown {
            AudioHardwareDestroyProcessTap(tapID)
            tapID = AudioObjectID(kAudioObjectUnknown)
        }
    }

    /// Launched by `open`, the app has no terminal: its stderr goes to `<dir>/record.log`.
    private func redirectLog() {
        let path = dir.appendingPathComponent("record.log").path
        freopen(path, "a", stderr)
        setvbuf(stderr, nil, _IOLBF, 0)
    }

    // MARK: Core Audio helpers

    private func defaultOutputUID() throws -> String {
        var deviceID = AudioObjectID(kAudioObjectUnknown)
        try getProperty(AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyDefaultSystemOutputDevice, &deviceID)
        var uid: CFString = "" as CFString
        try getProperty(deviceID, kAudioDevicePropertyDeviceUID, &uid)
        return uid as String
    }

    private func getProperty<T>(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector, _ value: inout T) throws {
        var address = AudioObjectPropertyAddress(
            mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        var size = UInt32(MemoryLayout<T>.size)
        try check(AudioObjectGetPropertyData(object, &address, 0, nil, &size, &value), "read property \(selector)")
    }

    private func check(_ status: OSStatus, _ what: String) throws {
        if status != noErr { throw RecordError("\(what) failed: OSStatus \(status)") }
    }
}

struct RecordError: Error, CustomStringConvertible {
    let description: String
    init(_ description: String) { self.description = description }
}
