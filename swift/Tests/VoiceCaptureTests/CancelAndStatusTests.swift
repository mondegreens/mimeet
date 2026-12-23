import XCTest
import CopilotKit
@testable import copilot_capture

/// Capture answers "was anything of this parent heard" in one step, and only an answer of nothing rendered allows a retry.
final class CancelAndStatusTests: XCTestCase {
    private func queuedParent(_ rig: PlaybackFixture, parent: String = "parent-1", frames: Int = 2_400) throws -> ParentKey {
        let page = try rig.writePage("page-" + parent, frames: frames)
        _ = rig.playback.accept(rig.block(parent: parent, first: 0, frames: Int64(frames), page: "page-" + parent, file: page))
        return try rig.key(parent: parent)
    }

    func testACancelBeforeAnythingWasRenderedIsZeroOutputWithNothingIrrevocable() throws {
        let rig = try PlaybackFixture()
        let key = try queuedParent(rig)
        XCTAssertGreaterThan(rig.playback.unrenderedMs(.speak), 0)
        let result = rig.playback.cancelStatus(key)
        XCTAssertEqual(result.parentKey, key)
        XCTAssertEqual(result.status, .zeroOutput)
        XCTAssertEqual(result.irrevocableFrames, 0)
        XCTAssertEqual(result.fencedAtFrame, 0)
        XCTAssertTrue(result.effectStateRevoked)
        XCTAssertEqual(rig.playback.unrenderedMs(.speak), 0)
    }

    func testAudioAlreadyMovedToTheDeviceQueueIsStillRevokedBeforeAnyCallbackTookIt() throws {
        let rig = try PlaybackFixture()
        let key = try queuedParent(rig)
        rig.clock.ns += 200_000_000
        _ = rig.playback.pump()
        let result = rig.playback.cancelStatus(key)
        XCTAssertEqual(result.status, .zeroOutput)
        XCTAssertEqual(result.irrevocableFrames, 0)
        XCTAssertEqual(rig.playback.unrenderedMs(.speak), 0)
    }

    func testAskingAgainGivesTheSameAnswer() throws {
        let rig = try PlaybackFixture()
        let key = try queuedParent(rig)
        let first = rig.playback.cancelStatus(key)
        let second = rig.playback.cancelStatus(key)
        XCTAssertEqual(first, second)
    }

    func testAParentCaptureNeverSawIsUnknownSoItIsNotRetriedBlindly() throws {
        let rig = try PlaybackFixture()
        let result = rig.playback.cancelStatus(try rig.key(parent: "never-seen"))
        XCTAssertEqual(result.status, .unknown)
        XCTAssertNotEqual(result.status, .zeroOutput)
    }

    func testCancellingOneParentLeavesTheOtherParentQueued() throws {
        let rig = try PlaybackFixture()
        let first = try queuedParent(rig, parent: "parent-1")
        let second = try queuedParent(rig, parent: "parent-2")
        let both = rig.playback.unrenderedMs(.speak)
        _ = rig.playback.cancelStatus(first)
        let remaining = rig.playback.unrenderedMs(.speak)
        XCTAssertGreaterThan(remaining, 0)
        XCTAssertLessThan(remaining, both)
        XCTAssertEqual(rig.written(second), 2_400)
    }
}
