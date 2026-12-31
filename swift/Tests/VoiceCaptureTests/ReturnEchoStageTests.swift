import XCTest
import CopilotKit
@testable import copilot_capture

/// The return-echo stage and its reference clock: which route may use it, which reference frames it may use, and how
/// the reference is paced against the remote frames.
final class ReturnEchoStageTests: XCTestCase {
    private let base: UInt64 = 20_000_000_000
    private let frameNs: UInt64 = 10_000_000
    /// The default configuration's timings, the ones a stage built without explicit timing uses.
    private let timing = ReturnEcho.Timing(CaptureVoiceTunables())

    private func stage(rate: Int = 48_000, eligible: Bool = true, reason: String = "") throws -> ReturnEcho {
        try XCTUnwrap(ReturnEcho(rate: rate, filters: 64, ringSeconds: 10, eligible: eligible, reason: reason, routeGeneration: 1))
    }

    private func tone(frame index: Int, size: Int, rate: Int) -> [Int16] {
        (0..<size).map { sample in
            Int16(8_000 * sin(2 * Double.pi * 1_000 * Double(index * size + sample) / Double(rate)))
        }
    }

    private func feedSilence(_ stage: ReturnEcho, emissionNs: UInt64, frames: Int = 1) {
        let silence = [Float](repeating: 0, count: stage.frameSize * frames)
        silence.withUnsafeBufferPointer { buffer in
            stage.reference.feed(buffer.baseAddress!, count: silence.count, inputRate: Double(stage.rate), emissionNs: emissionNs)
        }
    }

    private func process(_ stage: ReturnEcho, _ frame: [Int16], at ns: UInt64) -> [Int16] {
        var copy = frame
        copy.withUnsafeMutableBufferPointer { buffer in
            _ = stage.process(buffer.baseAddress!, originNs: ns)
        }
        return copy
    }

    private func run(_ stage: ReturnEcho, frames: Int, firstCaptureNs: UInt64,
                     referenceStart: (Int, UInt64) -> UInt64?) -> (inputs: [[Int16]], outputs: [[Int16]]) {
        var inputs: [[Int16]] = []
        var outputs: [[Int16]] = []
        for index in 0..<frames {
            let captureNs = firstCaptureNs + UInt64(index) * frameNs
            if let start = referenceStart(index, captureNs) { feedSilence(stage, emissionNs: start) }
            let input = tone(frame: index, size: stage.frameSize, rate: stage.rate)
            inputs.append(input)
            outputs.append(process(stage, input, at: captureNs))
        }
        return (inputs, outputs)
    }

    func testOnlyAControlledBlackHoleUplinkThatIsRunningIsEligible() {
        XCTAssertTrue(ReturnEcho.eligibility(uplink: .blackHole, blackHoleRunning: true).enabled)
        XCTAssertFalse(ReturnEcho.eligibility(uplink: .blackHole, blackHoleRunning: false).enabled)
        let physical = ReturnEcho.eligibility(uplink: .physical, blackHoleRunning: true)
        XCTAssertFalse(physical.enabled)
        XCTAssertTrue(physical.reason.lowercased().contains("physical"), physical.reason)
        let unknown = ReturnEcho.eligibility(uplink: .unknown, blackHoleRunning: true)
        XCTAssertFalse(unknown.enabled)
        XCTAssertTrue(unknown.reason.lowercased().contains("unknown"), unknown.reason)
    }

    func testTheStageRunsAtSixteenThirtyTwoAndFortyEightKilohertzAndRefusesFortyFourPointOne() throws {
        for (rate, size) in [(16_000, 160), (32_000, 320), (48_000, 480)] {
            let running = try stage(rate: rate)
            XCTAssertEqual(running.rate, rate)
            XCTAssertEqual(running.frameSize, size)
        }
        XCTAssertNil(ReturnEcho(rate: 44_100, filters: 64, ringSeconds: 10, eligible: true, reason: "", routeGeneration: 1))
    }

