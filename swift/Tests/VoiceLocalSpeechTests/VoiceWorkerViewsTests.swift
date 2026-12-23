import XCTest
import CopilotKit
@testable import copilot_localspeech

/// The views the voice worker hands to local speech: only the 16 kHz converted view of each source, bound to the ring epoch that
/// local speech reads at that moment.
final class VoiceWorkerViewsTests: XCTestCase {
    // Mutant: the master view is kept, so local speech would read positions of another sample rate
    func testOnlyAConvertedSixteenKilohertzViewWithAParentIsKept() {
        let views = boundViews([TestRefs.master(.mic), TestRefs.convertedAt48k(.mic), TestRefs.orphan(.mic), TestRefs.local(.mic)])
        XCTAssertEqual(views.byKind.count, 1)
        let kept = views.byKind[.mic]
        XCTAssertNotNil(kept)
        if let kept {
            XCTAssertTrue(holds(kept, string: TestRefs.localViewId(.mic)))
        }
    }

    // Mutant: a converted view whose rate is not 16 kHz is kept
    func testAConvertedViewAtAnotherRateIsNotKept() {
        let views = boundViews([TestRefs.convertedAt48k(.remote)])
        XCTAssertNil(views.byKind[.remote])
        XCTAssertTrue(views.byKind.isEmpty)
    }

    // Mutant: a 16 kHz view with no parent is kept, so its positions cannot be traced to the master
    func testASixteenKilohertzViewWithNoParentIsNotKept() {
        let views = boundViews([TestRefs.orphan(.mic)])
        XCTAssertTrue(views.byKind.isEmpty)
    }

    // Mutant: the views of both sources are bound to one ring epoch
    func testEachViewIsBoundToTheRingEpochOfItsOwnSource() {
        let views = boundViews([TestRefs.local(.mic), TestRefs.local(.remote)])
        XCTAssertEqual(views.byKind.count, 2)
        guard let mic = views.byKind[.mic], let remote = views.byKind[.remote] else {
            return XCTFail("a view of a source was dropped")
        }
        XCTAssertTrue(holds(mic, integer: 7_654))
        XCTAssertFalse(holds(mic, integer: 8_765))
        XCTAssertTrue(holds(remote, integer: 8_765))
        XCTAssertFalse(holds(remote, integer: 7_654))
    }

    // Mutant: a source whose ring is not open is bound to epoch zero and later served from a ring that does not exist
    func testASourceWithNoOpenRingIsNotBound() {
        var views = VoiceWorkerViews()
        views.replace([TestRefs.local(.mic), TestRefs.local(.remote)], ringEpoch: { kind in kind == .mic ? 7_654 : nil })
        XCTAssertNotNil(views.byKind[.mic])
        XCTAssertNil(views.byKind[.remote])
    }

    // Mutant: a view given before its ring was open is never bound, so the worker's spans for it are refused for the whole call
    func testAViewGivenBeforeItsRingIsBoundAtFirstUseToTheRingThenOpen() {
        var views = VoiceWorkerViews()
        views.replace([TestRefs.local(.remote)], ringEpoch: { _ in nil })
        XCTAssertNil(views.bound(.remote, ringEpoch: { _ in nil }))
        guard let bound = views.bound(.remote, ringEpoch: { _ in 8_765 }) else { return XCTFail("the view was not bound once its ring opened") }
        XCTAssertTrue(holds(bound, integer: 8_765))
        XCTAssertEqual(views.byKind[.remote], bound)
        XCTAssertTrue(views.pending.isEmpty)
        XCTAssertEqual(views.bound(.remote, ringEpoch: { _ in 9_999 }), bound, "a bound view keeps the ring epoch it was bound under")
    }

    // Mutant: replacing the views merges them with the earlier ones, so a view the worker withdrew is still served
    func testReplacingTheViewsForgetsTheEarlierOnes() {
        var views = boundViews([TestRefs.local(.mic), TestRefs.local(.remote)])
        views.replace([TestRefs.local(.remote)], ringEpoch: { _ in 9_001 })
        XCTAssertNil(views.byKind[.mic])
        guard let remote = views.byKind[.remote] else { return XCTFail("the remote view was dropped") }
        XCTAssertTrue(holds(remote, integer: 9_001))
        XCTAssertFalse(holds(remote, integer: 8_765))
    }

    // Mutant: an empty replacement is ignored, so the worker cannot withdraw its views
    func testReplacingWithNoViewsLeavesNoViews() {
        var views = boundViews([TestRefs.local(.mic)])
        views.replace([], ringEpoch: { _ in 7_654 })
        XCTAssertTrue(views.byKind.isEmpty)
    }
}
