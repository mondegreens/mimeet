// The talk key's command interval bookkeeping. One interval is held at a time; a release closes it once; the hold timeout closes it
// as a release would, and a release that comes after the timeout, with nothing held, is answered with the interval the timeout
// closed, once, so the worker always learns where the command audio ended.
import CopilotKit

struct TalkKeyHold {
    private(set) var held: CommandInterval?
    private var closedByTimeout: CommandInterval?

    /// A press: the interval already held (the press repeats it), or nil when a new interval is to be opened. A new press forgets an
    /// interval an earlier timeout closed.
    mutating func press() -> CommandInterval? {
        if let held { return held }
        closedByTimeout = nil
        return nil
    }
    mutating func opened(_ interval: CommandInterval) { held = interval }
    /// Closes the held interval at `end` (never before its first sample); nil when nothing is held.
    mutating func close(end: Int64, endHostNs: HostNs) -> CommandInterval? {
        guard var interval = held else { return nil }
        interval.endExclusive = max(interval.first, end)
        interval.endHostNs = endHostNs
        held = nil
        return interval
    }
    /// The hold timeout closed `interval`.
    mutating func recordTimeout(_ interval: CommandInterval) { closedByTimeout = interval }
    /// A release with nothing held: the interval the timeout closed, once.
    mutating func lateRelease() -> CommandInterval? {
        defer { closedByTimeout = nil }
        return closedByTimeout
    }
}
