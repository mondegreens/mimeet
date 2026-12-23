import XCTest
import CopilotKit
@testable import copilot_capture

/// The talk key's interval: one per press, closed once by the release or the hold timeout, and a release that comes after the
/// timeout still learns where the command audio ended.
final class TalkKeyHoldTests: XCTestCase {
    private func opened(_ generation: Int64, first: Int64 = 1_000) -> CommandInterval {
        CommandInterval(commandGeneration: generation, callId: "call-1", captureEpoch: 1, first: first, endExclusive: nil,
                        startHostNs: HostNs(5_000_000_000), endHostNs: nil)
    }

    // Mutant: a repeated press opens a second interval while one is held
    func testAPressWhileHeldAnswersTheHeldInterval() {
        var hold = TalkKeyHold()
        XCTAssertNil(hold.press())
        hold.opened(opened(1))
        XCTAssertEqual(hold.press()?.commandGeneration, 1)
        XCTAssertEqual(hold.held?.commandGeneration, 1)
    }

    // Mutant: a release closes the interval twice, or a second release reopens or repeats it
    func testAReleaseClosesTheIntervalOnceAtItsEnd() {
        var hold = TalkKeyHold()
        hold.opened(opened(1))
        let closed = hold.close(end: 4_000, endHostNs: HostNs(5_100_000_000))
        XCTAssertEqual(closed?.endExclusive, 4_000)
        XCTAssertEqual(closed?.endHostNs, HostNs(5_100_000_000))
        XCTAssertNil(hold.held)
        XCTAssertNil(hold.close(end: 5_000, endHostNs: HostNs(5_200_000_000)))
        XCTAssertNil(hold.lateRelease())
    }

    // Mutant: an interval ends before it starts when the mapped end sample lies before the press
    func testAnIntervalNeverEndsBeforeItsFirstSample() {
        var hold = TalkKeyHold()
        hold.opened(opened(1, first: 1_000))
        XCTAssertEqual(hold.close(end: 900, endHostNs: HostNs(5_100_000_000))?.endExclusive, 1_000)
    }

    // Mutant: a release after the hold timeout gets no interval, so the worker never learns where the command audio ended
    func testAReleaseAfterTheTimeoutIsAnsweredWithTheIntervalTheTimeoutClosedOnce() {
        var hold = TalkKeyHold()
        hold.opened(opened(3))
        guard let closed = hold.close(end: 9_000, endHostNs: HostNs(6_000_000_000)) else { return XCTFail("nothing was held") }
        hold.recordTimeout(closed)
        XCTAssertEqual(hold.lateRelease(), closed)
        XCTAssertNil(hold.lateRelease())
    }

    // Mutant: an old timed-out interval answers the release of a later press
    func testANewPressForgetsAnIntervalAnEarlierTimeoutClosed() {
        var hold = TalkKeyHold()
        hold.opened(opened(3))
        guard let closed = hold.close(end: 9_000, endHostNs: HostNs(6_000_000_000)) else { return XCTFail("nothing was held") }
        hold.recordTimeout(closed)
        XCTAssertNil(hold.press())
        XCTAssertNil(hold.lateRelease())
    }
}
