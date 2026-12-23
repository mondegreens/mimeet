import XCTest
import CAtomics
import CopilotKit
@testable import copilot_capture

/// What the device receives and what capture reports once a parent has been played, with the render callback simulated by
/// pulling the lane's schedule and publishing its progress.
final class PlaybackSettleTests: XCTestCase {
    private let format48k = PCMFormat(sampleRate: 48_000, channels: 1, encoding: .s16le)

    private struct Playout {
        var pulled: [Float] = []
        var terminals: [PlaybackReceipt] = []
    }

    /// Queues one finished parent of `frames` frames at `format`, then plays it out through the simulated device.
    private func playOut(_ rig: PlaybackFixture, frames: Int, format: PCMFormat, epoch: Int64 = 1, speed: Double? = nil) throws -> Playout {
        let page = try rig.writePage("page-1", frames: frames)
        XCTAssertEqual(rig.playback.accept(rig.block(first: 0, frames: Int64(frames), page: "page-1", file: page, epoch: epoch, format: format), speed: speed),
                       .accepted)
        let end = try VoiceWire.decode(ParentEnd.self, fromObject: ["parent_key": try rig.key(epoch: epoch).text,
                                                                     "final_frame_count": frames, "generation": "complete"])
        rig.playback.parentEnd(end)
        let schedule = try XCTUnwrap(rig.playback.lanes.speak.schedule)
        var out = Playout()
        for _ in 0..<80 {
            rig.clock.ns += 50_000_000
            for event in rig.playback.pump() {
                if case let .terminal(receipt) = event { out.terminals.append(receipt) }
            }
            var block = [Float](repeating: 0, count: 480)
            let count = Int(block.withUnsafeMutableBufferPointer { mc_voice_schedule_pull_selected(schedule, $0.baseAddress, 480, 1) })
            out.pulled += block.prefix(count)
            mc_lane_progress_publish(rig.playback.lanes.speak.progress, rig.clock.ns)
        }
        return out
    }

    /// A phrase that played to its end is reported as completed with no fence; a cancel fence on it would tell the worker the phrase
    /// was stopped and make it retry or discard speech that was heard.
    func testAParentThatPlayedOutIsSettledWithNoFence() throws {
        let rig = try PlaybackFixture()
        let played = try playOut(rig, frames: 4_800, format: format48k)
        XCTAssertEqual(played.pulled.count, 4_800)
        let receipt = try XCTUnwrap(played.terminals.first)
        XCTAssertEqual(played.terminals.count, 1)
        XCTAssertEqual(receipt.fence.kind, FenceKind.none)
        XCTAssertTrue(receipt.fence.complete)
        XCTAssertEqual(receipt.counters.renderedThrough, 4_800)
    }

    /// The worker gives each phrase its own speed, so the voice keeps the pace of the person it speaks for; ignored, the voice falls
    /// further behind with every phrase. The receipt still counts the phrase's own frames, all of them.
    func testAPhraseIsPlayedAtTheSpeedItCameWith() throws {
        let rig = try PlaybackFixture()
        let played = try playOut(rig, frames: 24_000, format: format48k, speed: 1.2)
        XCTAssertLessThanOrEqual(abs(played.pulled.count - 20_000), 2, "the device received \(played.pulled.count) frames")
        XCTAssertEqual(played.terminals.first?.counters.renderedThrough, 24_000)
        XCTAssertEqual(try playOut(PlaybackFixture(), frames: 4_800, format: format48k).pulled.count, 4_800, "a phrase without a speed")
    }

    /// Starting a phrase with a speed happens under the lock the recording also needs: it must take far less than the sound it holds.
    func testStartingAPhraseWithASpeedIsQuick() throws {
        _ = try SpeedEffect(speed: 1.15, rate: 48_000)
        let started = Date()
        for _ in 0..<20 { _ = try SpeedEffect(speed: 1.15, rate: 48_000) }
        XCTAssertLessThan(Date().timeIntervalSince(started) / 20, 0.05)
        print("speed effect start: \(Int(Date().timeIntervalSince(started) / 20 * 1_000_000)) us")
    }

    /// A phrase at 48 kHz on a 44.1 kHz output is converted to the device rate; handed over unconverted it would play about nine
    /// percent too slow and too low.
    func testAParentAtAnotherRateThanTheDeviceIsConvertedToTheDeviceRate() throws {
        let rig = try PlaybackFixture()
        _ = try rig.playback.prepareOutput(lane: .speak, rate: 44_100, latencyNs: 10_000_000, epoch: 2)
        let played = try playOut(rig, frames: 4_800, format: format48k, epoch: 2)
        let expected = 4_800 * 44_100 / 48_000
        XCTAssertLessThanOrEqual(abs(played.pulled.count - expected), 2, "the device received \(played.pulled.count) frames, expected \(expected)")
    }
}
