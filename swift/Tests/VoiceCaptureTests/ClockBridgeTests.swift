import XCTest
import CAtomics
@testable import copilot_capture

/// The original clock bridge: it follows a drifting input clock by changing its rate, never by deleting samples, and it
/// keeps what it could not accept yet.
final class ClockBridgeTests: XCTestCase {
    private let outputRate = 48_000.0
    private let stepNs: UInt64 = 20_000_000
    private let framesPerStep = 960
    private let leadMs = 40.0

    private func config(fifoMs: Double = 500) -> ClockBridge.Config {
        ClockBridge.Config(inputRate: outputRate, outputRate: outputRate, leadMs: leadMs, fifoMs: fifoMs, reserveMs: 100)
    }

    private func bridge(fifoMs: Double = 500) throws -> ClockBridge {
        try ClockBridge(name: "test", config: config(fifoMs: fifoMs))
    }

    /// One device period at the output clock, read the way the destination callback reads the queue; returns the frames it got
    /// (a shortfall is the queue's underrun).
    private func pull(_ bridge: ClockBridge, frames: Int) -> [Float] {
        var destination = [Float](repeating: 0, count: frames)
        let got = destination.withUnsafeMutableBufferPointer { mc_voice_pcm_pull(bridge.queue, $0.baseAddress, UInt32(frames)) }
        return Array(destination.prefix(Int(got)))
    }

    private func write(_ bridge: ClockBridge, _ samples: [Float]) -> Bool {
        samples.withUnsafeBufferPointer { bridge.write($0.baseAddress!, count: samples.count) }
    }

    private struct DriftRun {
        var snapshots: [ClockBridge.Diagnostics] = []
        var settled: ClockBridge.Diagnostics?
    }

    /// Runs `seconds` of simulated time with the input clock `ppm` parts per million away from the output clock.
    private func run(_ bridge: ClockBridge, ppm: Double, seconds: Int, settleSeconds: Int) -> DriftRun {
        var result = DriftRun()
        let steps = seconds * 50
        let settleStep = settleSeconds * 50
        var carry = 0.0
        let start: UInt64 = 5_000_000_000
        let block = [Float](repeating: 0.25, count: framesPerStep + 2)
        for step in 0..<steps {
            carry += Double(framesPerStep) * (1 + ppm / 1_000_000)
            let count = Int(carry)
            carry -= Double(count)
            _ = block.withUnsafeBufferPointer { bridge.write($0.baseAddress!, count: count) }
            bridge.pump(now: start + UInt64(step) * stepNs)
            _ = pull(bridge, frames: framesPerStep)
            if step >= settleStep { result.snapshots.append(bridge.snapshot()) }
            if step == settleStep { result.settled = bridge.snapshot() }
        }
        return result
    }

    private func assertFollowsDrift(ppm: Double, file: StaticString = #filePath, line: UInt = #line) throws {
        let subject = try bridge()
        let outcome = run(subject, ppm: ppm, seconds: 180, settleSeconds: 60)
        let truth = 1 + ppm / 1_000_000
        XCTAssertFalse(outcome.snapshots.isEmpty, file: file, line: line)
        for snapshot in outcome.snapshots {
            XCTAssertGreaterThanOrEqual(snapshot.rate, 0.995, file: file, line: line)
            XCTAssertLessThanOrEqual(snapshot.rate, 1.005, file: file, line: line)
        }
        let last = try XCTUnwrap(outcome.snapshots.last)
        XCTAssertEqual(last.rate, truth, accuracy: 0.001, "rate \(last.rate) vs measured ratio \(truth)", file: file, line: line)
        XCTAssertEqual(last.clockRatio, truth, accuracy: 0.001, file: file, line: line)
        // the level held across FIFO and destination queue, as the controller's error in milliseconds
        let offsets = outcome.snapshots.map { Double($0.offsetFrames) / outputRate * 1000 }
        XCTAssertLessThan(abs(offsets.min() ?? 0), 25, "the level fell away from its lead: \(offsets.min() ?? 0) ms", file: file, line: line)
        XCTAssertLessThan(abs(offsets.max() ?? 0), 25, "the level grew away from its lead: \(offsets.max() ?? 0) ms", file: file, line: line)
        let settled = try XCTUnwrap(outcome.settled)
        XCTAssertEqual(last.underrunFrames, settled.underrunFrames, "the bridge underran after it had settled", file: file, line: line)
        XCTAssertEqual(last.overflowEpisodes, settled.overflowEpisodes, "the bridge overflowed after it had settled", file: file, line: line)
    }

    func testAnInputClockTwoHundredPartsPerMillionFastKeepsTheFifoAtItsLead() throws {
        try assertFollowsDrift(ppm: 200)
    }

    func testAnInputClockTwoHundredPartsPerMillionSlowKeepsTheFifoAtItsLead() throws {
        try assertFollowsDrift(ppm: -200)
    }

    func testTwoClocksThatAgreeKeepTheRateAtOne() throws {
        let subject = try bridge()
        let outcome = run(subject, ppm: 0, seconds: 60, settleSeconds: 20)
        let last = try XCTUnwrap(outcome.snapshots.last)
        XCTAssertEqual(last.rate, 1.0, accuracy: 0.001)
        XCTAssertEqual(last.underrunFrames, try XCTUnwrap(outcome.settled).underrunFrames)
    }

