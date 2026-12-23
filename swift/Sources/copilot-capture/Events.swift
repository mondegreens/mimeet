// Capture's event log: eseq per epoch, the last 10,000 events kept for replay. Every event names the capture process that sent it
// (`capture_instance`): main needs it in every message to the call's voice worker, also after main restarts mid-call.
import CopilotKit
import Foundation

final class EventStore {
    struct E { let eseq: UInt64; let type: String; let fields: [String: Any] }
    let epoch: UInt64
    let instance: String
    private var items: [E] = []
    private var eseq: UInt64 = 0
    private let keep: Int
    private let lock = NSLock()
    weak var server: IPCServer?
    init(epoch: UInt64, instance: String, keep: Int = 10_000) { self.epoch = epoch; self.instance = instance; self.keep = keep }

    /// `replay: false` = sent to the connected clients but not kept for replay (screen_text: large, and only the latest matters).
    @discardableResult
    func emit(_ type: String, _ fields: [String: Any], replay: Bool = true) -> UInt64 {
        lock.lock(); defer { lock.unlock() }
        eseq += 1
        var f = fields; f["eseq"] = eseq; f["epoch"] = epoch; f["capture_instance"] = instance
        if replay { items.append(E(eseq: eseq, type: type, fields: f)) }
        if items.count > keep { items.removeFirst(items.count - keep) }
        server?.broadcast(type, f, roles: ["engine", "bar", "cli"])
        Log.shared.event("capture_event", ["type": type, "eseq": eseq])
        return eseq
    }
    /// Replays events with eseq > since to one connection; false = the range is no longer kept (replay_gap).
    func replay(to c: Connection, epoch e: UInt64, since: UInt64, src: String) -> (ok: Bool, count: Int) {
        lock.lock(); defer { lock.unlock() }
        if e != epoch { return (false, 0) }
        if let first = items.first, since + 1 < first.eseq { return (false, 0) }
        if items.isEmpty && since < eseq { return (false, 0) }
        let todo = items.filter { $0.eseq > since }
        for x in todo { c.send(x.type, x.fields.merging(["replayed": true]) { a, _ in a }, src: src) }
        return (true, todo.count)
    }
    var last: UInt64 { lock.lock(); defer { lock.unlock() }; return eseq }
}
