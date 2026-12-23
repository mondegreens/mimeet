import XCTest
import CopilotKit
@testable import copilot_capture

/// Blocks described by the worker are accepted once, refused when they conflict or point outside the spool, and never
/// turn a missing or short file into audio.
final class PlaybackBlockTests: XCTestCase {
    private func fixture() throws -> PlaybackFixture { try PlaybackFixture() }

    /// The worker opened the phrase before the headphones changed; refusing it would lose what was said.
    func testAPhraseOpenedBeforeTheOutputChangedPlaysOnTheCurrentOutput() throws {
        let rig = try PlaybackFixture(epoch: 2)
        let page = try rig.writePage("page-1", frames: 2_400)
        XCTAssertEqual(rig.playback.accept(rig.block(first: 0, frames: 2_400, page: "page-1", file: page, epoch: 1)), .accepted)
        XCTAssertEqual(rig.written(try rig.key(epoch: 1)), 2_400)
    }

    func testAContiguousBlockInTheLaneSpoolIsAcceptedAndCounted() throws {
        let rig = try fixture()
        let key = try rig.key()
        let page = try rig.writePage("page-1", frames: 4_800)
        _ = rig.playback.accept(rig.block(first: 0, frames: 2_400, page: "page-1", file: page))
        XCTAssertEqual(rig.written(key), 2_400)
        _ = rig.playback.accept(rig.block(first: 2_400, frames: 2_400, page: "page-1", file: page, offset: 4_800, predecessor: 0))
        XCTAssertEqual(rig.written(key), 4_800)
    }

    func testTheSameBlockSentAgainReturnsTheExistingStateAndEnqueuesNothingTwice() throws {
        let rig = try fixture()
        let key = try rig.key()
        let page = try rig.writePage("page-1", frames: 2_400)
        let block = rig.block(first: 0, frames: 2_400, page: "page-1", file: page)
        _ = rig.playback.accept(block)
        let queuedBefore = rig.playback.unrenderedMs(.speak)
        XCTAssertGreaterThan(queuedBefore, 0)
        _ = rig.playback.accept(block)
        _ = rig.playback.accept(block)
        XCTAssertEqual(rig.written(key), 2_400)
        XCTAssertEqual(rig.playback.unrenderedMs(.speak), queuedBefore)
        XCTAssertEqual(rig.playback.inventory().count, 1)
    }

    /// The worker must learn that a phrase already stopped takes no more sound; taken silently, the rest would never be heard or marked.
    func testAStoppedPhraseTakesNoMoreSoundAndSaysSo() throws {
        let rig = try fixture()
        let page = try rig.writePage("page-1", frames: 4_800)
        XCTAssertEqual(rig.playback.accept(rig.block(first: 0, frames: 2_400, page: "page-1", file: page)), .accepted)
        _ = rig.playback.cancelStatus(try rig.key())
        let late = rig.playback.accept(rig.block(first: 2_400, frames: 2_400, page: "page-1", file: page, offset: 4_800, predecessor: 0))
        XCTAssertEqual(late, .rejected(VoiceReason.staleGeneration.rawValue))
    }

    func testAnOverlappingBlockWithDifferentBytesIsAPcmConflictAndAddsNothing() throws {
        let rig = try fixture()
        let key = try rig.key()
        let page = try rig.writePage("page-1", frames: 2_400)
        let other = try rig.writePage("page-2", frames: 2_400, startValue: 9_000)
        _ = rig.playback.accept(rig.block(first: 0, frames: 2_400, page: "page-1", file: page))
        let queuedBefore = rig.playback.unrenderedMs(.speak)
        let overlapping = rig.playback.accept(rig.block(first: 1_200, frames: 2_400, page: "page-2", file: other, predecessor: 0))
        XCTAssertTrue(normalized(overlapping).contains("conflict"), "\(overlapping)")
        XCTAssertEqual(rig.written(key), 2_400)
        XCTAssertEqual(rig.playback.unrenderedMs(.speak), queuedBefore)
    }

    func testTheSameRangeFromDifferentBytesIsAPcmConflict() throws {
        let rig = try fixture()
        let key = try rig.key()
        let page = try rig.writePage("page-1", frames: 2_400)
        let other = try rig.writePage("page-2", frames: 2_400, startValue: 9_000)
        _ = rig.playback.accept(rig.block(first: 0, frames: 2_400, page: "page-1", file: page))
        let conflicting = rig.playback.accept(rig.block(first: 0, frames: 2_400, page: "page-2", file: other))
        XCTAssertTrue(normalized(conflicting).contains("conflict"), "\(conflicting)")
        XCTAssertEqual(rig.written(key), 2_400)
    }

