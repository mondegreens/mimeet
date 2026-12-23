import XCTest
import CAtomics
import CopilotKit
@testable import copilot_capture

/// A device simulated by pulling the lane's schedule and publishing progress, the way the render callback does.
final class SimulatedDeviceIntegrationTests: XCTestCase {
    private let format = PCMFormat(sampleRate: 48_000, channels: 1, encoding: .s16le)

    private func loadedParent(_ rig: PlaybackFixture, frames: Int = 14_400) throws -> ParentKey {
        let page = try rig.writePage("page-1", frames: frames)
        _ = rig.playback.accept(rig.block(first: 0, frames: Int64(frames), page: "page-1", file: page, format: format))
        for _ in 0..<6 {
            rig.clock.ns += 50_000_000
            _ = rig.playback.pump()
        }
        return try rig.key()
    }

    private func pullAsDevice(_ rig: PlaybackFixture, frames: Int) throws -> Int {
        let schedule = try XCTUnwrap(rig.playback.lanes.speak.schedule)
        var out = [Float](repeating: -7, count: frames * 4)
        let count = out.withUnsafeMutableBufferPointer { buffer in
            mc_voice_schedule_pull_selected(schedule, buffer.baseAddress, UInt32(frames), 1)
        }
        return Int(count)
    }

    private func publishAsDevice(_ rig: PlaybackFixture) {
        mc_lane_progress_publish(rig.playback.lanes.speak.progress, rig.clock.ns)
    }

    func testAParentThatTheDeviceStartedIsPartialWithFramesThatCannotBeRevoked() throws {
        let rig = try PlaybackFixture()
        let key = try loadedParent(rig)
        let pulled = try pullAsDevice(rig, frames: 960)
        XCTAssertEqual(pulled, 960, "the pump did not load the lane schedule")
        publishAsDevice(rig)
        let result = rig.playback.cancelStatus(key)
        XCTAssertEqual(result.status, .partial)
        XCTAssertGreaterThan(result.irrevocableFrames, 0)
        XCTAssertGreaterThan(result.fencedAtFrame, 0)
        XCTAssertEqual(rig.playback.unrenderedMs(.speak), 0)
        XCTAssertEqual(try pullAsDevice(rig, frames: 960), 0, "cancelled audio still reached the device")
    }

    func testAParentTheDeviceNeverTookIsStillZeroOutputEvenThoughItWasLoaded() throws {
        let rig = try PlaybackFixture()
        let key = try loadedParent(rig)
        let result = rig.playback.cancelStatus(key)
        XCTAssertEqual(result.status, .zeroOutput)
        XCTAssertEqual(result.irrevocableFrames, 0)
        XCTAssertEqual(try pullAsDevice(rig, frames: 960), 0)
    }

    func testFramesTheDeviceTookAfterTheLastPublicationAreReportedUncertainAndNotDiscarded() throws {
        let rig = try PlaybackFixture()
        let key = try loadedParent(rig)
        XCTAssertEqual(try pullAsDevice(rig, frames: 480), 480)
        publishAsDevice(rig)
        XCTAssertEqual(try pullAsDevice(rig, frames: 480), 480)
        let receipts = rig.playback.fenceAll(.graphRebuild, complete: true)
        XCTAssertEqual(receipts.count, 1)
        let receipt = try XCTUnwrap(receipts.first)
        XCTAssertEqual(receipt.parentKey, key)
        XCTAssertEqual(receipt.counters.deviceAcceptedThrough, 960)
        let uncertain = try XCTUnwrap(receipt.uncertain)
        XCTAssertFalse(uncertain.isEmpty)
        let discarded = try XCTUnwrap(receipt.discarded)
        XCTAssertFalse(discarded.isEmpty)
        XCTAssertGreaterThanOrEqual(discarded.first, uncertain.endExclusive, "discarded frames overlap uncertain ones")
        XCTAssertLessThanOrEqual(receipt.counters.renderedThrough, uncertain.first)
        XCTAssertEqual(discarded.endExclusive, receipt.counters.writtenThrough)
    }

    func testAFenceAfterTheDeviceTookEverythingDiscardsNothing() throws {
        let rig = try PlaybackFixture()
        let frames = 14_400
        _ = try loadedParent(rig, frames: frames)
        var taken = 0
        while taken < frames {
            var count = try pullAsDevice(rig, frames: 480)
            if count == 0 {
                rig.clock.ns += 50_000_000
                _ = rig.playback.pump()
                count = try pullAsDevice(rig, frames: 480)
            }
            if count == 0 { break }
            taken += count
            publishAsDevice(rig)
        }
        XCTAssertEqual(taken, frames)
        let receipt = try XCTUnwrap(rig.playback.fenceAll(.callEnd, complete: true).first)
        XCTAssertTrue(receipt.discarded?.isEmpty ?? true)
        XCTAssertEqual(receipt.counters.deviceAcceptedThrough, Int64(frames))
    }

    /// A phrase the lost worker never finished would otherwise hold the lane for the rest of the call, and with it the original.
    func testAnUnfinishedPhrasePlaysOutAndFreesTheLaneWhenTheWorkerIsLost() throws {
        for lost in [false, true] {
            let rig = try PlaybackFixture()
            _ = try loadedParent(rig, frames: 4_800)
            if lost { rig.playback.endOpenParents(.speak, reason: VoiceReason.workerLost.rawValue) }
            var drained = false
            for _ in 0..<40 {
                rig.clock.ns += 50_000_000
                for case .drained in rig.playback.pump() { drained = true }
                _ = try pullAsDevice(rig, frames: 480)
                publishAsDevice(rig)
            }
            XCTAssertEqual(drained, lost, lost ? "the lane never became free" : "a phrase still being generated was cut")
        }
    }

    /// Headphones changed in the middle of a phrase: the new ones play it from the first frame the old ones had not taken, to its end.
    func testAPhraseGoesOnToItsEndOnTheNewDeviceAfterARouteChange() throws {
        let frames = 24_000
        let rig = try PlaybackFixture()
        let page = try rig.writePage("page-1", frames: frames)
        _ = rig.playback.accept(rig.block(first: 0, frames: Int64(frames), page: "page-1", file: page, format: format))
        let end = ["parent_key": try rig.key().description, "final_frame_count": frames, "generation": "complete"] as [String: Any]
        rig.playback.parentEnd(try VoiceWire.decoder().decode(ParentEnd.self, from: JSONSerialization.data(withJSONObject: end)))
        var heard: [Float] = []
        func play(rounds: Int) throws {
            for _ in 0..<rounds {
                rig.clock.ns += 10_000_000
                _ = rig.playback.pump()
                let schedule = try XCTUnwrap(rig.playback.lanes.speak.schedule)
                var out = [Float](repeating: 0, count: 480 * 4)
                let count = out.withUnsafeMutableBufferPointer { mc_voice_schedule_pull_selected(schedule, $0.baseAddress, 480, 1) }
                heard += out.prefix(Int(count))
                publishAsDevice(rig)
            }
        }
        try play(rounds: 10)
        XCTAssertGreaterThan(heard.count, 0)
        XCTAssertLessThan(heard.count, frames)
        _ = try rig.playback.prepareOutput(lane: .speak, rate: 48_000, latencyNs: 10_000_000, epoch: 2)
        try play(rounds: 60)
        XCTAssertEqual(heard.count, frames, "part of the phrase was lost or said twice")
        let wrong = heard.enumerated().first { abs($0.element - Float(100 + $0.offset) / 32_768) > 1e-4 }
        XCTAssertNil(wrong, "the phrase did not go on from where the old device stopped")
    }
}
