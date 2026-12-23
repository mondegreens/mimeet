// The faults a side of the translation shows. Failures a person would see: the same sentence twice in the help text, and a red sign
// that stays for the rest of the call after the reason is gone.
import CopilotKit
import XCTest
@testable import copilot_capture

final class VoiceLaneFaultsTests: XCTestCase {
    private func reasons(_ faults: LaneFaults) -> [String] { faults.shown.map(\.reason) }

    // catches: the worker's message and the worker's status are kept as two faults
    func testAFaultTheWorkerReportsTwiceIsShownOnce() {
        var faults = LaneFaults()
        faults.noteWorker("recognizer_down", sinceNs: 10)
        faults.workerReports([LaneFault(reason: "recognizer_down", sinceHostNs: HostNs(10))])
        XCTAssertEqual(reasons(faults), ["recognizer_down"])
    }
    // catches: a fault heard as a message outlives the worker's own list
    func testAFaultLeavesOnceTheWorkerNoLongerReportsIt() {
        var faults = LaneFaults()
        faults.noteWorker("recognizer_down", sinceNs: 10)
        faults.workerReports([])
        XCTAssertEqual(reasons(faults), [])
    }
    // catches: the worker's empty list also clears what capture found
    func testCapturesOwnFaultStaysUntilCaptureTakesItBack() {
        var faults = LaneFaults()
        faults.note("vpio_failed", sinceNs: 10)
        faults.note("tap_failed", sinceNs: 20)
        faults.workerReports([])
        XCTAssertEqual(reasons(faults), ["tap_failed", "vpio_failed"])
        faults.over(["vpio_failed"])
        XCTAssertEqual(reasons(faults), ["tap_failed"])
    }
    // catches: one skipped moment of sound is shown for the rest of the call
    func testAFaultAboutOneMomentPassesAndAConditionStays() {
        var faults = LaneFaults()
        faults.note("bridge_overflow", sinceNs: 1_000)
        faults.note("tap_failed", sinceNs: 1_000)
        XCTAssertFalse(faults.pass(nowNs: 1_000 + LaneFaults.passingNs - 1))
        XCTAssertTrue(faults.pass(nowNs: 1_000 + LaneFaults.passingNs))
        XCTAssertEqual(reasons(faults), ["tap_failed"])
    }
    func testAReasonBothSidesGiveIsShownOnceAndTheListIsBounded() {
        var faults = LaneFaults()
        faults.note("device_lost", sinceNs: 1)
        faults.noteWorker("device_lost", sinceNs: 2)
        XCTAssertEqual(reasons(faults), ["device_lost"])
        for i in 0..<20 { faults.note("reason_\(i)", sinceNs: UInt64(100 + i)) }
        XCTAssertEqual(faults.shown.count, LaneFaults.kept)
        XCTAssertEqual(faults.shown.first?.reason, "reason_19")
    }
}
