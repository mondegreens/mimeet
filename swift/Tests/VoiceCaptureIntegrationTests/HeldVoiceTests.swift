import XCTest
import CAtomics
import CopilotKit
@testable import copilot_capture

/// A translated voice gives way when the one who listens to it begins to speak. Failures they meet: the voice breaks off in the middle of a
/// word with a click; words are lost when it goes on; it never goes on, or stays quiet; it jumps between loud and quiet; the person's own
/// microphone, the original or the other direction's voice gives way with it.
final class HeldVoiceTests: XCTestCase {
    private var fixture: HubFixture!

    override func setUpWithError() throws { fixture = try HubFixture() }
    override func tearDown() { fixture = nil }

    /// Words of a rising level with a silent gap after each, so that every sample tells its place.
    private func words(_ count: Int, blocks: Int, gap: Int) -> [Float] {
        (0..<count).flatMap { word -> [Float] in
            (0..<blocks * HubFixture.frames).map { 0.2 + Float(word * blocks * HubFixture.frames + $0) / 1_000_000 } + [Float](repeating: 0, count: gap * HubFixture.frames)
        }
    }
    private func queue(_ samples: [Float], on schedule: OpaquePointer? = nil) {
        let schedule = schedule ?? fixture.speakSchedule
        let ticket = UInt64(mc_voice_schedule_prepare(schedule))
        XCTAssertEqual(samples.withUnsafeBufferPointer { mc_voice_schedule_push(schedule, ticket, 0, $0.baseAddress, UInt32(samples.count)) }, 1)
        mc_voice_schedule_end(schedule, ticket)
    }
    private func hold(ms: Int64, _ lane: VoiceLane = .speak) { fixture.hub!.givesWay(lane).hold(forMs: ms, nowNs: fixture.hostNs) }
    private func lower(ms: Int64, _ lane: VoiceLane = .speak) { fixture.hub!.givesWay(lane).lower(forMs: ms, nowNs: fixture.hostNs) }
    private func render(blocks: Int) -> [[Float]] { (0..<blocks).map { _ in fixture.renderSpeak() } }
    private func blocks(ms: Int) -> Int { Int((UInt64(ms) * 1_000_000 + HubFixture.blockNs - 1) / HubFixture.blockNs) }

    func testAHeldVoiceFinishesItsWordFallsSilentAndGoesOnFromTheSamePlace() {
        let said = words(3, blocks: 4, gap: 2)
        fixture.setSpeak(.translated); queue(said)
        var heard = render(blocks: 2)
        hold(ms: 1000)
        let held = render(blocks: blocks(ms: 1000) - 1)
        XCTAssertEqual(Array(held.prefix(2).joined()), Array(said[(2 * HubFixture.frames)..<(4 * HubFixture.frames)]), "the word was cut")
        XCTAssertTrue(held.dropFirst(3).joined().allSatisfy { $0 == 0 }, "the voice talked on")
        heard += held.prefix(3)
        heard += render(blocks: 16)
        // what was heard, silence aside, is every sample that was said, once and in order
        XCTAssertEqual(heard.joined().filter { $0 != 0 }, said.filter { $0 != 0 })
    }

    func testAVoiceWithoutAGapIsFadedOutAndIn() {
        let level: Float = 0.5, long = [Float](repeating: level, count: 48_000 * 2)
        fixture.setSpeak(.translated); queue(long)
        _ = render(blocks: 2)
        hold(ms: 1000)
        let until = render(blocks: blocks(ms: 1000) - 1).flatMap { $0 }
        guard let silent = until.firstIndex(of: 0) else { return XCTFail("the voice never stopped") }
        XCTAssertLessThanOrEqual(silent, (blocks(ms: 400) + 3) * HubFixture.frames)
        let after = render(blocks: 6).flatMap { $0 }, line = until + after
        XCTAssertTrue(after.contains(level), "the voice did not go on")
        let step = zip(line, line.dropFirst()).map { abs($0 - $1) }.max() ?? 1
        XCTAssertLessThan(step, 0.02, "a click where the voice stopped or went on")
    }