    func testAWriteLargerThanTheFifoReturnsFalseAndHoldsTheRemainder() throws {
        let subject = try bridge(fifoMs: 100)
        XCTAssertFalse(subject.holdsRemainder)
        XCTAssertTrue(write(subject, [Float](repeating: 0.5, count: 480)))
        XCTAssertFalse(subject.holdsRemainder)
        XCTAssertFalse(write(subject, [Float](repeating: 0.5, count: 48_000)))
        XCTAssertTrue(subject.holdsRemainder)
    }

    func testTheHeldRemainderIsRetriedAndEverySampleComesOutNothingLost() throws {
        let subject = try bridge(fifoMs: 100)
        let total = 480_000
        var written = 0
        var heard = 0.0
        var step: UInt64 = 0
        let start: UInt64 = 5_000_000_000
        while written < total || subject.holdsRemainder {
            if !subject.holdsRemainder && written < total {
                let piece = min(48_000, total - written)
                _ = write(subject, [Float](repeating: 0.5, count: piece))
                written += piece
            }
            subject.pump(now: start + step * 10_000_000)
            heard += pull(subject, frames: framesPerStep / 2).reduce(0.0) { $0 + Double($1) }
            step += 1
            XCTAssertLessThan(step, 10_000, "the remainder was never accepted")
            if step >= 10_000 { return }
        }
        for _ in 0..<200 {
            subject.pump(now: start + step * 10_000_000)
            heard += pull(subject, frames: framesPerStep / 2).reduce(0.0) { $0 + Double($1) }
            step += 1
        }
        let heardFrames = heard / 0.5
        XCTAssertGreaterThan(heardFrames, Double(total) * 0.98)
        XCTAssertLessThan(heardFrames, Double(total) * 1.02)
    }

    /// A call at `inputRate` played by a device that takes `quantum` frames at a time from its own clock, `ppm` away from the call's.
    /// The call's sound arrives `arriving` frames at a time, in chunks of at most 512. The worker runs every 2 ms, and once a second it
    /// is `stallMs` late. The device starts `waiting` seconds after the sound. Counted after the first three seconds.
    private func played(quantum: Int, inputRate: Double, outputRate: Double, ppm: Double = 0, stallMs: Int = 0,
                        arriving: Int = 512, waiting: Double = 0.3, seconds: Int = 20) throws -> (missing: UInt64, diagnostics: ClockBridge.Diagnostics) {
        let subject = try ClockBridge(name: "device", config: .init(inputRate: inputRate, outputRate: outputRate, leadMs: leadMs, fifoMs: 500, reserveMs: 100))
        let block = [Float](repeating: 0.25, count: 512)
        let inputPeriod = Double(arriving) / inputRate / (1 + ppm / 1_000_000), pullPeriod = Double(quantum) / outputRate
        let start = 5.0
        var nextInput = start, nextPull = start + waiting, now = start, missingAtStart: UInt64 = 0, settled = false
        var status = mc_voice_pcm_status_t()
        while now < start + Double(seconds) {
            while nextInput <= now {
                for first in stride(from: 0, to: arriving, by: block.count) { _ = write(subject, Array(block.prefix(arriving - first))) }
                nextInput += inputPeriod
            }
            let late = stallMs > 0 && now.truncatingRemainder(dividingBy: 1) < Double(stallMs) / 1000
            if !late { subject.pump(now: UInt64(now * 1e9)) }
            while nextPull <= now {
                _ = pull(subject, frames: quantum)
                subject.coverPull(UInt64(quantum))
                nextPull += pullPeriod
            }
            if !settled && now >= start + 3 {
                settled = true; mc_voice_pcm_status(subject.queue, &status); missingAtStart = status.underrun_frames
            }
            now += 0.002
        }
        mc_voice_pcm_status(subject.queue, &status)
        return (status.underrun_frames - missingAtStart, subject.snapshot())
    }

    func testNoSoundIsMissingWhateverTheDeviceTakesAtOnce() throws {
        for (inputRate, outputRate) in [(48_000.0, 44_100.0), (48_000, 48_000), (24_000, 48_000), (44_100, 48_000)] {
            for quantum in [128, 512, 1024, 2048, 3072, 3763, 4096, 8192] {
                let run = try played(quantum: quantum, inputRate: inputRate, outputRate: outputRate)
                XCTAssertEqual(run.missing, 0, "\(Int(inputRate)) to \(Int(outputRate)), \(quantum) frames at a time")
                XCTAssertEqual(run.diagnostics.overflowEpisodes, 0, "\(Int(inputRate)) to \(Int(outputRate)), \(quantum) frames at a time")
            }
        }
    }

    /// How far behind the call the listener is: what waits beyond the lead, in milliseconds.
    private func behindMs(_ d: ClockBridge.Diagnostics, _ rate: Double) -> Double { Double(d.offsetFrames) / rate * 1000 }

