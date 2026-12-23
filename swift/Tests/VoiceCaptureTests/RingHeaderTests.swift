import XCTest
import CopilotKit
@testable import copilot_capture

/// The version 2 ring file as capture writes it: header fields at their documented offsets, samples in the circular body.
final class RingHeaderTests: XCTestCase {
    private var folder = ""

    override func setUpWithError() throws {
        folder = try makeTemporaryDirectory("ring")
    }

    override func tearDown() {
        try? FileManager.default.removeItem(atPath: folder)
    }

    private func writer(kind: SourceKind = .mic, rate: Int64 = 16_000, seconds: Int64 = 1, epoch: Int64 = 4, generation: Int64 = 2,
                        startNs: UInt64 = 7_000_000_000, captureRate: Int64? = 48_000) throws -> VoiceRingWriter {
        try VoiceRingWriter(path: folder + "/\(kind.rawValue).ring", kind: kind, sampleRate: rate, ringSeconds: seconds,
                            captureEpoch: epoch, sourceGeneration: generation, startNs: startNs, captureRate: captureRate)
    }

    private func file(_ ring: VoiceRingWriter) throws -> Data {
        try Data(contentsOf: URL(fileURLWithPath: ring.path))
    }

    private func u16(_ data: Data, _ offset: Int) -> UInt16 {
        data.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: offset, as: UInt16.self) }
    }

    private func u32(_ data: Data, _ offset: Int) -> UInt32 {
        data.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: offset, as: UInt32.self) }
    }

    private func u64(_ data: Data, _ offset: Int) -> UInt64 {
        data.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: offset, as: UInt64.self) }
    }

    private func append(_ ring: VoiceRingWriter, _ samples: [Int16]) {
        samples.withUnsafeBufferPointer { ring.append($0.baseAddress!, samples.count) }
    }

    func testANewRingHasTheVersionTwoHeaderForItsSourceAndFormat() throws {
        let ring = try writer()
        let header = try file(ring)
        XCTAssertGreaterThanOrEqual(header.count, VoiceRingLayout.headerBytes)
        XCTAssertEqual(String(decoding: header.prefix(4), as: UTF8.self), VoiceRingLayout.magic)
        XCTAssertEqual(u16(header, VoiceRingLayout.versionOffset), 2)
        XCTAssertEqual(u16(header, VoiceRingLayout.sourceKind), VoiceRingLayout.sourceKindCode(.mic))
        XCTAssertEqual(u32(header, VoiceRingLayout.sampleRate), 16_000)
        XCTAssertEqual(u32(header, VoiceRingLayout.encoding), PCMEncoding.s16le.ringCode)
        XCTAssertEqual(u64(header, VoiceRingLayout.captureEpoch), 4)
        XCTAssertEqual(u64(header, VoiceRingLayout.epochStartHostNs), 7_000_000_000)
        XCTAssertEqual(u64(header, VoiceRingLayout.sourceGeneration), 2)
        XCTAssertEqual(u32(header, VoiceRingLayout.channels), 1)
        XCTAssertEqual(u32(header, VoiceRingLayout.captureRate), 48_000)
        XCTAssertEqual(u64(header, VoiceRingLayout.writeIndex), 0)
        XCTAssertEqual(u64(header, VoiceRingLayout.seq) % 2, 0)
    }

    func testTheRemoteSourceKindAndAnUnreportedCaptureRateAreWrittenAsTheirCodes() throws {
        let ring = try writer(kind: .remote, captureRate: nil)
        let header = try file(ring)
        XCTAssertEqual(u16(header, VoiceRingLayout.sourceKind), 1)
        XCTAssertEqual(u32(header, VoiceRingLayout.captureRate), 0)
    }

    func testCapacityIsTheRateTimesTheSecondsOfTheRing() throws {
        for (rate, seconds) in [(Int64(16_000), Int64(1)), (48_000, 2), (44_100, 3)] {
            let ring = try writer(rate: rate, seconds: seconds)
            XCTAssertEqual(ring.capacity, UInt64(rate * seconds))
            XCTAssertEqual(u64(try file(ring), VoiceRingLayout.capacityFrames), UInt64(rate * seconds))
            XCTAssertGreaterThanOrEqual(try file(ring).count, VoiceRingLayout.headerBytes + Int(rate * seconds) * 2)
        }
    }

    func testAppendedSamplesAdvanceTheWriteIndexAndLandInTheBody() throws {
        let ring = try writer()
        let samples: [Int16] = (0..<300).map { Int16($0 + 1) }
        append(ring, samples)
        let data = try file(ring)
        XCTAssertEqual(u64(data, VoiceRingLayout.writeIndex), 300)
        XCTAssertEqual(u64(data, VoiceRingLayout.seq) % 2, 0, "the seqlock was left open")
        for (index, sample) in samples.enumerated() {
            XCTAssertEqual(Int16(bitPattern: u16(data, VoiceRingLayout.headerBytes + index * 2)), sample, "frame \(index)")
        }
    }

    func testTheBodyIsCircularAndKeepsTheNewestFramesAfterAWrap() throws {
        let ring = try writer()
        let total = 20_000
        append(ring, (0..<total).map { Int16(truncatingIfNeeded: $0 % 30_000 + 1) })
        let data = try file(ring)
        XCTAssertEqual(u64(data, VoiceRingLayout.writeIndex), UInt64(total))
        for frame in stride(from: total - 16_000, to: total, by: 997) {
            let slot = frame % 16_000
            XCTAssertEqual(Int16(bitPattern: u16(data, VoiceRingLayout.headerBytes + slot * 2)),
                           Int16(truncatingIfNeeded: frame % 30_000 + 1), "frame \(frame)")
        }
    }

    func testAnchorStateIoAndMaskGenerationAreWrittenAtTheirOffsets() throws {
        let ring = try writer()
        ring.setAnchor(sample: 480, hostNs: 8_000_000_000)
        ring.setState(.capturing, enabled: true)
        ring.setCommandMaskGeneration(7)
        ring.setIO(cycles: 12, lastNs: 9_000_000_000, overruns: 3)
        let data = try file(ring)
        XCTAssertEqual(u64(data, VoiceRingLayout.anchorSample), 480)
        XCTAssertEqual(u64(data, VoiceRingLayout.anchorHostNs), 8_000_000_000)
        XCTAssertEqual(u32(data, VoiceRingLayout.state), VoiceRingState.capturing.rawValue)
        XCTAssertEqual(u32(data, VoiceRingLayout.enabled), 1)
        XCTAssertEqual(u64(data, VoiceRingLayout.commandMaskGeneration), 7)
        XCTAssertEqual(u64(data, VoiceRingLayout.ioCycles), 12)
        XCTAssertEqual(u64(data, VoiceRingLayout.lastIoHostNs), 9_000_000_000)
        XCTAssertEqual(u64(data, VoiceRingLayout.overruns), 3)
        ring.setState(.off, enabled: false)
        let off = try file(ring)
        XCTAssertEqual(u32(off, VoiceRingLayout.state), VoiceRingState.off.rawValue)
        XCTAssertEqual(u32(off, VoiceRingLayout.enabled), 0)
    }

    func testAProcessingGenerationChangeRecordsTheWriteIndexAtThatMoment() throws {
        let ring = try writer()
        append(ring, [Int16](repeating: 5, count: 100))
        ring.setProcessing(delayNs: 20_000_000, leadingFrames: 64, generation: 2)
        append(ring, [Int16](repeating: 5, count: 50))
        let data = try file(ring)
        XCTAssertEqual(u64(data, VoiceRingLayout.processingGeneration), 2)
        XCTAssertEqual(u64(data, VoiceRingLayout.processingDelayNs), 20_000_000)
        XCTAssertEqual(u64(data, VoiceRingLayout.converterLeadingFrames), 64)
        XCTAssertEqual(u64(data, VoiceRingLayout.discontinuityIndex), 100)
        XCTAssertEqual(u64(data, VoiceRingLayout.writeIndex), 150)
    }

    func testRepeatingTheSameGenerationDoesNotMoveTheDiscontinuityIndex() throws {
        let ring = try writer()
        append(ring, [Int16](repeating: 5, count: 100))
        ring.setProcessing(delayNs: 20_000_000, leadingFrames: 64, generation: 2)
        append(ring, [Int16](repeating: 5, count: 50))
        ring.setProcessing(delayNs: 21_000_000, leadingFrames: 64, generation: 2)
        XCTAssertEqual(u64(try file(ring), VoiceRingLayout.discontinuityIndex), 100)
        append(ring, [Int16](repeating: 5, count: 25))
        ring.setProcessing(delayNs: 21_000_000, leadingFrames: 64, generation: 3)
        XCTAssertEqual(u64(try file(ring), VoiceRingLayout.discontinuityIndex), 175)
    }

    func testZeroingTheBodyClearsEverySampleAndUnlinkingRemovesTheFile() throws {
        let ring = try writer()
        append(ring, [Int16](repeating: 1_000, count: 500))
        ring.zeroBody()
        let data = try file(ring)
        XCTAssertTrue(data.dropFirst(VoiceRingLayout.headerBytes).allSatisfy { $0 == 0 })
        ring.unlinkFile()
        XCTAssertFalse(FileManager.default.fileExists(atPath: ring.path))
    }
}
