// The live voice under its translation. The words of a translation come seconds late; when somebody begins to speak, stops, laughs or
// wants to cut in is heard only in their own voice. So it never goes away while a translation is on, and is never loud either: a voice that
// jumps up in every pause of the translation makes both hard to follow. It is quiet from the moment the translation is switched on, a little
// quieter under its words. A translation that is lowered for whoever listens to it still leads: they are the one who speaks, and the other
// language must not drown the one they understand. In full it sounds only when the lane plays it alone: the translation is off or failed, or
// the person already speaks the listener's language. The lane's audio callback alone uses it, with no allocation, lock or system call.
import CAtomics

final class OriginalUnderneath {
    /// The live voice as it is, while the translation pauses, and under its words (16 dB below them, 5 dB below lowered ones).
    static let full: Float = 1, waiting: Float = 0.25, under: Float = 0.16
    /// How long the whole way between `full` and `under` takes.
    static let downSeconds = 0.15, upSeconds = 0.25
    /// Two phrases of a translation this close together leave the live voice where it is.
    static let betweenPhrasesNs: UInt64 = 400_000_000

    private let level = UnsafeMutablePointer<Float>.allocate(capacity: 1)
    private let soundedNs = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    /// What the person's volume makes of the levels above, as the bits of a Float: any thread sets it, the callback reads it.
    private let gainBits = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    /// `heard`: whether anything of the live voice is let through before a volume is set.
    init(heard: Bool = true) {
        level.initialize(to: Self.full); soundedNs.initialize(to: 0)
        gainBits.initialize(to: UInt64(Float(heard ? 1 : 0).bitPattern))
    }
    deinit { level.deallocate(); soundedNs.deallocate(); gainBits.deallocate() }

    /// The person's volume from 0 to 1: the middle leaves the levels as they are, 0 is silence, 1 is four times as loud, which is the live
    /// voice in full while the translation pauses. The square makes equal steps of a slider sound equal.
    func set(volume: Double) {
        let gain = Float(4 * volume * volume)
        mc_store_release_u64(gainBits, UInt64(gain.bitPattern))
    }

    /// The lane does not mix now: it plays the live voice itself, or nothing of it. The next translation takes it from there without a jump.
    func rest(heard: Bool) { level.pointee = heard ? Self.full : 0; soundedNs.pointee = 0 }
    /// Adds the live voice to a block of the translation. `sounds`: whether this block holds any of it.
    func mix(_ live: UnsafePointer<Float>, into samples: UnsafeMutablePointer<Float>, frames: UInt32, rate: Double, sounds: Bool,
             paused: Bool, hostNs: UInt64) {
        if sounds { soundedNs.pointee = hostNs }
        let between = !paused && soundedNs.pointee != 0 && hostNs < soundedNs.pointee &+ Self.betweenPhrasesNs
        let gain = Float(bitPattern: UInt32(truncatingIfNeeded: mc_load_acquire_u64(gainBits)))
        // off is off at once: nothing of the voice goes out while it would fade
        if gain == 0 { level.pointee = 0; return }
        let under = min(Self.full, Self.under * gain), waiting = min(Self.full, Self.waiting * gain)
        let target = sounds ? under : between ? min(level.pointee, waiting) : waiting
        let whole = (Self.full - Self.under) / Float(max(rate, 8000)), down = whole / Float(Self.downSeconds), up = whole / Float(Self.upSeconds)
        var now = level.pointee, i = 0
        let count = Int(frames)
        while i < count {
            now = now > target ? max(target, now - down) : min(target, now + up)
            samples[i] = max(-1, min(1, samples[i] + live[i] * now)); i += 1
        }
        level.pointee = now
    }
}
