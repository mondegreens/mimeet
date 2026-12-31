import XCTest
@testable import copilot_capture

/// Failure the person would hear: both voices rasp for a whole call, because the sound was opened while the headset changed its mode and
/// every device turn ends in a millisecond of silence.
final class HeadphonePaceTests: XCTestCase {
    /// Times in seconds at which the sound is opened again, for a device that takes 1024 frames a turn. `speed(t, opened)`: how much of
    /// what the headphones play the graph takes at `t`, after it was opened `opened` times. The route is looked at four times a second.
    private func openings(seconds: Double, rate: Double = 44_100, device: Double = 1, pause: ClosedRange<Double>? = nil,
                          speed: (Double, Int) -> Double) -> [Double] {
        var pace = HeadphonePace(), taken: UInt64 = 0, t = 1.0, look = 1.0, opened: [Double] = [], took: HeadphonePace.Taken?
        while t < seconds {
            if pause?.contains(t) != true { took = .init(ns: UInt64(t * 1e9), frames: taken); taken += 1024 }
            if t >= look {
                look += 0.25
                if pace.opensAgain(took: took, rate: rate, device: device, now: UInt64(t * 1e9)) { opened.append(t); taken = 0; took = nil }
            }
            t += 1024 / rate / speed(t, opened.count)
        }
        return opened
    }

    func testAGraphThatRunsShortIsOpenedAgainWithinSecondsAndThenLeftAlone() {
        for short in [0.97, 0.985, 0.994] {
            let opened = openings(seconds: 120) { _, times in times == 0 ? short : 1 }
            XCTAssertEqual(opened.count, 1, "\(short)")
            XCTAssertLessThan(opened.first ?? 99, 11, "\(short)")
        }
    }
    func testAGraphThatKeepsRunningShortIsTriedAFewTimesOnly() {
        XCTAssertEqual(openings(seconds: 600) { _, _ in 0.97 }.count, HeadphonePace.delaysNs.count)
    }
    func testHeadphonesInStepAndRealClocksAreLeftAlone() {
        for clock in [1, 0.9997, 1.0003] { XCTAssertEqual(openings(seconds: 600) { _, _ in clock }, []) }
        for rate in [16_000.0, 24_000, 48_000] { XCTAssertEqual(openings(seconds: 120, rate: rate) { _, _ in 1 }, []) }
    }
    func testADeviceThatItselfRunsSlowIsNotTheGraphsFault() {
        XCTAssertEqual(openings(seconds: 120, device: 0.985) { _, _ in 0.985 }, [])
    }
    func testOnePauseOfTheMacIsLeftAlone() {
        XCTAssertEqual(openings(seconds: 60, pause: 20...20.4) { _, _ in 1 }, [])
    }
    /// Failure the person would hear: the call falls silent for seconds because the Mac was busy for a moment twice.
    func testAHiccupInTwoWindowsInARowIsLeftAlone() {
        var pace = HeadphonePace(), taken: UInt64 = 0, opened = 0
        for turn in 0..<5_000 {
            let t = 1 + Double(turn) * 512 / 48_000
            if turn != 250, turn != 440 { taken += 512 }
            if pace.opensAgain(took: .init(ns: UInt64(t * 1e9), frames: taken), rate: 48_000, device: 1, now: UInt64(t * 1e9)) { opened += 1 }
        }
        XCTAssertEqual(opened, 0)
    }
}
