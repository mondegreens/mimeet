import AVFoundation
import CAtomics
import CopilotKit
import XCTest
@testable import copilot_capture

/// Failure the person would see: the headphones change in the middle of a call, and what the other side said while the sound was opened
/// again is missing from the transcript. The queue has to hold all of it until the worker is free.
final class WorkerHoldTests: XCTestCase {
    func testWhatIsSaidWhileTheSoundIsOpenedAgainIsKept() throws {
        let folder = try makeTemporaryDirectory("hold"); defer { try? FileManager.default.removeItem(atPath: folder) }
        let ring = try RingWriter(channel: .remote, dir: folder)
        let pipe = ChannelPipe(channel: .remote, ring: ring, mirror: nil, marks: try Marks(dir: folder))
        pipe.sourceStarted(rate: 48_000, continuing: false)
        let sound = [Float](repeating: 0.1, count: 480), seconds = 6
        for block in 0..<(seconds * 100) {
            sound.withUnsafeBufferPointer { _ = mc_spsc_push(pipe.spsc, $0.baseAddress!, 480, 1, AVAudioTime.hostTime(forSeconds: 1_000 + Double(block) / 100), 0) }
        }
        pipe.drain()
        XCTAssertEqual(mc_spsc_overruns(pipe.spsc), 0)
        XCTAssertGreaterThan(Double(ring.writeIndex) / Double(ring.rate), Double(seconds) - 0.05)
        XCTAssertGreaterThan(Double(ChannelPipe.queueSeconds), Double(HeadsetRest.longestNs) / 1e9 + 2.5, "longer than the longest opening")
    }
}
