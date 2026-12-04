// swift-tools-version:6.0
import PackageDescription

// Listen's recorder: record a meeting (system audio + mic) on demand, then transcribe it locally with
// FluidAudio (Parakeet Ultra ASR, Silero VAD, Nemotron 3 Diarization on the Neural Engine).
let package = Package(
    name: "listen-recorder",
    // CATapDescription / AudioHardwareCreateProcessTap need macOS 14.2.
    platforms: [.macOS("14.4")],
    dependencies: [
        .package(url: "https://github.com/FluidInference/FluidAudio.git", exact: "0.18.5"),
    ],
    targets: [
        .executableTarget(
            name: "listen-recorder",
            dependencies: [.product(name: "FluidAudio", package: "FluidAudio")],
            // Core Audio callbacks and Swift 6 strict concurrency fight; a spike does not need that fight.
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
    ]
)
