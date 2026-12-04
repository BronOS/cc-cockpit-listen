import FluidAudio
import Foundation

/// Nemotron 3 Diarization's output: per 10 ms frame, an activity probability for each of 8 speaker
/// slots, numbered in order of first appearance. The final pass uses it to put a speaker on each word.
///
/// Past 8 people the model has no slot left and puts a new voice into an existing one: the words are
/// all still there (speech is found and decoded separately), only that label covers two people.
struct SpeakerTimeline {
    static let slots = 8
    static let frameSeconds = 0.01
    private(set) var probabilities: [Float] = []  // [frames * 8]

    var frameCount: Int { probabilities.count / Self.slots }
    var seconds: Double { Double(frameCount) * Self.frameSeconds }

    init(probabilities: [Float] = []) { self.probabilities = probabilities }

    mutating func append(_ chunk: [Float]) { probabilities += chunk }

    /// The slot most active over the word, if any is clearly active; else the slot active nearest to
    /// it within a second; else nil (the caller keeps the previous word's speaker).
    func speaker(start: Double, end: Double) -> Int? {
        let a = max(0, Int(start / Self.frameSeconds)), b = min(frameCount, max(a + 1, Int(end / Self.frameSeconds)))
        if b > a {
            var sums = [Float](repeating: 0, count: Self.slots)
            for f in a..<b {
                for s in 0..<Self.slots { sums[s] += probabilities[f * Self.slots + s] }
            }
            if let best = sums.indices.max(by: { sums[$0] < sums[$1] }), sums[best] / Float(b - a) > 0.25 {
                return best
            }
        }
        let reach = Int(1.0 / Self.frameSeconds)
        for d in 1...reach {
            for f in [a - d, b - 1 + d] where f >= 0 && f < frameCount {
                let row = (0..<Self.slots).map { probabilities[f * Self.slots + $0] }
                if let best = row.indices.max(by: { row[$0] < row[$1] }), row[best] > 0.5 { return best }
            }
        }
        return nil
    }

    static func label(_ slot: Int) -> String { "Speaker \(slot + 1)" }
}
