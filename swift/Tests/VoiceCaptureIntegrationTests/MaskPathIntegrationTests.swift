import XCTest
import CAtomics
@testable import copilot_capture

/// A held command is masked in the input callback before either copy of the audio is kept: the recognizer's and Own's.
final class MaskPathIntegrationTests: XCTestCase {
    private let base: UInt64 = 20_000_000_000

    private struct Drained {
        var samples: [Float] = []
        var hostTimes: [UInt64] = []
    }

    private func drain(_ queue: OpaquePointer) -> Drained {
        var result = Drained()
        var destination = [Float](repeating: 0, count: 65_536)
        var chunk = mc_chunk_t()
        while true {
            let popped = destination.withUnsafeMutableBufferPointer { buffer in
                mc_spsc_pop(queue, buffer.baseAddress, buffer.count, &chunk)
            }
            if popped == 0 { break }
            result.samples += destination.prefix(Int(chunk.frames))
            result.hostTimes.append(chunk.host_time)
        }
        return result
    }

    private func feed(_ hub: VoiceAudioHub, _ samples: [Float], at hostNs: UInt64) {
        samples.withUnsafeBufferPointer { hub.acceptProcessedInput($0.baseAddress!, frames: UInt32(samples.count), hostNs: hostNs) }
    }

    private func input(_ count: Int, from start: Int = 0) -> [Float] {
        (0..<count).map { Float(start + $0 + 1) / 65_536 }
    }

    private let rate = 48_000

    private func zeroIndices(_ samples: [Float]) -> Range<Int>? {
        let zeros = samples.enumerated().filter { $0.element == 0 }.map { $0.offset }
        guard let first = zeros.first, let last = zeros.last else { return nil }
        XCTAssertEqual(zeros.count, last + 1 - first, "the masked samples are not one run")
        return first..<(last + 1)
    }

    func testAPressInsideABlockZeroesBothCopiesFromTheStartSampleAndLeavesEarlierSamplesAlone() throws {
        let fixture = try HubFixture()
        let hub = try XCTUnwrap(fixture.hub)
        mc_voice_gate_begin(hub.commandGate, 1, base + 10_000_000)
        let block = input(rate / 10)
        feed(hub, block, at: base)
        let start = rate / 100
        for (name, queue) in [("recognizer copy", hub.processedMic), ("own copy", hub.ownInput)] {
            let copy = drain(queue)
            XCTAssertEqual(copy.samples.count, block.count, name)
            XCTAssertEqual(Array(copy.samples.prefix(start)), Array(block.prefix(start)), "\(name): samples before the press changed")
            XCTAssertTrue(copy.samples.dropFirst(start).allSatisfy { $0 == 0 }, "\(name): command audio was kept")
            XCTAssertEqual(copy.hostTimes, [base], "\(name): the chunk carries its origin time")
        }
        XCTAssertEqual(hub.appliedMaskGeneration, 1)
    }

    func testAReleaseEndsTheMaskAtTheReleaseSampleInBothCopiesWithNoTail() throws {
        let fixture = try HubFixture()
        let hub = try XCTUnwrap(fixture.hub)
        mc_voice_gate_begin(hub.commandGate, 1, base + 10_000_000)
        mc_voice_gate_end(hub.commandGate, 1, base + 25_000_000)
        let block = input(rate / 10)
        feed(hub, block, at: base)
        let start = rate / 100
        let end = rate * 25 / 1_000
        for (name, queue) in [("recognizer copy", hub.processedMic), ("own copy", hub.ownInput)] {
            let samples = drain(queue).samples
            XCTAssertEqual(zeroIndices(samples), start..<end, name)
            XCTAssertEqual(Array(samples.dropFirst(end)), Array(block.dropFirst(end)), "\(name): speech after the release was changed")
        }
    }

    func testAHeldCommandMasksTheNextBlockWholeAndTheBlockAfterTheReleaseIsUntouched() throws {
        let fixture = try HubFixture()
        let hub = try XCTUnwrap(fixture.hub)
        let frames = rate / 10
        mc_voice_gate_begin(hub.commandGate, 1, base + 10_000_000)
        feed(hub, input(frames), at: base)
        _ = drain(hub.processedMic)
        _ = drain(hub.ownInput)
        let second = input(frames, from: frames)
        feed(hub, second, at: base + 100_000_000)
        XCTAssertTrue(drain(hub.processedMic).samples.allSatisfy { $0 == 0 })
        XCTAssertTrue(drain(hub.ownInput).samples.allSatisfy { $0 == 0 })
        mc_voice_gate_end(hub.commandGate, 1, base + 230_000_000)
        let third = input(frames, from: 2 * frames)
        feed(hub, third, at: base + 200_000_000)
        let released = rate * 30 / 1_000
        for (name, queue) in [("recognizer copy", hub.processedMic), ("own copy", hub.ownInput)] {
            let samples = drain(queue).samples
            XCTAssertEqual(zeroIndices(samples), 0..<released, name)
            XCTAssertEqual(Array(samples.dropFirst(released)), Array(third.dropFirst(released)), name)
        }
        let after = input(frames, from: 3 * frames)
        feed(hub, after, at: base + 300_000_000)
        XCTAssertEqual(drain(hub.processedMic).samples, after)
        XCTAssertEqual(drain(hub.ownInput).samples, after)
    }

    func testWithNoCommandNothingIsMaskedAndNoMaskGenerationIsApplied() throws {
        let fixture = try HubFixture()
        let hub = try XCTUnwrap(fixture.hub)
        XCTAssertEqual(hub.appliedMaskGeneration, 0)
        let block = input(4_800)
        feed(hub, block, at: base)
        XCTAssertEqual(drain(hub.processedMic).samples, block)
        XCTAssertEqual(drain(hub.ownInput).samples, block)
        XCTAssertEqual(hub.appliedMaskGeneration, 0)
    }
}
