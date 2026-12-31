// Which call app an audio process works for. Most apps hold the microphone and speakers in a process named after them; some leave it to
// a system service or to a helper with a name of its own, and such a call is found only through its owner.
import AppKit
import CoreAudio
import Foundation

enum CallApps {
    /// System services that carry the calls of one app and answer for themselves: FaceTime, and the iPhone's calls taken on this Mac.
    private static let services = ["com.apple.avconferenced": "com.apple.FaceTime"]
    private typealias ResponsiblePid = @convention(c) (pid_t) -> pid_t
    /// The app macOS shows as the owner of a helper (Safari for com.apple.WebKit.GPU). Not in the SDK: without it only names are compared.
    private static let responsiblePid: ResponsiblePid? = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_get_pid_responsible_for_pid")
        .map { unsafeBitCast($0, to: ResponsiblePid.self) }
    private static let lock = NSLock()
    private static var known: [AudioObjectID: (pid: pid_t, owner: String)] = [:]

    /// The bundle id of the app each audio process works for, "" when it is its own. An answer is kept for as long as the
    /// process lives (the list is read twice a second); an owner not found yet, an app still starting, is asked for again.
    static func owners(_ processes: [(obj: AudioObjectID, pid: pid_t, bundleID: String)]) -> [String] {
        lock.lock(); let before = known; lock.unlock()
        var now: [AudioObjectID: (pid: pid_t, owner: String)] = [:]
        for p in processes {
            if let k = before[p.obj], k.pid == p.pid { now[p.obj] = k } else if let o = owner(pid: p.pid, bundleID: p.bundleID) { now[p.obj] = (p.pid, o) }
        }
        lock.lock(); known = now; lock.unlock()
        return processes.map { now[$0.obj]?.owner ?? "" }
    }

    /// nil when the process has an owner that could not be read.
    static func owner(pid: pid_t, bundleID: String) -> String? {
        if let app = services[bundleID] { return app }
        guard pid > 0, let responsible = responsiblePid?(pid), responsible > 0, responsible != pid else { return "" }
        return NSRunningApplication(processIdentifier: responsible)?.bundleIdentifier
    }

    /// Two copies of one app run at once (a browser that restarted while its old copy stayed): processes of one bundle id that answer
    /// to different apps. macOS binds a tap made by bundle id to one of them, which can be the copy that plays nothing.
    static func twoCopies(_ processes: [(pid: pid_t, bundleID: String)], responsible: (pid_t) -> pid_t = { responsiblePid?($0) ?? $0 }) -> Bool {
        Dictionary(grouping: processes, by: \.bundleID).values.contains { same in
            same.count > 1 && Set(same.map { responsible($0.pid) }).count > 1
        }
    }
}