    func testAnIneligibleRouteLeavesEveryFrameExactlyAsItArrived() throws {
        let bypassed = try stage(eligible: false, reason: "physical_mic")
        let result = run(bypassed, frames: 60, firstCaptureNs: base) { _, captureNs in captureNs - 20_000_000 }
        XCTAssertEqual(result.outputs, result.inputs)
        XCTAssertTrue(String(describing: bypassed.diagnostics()).contains("physical_mic"))
    }

    func testAFreshReferenceIsUsedSoTheChecksOfUnusedOnesProveSomething() throws {
        let running = try stage()
        _ = run(running, frames: 120, firstCaptureNs: base) { _, captureNs in captureNs - 20_000_000 }
        XCTAssertGreaterThan(running.renderFrames, 100)
    }

    /// Two people speak at once and neither call microphone picks up the other's headphones: whatever we send, the other person's
    /// voice reaches the recognizer exactly as the call delivered it, or a number said over us is lost.
    func testAnotherPersonSpeakingOverUsIsLeftExactlyAsTheyCameWhenOurVoiceDoesNotReturn() throws {
        let running = try stage()
        var ours = SplitMix64(seed: 5), theirs = SplitMix64(seed: 6)
        for index in 0..<1_500 {
            // syllables of a quarter of a second, ours and theirs out of step, so that they overlap in part
            feed(running, voice(&ours, frames: running.frameSize, on: index / 25 % 2 == 0), emissionNs: base + UInt64(index) * frameNs)
            let arrived = voice(&theirs, frames: running.frameSize, on: index / 35 % 2 == 0)
            XCTAssertEqual(process(running, arrived, at: base + UInt64(index) * frameNs), arrived, "frame \(index) was changed")
        }
        XCTAssertGreaterThan(running.renderFrames, 1_400, "our voice never reached the stage, so the check proves nothing")
    }

    private func voice(_ random: inout SplitMix64, frames: Int, on: Bool) -> [Int16] {
        (0..<frames).map { _ in let value = Int16(Int(random.next() % 6_001) - 3_000); return on ? value : 0 }
    }
    private func feed(_ stage: ReturnEcho, _ pcm: [Int16], emissionNs: UInt64) {
        pcm.map { Float($0) / 32_768 }.withUnsafeBufferPointer {
            stage.reference.feed($0.baseAddress!, count: pcm.count, inputRate: Double(stage.rate), emissionNs: emissionNs)
        }
    }

    func testReferenceEmittedAfterTheRemoteFrameIsNeverUsed() throws {
        let running = try stage()
        // 45 frames: every reference fed is still emitted after the last remote frame
        let result = run(running, frames: 45, firstCaptureNs: base) { _, captureNs in captureNs + 500_000_000 }
        XCTAssertEqual(result.outputs, result.inputs)
        XCTAssertEqual(running.renderFrames, 0)
    }

    func testAReferenceOlderThanTheFreshnessLimitIsNeverUsed() throws {
        let running = try stage()
        for index in 0..<10 { feedSilence(running, emissionNs: base + UInt64(index) * frameNs) }
        let staleStart = base + 10 * frameNs + timing.freshnessNs * 4 + 2_000_000_000
        let result = run(running, frames: 60, firstCaptureNs: staleStart) { _, _ in nil }
        XCTAssertEqual(result.outputs, result.inputs)
        XCTAssertEqual(running.renderFrames, 0)
    }

    func testTheDiagnosticsNameTheModeBypassReasonEpochRateDelayAndEchoMeasures() throws {
        let running = try stage()
        _ = run(running, frames: 20, firstCaptureNs: base) { _, captureNs in captureNs - 20_000_000 }
        let keys = running.diagnostics().keys.map { $0.lowercased() }
        for token in ["mode", "bypass", "epoch", "rate", "delay", "erl", "erle", "discontinuit"] {
            XCTAssertTrue(keys.contains { $0.contains(token) }, "no diagnostic field mentions \(token); fields are \(keys)")
        }
        XCTAssertTrue(String(describing: running.diagnostics()).lowercased().contains("diagnostic"),
                      "the numbers are not labelled as diagnostics")
    }

    func testNoAgentTextCueIsDerivedFromTheEchoDelay() throws {
        let running = try stage()
        _ = run(running, frames: 20, firstCaptureNs: base) { _, captureNs in captureNs - 20_000_000 }
        let keys = running.diagnostics().keys.map { $0.lowercased() }
        XCTAssertFalse(keys.contains { $0.contains("agent") || $0.contains("cue") })
    }

