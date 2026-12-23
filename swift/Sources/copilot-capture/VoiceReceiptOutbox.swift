// Capture's durable terminal playback receipts for one call. A receipt is written to disk (temp file, fsync, rename, directory
// fsync) before it is sent and stays until the worker acknowledges it; a restarted capture resends what is left. A file that belongs
// to another call is never applied. Control queue only, never an audio callback.
import CopilotKit
import Darwin
import Foundation

final class VoiceReceiptOutbox {
    enum Failure: Error { case full, write(Error) }
    let path: String
    let callId: String
    let captureInstance: String
    let capacity: Int
    private var receipts: [String: PlaybackReceipt] = [:]

    /// Loads what an earlier capture instance of the same call left; those receipts are resent marked as coming from it.
    init(path: String, callId: String, captureInstance: String, capacity: Int) {
        self.path = path; self.callId = callId; self.captureInstance = captureInstance; self.capacity = capacity
        guard let data = FileManager.default.contents(atPath: path) else { return }
        do {
            let file = try VoiceWire.decode(ReceiptOutboxFile.self, from: data)
            guard file.callId == callId else {
                Log.shared.event("voice_receipts_other_call", ["file_call": file.callId, "call": callId]); return
            }
            for (id, stored) in file.receipts where stored.callId == callId && stored.isCoherent {
                var receipt = stored
                if stored.captureInstance != captureInstance {
                    receipt.originCaptureInstance = stored.captureInstance
                    receipt.captureInstance = captureInstance
                    receipt.fence = Fence(kind: .previousCaptureExited, complete: stored.fence.complete)
                }
                receipts[id] = receipt
            }
        } catch {
            Log.shared.event("voice_receipts_unreadable", ["error": "\(error)"])
        }
    }

    var pending: [PlaybackReceipt] { receipts.values.sorted { $0.hostNs < $1.hostNs } }
    var isEmpty: Bool { receipts.isEmpty }

    /// Persists a terminal receipt; a parent keeps one terminal receipt, the first complete fence wins.
    func insert(_ receipt: PlaybackReceipt) throws -> PlaybackReceipt {
        if let existing = receipts.values.first(where: { $0.parentKey == receipt.parentKey && $0.fence.complete }) { return existing }
        guard receipts.count < capacity else { throw Failure.full }
        receipts[receipt.receiptId] = receipt
        do { try persist() } catch { receipts.removeValue(forKey: receipt.receiptId); throw Failure.write(error) }
        return receipt
    }
    func acknowledge(_ receiptId: String) throws {
        guard receipts.removeValue(forKey: receiptId) != nil else { return }
        do { try persist() } catch { throw Failure.write(error) }
    }

    private func persist() throws {
        let data = try VoiceWire.encode(ReceiptOutboxFile(callId: callId, captureInstance: captureInstance, receipts: receipts))
        try FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
        try VoiceFiles.atomicWrite(data, to: path)
    }
}
