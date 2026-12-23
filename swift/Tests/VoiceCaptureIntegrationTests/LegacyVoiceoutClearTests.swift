// Process/native depth: the legacy voiceout JitterBuffer (one writer, one real-time reader) under a
// Clear that races a write. Nothing written before the Clear — including a chunk a racing writer publishes after it — may reach
// the device; audio of the next generation plays; the reader stays silent until the fence lands.
// Deliberate break this catches: a clear that moves the reader to the current write index at once (a racing chunk published
// afterwards would play stale audio).
import XCTest
@testable import copilot_voiceout

final class LegacyVoiceoutClearTests: XCTestCase {
    private func read(_ jb: JitterBuffer, _ n: Int = 480) -> [Float] {
        var out = [Float](repeating: -9, count: n); out.withUnsafeMutableBufferPointer { jb.read(into: $0.baseAddress!, n) }; return out
    }
    func testStaleChunkPublishedAfterClearNeverPlays() {
        let jb = JitterBuffer(capacity: 48000, prebuffer: 0)
        let oldGen = jb.currentGeneration
        jb.write([Float](repeating: 0.5, count: 960), expectedGeneration: oldGen)       // queued old phrase
        jb.clear()                                                                     // Clear arrives …
        XCTAssertTrue(read(jb).allSatisfy { $0 == 0 }, "silent at once after Clear")
        // … while a racing writer of the old generation had already passed its check: its chunk is published after the Clear
        jb.write([Float](repeating: 0.75, count: 480), expectedGeneration: nil)
        jb.fenceAfterWrites()                                                          // the serial writer reaches the fence
        jb.write([Float](repeating: 0.25, count: 480), expectedGeneration: jb.currentGeneration)   // the new phrase
        let heard = read(jb)
        XCTAssertFalse(heard.contains(0.5), "the queued old phrase never plays")
        XCTAssertFalse(heard.contains(0.75), "the racing old chunk never plays")
        XCTAssertTrue(heard.allSatisfy { $0 == 0.25 }, "the new phrase plays")
        XCTAssertGreaterThanOrEqual(jb.droppedSamples, 960 + 480, "what was skipped is counted")
    }
    func testOldGenerationWriterStopsAtItsNextChunk() {
        let jb = JitterBuffer(capacity: 1000, prebuffer: 0)
        let gen = jb.currentGeneration
        jb.clear()
        let samples = [Float](repeating: 0.5, count: 2000)
        let written = samples.withUnsafeBufferPointer { jb.write($0.baseAddress!, 2000, expectedGeneration: gen) }
        XCTAssertEqual(written, 0, "a writer of the cleared generation writes nothing (it cannot block the protocol reader on a full ring)")
    }
}

/// Q and EOF through the production protocol loop while the audio writer is blocked on a full ring.
final class LegacyVoiceoutProtocolTests: XCTestCase {
    private func frame(_ type: Character, _ body: Data = Data()) -> Data {
        var d = Data([type.asciiValue!]); var n = UInt32(body.count).littleEndian; withUnsafeBytes(of: &n) { d.append(contentsOf: $0) }; return d + body
    }
    private func audio(samples: Int) -> Data {
        var d = Data(); var rate = UInt32(48000).littleEndian; withUnsafeBytes(of: &rate) { d.append(contentsOf: $0) }
        d.append(Data(repeating: 0x10, count: samples * 2)); return frame("A", d)
    }
    /// stdin as the protocol reads it: exact-length reads from a byte queue; nil = EOF
    private func reader(_ bytes: Data) -> (Int) -> Data? {
        var rest = bytes
        return { n in guard rest.count >= n else { return nil }; let out = rest.prefix(n); rest = rest.dropFirst(n); return Data(out) }
    }
    func testQuitIsHandledWhileTheWriterIsBlockedOnAFullRing() {
        let jb = JitterBuffer(capacity: 1000, prebuffer: 0)             // nothing reads it: the writer fills it and blocks
        let writer = DispatchQueue(label: "test.voiceout.writer"), quit = expectation(description: "quit")
        var code: Int32 = -1
        let input = audio(samples: 48000) + frame("Q")
        Thread.detachNewThread { runProtocol(read: self.reader(input), jb: jb, rate: 48000, writer: writer) { c in code = c; quit.fulfill() } }
        wait(for: [quit], timeout: 1.0)
        XCTAssertEqual(code, 0, "Q quits at once, not behind the blocked audio write")
        XCTAssertTrue(jb.stopped, "the blocked writer is told to stop")
        let drained = expectation(description: "writer returns"); writer.async { drained.fulfill() }
        wait(for: [drained], timeout: 1.0)
    }
    func testEndOfInputQuitsCleanly() {
        let jb = JitterBuffer(capacity: 1000, prebuffer: 0), quit = expectation(description: "quit")
        var code: Int32 = -1
        Thread.detachNewThread { runProtocol(read: self.reader(self.audio(samples: 10)), jb: jb, rate: 48000, writer: DispatchQueue(label: "w")) { c in code = c; quit.fulfill() } }
        wait(for: [quit], timeout: 1.0)
        XCTAssertEqual(code, 0); XCTAssertTrue(jb.stopped)
    }
}
