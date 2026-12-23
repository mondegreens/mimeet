import XCTest
import CopilotKit
@testable import copilot_capture

/// A terminal receipt is on disk before it is sent and stays until the worker acknowledges it.
final class ReceiptOutboxTests: XCTestCase {
    private var folder = ""
    private var path: String { folder + "/capture-receipts.json" }

    override func setUpWithError() throws {
        folder = try makeTemporaryDirectory("outbox")
    }

    override func tearDown() {
        try? FileManager.default.removeItem(atPath: folder)
    }

    private func receipt(call: String = "call-1", instance: String = "capture-1", parent: String = "parent-1",
                         id: String = UUID().uuidString.lowercased()) throws -> PlaybackReceipt {
        let key = try ParentKey(callId: call, lane: .speak, parentId: parent, attempt: 0, outputEpoch: 1)
        return PlaybackReceipt(receiptId: id, callId: call, captureInstance: instance, parentKey: key, kind: .terminal,
                               counters: ProgressCounters(writtenThrough: 4_800, durableThrough: 0, queuedThrough: 4_800,
                                                          deviceAcceptedThrough: 2_400, renderedThrough: 2_000),
                               discarded: SampleRange(first: 2_000, endExclusive: 4_800),
                               uncertain: SampleRange(first: 2_000, endExclusive: 2_400), fence: Fence(kind: .cancel, complete: true),
                               originCaptureInstance: instance, postEffectFramesRendered: nil, failure: nil, hostNs: HostNs(1))
    }

    private func outbox(call: String = "call-1", instance: String = "capture-1", capacity: Int = 8) -> VoiceReceiptOutbox {
        VoiceReceiptOutbox(path: path, callId: call, captureInstance: instance, capacity: capacity)
    }

    private func fileOnDisk() throws -> ReceiptOutboxFile {
        try VoiceWire.decode(ReceiptOutboxFile.self, from: try Data(contentsOf: URL(fileURLWithPath: path)))
    }

    func testAReceiptIsOnDiskBeforeInsertReturnsSoItCanBeSentSafely() throws {
        let box = outbox()
        let sent = try receipt()
        _ = try box.insert(sent)
        let file = try fileOnDisk()
        XCTAssertEqual(file.callId, "call-1")
        XCTAssertEqual(file.captureInstance, "capture-1")
        XCTAssertEqual(Array(file.receipts.keys), [sent.receiptId])
        XCTAssertEqual(file.receipts[sent.receiptId]?.counters, sent.counters)
        XCTAssertEqual(file.receipts[sent.receiptId]?.discarded, sent.discarded)
        XCTAssertEqual(file.receipts[sent.receiptId]?.uncertain, sent.uncertain)
        XCTAssertEqual(box.pending.map { $0.receiptId }, [sent.receiptId])
        XCTAssertFalse(box.isEmpty)
    }

    func testAReceiptStaysPendingUntilItIsAcknowledgedThenLeavesMemoryAndDisk() throws {
        let box = outbox()
        let first = try receipt(parent: "parent-1")
        let second = try receipt(parent: "parent-2")
        _ = try box.insert(first)
        _ = try box.insert(second)
        try box.acknowledge(first.receiptId)
        XCTAssertEqual(box.pending.map { $0.receiptId }, [second.receiptId])
        XCTAssertEqual(Array(try fileOnDisk().receipts.keys), [second.receiptId])
        try box.acknowledge(second.receiptId)
        XCTAssertTrue(box.isEmpty)
        XCTAssertTrue(try fileOnDisk().receipts.isEmpty)
    }

    func testTheSameReceiptInsertedTwiceIsKeptOnce() throws {
        let box = outbox()
        let sent = try receipt()
        _ = try box.insert(sent)
        _ = try box.insert(sent)
        XCTAssertEqual(box.pending.count, 1)
        XCTAssertEqual(try fileOnDisk().receipts.count, 1)
    }

    func testAFullOutboxRefusesTheNewReceiptKeepsTheOldOnesAndRecoversAfterAnAcknowledgement() throws {
        let box = outbox(capacity: 2)
        let first = try receipt(parent: "parent-1")
        let second = try receipt(parent: "parent-2")
        let third = try receipt(parent: "parent-3")
        _ = try box.insert(first)
        _ = try box.insert(second)
        XCTAssertThrowsError(try box.insert(third)) { error in
            XCTAssertTrue(error is VoiceReceiptOutbox.Failure, "\(error)")
        }
        XCTAssertEqual(Set(box.pending.map { $0.receiptId }), [first.receiptId, second.receiptId])
        XCTAssertEqual(Set(try fileOnDisk().receipts.keys), [first.receiptId, second.receiptId])
        try box.acknowledge(first.receiptId)
        _ = try box.insert(third)
        XCTAssertEqual(Set(box.pending.map { $0.receiptId }), [second.receiptId, third.receiptId])
    }

    func testAnOutboxFileFromAnotherCallIsNeverAppliedToTheNewCall() throws {
        let old = outbox(call: "call-A")
        let oldReceipt = try receipt(call: "call-A")
        _ = try old.insert(oldReceipt)

        let new = outbox(call: "call-B")
        XCTAssertTrue(new.pending.isEmpty)
        let newReceipt = try receipt(call: "call-B")
        _ = try new.insert(newReceipt)
        let file = try fileOnDisk()
        XCTAssertEqual(file.callId, "call-B")
        XCTAssertEqual(Array(file.receipts.keys), [newReceipt.receiptId])
    }

    func testARestartedCaptureResendsOldReceiptsMarkedAsFromAPreviousCaptureThatExited() throws {
        let before = outbox(instance: "capture-1")
        let lost = try receipt(instance: "capture-1")
        _ = try before.insert(lost)

        let after = outbox(instance: "capture-2")
        XCTAssertEqual(after.pending.map { $0.receiptId }, [lost.receiptId])
        let resent = try XCTUnwrap(after.pending.first)
        XCTAssertEqual(resent.fence.kind, .previousCaptureExited)
        XCTAssertEqual(resent.originCaptureInstance, "capture-1")
        XCTAssertEqual(resent.captureInstance, "capture-2")
        XCTAssertEqual(resent.counters, lost.counters)
        XCTAssertEqual(resent.discarded, lost.discarded)
        XCTAssertEqual(resent.uncertain, lost.uncertain)
        XCTAssertEqual(resent.parentKey, lost.parentKey)
    }

    func testAnAcknowledgedReceiptIsNotResentByTheNextCapture() throws {
        let before = outbox(instance: "capture-1")
        let delivered = try receipt(instance: "capture-1", parent: "parent-1")
        let lost = try receipt(instance: "capture-1", parent: "parent-2")
        _ = try before.insert(delivered)
        _ = try before.insert(lost)
        try before.acknowledge(delivered.receiptId)

        let after = outbox(instance: "capture-2")
        XCTAssertEqual(after.pending.map { $0.receiptId }, [lost.receiptId])
        try after.acknowledge(lost.receiptId)
        XCTAssertTrue(outbox(instance: "capture-3").pending.isEmpty)
    }

    func testAtomicWriteReplacesTheFileWhollyAndLeavesNoTemporaryFile() throws {
        let target = folder + "/state.json"
        try VoiceFiles.atomicWrite(Data("first".utf8), to: target)
        try VoiceFiles.atomicWrite(Data("second, longer".utf8), to: target)
        XCTAssertEqual(try String(contentsOfFile: target, encoding: .utf8), "second, longer")
        let names = try FileManager.default.contentsOfDirectory(atPath: folder)
        XCTAssertEqual(names, ["state.json"])
    }
}
