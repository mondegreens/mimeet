import XCTest
import CopilotKit
@testable import copilot_capture

/// On a route change or the end of a stream the converter, the echo stage and the framer give back only the real tail,
/// with no padding and no raw partial frame.
final class RouteChangeDrainTests: XCTestCase {
    private var folder = ""
    private let base: UInt64 = 5_000_000_000

    override func setUpWithError() throws {
        folder = try makeTemporaryDirectory("drain")
    }

    override func tearDown() {
        try? FileManager.default.removeItem(atPath: folder)
    }

    private struct Rig {
        let source: ProcessedSource
        let ring: VoiceRingWriter
    }

    private func rig(name: String, inputRate: Double) throws -> Rig {
        let directory = folder + "/" + name
        try FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true)
        let pipe = ChannelPipe(channel: .mic, ring: try RingWriter(channel: .mic, dir: directory), mirror: nil,
                               marks: try Marks(dir: directory))
        let ring = try VoiceRingWriter(path: directory + "/mic.ring", kind: .mic, sampleRate: 48_000, ringSeconds: 2, captureEpoch: 1,
                                       sourceGeneration: 1, startNs: base, captureRate: Int64(inputRate))
        let source = ProcessedSource(kind: .mic, localView: pipe)
        let echo = try XCTUnwrap(ReturnEcho(rate: 48_000, filters: 64, ringSeconds: 10, eligible: false, reason: "physical_mic",
                                            routeGeneration: 1))
        source.begin(ring: ring, inputRate: inputRate, upstreamDelayNs: 0, echo: echo)
        return Rig(source: source, ring: ring)
    }

    private func ramp(_ count: Int) -> [Float] {
        (0..<count).map { Float($0 + 1) / 4_000 }
    }

    private func feed(_ source: ProcessedSource, _ samples: [Float], at originNs: UInt64) {
        samples.withUnsafeBufferPointer { source.accept($0.baseAddress!, count: samples.count, originNs: originNs) }
    }

    private func published(_ ring: VoiceRingWriter) throws -> [Int16] {
        let data = try Data(contentsOf: URL(fileURLWithPath: ring.path))
        let index = data.withUnsafeBytes { Int($0.loadUnaligned(fromByteOffset: VoiceRingLayout.writeIndex, as: UInt64.self)) }
        return (0..<index).map { frame in
            Int16(bitPattern: data.withUnsafeBytes {
                $0.loadUnaligned(fromByteOffset: VoiceRingLayout.headerBytes + (frame % Int(ring.capacity)) * 2, as: UInt16.self)
            })
        }
    }

    func testARouteChangePublishesOnlyTheRealPartialFrameWithItsSamplesAndStartsANewGeneration() throws {
        let rig = try rig(name: "same-rate", inputRate: 48_000)
        let input = ramp(1_000)
        feed(rig.source, input, at: base)
        let generationBefore = rig.source.processingGeneration
        let drainedBefore = Int(rig.source.tailFramesDrained)
        _ = rig.source.takeDiscontinuities()

        rig.source.reconfigure(inputRate: 44_100, upstreamDelayNs: 0, echo: nil)

        let samples = try published(rig.ring)
        XCTAssertEqual(samples.count, 1_000, "a partial frame must be published as its real samples, not padded to a whole frame")
        for (index, sample) in samples.enumerated() {
            XCTAssertEqual(Double(sample), Double(input[index]) * 32_768, accuracy: 2, "frame \(index)")
        }
        XCTAssertEqual(Int(rig.source.tailFramesDrained) - drainedBefore, 40)
        XCTAssertGreaterThan(rig.source.processingGeneration, generationBefore)
        let discontinuities = rig.source.takeDiscontinuities()
        XCTAssertEqual(discontinuities.last?.processingGeneration, rig.source.processingGeneration)
        XCTAssertEqual(discontinuities.last?.sourceKind, .mic)
    }

    func testAConvertedStreamEndsWithItsRealTailAndNothingBeyondIt() throws {
        let rig = try rig(name: "converted", inputRate: 44_100)
        let input = ramp(4_000)
        for start in stride(from: 0, to: input.count, by: 441) {
            feed(rig.source, Array(input[start..<min(start + 441, input.count)]), at: base + UInt64(start) * 22_675)
        }
        rig.source.endStream(drain: true)
        let samples = try published(rig.ring)
        let expected = Int((Double(input.count) * 48_000 / 44_100).rounded())
        XCTAssertLessThanOrEqual(abs(samples.count - expected), 1, "published \(samples.count), expected \(expected)")
        XCTAssertNotEqual(samples.last, 0, "the tail ended in padding")
        XCTAssertTrue(samples.suffix(20).allSatisfy { $0 != 0 }, "padding was published after the real samples")
        rig.source.endStream(drain: true)
        XCTAssertEqual(try published(rig.ring).count, samples.count)
    }

    func testEndingWithoutDrainPublishesNothingMoreAndCountsTheDroppedTail() throws {
        let rig = try rig(name: "cancelled", inputRate: 48_000)
        feed(rig.source, ramp(1_000), at: base)
        let before = try published(rig.ring).count
        XCTAssertLessThanOrEqual(before, 1_000)
        rig.source.endStream(drain: false)
        XCTAssertEqual(try published(rig.ring).count, before)
        XCTAssertGreaterThanOrEqual(Int(rig.source.tailFramesCancelled), 40)
        XCTAssertLessThanOrEqual(Int(rig.source.tailFramesCancelled), 1_000)
    }
}
