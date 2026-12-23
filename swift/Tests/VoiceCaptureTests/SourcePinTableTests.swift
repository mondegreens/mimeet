import XCTest
import CopilotKit
@testable import copilot_capture

private typealias RingExtent = SourcePinTable.RingExtent

/// The pins the worker holds on the processed master view: what is refused, what is kept, and what is revoked when the
/// write head or a new ring epoch takes the frames away.
final class SourcePinTableTests: XCTestCase {
    private let capacity: Int64 = 1_000
    private let writeIndex: Int64 = 5_000

    /// The ring as capture sees it: it has kept the frames from `writeIndex - capacity` (4 000) up to `writeIndex` (5 000).
    private func ring(epoch: Int64 = 1) -> RingExtent {
        RingExtent(captureEpoch: epoch, writeIndex: writeIndex, capacity: capacity)
    }

    private func pin(_ id: String, _ kind: SourceKind = .mic, from: Int64, to: Int64) -> SourcePin {
        SourcePin(pinId: id, kind: kind, fromSample: from, toSample: to)
    }

    /// The text of the field called `label` anywhere inside `value`, whatever shape the type has.
    private func field(_ value: Any, _ label: String, depth: Int = 3) -> String? {
        guard depth >= 0 else { return nil }
        var current = value
        while Mirror(reflecting: current).displayStyle == .optional {
            guard let child = Mirror(reflecting: current).children.first else { return nil }
            current = child.value
        }
        let mirror = Mirror(reflecting: current)
        for child in mirror.children where child.label == label {
            var inner = child.value
            while Mirror(reflecting: inner).displayStyle == .optional {
                guard let wrapped = Mirror(reflecting: inner).children.first else { return nil }
                inner = wrapped.value
            }
            return String(describing: inner)
        }
        for child in mirror.children {
            if let found = field(child.value, label, depth: depth - 1) { return found }
        }
        return nil
    }

    private func revokedIds<Revocations: Sequence>(_ revocations: Revocations) -> [String] {
        revocations.map { field($0, "pinId") ?? "?" }
    }

    private func assertAllReasons<Revocations: Sequence>(_ revocations: Revocations, _ reason: String, file: StaticString = #filePath, line: UInt = #line) {
        for revocation in revocations {
            XCTAssertEqual(normalized(field(revocation, "reason") ?? "none"), normalized(reason), file: file, line: line)
        }
    }

    // MARK: accepting

    // Mutant: a pin inside the retained frames is refused
    func testAPinInsideTheRetainedFramesIsHeld() {
        var table = SourcePinTable(limit: 4)
        let result = table.pin(pin("a", from: 4_500, to: 4_800), ring: ring())
        XCTAssertTrue(result.ok)
        XCTAssertEqual(result.pinId, "a")
        XCTAssertNil(result.reason)
    }

    // Mutant: the end of the span is checked against the write index, so a span still being written is refused
    func testAPinMayEndAheadOfTheWriteIndex() {
        var table = SourcePinTable(limit: 4)
        let result = table.pin(pin("a", from: 4_900, to: 5_300), ring: ring())
        XCTAssertTrue(result.ok)
        XCTAssertEqual(table.floor(kind: .mic, captureEpoch: 1), 4_900)
    }

    // Mutant: the oldest retained frame is treated as already overwritten (off by one)
    func testAPinStartingAtTheOldestRetainedFrameIsHeld() {
        var table = SourcePinTable(limit: 4)
        XCTAssertTrue(table.pin(pin("a", from: 4_000, to: 4_500), ring: ring()).ok)
    }

    // Mutant: a span exactly as long as the ring is refused
    func testASpanExactlyAsLongAsTheRingIsHeld() {
        var table = SourcePinTable(limit: 4)
        XCTAssertTrue(table.pin(pin("a", from: 4_800, to: 5_800), ring: ring()).ok)
    }

    // Mutant: the oldest retained frame is taken as zero when the ring has not yet wrapped
    func testAPinAtTheStartOfARingThatHasNotWrappedIsHeld() {
        var table = SourcePinTable(limit: 4)
        let young = RingExtent(captureEpoch: 1, writeIndex: 300, capacity: capacity)
        XCTAssertTrue(table.pin(pin("a", from: 0, to: 200), ring: young).ok)
    }

