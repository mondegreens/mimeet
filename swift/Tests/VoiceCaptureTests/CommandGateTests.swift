import XCTest
import CAtomics

/// The command gate masks samples by their source time: sample-exact, from the acknowledged press to the acknowledged release.
final class CommandGateTests: XCTestCase {
    private var gate: OpaquePointer!
    private let rate: UInt32 = 16_000

    override func setUp() {
        gate = mc_voice_gate_create()
    }

    override func tearDown() {
        mc_voice_gate_destroy(gate)
        gate = nil
    }

    private func nanoseconds(ofSample sample: UInt64, rate: UInt64 = 16_000) -> UInt64 {
        sample * (1_000_000_000 / rate)
    }

    private func press(_ generation: UInt64, atSample sample: UInt64) {
        mc_voice_gate_begin(gate, generation, nanoseconds(ofSample: sample))
    }

    private func release(_ generation: UInt64, atSample sample: UInt64) {
        mc_voice_gate_end(gate, generation, nanoseconds(ofSample: sample))
    }

    /// A block of ones whose first sample has source time `originSample`, after the gate has masked it.
    private func applied(frames: Int, originSample: UInt64 = 0, rate: UInt32 = 16_000) -> [Float] {
        var pcm = [Float](repeating: 1.0, count: frames)
        pcm.withUnsafeMutableBufferPointer { buffer in
            _ = mc_voice_gate_apply(gate, buffer.baseAddress, UInt32(frames), rate, nanoseconds(ofSample: originSample, rate: UInt64(rate)))
        }
        return pcm
    }

    private func assertMasked(_ pcm: [Float], _ masked: Range<Int>, _ message: String = "", file: StaticString = #filePath, line: UInt = #line) {
        for (index, value) in pcm.enumerated() {
            let expected: Float = masked.contains(index) ? 0 : 1
            XCTAssertEqual(value, expected, "sample \(index) \(message)", file: file, line: line)
        }
    }

    func testAPressInsideABlockMasksFromItsStartSampleOnAndNothingBefore() {
        press(1, atSample: 10)
        assertMasked(applied(frames: 40), 10..<40)
    }

    func testAPressBeforeTheBlockMasksTheWholeBlock() {
        press(1, atSample: 10)
        assertMasked(applied(frames: 40, originSample: 20), 0..<40)
    }

    func testAReleaseEndsTheIntervalAtTheReleaseSampleAndTheNextBlockIsUntouched() {
        press(1, atSample: 10)
        release(1, atSample: 25)
        assertMasked(applied(frames: 40), 10..<25)
        assertMasked(applied(frames: 40, originSample: 40), 0..<0, "after the release")
    }

    func testAHeldCommandMasksEveryLaterBlockUntilItIsReleased() {
        press(1, atSample: 10)
        assertMasked(applied(frames: 40), 10..<40)
        assertMasked(applied(frames: 40, originSample: 40), 0..<40)
        release(1, atSample: 100)
        assertMasked(applied(frames: 40, originSample: 80), 0..<20)
        assertMasked(applied(frames: 40, originSample: 120), 0..<0)
    }

    func testASecondReleaseOfTheSameGenerationChangesNothing() {
        press(1, atSample: 10)
        release(1, atSample: 25)
        release(1, atSample: 35)
        assertMasked(applied(frames: 50), 10..<25)
    }

    func testAReleaseForACommandThatNeverStartedMasksNothing() {
        release(5, atSample: 25)
        assertMasked(applied(frames: 40), 0..<0)
    }

    func testTwoCommandsInOneBlockMaskTheirOwnSamplesOnly() {
        press(1, atSample: 10)
        release(1, atSample: 20)
        press(2, atSample: 30)
        release(2, atSample: 40)
        let pcm = applied(frames: 50)
        for index in 0..<50 {
            let expected: Float = (10..<20).contains(index) || (30..<40).contains(index) ? 0 : 1
            XCTAssertEqual(pcm[index], expected, "sample \(index)")
        }
    }

    func testTheMaskFollowsTheBlocksSourceTimeNotTheNumberOfBlocksSeen() {
        press(1, atSample: 1_005)
        release(1, atSample: 1_010)
        assertMasked(applied(frames: 20, originSample: 1_000), 5..<10)
    }

    func testTheBoundariesAreExactAtFortyEightKilohertz() {
        mc_voice_gate_begin(gate, 1, 10_000_000)
        mc_voice_gate_end(gate, 1, 15_000_000)
        assertMasked(applied(frames: 960, rate: 48_000), 480..<720)
    }

    func testSamplesOutsideTheIntervalAreBitIdenticalToTheInput() {
        press(1, atSample: 3)
        release(1, atSample: 6)
        var pcm: [Float] = (0..<12).map { Float($0 + 1) / 64 }
        let original = pcm
        pcm.withUnsafeMutableBufferPointer { buffer in
            _ = mc_voice_gate_apply(gate, buffer.baseAddress, 12, rate, 0)
        }
        for index in 0..<12 {
            XCTAssertEqual(pcm[index], (3..<6).contains(index) ? 0 : original[index], "sample \(index)")
        }
    }
}