    func testAHeldSpeakVoiceLeavesTheOwnVoiceAndTheListenTranslationAlone() {
        fixture.startParent(on: fixture.listenSchedule, value: 0.25, frames: 48_000)
        fixture.setListen(.interpreted); fixture.setSpeak(.own)
        hold(ms: 1000); lower(ms: 1000)
        for block in 0..<10 {
            fixture.pushOwn(fixture.constant(0.125))
            assertAll(fixture.renderSpeak(), equal: 0.125, "own, block \(block)")
            assertAll(fixture.renderListen(), equal: 0.25, "listen, block \(block)")
        }
    }

    func testAHoldEndsWhenItIsTakenBackAndNeverLastsLongerThanTenSeconds() {
        fixture.setSpeak(.translated); queue([Float](repeating: 0, count: HubFixture.frames * 2) + [Float](repeating: 0.5, count: 48_000))
        hold(ms: 1000); _ = render(blocks: 3)
        hold(ms: 0)
        XCTAssertTrue(render(blocks: 4).joined().contains(0.5), "the voice stayed silent")
        hold(ms: 3_600_000)
        XCTAssertLessThanOrEqual(fixture.hub!.givesWay(.speak).heldUntilNs, fixture.hostNs + 10_000_000_000)
    }

    // catches: the translation the person listens to talks on over their own question
    func testTheListenVoiceIsHeldAndGoesOnFromTheSamePlace() {
        let said = words(3, blocks: 4, gap: 2)
        fixture.setListen(.interpreted); queue(said, on: fixture.listenSchedule)
        var heard = (0..<2).map { _ in fixture.renderListen() }
        hold(ms: 1000, .listen)
        let held = (0..<blocks(ms: 1000) - 1).map { _ in fixture.renderListen() }
        XCTAssertTrue(held.dropFirst(3).joined().allSatisfy { $0 == 0 }, "the voice talked on")
        heard += held + (0..<16).map { _ in fixture.renderListen() }
        XCTAssertEqual(heard.joined().filter { $0 != 0 }, said.filter { $0 != 0 })
    }
    // catches: the other side's own sound stops or gets quiet because the person speaks
    func testTheOriginalNeverGivesWay() {
        fixture.setListen(.original); hold(ms: 1000, .listen); lower(ms: 1000, .listen)
        for block in 0..<10 {
            fixture.pushOriginal(fixture.constant(0.5))
            assertAll(fixture.renderListen(), equal: 0.5, "original, block \(block)")
        }
    }
    // catches: the level jumps, the voice stays quiet, or a lowered voice stops moving on
    func testALoweredVoiceGoesOnQuieterAndComesBackWithoutAJump() {
        let level: Float = 0.5
        for lane in VoiceLane.allCases {
            queue([Float](repeating: level, count: 48_000 * 2), on: lane == .speak ? fixture.speakSchedule : fixture.listenSchedule)
            fixture.setSpeak(.translated); fixture.setListen(.interpreted)
            let render = { lane == .speak ? self.fixture.renderSpeak() : self.fixture.renderListen() }
            _ = render()
            lower(ms: 600, lane)
            let quieter = (0..<blocks(ms: 600) - 1).flatMap { _ in render() }
            XCTAssertLessThan(quieter[48 * 60], level * 0.7, "not felt after 60 ms")
            XCTAssertEqual(quieter.last!, level * VoiceGivesWay.lowLevel, accuracy: 1e-4)
            let after = (0..<blocks(ms: 500)).flatMap { _ in render() }, line = [level] + quieter + after
            XCTAssertEqual(after.last!, level, "the voice stayed quiet")
            XCTAssertLessThan(zip(line, line.dropFirst()).map { abs($0 - $1) }.max()!, 0.001, "a jump")
        }
    }
    func testALoweredVoiceComesBackWhenItIsTakenBack() {
        fixture.setSpeak(.translated); queue([Float](repeating: 0.5, count: 48_000))
        _ = render(blocks: 1); lower(ms: 4000); _ = render(blocks: 20); lower(ms: 0)
        XCTAssertEqual(render(blocks: blocks(ms: 450)).last!.last!, 0.5)
    }
}
