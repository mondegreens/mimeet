import XCTest
@testable import copilot_localspeech

/// The first moment of a sound and the first quiet after it. Failures a person meets: the voice they speak over goes on loud for a quarter
/// of a second or more; it stays silent long after they are done; the hum of a room, a click or the next word of the same speech lowers it.
final class SoundOnsetTests: XCTestCase {
    private var onset = SoundOnset()
    private var heard = 0
    /// The times (ms) at which a sound was told to be over.
    private var over: [Int] = []
    /// Samples of one level (dBFS) for this long, fed 20 ms at a time as the ring gives them; the times (ms) at which a sound was told.
    @discardableResult
    private func hear(_ level: Double, ms: Int) -> [Int] {
        let amplitude = pow(10, level / 20) * 2.squareRoot() * 32768
        var told: [Int] = []
        for _ in 0..<ms / 20 {
            let block = (0..<320).map { Int16(max(-32768, min(32767, amplitude * sin(Double($0) * 2 * .pi * 200 / 16000)))) }
            for edge in block.withUnsafeBufferPointer({ onset.hear($0) }) {
                switch edge {
                case .began(let at): told.append(heard + (at + 1) / 16)
                case .ended(let at): over.append(heard + (at + 1) / 16)
                }
            }
            heard += 20
        }
        return told
    }

    // Mutant: a sound is told only with the detector's 256 ms steps
    func testAVoiceAfterQuietIsToldWithinFiftyMilliseconds() {
        XCTAssertEqual(hear(-65, ms: 2000), [])
        XCTAssertEqual(hear(-25, ms: 1000), [2040])
    }
    // Mutant: every word of a speech is a new sound
    func testTheSameSpeechIsToldOnceAndTheNextOneAgain() {
        hear(-65, ms: 1000)
        XCTAssertEqual(hear(-25, ms: 400).count, 1)
        hear(-65, ms: 160)
        XCTAssertEqual(hear(-25, ms: 400), [])
        hear(-65, ms: 400)
        XCTAssertEqual(hear(-25, ms: 400).count, 1)
    }
    // Mutant: only the detector tells of silence, half a second late, and the voice waits for nobody
    func testTheQuietAfterAVoiceIsToldAfterAFifthOfASecondAndOnce() {
        hear(-65, ms: 1000); hear(-25, ms: 600); hear(-65, ms: 1000)
        XCTAssertEqual(over, [1800])
    }
    // Mutant: the gap between two words is the end of what they say
    func testAGapBetweenWordsIsNotTheQuiet() {
        hear(-65, ms: 1000); hear(-25, ms: 300); hear(-65, ms: 160); hear(-25, ms: 300)
        XCTAssertEqual(over, [])
    }
    // Mutant: a click counts as a sound
    func testAClickIsNotASound() {
        hear(-65, ms: 1000)
        XCTAssertEqual(hear(-20, ms: 20), [])
        XCTAssertEqual(hear(-65, ms: 400), [])
    }
    // Mutant: a fan that stands above the fixed level is told as a sound whenever it wavers
    func testANoisyRoomIsNotASoundAndAVoiceInItIs() {
        for _ in 0..<20 { hear(-42, ms: 400); hear(-36, ms: 200) }
        XCTAssertEqual((0..<5).flatMap { _ in hear(-42, ms: 400) + hear(-36, ms: 200) }, [])
        hear(-42, ms: 400)
        XCTAssertEqual(hear(-18, ms: 200).count, 1)
    }
}