    func testAPageOutsideTheLaneSpoolIsRefused() throws {
        let rig = try fixture()
        let key = try rig.key()
        let outside = try rig.writePage("elsewhere", frames: 2_400, directory: rig.root)
        _ = rig.playback.accept(rig.block(first: 0, frames: 2_400, page: "elsewhere", file: outside))
        XCTAssertEqual(rig.written(key), 0)
        XCTAssertEqual(rig.playback.unrenderedMs(.speak), 0)
    }

    func testAPathThatClimbsOutOfTheSpoolIsRefused() throws {
        let rig = try fixture()
        let key = try rig.key()
        _ = try rig.writePage("elsewhere", frames: 2_400, directory: rig.root)
        let climbing = rig.spoolDirectory + "/../../../../../elsewhere.pcm"
        _ = rig.playback.accept(rig.block(first: 0, frames: 2_400, page: "elsewhere", file: climbing))
        XCTAssertEqual(rig.written(key), 0)
    }

    func testASymbolicLinkInsideTheSpoolIsNotFollowed() throws {
        let rig = try fixture()
        let key = try rig.key()
        let outside = try rig.writePage("elsewhere", frames: 2_400, directory: rig.root)
        let link = rig.spoolDirectory + "/linked.pcm"
        try FileManager.default.createSymbolicLink(atPath: link, withDestinationPath: outside)
        _ = rig.playback.accept(rig.block(first: 0, frames: 2_400, page: "linked", file: link))
        XCTAssertEqual(rig.written(key), 0)
    }

    func testAFileShorterThanItsDescriptorIsRefusedAsAShortRead() throws {
        let rig = try fixture()
        let key = try rig.key()
        let page = try rig.writePage("page-1", frames: 100)
        let result = rig.playback.accept(rig.block(first: 0, frames: 2_400, page: "page-1", file: page))
        let text = normalized(result) + rig.faults().map { normalized($0) }.joined()
        XCTAssertTrue(text.contains("shortread"), text)
        XCTAssertEqual(rig.written(key), 0)
        XCTAssertEqual(rig.playback.unrenderedMs(.speak), 0)
    }

    func testAMissingFileIsRefusedAsUnavailableAndNeverTurnedIntoSilence() throws {
        let rig = try fixture()
        let key = try rig.key()
        let missing = rig.spoolDirectory + "/missing.pcm"
        let result = rig.playback.accept(rig.block(first: 0, frames: 2_400, page: "missing", file: missing))
        let text = normalized(result) + rig.faults().map { normalized($0) }.joined()
        XCTAssertTrue(text.contains("unavailable"), text)
        XCTAssertEqual(rig.written(key), 0)
        XCTAssertEqual(rig.playback.unrenderedMs(.speak), 0)
    }

    func testABlockReadsOnlyTheBytesItDescribes() throws {
        let rig = try fixture()
        let key = try rig.key()
        let page = try rig.writePage("page-1", frames: 4_800)
        _ = rig.playback.accept(rig.block(first: 0, frames: 1_200, page: "page-1", file: page, offset: 2_400))
        XCTAssertEqual(rig.written(key), 1_200)
    }

    func testTheDecoderReadsSixteenBitAndFloatFramesAtTheirTrueScale() {
        let mono16 = PCMFormat(sampleRate: 24_000, channels: 1, encoding: .s16le)
        let decoded16 = VoicePlayback.decode([0x00, 0x40, 0x00, 0x80, 0x00, 0x00], format: mono16)
        XCTAssertEqual(decoded16.count, 3)
        XCTAssertEqual(decoded16[0], 0.5, accuracy: 1e-4)
        XCTAssertEqual(decoded16[1], -1.0, accuracy: 1e-4)
        XCTAssertEqual(decoded16[2], 0, accuracy: 1e-6)
        let stereoFloat = PCMFormat(sampleRate: 48_000, channels: 2, encoding: .f32le)
        // one stereo frame, left 0.25 and right -0.5, is one mono frame at their mean
        XCTAssertEqual(VoicePlayback.decode([0x00, 0x00, 0x80, 0x3E, 0x00, 0x00, 0x00, 0xBF], format: stereoFloat), [-0.125])
    }
}
