import XCTest
@testable import copilot_capture

/// The mic's echo canceller on speakers and off in headphones: with nothing in the transcript removing echo, a call on laptop
/// speakers would credit the other side's words to the person, and in headphones the canceller only harms double talk.
final class EchoCancellationChoiceTests: XCTestCase {
    private func wanted(_ setting: String?, test: Bool = false, output: String? = nil, headphones: Bool) -> Bool {
        Capture.echoCancellationWanted(setting: setting, testMode: test, testOutput: output, headphones: { headphones })
    }

    func testUnsetFollowsTheOutputRoute() {
        XCTAssertTrue(wanted(nil, headphones: false), "speakers: the other side's voice reaches the mic")
        XCTAssertFalse(wanted(nil, headphones: true), "headphones: nothing echoes")
        XCTAssertTrue(wanted("auto", headphones: false))
    }

    func testAnExplicitSettingWins() {
        XCTAssertTrue(wanted("on", headphones: true))
        XCTAssertFalse(wanted("off", headphones: false))
    }

    func testATestStandNeverReadsItsMachinesHeadphones() {
        XCTAssertFalse(wanted(nil, test: true, headphones: false), "a stand without a declared route behaves as in headphones")
        XCTAssertTrue(wanted(nil, test: true, output: "speakers", headphones: true), "a stand that declares speakers gets the canceller")
        XCTAssertTrue(wanted("on", test: true, headphones: true))
    }
}