    // MARK: refusing

    // Mutant: a start below zero is accepted
    func testAStartBelowZeroIsRefusedAsADecodeError() {
        var table = SourcePinTable(limit: 4)
        let result = table.pin(pin("a", from: -1, to: 100), ring: ring())
        XCTAssertFalse(result.ok)
        XCTAssertEqual(result.reason, "decode_error")
        XCTAssertNil(table.floor(kind: .mic, captureEpoch: 1))
    }

    // Mutant: an empty span is held
    func testAnEmptySpanIsRefusedAsADecodeError() {
        var table = SourcePinTable(limit: 4)
        let result = table.pin(pin("a", from: 4_500, to: 4_500), ring: ring())
        XCTAssertFalse(result.ok)
        XCTAssertEqual(result.reason, "decode_error")
    }

    // Mutant: a span that ends before it starts is held
    func testASpanThatEndsBeforeItStartsIsRefusedAsADecodeError() {
        var table = SourcePinTable(limit: 4)
        let result = table.pin(pin("a", from: 4_800, to: 4_500), ring: ring())
        XCTAssertFalse(result.ok)
        XCTAssertEqual(result.reason, "decode_error")
    }

    // Mutant: the span is checked against the ring before it is checked for sense, so a malformed span reads as lost audio
    func testAMalformedSpanIsADecodeErrorEvenWhenThereIsNoRing() {
        var table = SourcePinTable(limit: 4)
        let result = table.pin(pin("a", from: 4_800, to: 4_800), ring: nil)
        XCTAssertEqual(result.reason, "decode_error")
    }

    // Mutant: a pin with no ring is held and never released
    func testAPinWithNoRingIsRefusedAsRetentionExhausted() {
        var table = SourcePinTable(limit: 4)
        let result = table.pin(pin("a", from: 100, to: 200), ring: nil)
        XCTAssertFalse(result.ok)
        XCTAssertEqual(result.reason, "retention_exhausted")
        XCTAssertNil(table.floor(kind: .mic, captureEpoch: 1))
    }

    // Mutant: a start that is already overwritten is held
    func testAStartThatIsAlreadyOverwrittenIsRefusedAsRetentionExhausted() {
        var table = SourcePinTable(limit: 4)
        let result = table.pin(pin("a", from: 3_999, to: 4_500), ring: ring())
        XCTAssertFalse(result.ok)
        XCTAssertEqual(result.reason, "retention_exhausted")
        XCTAssertNil(table.floor(kind: .mic, captureEpoch: 1))
    }

    // Mutant: a span longer than the whole ring is held although it can never be kept
    func testASpanLongerThanTheRingIsRefusedAsRetentionExhausted() {
        var table = SourcePinTable(limit: 4)
        let result = table.pin(pin("a", from: 4_800, to: 5_801), ring: ring())
        XCTAssertFalse(result.ok)
        XCTAssertEqual(result.reason, "retention_exhausted")
    }

    // Mutant: the limit is checked with a greater-than, so one pin too many is held
    func testThePinAtTheLimitIsRefusedAsQueueFullAndTheEarlierOnesStay() {
        var table = SourcePinTable(limit: 2)
        XCTAssertTrue(table.pin(pin("a", from: 4_100, to: 4_200), ring: ring()).ok)
        XCTAssertTrue(table.pin(pin("b", from: 4_300, to: 4_400), ring: ring()).ok)
        let third = table.pin(pin("c", from: 4_500, to: 4_600), ring: ring())
        XCTAssertFalse(third.ok)
        XCTAssertEqual(third.reason, "queue_full")
        XCTAssertEqual(table.floor(kind: .mic, captureEpoch: 1), 4_100)
    }

    // Mutant: the limit counts each source kind separately
    func testThePinsOfBothSourcesCountTowardsOneLimit() {
        var table = SourcePinTable(limit: 2)
        XCTAssertTrue(table.pin(pin("a", .mic, from: 4_100, to: 4_200), ring: ring()).ok)
        XCTAssertTrue(table.pin(pin("b", .remote, from: 4_100, to: 4_200), ring: ring()).ok)
        XCTAssertEqual(table.pin(pin("c", .remote, from: 4_300, to: 4_400), ring: ring()).reason, "queue_full")
    }

