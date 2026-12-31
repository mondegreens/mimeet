// Shared basics for every copilot binary: paths, host clock, ASCII-escaped JSON lines, logging.
import Darwin
import Foundation

public enum Paths {
    /// `$MC`: ~/Library/Application Support/MeetingCopilot, overridable with MC_HOME (tests use a short $TMPDIR path).
    public static let mc: String = {
        if let o = ProcessInfo.processInfo.environment["MC_HOME"], !o.isEmpty { return o }
        return NSHomeDirectory() + "/Library/Application Support/MeetingCopilot"
    }()
    public static let logs: String = {
        if let o = ProcessInfo.processInfo.environment["MC_LOGS"], !o.isEmpty { return o }
        return NSHomeDirectory() + "/Library/Logs/MeetingCopilot"
    }()
    public static var ring: String { mc + "/ring" }
    public static var run: String { mc + "/run" }
    public static func ensureDirs() throws {
        for d in [mc, ring, run, mc + "/models", mc + "/bin", logs] {
            try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true,
                                                    attributes: [.posixPermissions: 0o700])
        }
        for d in [ring, run] { excludeFromBackup(d) }
    }
    /// The ring files and a translated call's files in `run` hold what was said; Time Machine must never copy them
    /// (NSURLIsExcludedFromBackupKey on the directory).
    public static func excludeFromBackup(_ path: String) {
        var u = URL(fileURLWithPath: path, isDirectory: true)
        var v = URLResourceValues(); v.isExcludedFromBackup = true
        try? u.setResourceValues(v)
    }
    /// Writes data to a temp file and renames it over the target.
    public static func atomicWrite(_ data: Data, to path: String) throws {
        let tmp = path + ".tmp.\(getpid())"
        try data.write(to: URL(fileURLWithPath: tmp))
        guard rename(tmp, path) == 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
    }
}

public enum HostClock {
    /// Nanoseconds from `t` to `now`, never negative: a timestamp from another process (the engine's speech activity) can be
    /// a hair ahead of this one, and an unsigned underflow is a crash.
    public static func since(_ t: UInt64, now: UInt64 = ns()) -> UInt64 { now > t ? now - t : 0 }
    private static let tb: mach_timebase_info_data_t = { var t = mach_timebase_info_data_t(); mach_timebase_info(&t); return t }()
    public static func ns() -> UInt64 { ticksToNs(mach_absolute_time()) }
    public static func ticksToNs(_ t: UInt64) -> UInt64 { t &* UInt64(tb.numer) / UInt64(tb.denom) }
}

public let isTestMode = ProcessInfo.processInfo.environment["COPILOT_TEST"] == "1"
public let buildSHA: String = ProcessInfo.processInfo.environment["COPILOT_BUILD_SHA"] ?? (Bundle.main.object(forInfoDictionaryKey: "MCBuildSHA") as? String ?? "dev")

/// Minimal JSON writer: one object per line, every non-ASCII character escaped as \uXXXX.
public enum JSONLine {
    public static func encode(_ v: Any?) -> String { var s = ""; write(v, &s); return s }
    static func write(_ v: Any?, _ s: inout String) {
        switch v {
        case nil, is NSNull: s += "null"
        // a number parsed by JSONSerialization is an NSNumber, which `as Bool` matches too when it is 0 or 1: only a real boolean
        // (a CFBoolean) is written as one
        case let n as NSNumber where CFGetTypeID(n) != CFBooleanGetTypeID():
            if CFNumberIsFloatType(n) { double(n.doubleValue, &s) } else { s += n.stringValue }
        case let b as Bool: s += b ? "true" : "false"
        case let i as Int: s += String(i)
        case let i as Int32: s += String(i)
        case let i as Int64: s += String(i)
        case let u as UInt64: s += String(u)
        case let u as UInt32: s += String(u)
        case let d as Double: double(d, &s)
        case let f as Float: double(Double(f), &s)
        case let str as String: string(str, &s)
        case let a as [Any?]: s += "["; for (k, e) in a.enumerated() { if k > 0 { s += "," }; write(e, &s) }; s += "]"
        case let a as [Any]: write(a.map { Optional($0) }, &s)
        case let d as [String: Any?]:
            s += "{"; var first = true
            for key in d.keys.sorted() { if !first { s += "," }; first = false; string(key, &s); s += ":"; write(d[key] ?? nil, &s) }
            s += "}"
        case let d as [String: Any]: write(d.mapValues { Optional($0) }, &s)
        default: string(String(describing: v!), &s)
        }
    }
    static func double(_ d: Double, _ s: inout String) {
        s += d.isFinite ? (d == d.rounded() && abs(d) < 1e15 ? String(Int64(d)) : String(d)) : "null"
    }
    static func string(_ str: String, _ s: inout String) {
        s += "\""
        for u in str.utf16 {
            switch u {
            case 0x22: s += "\\\""
            case 0x5C: s += "\\\\"
            case 0x0A: s += "\\n"
            case 0x0D: s += "\\r"
            case 0x09: s += "\\t"
            case 0x20..<0x7F: s.unicodeScalars.append(Unicode.Scalar(u)!)
            default: s += String(format: "\\u%04x", u)
            }
        }
        s += "\""
    }
    public static func decode(_ line: Substring) -> [String: Any]? {
        guard let d = line.data(using: .utf8) else { return nil }
        return (try? JSONSerialization.jsonObject(with: d)) as? [String: Any]
    }
}

