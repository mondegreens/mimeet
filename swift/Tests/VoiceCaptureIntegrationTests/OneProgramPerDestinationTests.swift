import XCTest
import CAtomics
@testable import copilot_capture

/// Each destination renders what is selected for it: the headphones the original, or the interpreted Listen program with the original
/// quietly underneath, and the conference line only what its arbiter selects, never Listen audio.
final class OneProgramPerDestinationTests: XCTestCase {
    private let originalLevel: Float = 0.25
    private let ownLevel: Float = 0.125
    private let interpretedLevel: Float = 0.5
    private let translatedLevel: Float = 0.75
    private var fixture: HubFixture!

    override func setUpWithError() throws {
        fixture = try HubFixture()
        fixture.startParent(on: fixture.listenSchedule, value: interpretedLevel, frames: 48_000)
        fixture.startParent(on: fixture.speakSchedule, value: translatedLevel, frames: 48_000)
    }

    override func tearDown() {
        fixture = nil
    }

    private func refillLiveSources() {
        fixture.pushOriginal(fixture.constant(originalLevel))
        fixture.pushOwn(fixture.constant(ownLevel))
    }

    func testAtTheStartOfACallListenPlaysTheOriginalAndSpeakPassesOwn() {
        for block in 0..<5 {
            refillLiveSources()
            assertAll(fixture.renderListen(), equal: originalLevel, "listen block \(block)")
            assertAll(fixture.renderSpeak(), equal: ownLevel, "speak block \(block)")
        }
    }

    func testListenPlaysOnlyTheOriginalWhileTheOriginalProgramIsSelected() throws {
        try fixture.setListen(originalProgram())
        for block in 0..<10 {
            refillLiveSources()
            assertAll(fixture.renderListen(), equal: originalLevel, "block \(block)")
        }
    }

    func testListenPlaysTheInterpretedProgramWithTheOriginalQuietlyUnderIt() throws {
        try fixture.setListen(interpretedProgram())
        for block in 0..<30 {
            refillLiveSources()
            let heard = fixture.renderListen()
            if block >= 16 { assertAll(heard, equal: interpretedLevel + originalLevel * OriginalUnderneath.under, "block \(block)") }
        }
    }

    func testSwitchingListenBackAndForthKeepsTheOriginalWithoutAGap() throws {
        let programs = [try originalProgram(), try interpretedProgram(), try originalProgram(), try interpretedProgram(), try originalProgram()]
        let translated = [false, true, false, true, false]
        for (index, program) in programs.enumerated() {
            try fixture.setListen(program)
            refillLiveSources()
            let live = fixture.renderListen().map { $0 - (translated[index] ? interpretedLevel : 0) }
            XCTAssertGreaterThan(live.min()!, originalLevel * 0.9, "block \(index)"); XCTAssertLessThanOrEqual(live.max()!, originalLevel + 1e-6, "block \(index)")
        }
    }

    func testTheConferenceLineCarriesOwnWhenOwnIsSelected() throws {
        try fixture.setSpeak(ownProgram())
        for block in 0..<5 {
            refillLiveSources()
            assertAll(fixture.renderSpeak(), equal: ownLevel, "block \(block)")
        }
    }

    func testTheConferenceLineCarriesOnlyTheSpeakScheduleWhenTranslatedIsSelected() throws {
        try fixture.setSpeak(translatedProgram())
        for block in 0..<5 {
            refillLiveSources()
            assertAll(fixture.renderSpeak(), equal: translatedLevel, "block \(block)")
        }
    }

    func testTheConferenceLineIsSilentWhenStoppedEvenWithOwnTranslationAndListenAudioPresent() throws {
        try fixture.setSpeak(stoppedProgram())
        try fixture.setListen(interpretedProgram())
        for block in 0..<5 {
            refillLiveSources()
            _ = fixture.renderListen()
            assertAll(fixture.renderSpeak(), equal: 0, "block \(block)")
        }
    }

    func testListenAudioNeverReachesTheConferenceLineUnderAnyProgram() throws {
        let listenLevels: Set<Float> = [originalLevel, interpretedLevel]
        let speakPrograms = [try ownProgram(), try translatedProgram(), try stoppedProgram(), try ownProgram()]
        for (index, program) in speakPrograms.enumerated() {
            try fixture.setSpeak(program)
            try fixture.setListen(index % 2 == 0 ? interpretedProgram() : originalProgram())
            refillLiveSources()
            _ = fixture.renderListen()
            let line = fixture.renderSpeak()
            XCTAssertTrue(line.allSatisfy { !listenLevels.contains($0) }, "block \(index) carried a Listen level")
        }
    }

    func testTheConferenceLineFollowsTheArbiterWhenSwitchedBetweenBlocks() throws {
        let programs = [try ownProgram(), try translatedProgram(), try stoppedProgram(), try translatedProgram(), try ownProgram()]
        let levels: [Float] = [ownLevel, translatedLevel, 0, translatedLevel, ownLevel]
        for (index, program) in programs.enumerated() {
            try fixture.setSpeak(program)
            refillLiveSources()
            assertAll(fixture.renderSpeak(), equal: levels[index], "block \(index)")
        }
    }
}