    // Mutant: a refused pin is stored before it is checked and takes a slot
    func testARefusedPinDoesNotTakeASlot() {
        var table = SourcePinTable(limit: 1)
        XCTAssertFalse(table.pin(pin("lost", from: 100, to: 200), ring: ring()).ok)
        XCTAssertTrue(table.pin(pin("a", from: 4_100, to: 4_200), ring: ring()).ok)
    }

    // MARK: repeats

    // Mutant: a repeated pin takes a second slot
    func testRepeatingAHeldPinAnswersOkAndTakesNoSecondSlot() {
        var table = SourcePinTable(limit: 2)
        XCTAssertTrue(table.pin(pin("a", from: 4_100, to: 4_200), ring: ring()).ok)
        XCTAssertTrue(table.pin(pin("a", from: 4_100, to: 4_200), ring: ring()).ok)
        XCTAssertTrue(table.pin(pin("b", from: 4_300, to: 4_400), ring: ring()).ok)
        XCTAssertEqual(table.pin(pin("c", from: 4_500, to: 4_600), ring: ring()).reason, "queue_full")
    }

    // Mutant: a pin id reused for another span silently moves the held span
    func testReusingAPinIdForAnotherSpanIsADecodeErrorAndKeepsTheFirstSpan() {
        var table = SourcePinTable(limit: 4)
        XCTAssertTrue(table.pin(pin("a", from: 4_100, to: 4_200), ring: ring()).ok)
        let moved = table.pin(pin("a", from: 4_500, to: 4_600), ring: ring())
        XCTAssertFalse(moved.ok)
        XCTAssertEqual(moved.reason, "decode_error")
        let longer = table.pin(pin("a", from: 4_100, to: 4_300), ring: ring())
        XCTAssertFalse(longer.ok)
        XCTAssertEqual(longer.reason, "decode_error")
        XCTAssertEqual(table.floor(kind: .mic, captureEpoch: 1), 4_100)
    }

    // MARK: unpin

    // Mutant: unpin leaves the pin, so the floor never rises and the ring is never released
    func testUnpinningRemovesThePinAndFreesItsSlot() {
        var table = SourcePinTable(limit: 1)
        XCTAssertTrue(table.pin(pin("a", from: 4_100, to: 4_200), ring: ring()).ok)
        table.unpin("a")
        XCTAssertNil(table.floor(kind: .mic, captureEpoch: 1))
        XCTAssertTrue(table.pin(pin("b", from: 4_300, to: 4_400), ring: ring()).ok)
    }

    // Mutant: unpinning an unknown id removes some other pin
    func testUnpinningAnUnknownIdChangesNothing() {
        var table = SourcePinTable(limit: 4)
        XCTAssertTrue(table.pin(pin("a", from: 4_100, to: 4_200), ring: ring()).ok)
        table.unpin("never-pinned")
        XCTAssertEqual(table.floor(kind: .mic, captureEpoch: 1), 4_100)
    }

    // Mutant: an unpinned id stays reserved and a later pin with that id is read as a conflicting repeat
    func testAnUnpinnedIdCanBePinnedAgainForAnotherSpan() {
        var table = SourcePinTable(limit: 4)
        XCTAssertTrue(table.pin(pin("a", from: 4_100, to: 4_200), ring: ring()).ok)
        table.unpin("a")
        XCTAssertTrue(table.pin(pin("a", from: 4_500, to: 4_600), ring: ring()).ok)
        XCTAssertEqual(table.floor(kind: .mic, captureEpoch: 1), 4_500)
    }

    // MARK: floor

    // Mutant: the floor is the first pin made, not the lowest start
    func testTheFloorIsTheLowestStartOfThatSource() {
        var table = SourcePinTable(limit: 8)
        _ = table.pin(pin("a", from: 4_200, to: 4_300), ring: ring())
        _ = table.pin(pin("b", from: 4_100, to: 4_150), ring: ring())
        _ = table.pin(pin("c", from: 4_300, to: 4_400), ring: ring())
        XCTAssertEqual(table.floor(kind: .mic, captureEpoch: 1), 4_100)
    }

