import XCTest
import CopilotKit
@testable import copilot_capture

/// Listen moves original, preparing, interpreted, recovering and back to original; Speak holds exactly one owner.
final class SelectorAndArbiterTests: XCTestCase {
    private func interpreted() -> ListenSelectorMachine {
        var machine = ListenSelectorMachine()
        machine.committed()
        machine.firstBlockRendered()
        return machine
    }

    func testANewCallStartsWithListenOnTheOriginal() throws {
        let machine = ListenSelectorMachine()
        XCTAssertEqual(machine.state, .original)
        XCTAssertFalse(machine.suspended)
        XCTAssertEqual(machine.program, try originalProgram())
    }

    func testListenWalksOriginalPreparingInterpretedRecoveringAndBackToOriginal() {
        var machine = ListenSelectorMachine()
        machine.committed()
        XCTAssertEqual(machine.state, .preparing)
        machine.firstBlockRendered()
        XCTAssertEqual(machine.state, .interpreted)
        machine.failed(queued: true)
        XCTAssertEqual(machine.state, .recovering)
        machine.drained()
        XCTAssertEqual(machine.state, .original)
    }

    func testAnAcknowledgedCutNeverJumpsStraightToInterpreted() {
        var machine = ListenSelectorMachine()
        machine.committed()
        XCTAssertNotEqual(machine.state, .interpreted)
    }

    func testARenderedBlockWithNoCutChangesNothing() {
        var machine = ListenSelectorMachine()
        machine.firstBlockRendered()
        XCTAssertEqual(machine.state, .original)
    }

    func testAFailureWhilePreparingReturnsToTheOriginalOnceNothingIsQueued() {
        var machine = ListenSelectorMachine()
        machine.committed()
        machine.failed(queued: true)
        XCTAssertEqual(machine.state, .recovering, "a phrase already queued would never be heard on the original")
        machine.drained()
        XCTAssertEqual(machine.state, .original)
        machine.committed()
        machine.failed(queued: false)
        XCTAssertEqual(machine.state, .original)
    }

    func testTheNextTranslatedPhraseBringsTheTranslationBackAfterAFailure() {
        for queued in [true, false] {
            var machine = interpreted()
            machine.failed(queued: queued)
            machine.resumed()
            machine.firstBlockRendered()
            XCTAssertEqual(machine.state, .interpreted, "queued: \(queued)")
        }
    }

    func testAFailureWithNothingQueuedWhileInterpretedGoesStraightBackToTheOriginal() {
        var machine = interpreted()
        machine.failed(queued: false)
        XCTAssertEqual(machine.state, .original)
    }

    func testTurningListenOffFromAnyStateReturnsToTheOriginal() {
        var preparing = ListenSelectorMachine()
        preparing.committed()
        var recovering = interpreted()
        recovering.failed(queued: true)
        var machines = [ListenSelectorMachine(), preparing, interpreted(), recovering]
        for index in machines.indices {
            machines[index].off()
            XCTAssertEqual(machines[index].state, .original, "machine \(index)")
        }
    }

    func testEachStateSelectsItsOwnProgram() throws {
        let original = try originalProgram()
        let interpretedProgram = try interpretedProgram()
        var preparing = ListenSelectorMachine()
        preparing.committed()
        var recovering = interpreted()
        recovering.failed(queued: true)
        XCTAssertEqual(ListenSelectorMachine().program, original)
        XCTAssertNotEqual(preparing.program, original, "the original must be muted once the cut is acknowledged")
        // muted by an empty schedule: the schedule advances only while selected, so its first unit could never render otherwise
        XCTAssertEqual(preparing.program, interpretedProgram, "the Listen schedule is selected so its first unit can reach the device")
        XCTAssertEqual(interpreted().program, interpretedProgram)
        XCTAssertEqual(recovering.program, interpretedProgram, "queued units finish before the original returns")
    }

    func testASuspendedListenPlaysNeitherProgramAndPlaysAgainWhenResumed() throws {
        let original = try originalProgram()
        let interpretedProgram = try interpretedProgram()
        for start in [ListenSelectorMachine(), interpreted()] {
            var machine = start
            let before = machine.program
            machine.suspended = true
            XCTAssertNotEqual(machine.program, original)
            XCTAssertNotEqual(machine.program, interpretedProgram)
            machine.suspended = false
            XCTAssertEqual(machine.program, before)
        }
    }

    /// The microphone goes away with the headphones and comes back a moment later: the call must stay audible meanwhile, and the
    /// translation must return by itself.
    func testATranslationThatWouldEchoGivesTheOriginalAndComesBackByItself() throws {
        var machine = interpreted()
        machine.wouldEcho = true
        XCTAssertEqual(machine.program, try originalProgram())
        XCTAssertEqual(machine.state, .interpreted)
        machine.wouldEcho = false
        XCTAssertEqual(machine.program, try interpretedProgram())
        machine.wouldEcho = true; machine.suspended = true
        XCTAssertEqual(machine.program, .silent)
    }

    func testSpeakStartsOwnAndFollowsEachSwitchWithOneProgramPerState() throws {
        var arbiter = SpeakArbiter()
        XCTAssertEqual(arbiter.state, .own)
        XCTAssertEqual(arbiter.program, try ownProgram())
        arbiter.translated()
        XCTAssertEqual(arbiter.state, .translated)
        XCTAssertEqual(arbiter.program, try translatedProgram())
        arbiter.stopped()
        XCTAssertEqual(arbiter.state, .stopped)
        XCTAssertEqual(arbiter.program, try stoppedProgram())
        arbiter.own()
        XCTAssertEqual(arbiter.state, .own)
        XCTAssertEqual(arbiter.program, try ownProgram())
    }

    func testTheThreeSpeakProgramsAreDistinct() throws {
        let programs = [try ownProgram(), try translatedProgram(), try stoppedProgram()]
        XCTAssertEqual(Set(programs.map { $0.rawValue }).count, 3)
    }
}