    func testAnEchoStageForAnotherRouteGenerationReportsThatGeneration() throws {
        let first = try XCTUnwrap(ReturnEcho(rate: 48_000, filters: 64, ringSeconds: 10, eligible: true, reason: "", routeGeneration: 3))
        let second = try XCTUnwrap(ReturnEcho(rate: 48_000, filters: 64, ringSeconds: 10, eligible: true, reason: "", routeGeneration: 4))
        XCTAssertEqual(first.routeGeneration, 3)
        XCTAssertEqual(second.routeGeneration, 4)
    }

    func testABurstOfTwoHundredReferenceFramesIsSpreadOverCaptureFramesAtMostTwoAtATime() throws {
        XCTAssertGreaterThanOrEqual(Int(ReturnEcho.renderFramesPerCapture), 1)
        XCTAssertLessThanOrEqual(Int(ReturnEcho.renderFramesPerCapture), 2)
        let running = try stage()
        let probe = ReturnReferenceClock(rate: 48_000, ringSeconds: 10, discontinuityNs: timing.discontinuityNs)
        let burst = [Float](repeating: 0, count: 480 * 200)
        for clock in [running.reference, probe] {
            burst.withUnsafeBufferPointer { buffer in
                clock.feed(buffer.baseAddress!, count: burst.count, inputRate: 48_000, emissionNs: base)
            }
        }
        let farFuture = base + 100_000_000_000
        let total = probe.take(emittedBy: farFuture, limit: 10_000).count
        XCTAssertGreaterThanOrEqual(total, 190)
        // captures inside the freshness window of the burst's first frames, so none of them is discarded as stale
        let captures = 5
        let firstCapture = base + timing.freshnessNs - 10 * frameNs
        for index in 0..<captures {
            _ = process(running, tone(frame: index, size: 480, rate: 48_000), at: firstCapture + UInt64(index) * frameNs)
        }
        XCTAssertEqual(running.renderFrames, UInt64(captures * ReturnEcho.renderFramesPerCapture))
        let left = running.reference.take(emittedBy: farFuture, limit: 10_000).count
        XCTAssertEqual(left, total - captures * ReturnEcho.renderFramesPerCapture)
    }

    /// Our own speech coming back through the far end a good fraction of a second late is still taken out of the remote channel, so
    /// the transcript does not repeat what was just said.
    func testAnEchoReturningFourHundredMillisecondsLateIsRemoved() throws {
        let running = try stage()
        var random = SplitMix64(seed: 11)
        var history: [[Int16]] = []
        var inputEnergy = 0.0
        var outputEnergy = 0.0
        let total = 1_500
        let delayFrames = 40
        for index in 0..<total {
            let far: [Int16] = (0..<running.frameSize).map { _ in Int16(Int(random.next() % 6_001) - 3_000) }
            history.append(far)
            let emissionNs = base + UInt64(index) * frameNs
            let reference = far.map { Float($0) / 32_768 }
            reference.withUnsafeBufferPointer { buffer in
                running.reference.feed(buffer.baseAddress!, count: reference.count, inputRate: Double(running.rate), emissionNs: emissionNs)
            }
            let echo: [Int16] = index >= delayFrames
                ? history[index - delayFrames].map { Int16(Double($0) * 0.4) }
                : [Int16](repeating: 0, count: running.frameSize)
            let cleaned = process(running, echo, at: emissionNs)
            if index >= total - 100 {
                inputEnergy += energy(echo)
                outputEnergy += energy(cleaned)
            }
        }
        let reductionDb = 10 * log10(inputEnergy / max(outputEnergy, 1))
        XCTAssertGreaterThan(reductionDb, 20, "the echo was reduced by only \(reductionDb) dB")
    }
}

final class ReturnReferenceClockTests: XCTestCase {
    /// The default configuration's timings, as a stage built without explicit timing uses them.
    private let timing = ReturnEcho.Timing(CaptureVoiceTunables())
    private let start: UInt64 = 1_000_000_000