    // Mutant: the floor of one source is lowered by the pins of the other
    func testTheFloorOfOneSourceIgnoresThePinsOfTheOther() {
        var table = SourcePinTable(limit: 8)
        _ = table.pin(pin("a", .mic, from: 4_300, to: 4_400), ring: ring())
        _ = table.pin(pin("b", .remote, from: 4_000, to: 4_100), ring: ring())
        XCTAssertEqual(table.floor(kind: .mic, captureEpoch: 1), 4_300)
        XCTAssertEqual(table.floor(kind: .remote, captureEpoch: 1), 4_000)
    }

    // Mutant: pins of an old ring epoch hold back the writer of the new one
    func testTheFloorOfOneEpochIgnoresThePinsOfAnotherEpoch() {
        var table = SourcePinTable(limit: 8)
        _ = table.pin(pin("a", from: 4_100, to: 4_200), ring: ring(epoch: 1))
        _ = table.pin(pin("b", from: 4_500, to: 4_600), ring: ring(epoch: 2))
        XCTAssertEqual(table.floor(kind: .mic, captureEpoch: 1), 4_100)
        XCTAssertEqual(table.floor(kind: .mic, captureEpoch: 2), 4_500)
        XCTAssertNil(table.floor(kind: .mic, captureEpoch: 3))
    }

    // Mutant: a table with no pins reports a floor of zero, which would make the writer announce every write
    func testWithNoPinsThereIsNoFloor() {
        let table = SourcePinTable(limit: 8)
        XCTAssertNil(table.floor(kind: .mic, captureEpoch: 1))
        XCTAssertNil(table.floor(kind: .remote, captureEpoch: 1))
    }

    // MARK: revokeOverwritten

    // Mutant: every pin of the source is revoked, not only the ones the write head passed
    func testRevokingOverwrittenFramesTakesOnlyPinsBelowTheOldestKeptFrameLowestFirst() {
        var table = SourcePinTable(limit: 8)
        _ = table.pin(pin("c", from: 4_300, to: 4_400), ring: ring())
        _ = table.pin(pin("b", from: 4_100, to: 4_150), ring: ring())
        _ = table.pin(pin("a", from: 4_000, to: 4_050), ring: ring())
        _ = table.pin(pin("edge", from: 4_200, to: 4_250), ring: ring())
        let revoked = table.revokeOverwritten(kind: .mic, captureEpoch: 1, oldestKept: 4_200)
        XCTAssertEqual(revokedIds(revoked), ["a", "b"])
        assertAllReasons(revoked, "retention_exhausted")
        XCTAssertEqual(table.floor(kind: .mic, captureEpoch: 1), 4_200)
    }

    // Mutant: revoking for one source revokes the pins of the other
    func testRevokingOverwrittenFramesLeavesTheOtherSourceAlone() {
        var table = SourcePinTable(limit: 8)
        _ = table.pin(pin("mic", .mic, from: 4_000, to: 4_050), ring: ring())
        _ = table.pin(pin("remote", .remote, from: 4_000, to: 4_050), ring: ring())
        let revoked = table.revokeOverwritten(kind: .mic, captureEpoch: 1, oldestKept: 4_500)
        XCTAssertEqual(revokedIds(revoked), ["mic"])
        XCTAssertEqual(table.floor(kind: .remote, captureEpoch: 1), 4_000)
    }

    // Mutant: the write head of the new epoch revokes the pins that belong to the old epoch's own bookkeeping
    func testRevokingOverwrittenFramesLeavesOtherEpochsAlone() {
        var table = SourcePinTable(limit: 8)
        _ = table.pin(pin("old", from: 4_000, to: 4_050), ring: ring(epoch: 1))
        _ = table.pin(pin("new", from: 4_000, to: 4_050), ring: ring(epoch: 2))
        let revoked = table.revokeOverwritten(kind: .mic, captureEpoch: 2, oldestKept: 4_500)
        XCTAssertEqual(revokedIds(revoked), ["new"])
        XCTAssertEqual(table.floor(kind: .mic, captureEpoch: 1), 4_000)
    }

