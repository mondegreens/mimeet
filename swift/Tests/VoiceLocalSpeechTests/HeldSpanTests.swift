import CopilotKit
import XCTest
@testable import copilot_localspeech

/// Failure the person would see: a question asked on the talk key is lost, because the key is let go a moment before the last of its
/// sound is written.
final class HeldSpanTests: XCTestCase {
    private let ctl = DispatchQueue(label: "test.ctl")
    private var dir = "", follower: RingFollower!, ring: RingWriter!

    override func setUpWithError() throws {
        dir = NSTemporaryDirectory() + "held-\(UUID().uuidString)"
        try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        ring = try RingWriter(channel: .mic, dir: dir)
        ring.startEpoch(7, startNs: 1_000_000_000); ring.setState(.capturing, enabled: true)
        follower = RingFollower(channel: .mic, dir: dir); follower.start()
        let deadline = Date().addingTimeInterval(3)
        while follower.currentEpoch != 7, Date() < deadline { usleep(5_000) }
        XCTAssertEqual(follower.currentEpoch, 7)
    }
    override func tearDown() { follower.queue.sync {}; follower = nil; ring = nil; try? FileManager.default.removeItem(atPath: dir) }

    private func write(_ count: Int) { let sound = [Int16](repeating: 5, count: count); sound.withUnsafeBufferPointer { ring.append($0.baseAddress!, count) } }
    private func ask(first: UInt64, last: UInt64, limitMs: Int = 500, then: () -> Void = {}) -> RingFollower.Held? {
        let answered = expectation(description: "answered"); var got: RingFollower.Held?
        ctl.async { [self] in follower.heldWhenWritten(epoch: 7, first: first, last: last, context: 32_000, limitMs: limitMs, on: ctl) { got = $0; answered.fulfill() } }
        then()
        wait(for: [answered], timeout: 3)
        return got
    }

    func testTheLastOfTheWordsIsWaitedFor() {
        write(47_000)
        let got = ask(first: 16_000, last: 47_999) { usleep(60_000); write(2_000) }
        guard case .samples(let sound, let first)? = got else { return XCTFail("the question is lost: \(String(describing: got))") }
        XCTAssertEqual(first, 0); XCTAssertEqual(sound.count, 48_000)
    }
    func testWhenTheMicrophoneStopsWhatWasSaidIsStillRead() {
        write(40_000)
        guard case .samples(let sound, let first)? = ask(first: 16_000, last: 47_999, limitMs: 60) else { return XCTFail("the question is lost") }
        XCTAssertEqual(Int(first) + sound.count, 40_000)
    }
    func testNothingWrittenOfTheWordsIsNoSound() {
        write(10_000)
        XCTAssertEqual(ask(first: 16_000, last: 47_999, limitMs: 40), .gone)
        XCTAssertEqual(follower.held(epoch: 6, first: 0, last: 99, context: 0), .gone)
    }
}
