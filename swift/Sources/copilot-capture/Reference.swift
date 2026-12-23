// The audio reference for tap liveness is off in this build: ScreenCaptureKit would ask for Screen Recording when recording
// starts. `db` stays nil: liveness relies on the permission probe alone.
import CoreMedia
import CopilotKit
import Foundation

final class SCKReference: NSObject {
    private let lock = NSLock()
    private var lastDb: Double?
    private var lastNs: UInt64 = 0
    private(set) var error: String?
    /// A stand-in used by checks: it never touches ScreenCaptureKit.
    let stub: Bool
    init(stub: Bool = false) { self.stub = stub; super.init() }
    /// True once the stream failed to start or stopped with an error: it will not deliver again and must be recreated.
    var dead: Bool { lock.lock(); defer { lock.unlock() }; return error != nil }
    func markDead(_ why: String) { lock.lock(); error = why; lock.unlock() }

    /// `app` = the call app's bundle ID (included application), nil = all applications on the main display.
    func start(app: String?) {}
    func stop() {}

    /// Latest reference level, nil when stale (> 1 s) or unavailable.
    var db: Double? {
        lock.lock(); defer { lock.unlock() }
        guard let d = lastDb, HostClock.since(lastNs) < 1_000_000_000 else { return nil }
        return d
    }
}
