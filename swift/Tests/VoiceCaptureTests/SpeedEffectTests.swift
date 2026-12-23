import XCTest
import CopilotKit
@testable import copilot_capture

/// The speed effect keeps its state across blocks, drains its tail once and never counts padding as speech.
final class SpeedEffectTests: XCTestCase {
    private let rate = 48_000.0

    private func sine(_ count: Int, hz: Double = 220, amplitude: Float = 0.5) -> [Float] {
        (0..<count).map { amplitude * Float(sin(2 * Double.pi * hz * Double($0) / 48_000)) }
    }

    private func stream(_ effect: SpeedEffect, _ input: [Float], block: Int) -> [Float] {
        var output: [Float] = []
        var offset = 0
        while offset < input.count {
            let count = min(block, input.count - offset)
            let produced = input.withUnsafeBufferPointer { buffer in
                effect.process(buffer.baseAddress! + offset, count: count)
            }
            output += produced
            offset += count
        }
        output += effect.drain()
        return output
    }

    private func rms(_ samples: ArraySlice<Float>) -> Double {
        guard !samples.isEmpty else { return 0 }
        return (samples.reduce(0.0) { $0 + Double($1) * Double($1) } / Double(samples.count)).squareRoot()
    }

    func testTheEffectKeepsTheSpeedAndTheRateItWasGivenWithoutMultiplyingThem() throws {
        let effect = try SpeedEffect(speed: 0.85, rate: rate)
        XCTAssertEqual(effect.speed, 0.85)
        XCTAssertEqual(effect.rate, rate)
        XCTAssertGreaterThanOrEqual(effect.latencyFrames, 0)
        XCTAssertLessThan(effect.latencyFrames, 48_000)
    }

    func testTheOutputIsAsLongAsTheInputOverTheSpeedWithNoTrailingPadding() throws {
        let effect = try SpeedEffect(speed: 0.85, rate: rate)
        let input = sine(48_000)
        let output = stream(effect, input, block: 480)
        let expected = Int(Double(input.count) / 0.85)
        let tolerance = Int(SpeedEffect.renderChunk) + effect.latencyFrames + 256
        XCTAssertLessThanOrEqual(abs(output.count - expected), tolerance, "got \(output.count), expected about \(expected)")
    }

    func testTheTailOfTheInputIsDrainedNotLost() throws {
        let effect = try SpeedEffect(speed: 0.85, rate: rate)
        var input = [Float](repeating: 0, count: 42_000)
        input += sine(6_000, hz: 1_000)
        let output = stream(effect, input, block: 480)
        let inputEnergy = input.reduce(0.0) { $0 + Double($1) * Double($1) }
        let outputEnergy = output.reduce(0.0) { $0 + Double($1) * Double($1) }
        XCTAssertGreaterThan(outputEnergy, 0.8 * inputEnergy / 0.85)
        XCTAssertLessThan(outputEnergy, 1.2 * inputEnergy / 0.85)
    }

    func testDrainingTwiceGivesNothingTheSecondTime() throws {
        let effect = try SpeedEffect(speed: 0.85, rate: rate)
        let input = sine(24_000)
        _ = input.withUnsafeBufferPointer { effect.process($0.baseAddress!, count: input.count) }
        XCTAssertFalse(effect.drain().isEmpty)
        XCTAssertTrue(effect.drain().isEmpty)
    }

    func testSmallBlocksSoundTheSameAsOneBlockSoNoStateIsLostBetweenBlocks() throws {
        let input = sine(48_000)
        let whole = stream(try SpeedEffect(speed: 0.85, rate: rate), input, block: input.count)
        let chunked = stream(try SpeedEffect(speed: 0.85, rate: rate), input, block: 480)
        let compared = min(whole.count, chunked.count) - 4_096
        XCTAssertGreaterThan(compared, 20_000)
        var difference = 0.0
        for index in 4_096..<(4_096 + compared) {
            let delta = Double(whole[index] - chunked[index])
            difference += delta * delta
        }
        let relative = (difference / Double(compared)).squareRoot() / rms(whole[4_096..<(4_096 + compared)])
        XCTAssertLessThan(relative, 0.1)
    }

    func testNoClickAppearsWhereOneBlockEndsAndTheNextBegins() throws {
        let output = stream(try SpeedEffect(speed: 0.85, rate: rate), sine(48_000), block: 480)
        var largestStep: Float = 0
        for index in 4_097..<output.count { largestStep = max(largestStep, abs(output[index] - output[index - 1])) }
        XCTAssertLessThan(largestStep, 0.15)
    }

    func testTwoEffectsGivenTheSameInputProduceTheSameOutputSoNothingLeaksBetweenParents() throws {
        let input = sine(24_000)
        let first = stream(try SpeedEffect(speed: 0.85, rate: rate), input, block: 480)
        let second = stream(try SpeedEffect(speed: 0.85, rate: rate), input, block: 480)
        XCTAssertEqual(first.count, second.count)
        XCTAssertEqual(first, second)
    }

    func testAnExplicitSpeedEnablesTheEffectAndTheReceiptCountsItsFramesWhileSpeedOneCountsNone() throws {
        for (speed, expectsFrames) in [(1.0, false), (0.85, true)] {
            let rig = try PlaybackFixture(speed: speed)
            let page = try rig.writePage("page-1", frames: 2_400)
            _ = rig.playback.accept(rig.block(first: 0, frames: 2_400, page: "page-1", file: page))
            _ = rig.playback.pump()
            let receipts = rig.playback.fenceAll(.callEnd, complete: true)
            XCTAssertEqual(receipts.count, 1, "speed \(speed)")
            XCTAssertEqual(receipts.first?.postEffectFramesRendered != nil, expectsFrames, "speed \(speed)")
        }
    }
}