    private func feed(_ clock: ReturnReferenceClock, samples: Int, inputRate: Double, at ns: UInt64) {
        let pcm = [Float](repeating: 0.1, count: samples)
        pcm.withUnsafeBufferPointer { buffer in
            clock.feed(buffer.baseAddress!, count: samples, inputRate: inputRate, emissionNs: ns)
        }
    }

    func testTheClockWorksInTenMillisecondFramesAtItsRate() {
        for rate in [16_000, 32_000, 48_000] {
            let clock = ReturnReferenceClock(rate: rate, ringSeconds: 10, discontinuityNs: timing.discontinuityNs)
            XCTAssertEqual(clock.rate, rate)
            XCTAssertEqual(clock.frameSize, rate / 100)
        }
    }

    func testNoFrameEmittedAfterTheCaptureTimeIsHandedOut() {
        let clock = ReturnReferenceClock(rate: 48_000, ringSeconds: 10, discontinuityNs: timing.discontinuityNs)
        feed(clock, samples: 2_400, inputRate: 48_000, at: start)
        XCTAssertEqual(clock.take(emittedBy: start - 1, limit: 100).count, 0)
        XCTAssertEqual(clock.take(emittedBy: start - 500_000_000, limit: 100).count, 0)
    }

    func testFramesEmittedByTheCaptureTimeAreHandedOutAndNoMoreThanTheLimit() {
        let clock = ReturnReferenceClock(rate: 48_000, ringSeconds: 10, discontinuityNs: timing.discontinuityNs)
        feed(clock, samples: 2_400, inputRate: 48_000, at: start)
        XCTAssertLessThanOrEqual(clock.take(emittedBy: start + 2_000_000_000, limit: 2).count, 2)
        let rest = clock.take(emittedBy: start + 2_000_000_000, limit: 100).count
        XCTAssertGreaterThanOrEqual(rest, 2)
        XCTAssertLessThanOrEqual(rest, 3)
        XCTAssertEqual(clock.take(emittedBy: start + 2_000_000_000, limit: 100).count, 0)
    }

    func testAFrameStillInTheFutureStaysQueuedUntilItsTimeComes() {
        let clock = ReturnReferenceClock(rate: 48_000, ringSeconds: 10, discontinuityNs: timing.discontinuityNs)
        feed(clock, samples: 2_400, inputRate: 48_000, at: start)
        let early = clock.take(emittedBy: start + 35_000_000, limit: 100).count
        XCTAssertGreaterThanOrEqual(early, 3)
        XCTAssertLessThanOrEqual(early, 4)
        let later = clock.take(emittedBy: start + 2_000_000_000, limit: 100).count
        XCTAssertGreaterThanOrEqual(early + later, 4)
        XCTAssertLessThanOrEqual(early + later, 5)
    }

    func testStaleFramesCanBeDiscardedAndTheRestStillComesOut() {
        let clock = ReturnReferenceClock(rate: 48_000, ringSeconds: 10, discontinuityNs: timing.discontinuityNs)
        feed(clock, samples: 2_400, inputRate: 48_000, at: start)
        let discarded = clock.discard(emittedBefore: start + 25_000_000)
        XCTAssertGreaterThanOrEqual(discarded, 2)
        XCTAssertLessThanOrEqual(discarded, 3)
        let rest = clock.take(emittedBy: start + 2_000_000_000, limit: 100).count
        XCTAssertGreaterThanOrEqual(discarded + rest, 4)
        XCTAssertLessThanOrEqual(discarded + rest, 5)
    }

    // five seconds of 44.1 kHz input: about 500 frames at 48 kHz less the converter's held tail; unconverted it would be 459
    func testAnotherInputRateIsConvertedToTheCaptureCadence() {
        let clock = ReturnReferenceClock(rate: 48_000, ringSeconds: 10, discontinuityNs: timing.discontinuityNs)
        for second in 0..<5 { feed(clock, samples: 44_100, inputRate: 44_100, at: start + UInt64(second) * 1_000_000_000) }
        let frames = clock.take(emittedBy: start + 10_000_000_000, limit: 1_000).count
        XCTAssertGreaterThanOrEqual(frames, 485)
        XCTAssertLessThanOrEqual(frames, 500)
    }
}