/// Failed writes to files and pipes, counted: a closed pipe or a full disk must never stop a process.
public final class WriteFailures: @unchecked Sendable {
    public static let shared = WriteFailures()
    private let lock = NSLock(); private var n = 0
    public func add() { lock.lock(); n += 1; lock.unlock() }
    public var count: Int { lock.lock(); defer { lock.unlock() }; return n }
}
extension FileHandle {
    /// Never raises. Foundation's `write(_:)` turns any I/O error (the reader of a pipe gone, a closed stderr, a full disk)
    /// into an Objective-C exception that aborts the whole process.
    /// Returns false and counts the failure instead.
    @discardableResult public func writeSafely(_ data: Data) -> Bool {
        do { try write(contentsOf: data); return true } catch { WriteFailures.shared.add(); return false }
    }
}

/// One helper of each kind per data folder. A second recorder or local speech on the same folder (a stand left behind, a copy started
/// by hand, launchd restarting a helper while an orphaned one still ran) would take the first one's socket and both would write the same rings.
/// The lock is the kernel's (flock): it goes with the process, a crash leaves none
/// behind. A helper that is still exiting gets 3 s.
public enum SingleInstance {
    private static var fd: Int32 = -1
    public static func claim(_ name: String) -> Bool {
        try? Paths.ensureDirs()
        fd = open(Paths.run + "/\(name).lock", O_CREAT | O_RDWR, 0o600)
        guard fd >= 0 else { return true }   // no lock file possible: run unlocked rather than not at all
        for _ in 0..<30 { if flock(fd, LOCK_EX | LOCK_NB) == 0 { return true }; usleep(100_000) }
        return false
    }
}

/// Event-name logging to the logs directory and stderr; never transcript text or secrets.
/// A log line that cannot be written is dropped and counted (WriteFailures); logging never stops the process.
public final class Log {
    public static let shared = Log()
    private let q = DispatchQueue(label: "mc.log")
    private var fh: FileHandle?
    private var path = ""
    private var size: UInt64 = 0
    /// A log file at this size is rotated: name.jsonl → name.jsonl.1 → name.jsonl.2 (three files at most, the oldest dropped).
    /// Test builds may set MC_LOG_MAX_BYTES so a check does not have to write 10 MB.
    public private(set) var maxBytes: UInt64 = {
        if isTestMode, let v = ProcessInfo.processInfo.environment["MC_LOG_MAX_BYTES"].flatMap(UInt64.init), v > 0 { return v }
        return 10_000_000
    }()
    public var process = ProcessInfo.processInfo.processName
    public func open(name: String) {
        process = name
        let p = Paths.logs + "/\(name).jsonl"
        q.sync {
            path = p
            if !FileManager.default.fileExists(atPath: p) { FileManager.default.createFile(atPath: p, contents: nil) }
            fh = FileHandle(forWritingAtPath: p); size = fh?.seekToEndOfFile() ?? 0
            capStderr()
        }
    }
    /// launchd sends stderr to copilot-<name>.err.log, which nothing else rotates, and every event goes there too
    /// When stderr is a file over the cap it is emptied, at open and at each
    /// rotation (launchd opens it to append, so the next line starts the file again). Log queue or open only.
    private func capStderr() {
        var st = stat()
        guard fstat(STDERR_FILENO, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG, UInt64(st.st_size) > maxBytes else { return }
        _ = ftruncate(STDERR_FILENO, 0)
    }
    /// Log queue only.
    private func rotate() {
        capStderr()
        try? fh?.close(); fh = nil
        let fm = FileManager.default
        try? fm.removeItem(atPath: path + ".2")
        try? fm.moveItem(atPath: path + ".1", toPath: path + ".2")
        try? fm.moveItem(atPath: path, toPath: path + ".1")
        fm.createFile(atPath: path, contents: nil)
        fh = FileHandle(forWritingAtPath: path); size = 0
    }
    public func event(_ name: String, _ fields: [String: Any] = [:]) {
        var f = fields; f["event"] = name; f["process"] = process; f["t_ns"] = HostClock.ns()
        let line = JSONLine.encode(f) + "\n"
        q.async { [self] in
            let d = Data(line.utf8)
            if fh != nil {
                if size >= maxBytes { rotate() }
                if fh?.writeSafely(d) == true { size += UInt64(d.count) }
            }
            FileHandle.standardError.writeSafely(d)
        }
    }
}
