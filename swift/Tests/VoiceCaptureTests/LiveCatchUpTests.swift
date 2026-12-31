import CAtomics
import XCTest
@testable import copilot_capture

/// Failure the person would hear: after the headphones changed in a call, the other side's own voice stays seconds behind the call for
/// minutes, and the two talk over each other.
final class LiveCatchUpTests: XCTestCase {
    private let rate = 48_000.0, block = 480
    /// Somebody who speaks for 1.6 s and pauses for 0.6 s, over the faint noise of a call; numbered so that a lost word is seen.
    private func call(_ index: Int) -> Float { index % 220 < 160 ? 0.2 : 0.0005 }

    /// The call goes on while the sound is opened again for `opening` seconds, then the headphones play. Returns how far behind the live
    /// voice is in each second after that, and how many blocks of speech were left out.
    private func listen(opening: Double, seconds: Int, catchesUp: Bool = true) throws -> (behindMs: [Double], wordsLost: Int, leftOutMs: Double) {
        let bridge = try ClockBridge(name: "test", config: .init(inputRate: rate, outputRate: rate, leadMs: 40, fifoMs: 500, reserveMs: 100))
        var waiting: [Int] = Array(0..<Int(opening * 100)), next = waiting.count, catchUp = LiveCatchUp(), lost = 0, behind: [Double] = []
        var sound = [Float](repeating: 0, count: block), heard = [Float](repeating: 0, count: block)
        for turn in 0..<(seconds * 100) {
            waiting.append(next); next += 1
            while !bridge.holdsRemainder, let index = waiting.first {
                for i in 0..<block { sound[i] = i % 2 == 0 ? call(index) : -call(index) }
                let waitedMs = Double(next - 1 - index) * 10, before = catchUp.leftOutMs
                if catchesUp { _ = sound.withUnsafeBufferPointer { VoiceSession.feed(bridge, $0.baseAddress!, count: block, waitedMs: waitedMs, catchUp: &catchUp) } }
                else { _ = sound.withUnsafeBufferPointer { bridge.write($0.baseAddress!, count: block) } }
                if catchUp.leftOutMs > before, call(index) > 0.1 { lost += 1 }
                waiting.removeFirst()
            }
            bridge.pump(now: 5_000_000_000 + UInt64(turn) * 10_000_000)
            _ = heard.withUnsafeMutableBufferPointer { mc_voice_pcm_pull(bridge.queue, $0.baseAddress, UInt32(block)) }
            if turn % 100 == 99 { behind.append(Double(waiting.count) * 10 + bridge.aheadMs) }
        }
        return (behind, lost, catchUp.leftOutMs)
    }

    func testAfterALongOpeningTheVoiceIsBackInStepWithinSecondsAndNoWordIsLost() throws {
        let run = try listen(opening: 5, seconds: 40)
        XCTAssertEqual(run.wordsLost, 0)
        XCTAssertLessThan(run.behindMs[29], 300, "behind by second: \(run.behindMs.map { Int($0) })")
        XCTAssertLessThan(run.behindMs.last!, 320)
    }
    func testWithoutItTheVoiceStaysBehind() throws {
        XCTAssertGreaterThan(try listen(opening: 5, seconds: 40, catchesUp: false).behindMs.last!, 3_500)
    }
    func testAVoiceInStepLosesNothing() throws {
        XCTAssertEqual(try listen(opening: 0, seconds: 60).leftOutMs, 0)
    }
    /// A device whose times are always a quarter of a second old: nothing waits, so every pause stays as long as it was.
    func testAVoiceThatOnlyLooksLateKeepsItsPauses() {
        var catchUp = LiveCatchUp()
        let quiet = [Float](repeating: 0.0005, count: 480)
        for _ in 0..<1_000 { XCTAssertFalse(catchUp.leavesOut(quiet, count: 480, rate: rate, behindMs: 250)) }
    }
    func testAPauseIsStillHeardAsOne() {
        var catchUp = LiveCatchUp(), kept = 0
        let loud = [Float](repeating: 0.2, count: 480), quiet = [Float](repeating: 0.0005, count: 480)
        _ = catchUp.leavesOut(loud, count: 480, rate: rate, behindMs: 3_000)
        for _ in 0..<100 where !catchUp.leavesOut(quiet, count: 480, rate: rate, behindMs: 3_000) { kept += 1 }
        XCTAssertEqual(Double(kept) * 10, LiveCatchUp.keptPauseMs)
        XCTAssertFalse(catchUp.leavesOut(loud, count: 480, rate: rate, behindMs: 3_000))
    }
}
