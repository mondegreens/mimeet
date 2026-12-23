// The two output programs of a call: the Listen selector (what the headphones play) and the BlackHole arbiter (what the conference
// hears). Pure state machines on the control queue; the hub reads only the resulting program values.
import CopilotKit

/// What the Listen render callback plays. `original` and `interpreted` are exclusive; `silent` plays nothing while the original
/// bridge is still consumed.
enum ListenProgram: UInt64 { case original = 0, interpreted = 1, silent = 2 }
/// What the BlackHole render callback writes: the processed microphone, the Speak schedule, or nothing.
enum SpeakProgram: UInt64 { case stopped = 0, own = 1, translated = 2 }

struct ListenSelectorMachine {
    private(set) var state: ListenSelectorState = .original
    /// Every output is gone: the selector keeps its state, the callback plays nothing until a route is ready again.
    var suspended = false
    /// The microphone would hear the translation as the person's words: the original plays, and the translation goes on from where it
    /// stopped once nothing would echo.
    var wouldEcho = false

    /// The acknowledged cut of an activation: original is muted while the first unit prepares. A target change while interpreted
    /// keeps the interpreted program (the old units drain first).
    mutating func committed() {
        if state == .original || state == .recovering { state = .preparing }
    }
    /// Translated speech arrived for a lane that had gone back to the original: the translation takes over again.
    mutating func resumed() { committed() }
    /// The first block of the new program reached the device.
    mutating func firstBlockRendered() { if state == .preparing { state = .interpreted } }
    /// The lane failed. With completed units still queued it recovers (they finish, then original takes over); otherwise original
    /// takes over at once.
    mutating func failed(queued: Bool) {
        switch state {
        case .preparing, .interpreted, .recovering: state = queued ? .recovering : .original
        case .original: break
        }
    }
    /// The queued units of a recovery have finished: controlled original takeover.
    mutating func drained() { if state == .recovering { state = .original } }
    /// Listen Off, an aborted activation, a new call: original now.
    mutating func off() { state = .original }

    var program: ListenProgram {
        if suspended { return .silent }
        return state == .original || wouldEcho ? .original : .interpreted
    }
}

struct SpeakArbiter {
    private(set) var state: ArbiterState = .own
    mutating func own() { state = .own }
    mutating func translated() { state = .translated }
    mutating func stopped() { state = .stopped }
    var program: SpeakProgram {
        switch state { case .own: return .own; case .translated: return .translated; case .stopped: return .stopped }
    }
}
