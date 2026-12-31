import XCTest
import CAtomics
@testable import copilot_capture

/// The original keeps flowing at the output clock whether or not it is audible, and a program that is not selected
/// never moves.
final class OriginalQueueConsumptionTests: XCTestCase {
    private var fixture: HubFixture!

    override func setUpWithError() throws {
        fixture = try HubFixture()
    }

    override func tearDown() {
        fixture = nil
    }

    func testTenMinutesOfInterpretedListenNeverFillsTheOriginalQueue() throws {
        try fixture.setListen(interpretedProgram())
        let block = fixture.constant(0.25)
        for _ in 0..<60_000 {
            fixture.pushOriginal(block)
            fixture.renderListenInPlace()
        }
        XCTAssertEqual(fixture.refusedPushes, 0)
    }

    func testListenOffAfterInterpretedPlaysTheLiveOriginalNotAnythingQueuedEarlier() throws {
        try fixture.setListen(interpretedProgram())
        fixture.startParent(on: fixture.listenSchedule, value: 0.5, frames: 48_000)
        for block in 0..<10 {
            fixture.pushOriginal(fixture.ramp(from: block * HubFixture.frames))
            _ = fixture.renderListen()
        }
        try fixture.setListen(originalProgram())
        fixture.pushOriginal(fixture.ramp(from: 10 * HubFixture.frames))
        let heard = fixture.renderListen()
        assertSamples(heard, fixture.ramp(from: 10 * HubFixture.frames), "live original")
    }

    func testAnEmptyOriginalQueueRendersSilenceAndNeverRepeatsStaleAudio() throws {
        try fixture.setListen(originalProgram())
        let first = fixture.ramp(from: 0, count: 100)
        fixture.pushOriginal(first)
        let block = fixture.renderListen()
        assertSamples(Array(block.prefix(100)), first, "the audio that was queued")
        XCTAssertTrue(block.dropFirst(100).allSatisfy { $0 == 0 }, "the shortfall was not silence")
        XCTAssertTrue(fixture.renderListen().allSatisfy { $0 == 0 }, "stale audio was repeated")
        let fresh = fixture.ramp(from: 5_000)
        fixture.pushOriginal(fresh)
        assertSamples(fixture.renderListen(), fresh, "fresh audio")
    }

    func testAnUnselectedListenScheduleKeepsItsAudioWhileTheOriginalPlays() throws {
        try fixture.setListen(originalProgram())
        fixture.startParent(on: fixture.listenSchedule, value: 0.5, frames: 2 * HubFixture.frames)
        for _ in 0..<3 {
            fixture.pushOriginal(fixture.constant(0.25))
            assertAll(fixture.renderListen(), equal: 0.25)
        }
        try fixture.setListen(interpretedProgram())
        assertAll(fixture.renderListen(), equal: 0.5, "first block of the interpreted program")
        assertAll(fixture.renderListen(), equal: 0.5, "second block of the interpreted program")
        assertAll(fixture.renderListen(), equal: 0, "after the interpreted program ended")
    }

    func testAnUnselectedSpeakScheduleKeepsItsAudioWhileOwnPlays() throws {
        try fixture.setSpeak(ownProgram())
        fixture.startParent(on: fixture.speakSchedule, value: 0.75, frames: 2 * HubFixture.frames)
        for _ in 0..<3 {
            fixture.pushOwn(fixture.constant(0.125))
            assertAll(fixture.renderSpeak(), equal: 0.125)
        }
        try fixture.setSpeak(translatedProgram())
        assertAll(fixture.renderSpeak(), equal: 0.75, "first block of the translation")
        assertAll(fixture.renderSpeak(), equal: 0.75, "second block of the translation")
        assertAll(fixture.renderSpeak(), equal: 0, "after the translation ended")
    }

    /// The headphones' own block size reaches the bridge that feeds them, and from then on nothing is missing in what they play.
    func testABlockSizeLargerThanTheFirstLeadIsLearntFromTheDeviceItself() throws {
        let fixture = try HubFixture()
        let hub = try XCTUnwrap(fixture.hub)
        let bridge = try ClockBridge(name: "original", config: .init(inputRate: 48_000, outputRate: 48_000, leadMs: 40, fifoMs: 500, reserveMs: 100))
        hub.attach(original: bridge.queue, own: nil, listenSchedule: nil, speakSchedule: nil)
        hub.setListenProgram(.original)
        let blockFrames = 4096, call = [Float](repeating: 0.5, count: 512), output = RenderBuffer(frames: blockFrames)
        var silent = 0
        for block in 0..<100 {
            for part in 0..<(blockFrames / call.count) {
                _ = call.withUnsafeBufferPointer { bridge.write($0.baseAddress!, count: call.count) }
                bridge.coverPull(hub.listenPullFrames)
                bridge.pump(now: 5_000_000_000 + UInt64(block * 8 + part) * 10_666_667)
            }
            output.reset()
            hub.renderListen(frames: UInt32(blockFrames), hostNs: 5_000_000_000 + UInt64(block + 1) * 85_333_333, data: output.list)
            if block >= 10 { silent += output.samples.filter { $0 == 0 }.count }
        }
        XCTAssertEqual(hub.listenPullFrames, UInt64(blockFrames))
        XCTAssertEqual(silent, 0, "the headphones played silence inside the other side's voice")
    }

    /// The speed the headphones are fed at is timed from this pair: the frames taken before the latest callback, and its time.
    func testTheGraphCountsWhatTheHeadphonesTake() throws {
        let fixture = try HubFixture()
        XCTAssertNil(fixture.hub?.listenTook)
        for _ in 0..<5 { fixture.renderListenInPlace() }
        XCTAssertEqual(fixture.hub?.listenTook, .init(ns: fixture.hostNs, frames: UInt64(4 * HubFixture.frames)))
    }
}
