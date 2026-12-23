import XCTest
import MCAEC3

/// The return-only echo canceller wrapper: 10 ms frames at 16, 32 and 48 kHz, ordinary processed output, no word gate.
final class ReturnAecWrapperTests: XCTestCase {
    private func noiseFrame(_ random: inout SplitMix64, count: Int, amplitude: Int) -> [Int16] {
        (0..<count).map { _ in Int16(Int(random.next() % UInt64(2 * amplitude + 1)) - amplitude) }
    }

    private func tone(frame index: Int, count: Int, rate: Int, amplitude: Double) -> [Int16] {
        (0..<count).map { sample in
            Int16(amplitude * sin(2 * Double.pi * 1_000 * Double(index * count + sample) / Double(rate)))
        }
    }

    private func create(rate: Int32) throws -> OpaquePointer {
        try XCTUnwrap(mc_return_aec_create(rate, 64), "no canceller at \(rate) Hz")
    }

    private func render(_ aec: OpaquePointer, _ frame: [Int16]) {
        _ = frame.withUnsafeBufferPointer { buffer in
            mc_return_aec_render(aec, buffer.baseAddress, Int32(frame.count))
        }
    }

    private func capture(_ aec: OpaquePointer, _ frame: [Int16]) -> [Int16] {
        var copy = frame
        _ = copy.withUnsafeMutableBufferPointer { buffer in
            mc_return_aec_capture(aec, buffer.baseAddress, Int32(frame.count))
        }
        return copy
    }

    func testAFrameIsTenMillisecondsAtEverySupportedRate() throws {
        for rate: Int32 in [16_000, 32_000, 48_000] {
            let aec = try create(rate: rate)
            defer { mc_return_aec_destroy(aec) }
            XCTAssertEqual(mc_return_aec_frame_samples(aec), rate / 100)
        }
    }

    func testSpeechStillPassesAfterTheFarEndHasBeenLoudAndAFreshInstanceIsUnaffected() throws {
        let first = try create(rate: 48_000)
        let second = try create(rate: 48_000)
        defer { mc_return_aec_destroy(first); mc_return_aec_destroy(second) }
        var random = SplitMix64(seed: 3)
        for _ in 0..<300 { render(first, noiseFrame(&random, count: 480, amplitude: 3_000)) }
        let probe = tone(frame: 0, count: 480, rate: 48_000, amplitude: 6_000)
        var afterTraining: [Int16] = []
        var fresh: [Int16] = []
        for index in 0..<50 {
            let frame = tone(frame: index, count: 480, rate: 48_000, amplitude: 6_000)
            render(second, [Int16](repeating: 0, count: 480))
            fresh = capture(second, frame)
            render(first, [Int16](repeating: 0, count: 480))
            afterTraining = capture(first, frame)
        }
        XCTAssertGreaterThan(energy(fresh), 0.5 * energy(probe))
        XCTAssertGreaterThan(energy(afterTraining), 0.5 * energy(probe))
    }

    private func echoReductionDb(rate: Int32) throws -> Double {
        let aec = try create(rate: rate)
        defer { mc_return_aec_destroy(aec) }
        let size = Int(mc_return_aec_frame_samples(aec))
        var random = SplitMix64(seed: UInt64(rate))
        var history: [[Int16]] = []
        var inputEnergy = 0.0
        var outputEnergy = 0.0
        let total = 1_200
        let delayFrames = 3
        for index in 0..<total {
            let far = noiseFrame(&random, count: size, amplitude: 3_000)
            history.append(far)
            render(aec, far)
            let echo: [Int16] = index >= delayFrames
                ? history[index - delayFrames].map { Int16(Double($0) * 0.4) }
                : [Int16](repeating: 0, count: size)
            let cleaned = capture(aec, echo)
            if index >= total - 100 {
                inputEnergy += energy(echo)
                outputEnergy += energy(cleaned)
            }
        }
        var echoReturnLoss = 0.0
        var echoReturnLossEnhancement = 0.0
        var delayMs: Int32 = 0
        mc_return_aec_metrics(aec, &echoReturnLoss, &echoReturnLossEnhancement, &delayMs)
        XCTAssertTrue(echoReturnLoss.isFinite)
        XCTAssertTrue(echoReturnLossEnhancement.isFinite)
        return 10 * log10(inputEnergy / max(outputEnergy, 1))
    }

    func testTheCancellerRemovesAnEchoAtSixteenKilohertz() throws {
        XCTAssertGreaterThan(try echoReductionDb(rate: 16_000), 6)
    }

    func testTheCancellerRemovesAnEchoAtThirtyTwoKilohertz() throws {
        XCTAssertGreaterThan(try echoReductionDb(rate: 32_000), 6)
    }

    func testTheCancellerRemovesAnEchoAtFortyEightKilohertz() throws {
        XCTAssertGreaterThan(try echoReductionDb(rate: 48_000), 6)
    }

    func testSpeechWithNoEchoPassesAtItsLevelWithNoWordGate() throws {
        for rate: Int32 in [16_000, 48_000] {
            let aec = try create(rate: rate)
            defer { mc_return_aec_destroy(aec) }
            let size = Int(rate) / 100
            var inputEnergy = 0.0
            var outputEnergy = 0.0
            for index in 0..<200 {
                render(aec, [Int16](repeating: 0, count: size))
                let speech = tone(frame: index, count: size, rate: Int(rate), amplitude: 6_000)
                let cleaned = capture(aec, speech)
                if index >= 100 {
                    inputEnergy += energy(speech)
                    outputEnergy += energy(cleaned)
                }
            }
            XCTAssertGreaterThan(outputEnergy, 0.7 * inputEnergy, "\(rate) Hz")
        }
    }

    func testAConstantOffsetIsRemovedByTheFullBandHighPass() throws {
        for rate: Int32 in [16_000, 48_000] {
            let aec = try create(rate: rate)
            defer { mc_return_aec_destroy(aec) }
            let size = Int(rate) / 100
            var last: [Int16] = []
            for _ in 0..<300 {
                render(aec, [Int16](repeating: 0, count: size))
                last = capture(aec, [Int16](repeating: 3_000, count: size))
            }
            let meanMagnitude = last.reduce(0.0) { $0 + abs(Double($1)) } / Double(size)
            XCTAssertLessThan(meanMagnitude, 600, "\(rate) Hz")
        }
    }
}
