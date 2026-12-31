import CopilotKit
import Foundation

/// Core ML keeps the models it compiled for the neural engine in the program's cache folder. It writes each one beside its place
/// under a temporary name, and moves it there when it is whole. A program stopped in the middle leaves the unfinished one
/// behind, up to 600 MB each, and nothing in macOS takes it away while the disk still has room.
enum CompiledModelCache {
    static var folder: URL? {
        guard let id = Bundle.main.bundleIdentifier, let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else { return nil }
        return caches.appendingPathComponent(id).appendingPathComponent("com.apple.e5rt.e5bundlecache")
    }

    /// The process that was writing an unfinished model: "<name>.tmp.<pid>_<number>.bundle". Nil for anything else.
    static func writer(of name: String) -> pid_t? {
        guard name.hasSuffix(".bundle"), let mark = name.range(of: ".tmp.") else { return nil }
        let parts = name[mark.upperBound...].dropLast(".bundle".count).split(separator: "_", omittingEmptySubsequences: false)
        guard parts.count == 2, !parts[1].isEmpty, parts[1].allSatisfy(\.isNumber), let pid = pid_t(parts[0]), pid > 0 else { return nil }
        return pid
    }

    static func isRunning(_ pid: pid_t) -> Bool { kill(pid, 0) == 0 || errno == EPERM }

    /// Removes the unfinished models whose writer is gone; returns how many. Finished ones and those being written stay.
    @discardableResult
    static func removeUnfinished(in folder: URL, isRunning: (pid_t) -> Bool = isRunning) -> Int {
        let files = FileManager.default
        func inside(_ url: URL) -> [URL] { (try? files.contentsOfDirectory(at: url, includingPropertiesForKeys: nil)) ?? [] }
        var removed = 0
        // <macOS build>/<model>/<compiled model>
        for entry in inside(folder).flatMap(inside).flatMap(inside) {
            guard let pid = writer(of: entry.lastPathComponent), !isRunning(pid) else { continue }
            do { try files.removeItem(at: entry); removed += 1 }
            catch { Log.shared.event("unfinished_model_kept", ["error": "\(error)"]) }
        }
        return removed
    }
}