    /// Bluetooth headphones on a live call played 0.56 % slower than the sound came, more than the window the two clocks are measured in
    /// allows: the queue filled in the first seconds, and the other side was heard half a second late or more for the whole call.
    func testHeadphonesThatPlaySlowerThanTheSoundComesDoNotFallBehind() throws {
        for ppm in [-13_000.0, -7_500, 5_100, 5_900, 10_000, 15_000] {
            let run = try played(quantum: 882, inputRate: 48_000, outputRate: 44_100, ppm: ppm, stallMs: 8, seconds: 60)
            print("METRIC headphones \(ppm) ppm away, after a minute: \(behindMs(run.diagnostics, 44_100)) ms behind, rate \(run.diagnostics.rate), missing \(run.missing), overflows \(run.diagnostics.overflowEpisodes)")
            XCTAssertLessThan(abs(behindMs(run.diagnostics, 44_100)), 60, "\(ppm) ppm")
            XCTAssertEqual(run.diagnostics.overflowEpisodes, 0, "\(ppm) ppm"); XCTAssertLessThan(run.missing, 4_410, "\(ppm) ppm")
        }
    }

    /// What piled up while the headphones changed mode must not stay in the listener's ear for minutes.
    func testABacklogIsCaughtUpWithinAMinuteWithNothingLost() throws {
        let subject = try bridge()
        for _ in 0..<20 { XCTAssertTrue(write(subject, [Float](repeating: 0.25, count: framesPerStep))) }
        let before = behindMs(subject.snapshot(), outputRate)
        let last = try XCTUnwrap(run(subject, ppm: 0, seconds: 60, settleSeconds: 59).snapshots.last)
        print("METRIC backlog: \(before) ms, after a minute \(behindMs(last, outputRate)) ms")
        XCTAssertGreaterThan(before, 300); XCTAssertLessThan(behindMs(last, outputRate), 60)
        XCTAssertEqual(last.underrunFrames, 0); XCTAssertEqual(last.overflowEpisodes, 0)
    }

    func testNoSoundIsMissingWithDriftingClocksAndALateWorker() throws {
        for ppm in [-300.0, 300] {
            for quantum in [512, 3763, 8192] {
                let run = try played(quantum: quantum, inputRate: 48_000, outputRate: 44_100, ppm: ppm, stallMs: 8, seconds: 60)
                XCTAssertEqual(run.missing, 0, "\(ppm) ppm, \(quantum) frames at a time")
                XCTAssertEqual(run.diagnostics.rate, 1 + ppm / 1_000_000, accuracy: 0.0015, "\(quantum) frames at a time change the pitch")
                XCTAssertEqual(run.diagnostics.anomalies, 0, "\(quantum) frames at a time look like a broken clock")
            }
        }
    }

    /// A microphone that hands over most of a tenth of a second at once leaves nothing to play between two of its blocks unless the lead
    /// covers a block: the own voice then has a hole every couple of seconds for the whole call.
    func testNoSoundIsMissingWhateverTheMicrophoneHandsOverAtOnce() throws {
        for arriving in [480, 2048, 3763, 4096] {
            for (quantum, ppm) in [(512, 0.0), (512, 300), (512, -300), (4096, 300)] {
                let run = try played(quantum: quantum, inputRate: 48_000, outputRate: 48_000, ppm: ppm, stallMs: 8, arriving: arriving,
                                     waiting: 0.06, seconds: 120)
                XCTAssertEqual(run.missing, 0, "\(arriving) frames arriving at once, \(quantum) taken at once, \(ppm) ppm")
                XCTAssertEqual(run.diagnostics.anomalies, 0, "\(arriving) frames arriving at once look like a broken clock")
            }
        }
    }

    /// One late worker run hands over a long stretch at once; that is not how the microphone delivers, and the delay must not grow by it.
    func testOneLateRunDoesNotMakeTheLeadLonger() throws {
        let subject = try bridge()
        let block = [Float](repeating: 0.25, count: 480)
        for step in 0..<600 {
            for _ in 0..<(step == 300 ? 20 : 1) { _ = write(subject, block) }
            subject.pump(now: 5_000_000_000 + UInt64(step) * 10_000_000)
            _ = pull(subject, frames: 480)
        }
        XCTAssertEqual(subject.snapshot().leadMs, leadMs, accuracy: 0.001)
    }

    func testTheLeadStaysShortForADeviceThatTakesLittle() throws {
        let run = try played(quantum: 512, inputRate: 48_000, outputRate: 48_000)
        XCTAssertEqual(run.diagnostics.leadMs, leadMs, accuracy: 0.001)
    }

    func testABridgeThatKeepsLosingArrivingSoundIsFailingAndAQuietCallIsNot() throws {
        let losing = try bridge(), quiet = try bridge()
        let block = [Float](repeating: 0.25, count: framesPerStep)
        for step in 0..<250 {
            _ = write(losing, block)
            for subject in [losing, quiet] {
                subject.pump(now: 5_000_000_000 + UInt64(step) * stepNs)
                _ = pull(subject, frames: 6_000)
            }
        }
        XCTAssertTrue(losing.failing)
        XCTAssertFalse(quiet.failing)
    }
}
