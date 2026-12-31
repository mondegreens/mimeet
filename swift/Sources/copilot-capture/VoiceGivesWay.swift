// How a translated voice gives way to the one who listens to it. Lowered, it sounds quieter for a while; held, it finishes its word, falls
// silent and goes on from the same place. Both end by themselves. The control queue asks; the lane's audio callback alone does it, with no
// allocation, lock or system call.
import CAtomics
import CopilotKit

final class VoiceGivesWay {
    /// The longest a voice is held or lowered by one message, whatever it asks for.
    static let longestMs: Int64 = 10_000
    /// A voice that is to stop goes on to the next gap between words, for this long at most, and is then faded out.
    static let gapWaitNs: UInt64 = 400_000_000
    /// A block no louder than this lies between two words.
    static let gapPeak: Float = 0.01
    /// A lowered voice stays clear enough to follow while the other person is heard over it.
    static let lowLevel: Float = 0.3
    /// How long the whole way between the two levels takes: soon enough to be felt as giving way, and no jump when it comes back.
    static let downSeconds = 0.12, upSeconds = 0.4

    private let heldUntil = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    private let loweredUntil = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    /// Used by the lane's callback alone.
    private let state = UnsafeMutablePointer<State>.allocate(capacity: 1)
    private struct State { var askedNs: UInt64 = 0, silent = false, faded = false, level: Float = 1 }

    init() { heldUntil.initialize(to: 0); loweredUntil.initialize(to: 0); state.initialize(to: State()) }
    deinit { heldUntil.deallocate(); loweredUntil.deallocate(); state.deallocate() }

    /// Holds the voice from now for this long; 0 lets it go at once.
    func hold(forMs ms: Int64, nowNs: UInt64 = HostClock.ns()) { mc_store_release_u64(heldUntil, Self.end(ms, nowNs)) }
    /// Lowers the voice from now for this long; 0 brings it back at once.
    func lower(forMs ms: Int64, nowNs: UInt64 = HostClock.ns()) { mc_store_release_u64(loweredUntil, Self.end(ms, nowNs)) }
    func stop() { hold(forMs: 0); lower(forMs: 0) }
    /// The host time until which the voice is held; 0 when it was let go.
    var heldUntilNs: UInt64 { mc_load_acquire_u64(heldUntil) }
    var loweredUntilNs: UInt64 { mc_load_acquire_u64(loweredUntil) }
    private static func end(_ ms: Int64, _ nowNs: UInt64) -> UInt64 { ms > 0 ? nowNs + UInt64(min(ms, longestMs)) * 1_000_000 : 0 }

    // MARK: the lane's audio callback

    /// Whether the voice's queue moves on in this block. `sounds`: the lane plays its translated voice now.
    func moves(sounds: Bool, hostNs: UInt64) -> Bool { sounds && !paused(hostNs: hostNs) }
    /// Whether the voice is held and has fallen silent, and whether it is asked to sound quieter.
    func paused(hostNs: UInt64) -> Bool { state.pointee.silent && hostNs < mc_load_acquire_u64(heldUntil) }
    func lowered(hostNs: UInt64) -> Bool { hostNs < mc_load_acquire_u64(loweredUntil) }
    /// The block as it is heard. A held voice falls silent after a block that lies between two words, or after one faded out when no such
    /// gap comes; what follows stays in the queue. A voice that was faded out fades in again.
    func shape(_ samples: UnsafeMutablePointer<Float>, frames: UInt32, rate: Double, sounds: Bool, hostNs: UInt64) {
        let count = Int(frames)
        if sounds && hostNs < mc_load_acquire_u64(heldUntil) { fallSilent(samples, count, hostNs) }
        else {
            if state.pointee.faded { fade(samples, count, from: 0, to: 1) }
            state.pointee.askedNs = 0; state.pointee.silent = false; state.pointee.faded = false
        }
        setLevel(samples, count, rate, lowered: sounds && lowered(hostNs: hostNs))
    }
    private func fallSilent(_ samples: UnsafeMutablePointer<Float>, _ count: Int, _ hostNs: UInt64) {
        guard !state.pointee.silent else { return }
        if state.pointee.askedNs == 0 { state.pointee.askedNs = hostNs }
        var peak: Float = 0, i = 0
        while i < count { peak = max(peak, abs(samples[i])); i += 1 }
        if peak <= Self.gapPeak { state.pointee.silent = true; return }
        // another device's clock may stand a little behind the last one's
        guard hostNs >= state.pointee.askedNs &+ Self.gapWaitNs else { return }
        fade(samples, count, from: 1, to: 0)
        state.pointee.silent = true; state.pointee.faded = true
    }
    private func setLevel(_ samples: UnsafeMutablePointer<Float>, _ count: Int, _ rate: Double, lowered: Bool) {
        var level = state.pointee.level
        let target: Float = lowered ? Self.lowLevel : 1
        if level == target && target == 1 { return }
        let whole = (1 - Self.lowLevel) / Float(max(rate, 8000)), down = whole / Float(Self.downSeconds), up = whole / Float(Self.upSeconds)
        var i = 0
        while i < count {
            level = level > target ? max(target, level - down) : min(target, level + up)
            samples[i] *= level; i += 1
        }
        state.pointee.level = level
    }
}

/// Plain index loops: a range iterator allocates in an unoptimized build, and nothing on the audio thread may allocate in any build.
private func fade(_ samples: UnsafeMutablePointer<Float>, _ count: Int, from: Float, to: Float) {
    var i = 0
    while i < count { samples[i] *= from + (to - from) * Float(i) / Float(count); i += 1 }
}
