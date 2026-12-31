import XCTest
@testable import copilot_capture

/// Failure the person would hear: both voices rasp for a whole call, because the sound was started while the headset was between its modes.
final class HeadsetRestTests: XCTestCase {
    /// The headset's rate at each moment, in milliseconds after the microphone was chosen; returns the answer and how long it took.
    private func wait(_ headset: (Int) -> Double) -> (rested: Bool, ms: Int) {
        var ns: UInt64 = 1_000_000_000
        func ms() -> Int { Int((ns - 1_000_000_000) / 1_000_000) }
        let rested = HeadsetRest.wait(now: { ns }, sleep: { ns += $0 }, current: { headset(ms()) })
        return (rested, ms())
    }

    func testTheSoundStartsWhenTheHeadsetIsBackAndSteady() {
        let result = wait { $0 < 1_600 ? 16_000 : 44_100 }
        XCTAssertTrue(result.rested)
        XCTAssertGreaterThanOrEqual(result.ms, 1_850); XCTAssertLessThan(result.ms, 1_950)
    }
    func testAHeadsetThatPassesThroughItsRateOnceIsNotAtRest() {
        let result = wait { (0..<100).contains($0) ? 44_100 : $0 < 1_200 ? 16_000 : 44_100 }
        XCTAssertTrue(result.rested); XCTAssertGreaterThanOrEqual(result.ms, 1_450)
    }
    /// The sound is opened again two seconds after it failed: the headset may still be in its telephone mode when Mimeet looks first.
    func testATelephoneModeThatWasThereBeforeIsNotRest() {
        let result = wait { $0 < 900 ? 16_000 : 44_100 }
        XCTAssertTrue(result.rested); XCTAssertGreaterThanOrEqual(result.ms, 1_150)
    }
    func testAHeadsetHeldInItsTelephoneModeDoesNotKeepTheCallWaiting() {
        let result = wait { _ in 16_000 }
        XCTAssertFalse(result.rested); XCTAssertLessThan(result.ms, 3_100)
    }
    func testAHeadsetThatNeverMovedCostsAQuarterOfASecond() {
        let result = wait { _ in 48_000 }
        XCTAssertTrue(result.rested); XCTAssertLessThan(result.ms, 300)
    }
}
