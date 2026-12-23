import XCTest
import CopilotKit
@testable import copilot_capture

/// What capture reports when the output stops: the rendered prefix, the discarded suffix and the uncertain remainder are
/// kept apart, a fence is a real fence, and a route change keeps the PCM it already holds.
final class PlaybackFenceIntegrationTests: XCTestCase {
    private func queuedParent(_ rig: PlaybackFixture, parent: String = "parent-1", frames: Int = 4_800) throws -> ParentKey {
        let page = try rig.writePage("page-" + parent, frames: frames)
        _ = rig.playback.accept(rig.block(parent: parent, first: 0, frames: Int64(frames), page: "page-" + parent, file: page))
        return try rig.key(parent: parent)
    }

    func testAPrivacyStopReportsTheRenderedPrefixAndTheDiscardedSuffixApart() throws {
        let rig = try PlaybackFixture()
        let key = try queuedParent(rig)
        let receipts = rig.playback.fenceAll(.privacyStop, complete: true)
        XCTAssertEqual(receipts.count, 1)
        let receipt = try XCTUnwrap(receipts.first)
        XCTAssertEqual(receipt.kind, .terminal)
        XCTAssertEqual(receipt.parentKey, key)
        XCTAssertTrue(receipt.isCoherent)
        XCTAssertEqual(receipt.fence.kind, .privacyStop)
        XCTAssertTrue(receipt.fence.complete)
        XCTAssertEqual(receipt.counters.writtenThrough, 4_800)
        XCTAssertEqual(receipt.counters.renderedThrough, 0)
        XCTAssertEqual(receipt.discarded, SampleRange(first: 0, endExclusive: 4_800))
        XCTAssertEqual(receipt.callId, PlaybackFixture.callId)
        XCTAssertEqual(receipt.captureInstance, receipt.originCaptureInstance)
    }

    func testNothingThatNoCallbackTookIsReportedAsUncertain() throws {
        let rig = try PlaybackFixture()
        _ = try queuedParent(rig)
        rig.clock.ns += 300_000_000
        _ = rig.playback.pump()
        let receipt = try XCTUnwrap(rig.playback.fenceAll(.graphRebuild, complete: true).first)
        XCTAssertTrue(receipt.uncertain?.isEmpty ?? true, "\(String(describing: receipt.uncertain))")
        XCTAssertEqual(receipt.counters.deviceAcceptedThrough, 0)
        XCTAssertEqual(receipt.counters.renderedThrough, 0)
        XCTAssertEqual(receipt.discarded, SampleRange(first: 0, endExclusive: 4_800))
    }

    func testEveryStopKindIsReportedWithItsOwnFenceKind() throws {
        let kinds: [FenceKind] = [.graphRebuild, .privacyStop, .callEnd, .deviceRetired, .captureExit]
        for kind in kinds {
            let rig = try PlaybackFixture()
            _ = try queuedParent(rig)
            let receipts = rig.playback.fenceAll(kind, complete: true)
            XCTAssertEqual(receipts.count, 1, kind.rawValue)
            XCTAssertEqual(receipts.first?.fence.kind, kind, kind.rawValue)
            XCTAssertNotEqual(receipts.first?.fence.kind, FenceKind.none, kind.rawValue)
        }
    }

    func testEveryParentGetsItsOwnReceiptWithItsOwnIdentity() throws {
        let rig = try PlaybackFixture()
        let first = try queuedParent(rig, parent: "parent-1", frames: 2_400)
        let second = try queuedParent(rig, parent: "parent-2", frames: 1_200)
        let receipts = rig.playback.fenceAll(.callEnd, complete: true)
        XCTAssertEqual(Set(receipts.map { $0.parentKey }), [first, second])
        XCTAssertEqual(Set(receipts.map { $0.receiptId }).count, 2)
        let byKey = Dictionary(uniqueKeysWithValues: receipts.map { ($0.parentKey, $0) })
        XCTAssertEqual(byKey[first]?.discarded, SampleRange(first: 0, endExclusive: 2_400))
        XCTAssertEqual(byKey[second]?.discarded, SampleRange(first: 0, endExclusive: 1_200))
    }

    func testAFenceWithNothingQueuedReportsNothing() throws {
        let rig = try PlaybackFixture()
        XCTAssertTrue(rig.playback.fenceAll(.callEnd, complete: true).isEmpty)
    }

    func testARouteChangeKeepsTheKnownPcmAndRaisesNoFault() throws {
        let rig = try PlaybackFixture()
        let key = try queuedParent(rig)
        let before = rig.playback.unrenderedMs(.speak)
        XCTAssertGreaterThan(before, 0)
        let events = try rig.playback.prepareOutput(lane: .speak, rate: 44_100, latencyNs: 20_000_000, epoch: 2)
        let faulted = events.contains(where: { event -> Bool in
            if case .fault = event { return true }
            return false
        })
        XCTAssertFalse(faulted)
        XCTAssertEqual(rig.written(key), 4_800)
        XCTAssertEqual(rig.playback.unrenderedMs(.speak), before)
    }
}
