import XCTest
import CopilotKit
@testable import copilot_capture

/// A processed source tells its owner which frame it is about to overwrite when that frame is pinned, and then writes anyway:
/// the live call is never held back by a recovery span.
final class ProcessedSourcePinFloorTests: XCTestCase {
    private var folder = ""
    private let base: UInt64 = 5_000_000_000
    private let chunkSamples = 4_800
    private let chunkNs: UInt64 = 100_000_000

    override func setUpWithError() throws {
        folder = try makeTemporaryDirectory("pin-floor")
    }

    override func tearDown() {
        try? FileManager.default.removeItem(atPath: folder)
    }

    private struct Rig {
        let source: ProcessedSource
        let ring: VoiceRingWriter
        var capacity: Int64 { Int64(ring.capacity) }
    }

    private struct Announcement {
        let frame: Int64
        let writeIndexAtCall: Int64
    }

    private func rig(name: String) throws -> Rig {
        let directory = folder + "/" + name
        try FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true)
        let pipe = ChannelPipe(channel: .mic, ring: try RingWriter(channel: .mic, dir: directory), mirror: nil,
                               marks: try Marks(dir: directory))
        let ring = try VoiceRingWriter(path: directory + "/mic.ring", kind: .mic, sampleRate: 48_000, ringSeconds: 2, captureEpoch: 1,
                                       sourceGeneration: 1, startNs: base, captureRate: 48_000)
        let source = ProcessedSource(kind: .mic, localView: pipe, tunables: CaptureVoiceTunables())
        let echo = try XCTUnwrap(ReturnEcho(rate: 48_000, filters: 64, ringSeconds: 10, eligible: false, reason: "physical_mic",
                                            routeGeneration: 1))
        source.begin(ring: ring, inputRate: 48_000, upstreamDelayNs: 0, echo: echo)
        return Rig(source: source, ring: ring)
    }

    private func headerBytes(_ ring: VoiceRingWriter) -> Data {
        guard let handle = FileHandle(forReadingAtPath: ring.path) else { return Data() }
        defer { try? handle.close() }
        return handle.readData(ofLength: VoiceRingLayout.headerBytes)
    }

    private func writeIndex(_ ring: VoiceRingWriter) -> Int64 {
        let header = headerBytes(ring)
        guard header.count >= VoiceRingLayout.headerBytes else { return -1 }
        return Int64(header.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: VoiceRingLayout.writeIndex, as: UInt64.self) })
    }

    private func body(_ ring: VoiceRingWriter) throws -> Data {
        try Data(contentsOf: URL(fileURLWithPath: ring.path)).dropFirst(VoiceRingLayout.headerBytes)
    }

    private func tone(_ count: Int, from offset: Int) -> [Float] {
        (0..<count).map { Float(sin(Double(offset + $0) * 0.05)) * 0.5 }
    }

    /// Feeds `chunks` blocks of 100 ms, one after the other, as a device would deliver them.
    private func feed(_ rig: Rig, chunks: Int, firstChunk: Int = 0) {
        for chunk in firstChunk..<(firstChunk + chunks) {
            let samples = tone(chunkSamples, from: chunk * chunkSamples)
            samples.withUnsafeBufferPointer {
                rig.source.accept($0.baseAddress!, count: samples.count, originNs: base + UInt64(chunk) * chunkNs)
            }
        }
    }

    private func chunksFor(ringLengths: Double, _ rig: Rig) -> Int {
        Int((Double(rig.capacity) * ringLengths / Double(chunkSamples)).rounded(.up))
    }

    /// Records every call of `beforeOverwritingPinned` together with the write index of the ring at that moment.
    private func listen(_ rig: Rig, into announcements: AnnouncementLog) {
        rig.source.beforeOverwritingPinned = { [weak self, ring = rig.ring] frame in
            announcements.items.append(Announcement(frame: frame, writeIndexAtCall: self?.writeIndex(ring) ?? -1))
        }
    }

    private final class AnnouncementLog {
        var items: [Announcement] = []
    }

    // Mutant: the announced frame is the write index minus the capacity, so it ignores the samples about to be written
    func testAWriteThatCrossesThePinFloorAnnouncesTheLastFrameItWillOverwriteBeforeItWrites() throws {
        let rig = try rig(name: "announce")
        let log = AnnouncementLog()
        rig.source.pinFloor = 10_000
        listen(rig, into: log)
        feed(rig, chunks: chunksFor(ringLengths: 3, rig))

        let calls = log.items
        XCTAssertGreaterThan(calls.count, 2)
        for call in calls {
            XCTAssertGreaterThan(call.frame, 10_000, "announced a frame that is not pinned")
            XCTAssertGreaterThan(call.frame + rig.capacity, call.writeIndexAtCall, "announced after the write, not before it")
        }
        for (current, next) in zip(calls, calls.dropFirst()) {
            XCTAssertEqual(current.frame, next.writeIndexAtCall - rig.capacity,
                           "the announced frame must be where the write head ends up: write index + count - capacity")
        }
        if let last = calls.last {
            XCTAssertEqual(last.frame, writeIndex(rig.ring) - rig.capacity)
        }
    }

    // Mutant: the source announces every write while a floor is set, even before the write head can reach the pinned frames
    func testNothingIsAnnouncedWhileTheWriteHeadIsStillBelowThePinnedFrames() throws {
        let rig = try rig(name: "below-floor")
        let log = AnnouncementLog()
        rig.source.pinFloor = 10_000
        listen(rig, into: log)
        let ringLength = chunksFor(ringLengths: 1, rig)
        feed(rig, chunks: ringLength)
        XCTAssertTrue(log.items.isEmpty, "announced \(log.items.map { $0.frame }) with the write head still a ring behind the floor")

        feed(rig, chunks: ringLength, firstChunk: ringLength)
        XCTAssertFalse(log.items.isEmpty)
        XCTAssertGreaterThan(log.items.first?.frame ?? 0, 10_000)
    }

    // Mutant: the source announces every wrap although nothing is pinned
    func testWithoutAPinFloorNothingIsAnnouncedWhenTheRingWraps() throws {
        let rig = try rig(name: "no-floor")
        let log = AnnouncementLog()
        listen(rig, into: log)
        feed(rig, chunks: chunksFor(ringLengths: 3, rig))
        XCTAssertGreaterThan(writeIndex(rig.ring), rig.capacity, "the ring did not wrap, so the test proves nothing")
        XCTAssertTrue(log.items.isEmpty)
    }

    // Mutant: the floor is read once and kept, so releasing the last pin does not stop the announcements
    func testClearingThePinFloorStopsTheAnnouncements() throws {
        let rig = try rig(name: "cleared")
        let log = AnnouncementLog()
        rig.source.pinFloor = 0
        listen(rig, into: log)
        let ringLength = chunksFor(ringLengths: 2, rig)
        feed(rig, chunks: ringLength)
        XCTAssertFalse(log.items.isEmpty)

        rig.source.pinFloor = nil
        let before = log.items.count
        feed(rig, chunks: ringLength, firstChunk: ringLength)
        XCTAssertEqual(log.items.count, before)
    }

    // Mutant: the source waits for or drops the write when the frame is pinned, which would cut the live speech
    func testTheSamplesAreWrittenExactlyAsWithoutAPinWhenPinnedFramesAreOverwritten() throws {
        let pinned = try rig(name: "pinned")
        let free = try rig(name: "free")
        let log = AnnouncementLog()
        pinned.source.pinFloor = 0
        listen(pinned, into: log)
        let chunks = chunksFor(ringLengths: 3, pinned)
        feed(pinned, chunks: chunks)
        feed(free, chunks: chunks)

        XCTAssertFalse(log.items.isEmpty, "no pinned frame was overwritten, so the test proves nothing")
        XCTAssertEqual(writeIndex(pinned.ring), writeIndex(free.ring))
        XCTAssertGreaterThan(writeIndex(pinned.ring), pinned.capacity)
        XCTAssertEqual(try body(pinned.ring), try body(free.ring))
    }
}
