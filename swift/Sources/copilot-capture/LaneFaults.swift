// What is wrong with one side of the translation now, for the window. The worker's list is taken as it is: it drops a fault once it is
// over. Capture keeps its own beside it, takes back those a new start has made untrue, and lets those about one moment pass.
import CopilotKit

struct LaneFaults {
    static let kept = 8
    /// How long a fault about one moment of sound, one phrase or one switch is shown.
    static let passingNs: UInt64 = 30_000_000_000
    private static let passing: Set<String> = Set([VoiceReason.bridgeUnderflow, .bridgeOverflow, .sourceGap, .retentionExhausted, .synthesisProtocolError, .synthesisTimeout,
        .pcmConflict, .pcmFileUnavailable, .pcmFileShortRead, .generationExceedsReservation, .workerLost, .workerStartTimeout, .prepareTimeout, .controlExpired].map(\.rawValue))
    private var own: [LaneFault] = []
    private var worker: [LaneFault] = []

    /// Each reason once, newest first.
    var shown: [LaneFault] {
        var seen = Set<String>()
        return Array((own + worker).sorted { $0.sinceHostNs > $1.sinceHostNs }.filter { seen.insert($0.reason).inserted }.prefix(Self.kept))
    }
    mutating func note(_ reason: String, sinceNs: UInt64) { own = Self.adding(reason, sinceNs, to: own) }
    /// A fault the worker reports between two of its status messages; the next status says whether it still holds.
    mutating func noteWorker(_ reason: String, sinceNs: UInt64) { worker = Self.adding(reason, sinceNs, to: worker) }
    mutating func workerReports(_ faults: [LaneFault]) { worker = Array(faults.prefix(Self.kept)) }
    /// Capture's own faults with these reasons no longer hold.
    mutating func over(_ reasons: Set<String>) { own.removeAll { reasons.contains($0.reason) } }

    /// Drops capture's own faults whose moment is over; true when there were any.
    mutating func pass(nowNs: UInt64) -> Bool {
        let before = own.count
        own.removeAll { Self.passing.contains($0.reason) && nowNs >= $0.sinceHostNs.value + Self.passingNs }
        return own.count != before
    }

    private static func adding(_ reason: String, _ sinceNs: UInt64, to list: [LaneFault]) -> [LaneFault] {
        Array(([LaneFault(reason: reason, sinceHostNs: HostNs(sinceNs))] + list.filter { $0.reason != reason }).prefix(kept))
    }
}
