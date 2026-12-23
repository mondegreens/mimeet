import Dispatch
import Foundation
import XCTest
@testable import copilot_voiceout

/// A byte stream the protocol reads from: it hands out exactly the bytes asked for, waits for them, and ends when closed.
private final class CtlByteFeed {
    private let condition = NSCondition()
    private var chunks: [Data] = []
    private var offset = 0
    private var available = 0
    private var closed = false

    func push(_ data: Data) {
        condition.lock()
        chunks.append(data)
        available += data.count
        condition.broadcast()
        condition.unlock()
    }

    func close() {
        condition.lock()
        closed = true
        condition.broadcast()
        condition.unlock()
    }

    func read(_ count: Int) -> Data? {
        condition.lock()
        defer { condition.unlock() }
        while available < count && !closed { condition.wait() }
        guard available >= count else { return nil }
        var out = Data(capacity: count)
        while out.count < count {
            let chunk = chunks[0]
            let take = min(count - out.count, chunk.count - offset)
            let start = chunk.startIndex + offset
            out.append(chunk.subdata(in: start..<(start + take)))
            offset += take
            if offset == chunk.count {
                chunks.removeFirst()
                offset = 0
            }
        }
        available -= count
        return out
    }
}

private final class CtlQuitLog {
    private let lock = NSLock()
    private var codes: [Int32] = []

    func record(_ code: Int32) {
        lock.lock()
        codes.append(code)
        lock.unlock()
    }

    var all: [Int32] {
        lock.lock()
        defer { lock.unlock() }
        return codes
    }
}

private func ctlLittleEndian(_ value: UInt32) -> Data {
    Data([UInt8(value & 0xFF), UInt8((value >> 8) & 0xFF), UInt8((value >> 16) & 0xFF), UInt8((value >> 24) & 0xFF)])
}

private func ctlSamples(_ value: Int16, count: Int) -> Data {
    let unsigned = UInt16(bitPattern: value)
    var bytes = [UInt8](repeating: 0, count: count * 2)
    for index in 0..<count {
        bytes[2 * index] = UInt8(unsigned & 0xFF)
        bytes[2 * index + 1] = UInt8(unsigned >> 8)
    }
    return Data(bytes)
}

private func ctlFrame(_ type: Character, _ body: Data = Data()) -> [Data] {
    [Data([type.asciiValue!]) + ctlLittleEndian(UInt32(body.count)), body]
}

private func ctlAudioFrame(rate: UInt32, value: Int16, count: Int) -> [Data] {
    ctlFrame("A", ctlLittleEndian(rate) + ctlSamples(value, count: count))
}

/// Polls until the condition holds or the bound passes; a failed bound is reported by the caller's assertion.
private func ctlWaitUntil(bound: TimeInterval = 10, _ condition: () -> Bool) -> Bool {
    let deadline = Date().addingTimeInterval(bound)
    while !condition() {
        if Date() > deadline { return false }
        Thread.sleep(forTimeInterval: 0.002)
    }
    return true
}

/// The output device's callback: reads one block of the ring at a fixed period on its own thread and keeps what it played.
private final class CtlDeviceReader {
    private let jb: JitterBuffer
    private let frames: Int
    private let lock = NSLock()
    private var played: [Float] = []
    private var running = false
    private let done = DispatchSemaphore(value: 0)

    init(jb: JitterBuffer, frames: Int) { self.jb = jb; self.frames = frames }

    var heard: [Float] { lock.lock(); defer { lock.unlock() }; return played }

    func start() {
        lock.lock(); running = true; lock.unlock()
        Thread.detachNewThread { [self] in
            let block = UnsafeMutablePointer<Float>.allocate(capacity: frames)
            defer { block.deallocate(); done.signal() }
            while true {
                lock.lock(); let go = running; lock.unlock()
                guard go else { return }
                jb.read(into: block, frames)
                lock.lock(); played.append(contentsOf: UnsafeBufferPointer(start: block, count: frames)); lock.unlock()
                Thread.sleep(forTimeInterval: 0.002)
            }
        }
    }

    func stop() {
        lock.lock(); let was = running; running = false; lock.unlock()
        if was { done.wait() }
    }
}

private let ctlRate: Double = 48_000

final class CtlLegacyPlayerTests: XCTestCase {
    private struct Rig {
        let jb: JitterBuffer
        let writer: DispatchQueue
        let feed = CtlByteFeed()
        let quits = CtlQuitLog()
        let finished = DispatchSemaphore(value: 0)

