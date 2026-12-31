import XCTest
@testable import copilot_capture

/// Whether a call app runs twice, from the processes macOS lists for it.
final class CallAppsTests: XCTestCase {
    private let helper = "com.google.Chrome.helper"
    private func twoCopies(_ processes: [(pid: pid_t, bundleID: String)], owners: [pid_t: pid_t]) -> Bool {
        CallApps.twoCopies(processes, responsible: { owners[$0] ?? $0 })
    }
    /// catches: a browser left behind by a restart is taken for part of the new one, the tap is bound to its silent helper, and the
    /// other side is never heard
    func testHelpersOfTwoBrowsersMeanTwoCopies() {
        XCTAssertTrue(twoCopies([(11, helper), (12, helper), (21, helper), (22, helper)], owners: [11: 10, 12: 10, 21: 20, 22: 20]))
    }
    func testOneBrowserWithSeveralHelpersIsOneCopy() {
        XCTAssertFalse(twoCopies([(10, "com.google.Chrome"), (11, helper), (12, helper)], owners: [11: 10, 12: 10]))
    }
    func testAnAppWithoutHelpersIsOneCopy() { XCTAssertFalse(twoCopies([(5, "us.zoom.xos")], owners: [:])) }
}
