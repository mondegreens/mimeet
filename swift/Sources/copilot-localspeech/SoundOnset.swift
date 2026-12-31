// The first moment of a sound after quiet and the first quiet after it, told before anything can know whether it was speech: the speech
// detector decides in steps of 256 ms and tells of silence more than half a second late, too late for a voice that is to give way at once
// and to go on at once. Whoever hears of a sound does only what is easily taken back.

import Foundation

/// Finds sounds in a stream of 16 kHz samples, 10 ms at a time. Called on the channel's queue only.
struct SoundOnset {
    static let frame = 160
    /// Nothing below this is a person near a microphone (dBFS), and a sound stands this far above the noise around it.
    static let quietest = -45.0, aboveNoise = 12.0
    /// A click is shorter than this many frames; after this many quiet ones the sound is over and the next one is new.
    static let soundFrames = 4, quietFrames = 20
    /// The noise level follows a quieter frame at once and a louder one by this much a frame (3 dB a second).
    static let noiseRises = 0.03

    private var sum = 0.0, count = 0, loud = 0, quiet = SoundOnset.quietFrames, noise = -60.0, sounding = false

    /// A new sound, or the quiet after one, and the offset of the sample after which it was certain.
    enum Edge: Equatable { case began(Int), ended(Int) }
    /// What these samples tell, in their order.
    mutating func hear(_ samples: UnsafeBufferPointer<Int16>) -> [Edge] {
        var found: [Edge] = []
        for i in 0..<samples.count {
            let x = Double(samples[i]) / 32768
            sum += x * x; count += 1
            guard count == Self.frame else { continue }
            let level = sum > 0 ? 10 * log10(sum / Double(Self.frame)) : -120
            sum = 0; count = 0
            let was = sounding
            hear(level: level)
            if sounding != was { found.append(sounding ? .began(i) : .ended(i)) }
        }
        return found
    }
    private mutating func hear(level: Double) {
        let isLoud = level > max(Self.quietest, noise + Self.aboveNoise)
        noise = min(level, noise + Self.noiseRises)
        guard isLoud else {
            loud = 0; quiet += 1
            if quiet >= Self.quietFrames { sounding = false }
            return
        }
        loud += 1
        // one loud frame does not end the quiet: a click in it is not yet a sound
        guard loud >= Self.soundFrames else { return }
        quiet = 0; sounding = true
    }
    mutating func reset() { self = SoundOnset() }
}