        func start() {
            let feed = self.feed, jb = self.jb, writer = self.writer, quits = self.quits, finished = self.finished
            Thread.detachNewThread {
                runProtocol(read: { feed.read($0) }, jb: jb, rate: ctlRate, writer: writer, quit: { quits.record($0) })
                finished.signal()
            }
        }

        func send(_ frame: [Data]) { frame.forEach { feed.push($0) } }

        /// True once every block queued on the writer so far has run.
        func writerDrained(bound: TimeInterval = 10) -> Bool {
            let done = DispatchSemaphore(value: 0)
            writer.async { done.signal() }
            return done.wait(timeout: .now() + bound) == .success
        }

        func finish() {
            feed.close()
            jb.signalStop()
            _ = finished.wait(timeout: .now() + 10)
        }
    }

    private func makeRig(capacity: Int) -> Rig {
        Rig(jb: JitterBuffer(capacity: capacity, prebuffer: 0), writer: DispatchQueue(label: "ctl.legacy.writer"))
    }

    // catches: Clear waits behind the blocked writer, or leaves the old audio in the ring
    func testClearIsHandledWhileTheWriterIsBlockedAndNoOldAudioIsPlayedAfterIt() {
        let capacity = 480
        let oldValue: Int16 = 20_000, newValue: Int16 = 8_000
        let rig = makeRig(capacity: capacity)
        rig.start()
        defer { rig.finish() }

        rig.send(ctlAudioFrame(rate: UInt32(ctlRate), value: oldValue, count: 4_000))
        XCTAssertTrue(ctlWaitUntil { rig.jb.buffered == capacity }, "the old phrase must fill the ring and leave its writer blocked")

        let generationBefore = rig.jb.currentGeneration
        rig.send(ctlFrame("C"))
        XCTAssertTrue(ctlWaitUntil { rig.jb.currentGeneration > generationBefore }, "Clear must be read and applied while the writer is blocked on a full ring")

        // the device reads from here on, as its callback does: everything it plays comes after the Clear (the reader is the one
        // that skips what the Clear made stale)
        let device = CtlDeviceReader(jb: rig.jb, frames: 480)
        device.start()
        defer { device.stop() }
        rig.send(ctlAudioFrame(rate: UInt32(ctlRate), value: newValue, count: 100))
        let old = Float(oldValue) / 32_768, new = Float(newValue) / 32_768
        XCTAssertTrue(ctlWaitUntil { device.heard.filter { abs($0 - new) < 0.01 }.count >= 100 }, "the new phrase must be played")
        XCTAssertTrue(rig.writerDrained(), "the old writer must stop instead of holding the queue")
        device.stop()
        let heard = device.heard
        XCTAssertFalse(heard.contains { abs($0 - old) < 0.01 }, "the old phrase was played after Clear")
        XCTAssertEqual(heard.filter { abs($0 - new) < 0.01 }.count, 100)
        XCTAssertFalse(rig.quits.all.contains(4))
    }

    // catches: the overflow is silent, the bound counts the wrong thing, or the process keeps growing
    func testQueuedAudioAboveTheBoundEndsTheProgramWithCodeFour() {
        let rig = makeRig(capacity: 480)
        rig.start()
        defer { rig.finish() }

        let oneMebibyteOfSamples = 524_288
        for _ in 0..<40 { rig.send(ctlAudioFrame(rate: UInt32(ctlRate), value: 1_000, count: oneMebibyteOfSamples)) }
        XCTAssertTrue(ctlWaitUntil { rig.quits.all.contains(4) }, "forty mebibytes of unwritten audio must end the program with code 4")
    }

    // catches: the bound is far too small, so ordinary audio behind a slow device ends the program
    func testAudioBelowTheBoundDoesNotEndTheProgram() {
        let rig = makeRig(capacity: 480)
        rig.start()
        defer { rig.finish() }

        let oneMebibyteOfSamples = 524_288
        for _ in 0..<3 { rig.send(ctlAudioFrame(rate: UInt32(ctlRate), value: 1_000, count: oneMebibyteOfSamples)) }
        rig.send(ctlFrame("Q"))
        XCTAssertTrue(ctlWaitUntil { rig.jb.stopped }, "Q behind the audio must still be read")
        XCTAssertFalse(rig.quits.all.contains(4), "three mebibytes of queued audio is under the bound")
    }
}
