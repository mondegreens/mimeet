// Recovery spans the voice worker reads back from a call's processed master rings. While a pin is held its frames are never
// overwritten silently: a pin is refused when its frames are already gone or cannot fit, and a pin the write head is about to reach
// is revoked with a reason before the overwrite, so the live source never stops and a lost span is always reported. Callers hold the
// capture worker lock.
import CopilotKit

struct SourcePinTable {
    struct Pin: Equatable {
        let id: String
        let kind: SourceKind
        let captureEpoch: Int64
        let range: Range<Int64>
    }
    /// The ring a pin is checked against: its epoch, the next sample to be written and how many samples it holds.
    struct RingExtent {
        let captureEpoch: Int64
        let writeIndex: Int64
        let capacity: Int64
        var oldestRetained: Int64 { max(0, writeIndex - capacity) }
    }
    /// A pin taken away by capture, and why.
    struct Revocation: Equatable {
        let pinId: String
        let reason: String
    }

    let limit: Int
    private(set) var pins: [String: Pin] = [:]
    /// Advances each time every pin is released (the worker that held them is gone), so late revocations can be matched to it.
    private(set) var generation: Int64 = 0

    init(limit: Int) { self.limit = limit }

    /// Holds `request` against the ring of its kind (nil when that source has no ring). A pin id already held answers ok for the
    /// same span and is refused for another one.
    mutating func pin(_ request: SourcePin, ring: RingExtent?) -> SourcePinResult {
        func refuse(_ reason: VoiceReason) -> SourcePinResult { SourcePinResult(pinId: request.pinId, ok: false, reason: reason.rawValue) }
        guard request.fromSample >= 0, request.toSample > request.fromSample else { return refuse(.decodeError) }
        if let held = pins[request.pinId] {
            let same = held.kind == request.kind && held.range == request.fromSample..<request.toSample
            return same ? SourcePinResult(pinId: request.pinId, ok: true, reason: nil) : refuse(.decodeError)
        }
        guard pins.count < limit else { return refuse(.queueFull) }
        guard let ring else { return refuse(.retentionExhausted) }
        guard request.fromSample >= ring.oldestRetained, request.toSample - request.fromSample <= ring.capacity else {
            return refuse(.retentionExhausted)
        }
        pins[request.pinId] = Pin(id: request.pinId, kind: request.kind, captureEpoch: ring.captureEpoch, range: request.fromSample..<request.toSample)
        return SourcePinResult(pinId: request.pinId, ok: true, reason: nil)
    }

    /// Releases a pin; an unknown id is ignored (unpin is idempotent).
    mutating func unpin(_ pinId: String) { pins.removeValue(forKey: pinId) }

    /// The lowest pinned sample of `kind` in `captureEpoch`, which the writer must not overwrite without revoking first.
    func floor(kind: SourceKind, captureEpoch: Int64) -> Int64? {
        pins.values.filter { $0.kind == kind && $0.captureEpoch == captureEpoch }.map(\.range.lowerBound).min()
    }

    /// Pins of `kind` whose frames lie below `oldestKept`, the oldest sample the ring keeps after the next write.
    mutating func revokeOverwritten(kind: SourceKind, captureEpoch: Int64, oldestKept: Int64) -> [Revocation] {
        revoke(VoiceReason.retentionExhausted) { $0.kind == kind && $0.captureEpoch == captureEpoch && $0.range.lowerBound < oldestKept }
    }
    /// Pins of `kind` in a ring that was replaced by a new epoch: their frames are no longer held.
    mutating func revokeEpoch(kind: SourceKind, keeping captureEpoch: Int64) -> [Revocation] {
        revoke(VoiceReason.sourceEpochChanged) { $0.kind == kind && $0.captureEpoch != captureEpoch }
    }
    /// Every pin, at teardown or when the worker that held them is gone.
    mutating func releaseAll() { pins.removeAll(); generation += 1 }

    private mutating func revoke(_ reason: VoiceReason, where matches: (Pin) -> Bool) -> [Revocation] {
        let gone = pins.values.filter(matches).sorted { $0.range.lowerBound < $1.range.lowerBound }
        for pin in gone { pins.removeValue(forKey: pin.id) }
        return gone.map { Revocation(pinId: $0.id, reason: reason.rawValue) }
    }
}