    // Mutant: a revoked pin stays in the table, so the same revocation is reported again and the slot is never freed
    func testARevokedPinIsGoneAndItsSlotIsFree() {
        var table = SourcePinTable(limit: 1)
        _ = table.pin(pin("a", from: 4_000, to: 4_050), ring: ring())
        XCTAssertEqual(revokedIds(table.revokeOverwritten(kind: .mic, captureEpoch: 1, oldestKept: 4_500)), ["a"])
        XCTAssertTrue(table.revokeOverwritten(kind: .mic, captureEpoch: 1, oldestKept: 4_500).isEmpty)
        XCTAssertNil(table.floor(kind: .mic, captureEpoch: 1))
        XCTAssertTrue(table.pin(pin("b", from: 4_600, to: 4_700), ring: ring()).ok)
    }

    // Mutant: revoking with nothing to revoke invents a revocation
    func testRevokingWhenNoPinIsPassedReturnsNothing() {
        var table = SourcePinTable(limit: 8)
        _ = table.pin(pin("a", from: 4_600, to: 4_700), ring: ring())
        XCTAssertTrue(table.revokeOverwritten(kind: .mic, captureEpoch: 1, oldestKept: 4_600).isEmpty)
        XCTAssertEqual(table.floor(kind: .mic, captureEpoch: 1), 4_600)
    }

    // MARK: revokeEpoch

    // Mutant: a new ring epoch keeps the pins of the old ring, which no longer hold any frames
    func testARecreatedRingRevokesThePinsOfOtherEpochsOfThatSourceLowestFirst() {
        var table = SourcePinTable(limit: 8)
        _ = table.pin(pin("later", from: 4_300, to: 4_400), ring: ring(epoch: 1))
        _ = table.pin(pin("earlier", from: 4_100, to: 4_200), ring: ring(epoch: 1))
        _ = table.pin(pin("current", from: 4_100, to: 4_200), ring: ring(epoch: 2))
        _ = table.pin(pin("remote", .remote, from: 4_100, to: 4_200), ring: ring(epoch: 1))
        let revoked = table.revokeEpoch(kind: .mic, keeping: 2)
        XCTAssertEqual(revokedIds(revoked), ["earlier", "later"])
        assertAllReasons(revoked, "source_epoch_changed")
        XCTAssertNil(table.floor(kind: .mic, captureEpoch: 1))
        XCTAssertEqual(table.floor(kind: .mic, captureEpoch: 2), 4_100)
        XCTAssertEqual(table.floor(kind: .remote, captureEpoch: 1), 4_100)
    }

    // Mutant: keeping an epoch revokes the pins of that very epoch
    func testKeepingTheOnlyEpochRevokesNothing() {
        var table = SourcePinTable(limit: 8)
        _ = table.pin(pin("a", from: 4_100, to: 4_200), ring: ring(epoch: 2))
        XCTAssertTrue(table.revokeEpoch(kind: .mic, keeping: 2).isEmpty)
        XCTAssertEqual(table.floor(kind: .mic, captureEpoch: 2), 4_100)
    }

    // MARK: release

    // Mutant: releasing everything leaves pins that hold the ring of a call that is over
    func testReleasingAllDropsEveryPinOfBothSourcesAndEpochs() {
        var table = SourcePinTable(limit: 2)
        _ = table.pin(pin("a", .mic, from: 4_100, to: 4_200), ring: ring(epoch: 1))
        _ = table.pin(pin("b", .remote, from: 4_100, to: 4_200), ring: ring(epoch: 2))
        _ = table.releaseAll()
        XCTAssertNil(table.floor(kind: .mic, captureEpoch: 1))
        XCTAssertNil(table.floor(kind: .remote, captureEpoch: 2))
        XCTAssertTrue(table.pin(pin("c", from: 4_100, to: 4_200), ring: ring()).ok)
        XCTAssertTrue(table.pin(pin("d", from: 4_300, to: 4_400), ring: ring()).ok)
    }

    // Mutant: the generation stays the same, so revocations computed for a worker that is gone reach the next worker
    func testReleasingAllAdvancesTheGenerationThatRevocationsAreMatchedTo() {
        var table = SourcePinTable(limit: 2)
        _ = table.pin(pin("a", from: 4_100, to: 4_200), ring: ring())
        let before = table.generation
        let revoked = table.revokeOverwritten(kind: .mic, captureEpoch: 1, oldestKept: 4_500)
        table.releaseAll()
        XCTAssertEqual(revokedIds(revoked), ["a"])
        XCTAssertEqual(table.generation, before + 1)
        table.releaseAll()
        XCTAssertEqual(table.generation, before + 2)
    }
}
