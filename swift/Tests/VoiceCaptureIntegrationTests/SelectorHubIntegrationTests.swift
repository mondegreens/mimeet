import XCTest
import CAtomics
@testable import copilot_capture

/// The selector's program, applied to the hub, decides what the headphones hear at each step of an activation.
final class SelectorHubIntegrationTests: XCTestCase {
    private var fixture: HubFixture!

    override func setUpWithError() throws {
        fixture = try HubFixture()
    }

    /// The first translated unit reaches the Listen schedule (while preparing, the schedule is empty: that is the silence).
    private func firstUnitArrives() {
        fixture.startParent(on: fixture.listenSchedule, value: 0.5, frames: 48_000)
    }

    override func tearDown() {
        fixture = nil
    }

    private func heard(_ machine: ListenSelectorMachine) -> [Float] {
        fixture.setListen(machine.program)
        fixture.pushOriginal(fixture.constant(0.25))
        return fixture.renderListen()
    }

    func testAnActivationIsHeardAsOriginalThenSilenceThenInterpretedThenOriginalAgain() {
        var machine = ListenSelectorMachine()
        assertAll(heard(machine), equal: 0.25, "original")
        machine.committed()
        assertAll(heard(machine), equal: 0, "preparing")
        firstUnitArrives()
        assertAll(heard(machine), equal: 0.5, "the first unit")
        machine.firstBlockRendered()
        assertAll(heard(machine), equal: 0.5, "interpreted")
        machine.failed(queued: true)
        assertAll(heard(machine), equal: 0.5, "recovering finishes the queued units")
        machine.drained()
        assertAll(heard(machine), equal: 0.25, "original again")
    }

    func testAFailureWhilePreparingBringsTheOriginalBack() {
        var machine = ListenSelectorMachine()
        machine.committed()
        assertAll(heard(machine), equal: 0, "preparing")
        machine.failed(queued: false)
        assertAll(heard(machine), equal: 0.25, "after the failure")
    }

    func testASuspendedListenPlaysSilenceAndResumesWhatItWasPlaying() {
        var machine = ListenSelectorMachine()
        machine.committed()
        firstUnitArrives()
        machine.firstBlockRendered()
        machine.suspended = true
        assertAll(heard(machine), equal: 0, "suspended while interpreted")
        machine.suspended = false
        assertAll(heard(machine), equal: 0.5, "resumed")
        var original = ListenSelectorMachine()
        original.suspended = true
        assertAll(heard(original), equal: 0, "suspended on the original")
    }

    /// Echo removal compares the call's returning sound with this reference. One that differs from what the call was given leaves
    /// the person's own translation in the other side's transcript.
    func testTheEchoReferenceIsExactlyWhatTheCallWasGiven() throws {
        let hub = try XCTUnwrap(fixture.hub)
        fixture.startParent(on: fixture.speakSchedule, value: 0.5, frames: 48_000)
        for (program, level) in [(SpeakProgram.own, Float(0.25)), (.translated, 0.5), (.stopped, 0)] {
            fixture.setSpeak(program)
            fixture.pushOwn(fixture.constant(0.25))
            let given = fixture.renderSpeak()
            assertAll(given, equal: level, "\(program)")
            var reference = [Float](repeating: -1, count: 4_096)
            var chunk = mc_chunk_t()
            XCTAssertEqual(reference.withUnsafeMutableBufferPointer { mc_spsc_pop(hub.returnReference, $0.baseAddress, $0.count, &chunk) }, 1,
                           "no reference for \(program)")
            assertSamples(Array(reference.prefix(HubFixture.frames)), given, "the reference of \(program)")
        }
    }
}
