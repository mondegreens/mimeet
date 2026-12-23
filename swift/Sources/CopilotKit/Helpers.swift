// Mimeet's four launchd agents, as the programs themselves see them: their labels, stopping them, and whether the window program is
// there. The window program (Quit) and the recorder (the window program was forced to quit) both stop the others from here.
import Darwin
import Foundation

public enum Helpers {
    /// In stopping order: the window program goes first, so opening Mimeet while the others stop finds it gone and sets all four up again.
    public static let names = ["bar", "engine", "localspeech", "capture"]
    /// A test runs its own agents under its own labels, so it never touches the Mimeet installed on the Mac it runs on.
    public static func label(_ name: String) -> String {
        let prefix = isTestMode ? ProcessInfo.processInfo.environment["MC_AGENT_LABEL_PREFIX"].flatMap { $0.isEmpty ? nil : $0 } : nil
        return "\(prefix ?? "io.meetingcopilot").\(name)"
    }
    /// launchd names the job it started in the job's environment.
    public static func runsUnderLaunchd(as name: String) -> Bool { ProcessInfo.processInfo.environment["XPC_SERVICE_NAME"] == label(name) }

    /// Takes every helper out of launchd until Mimeet is opened again (that open sets them up again) or the next login. The caller is
    /// one of them, so its own turn comes last and is not waited for: launchd ends this process.
    public static func stopAll(from own: String) {
        for name in names where name != own { launchctl(["bootout", target(name)], wait: true) }
        launchctl(["bootout", target(own)], wait: false)
    }

    /// launchd runs the helper or is about to start it again (it crashed). False once it ended for good or was taken out.
    public static func isKeptRunning(_ name: String) -> Bool {
        let out = launchctl(["print", target(name)], wait: true)
        return out.contains("state = running") || out.contains("state = spawn")
    }

    // ---- the window program's lock: held for as long as it runs, gone with the process however it ended ----
    private static var windowLock: String { Paths.run + "/bar.lock" }
    /// Claims the lock for this process. A look at the lock (`windowProgramRuns`) or a window program that is still exiting can hold it
    /// for a moment; launchd does not start the window program again after a normal exit, so it waits up to 5 s before giving up.
    public static func claimWindowLock() -> Bool {
        let fd = open(windowLock, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
        for _ in 0..<50 { if flock(fd, LOCK_EX | LOCK_NB) == 0 { return true }; usleep(100_000) }
        return false
    }
    public static func windowProgramRuns() -> Bool {
        let fd = open(windowLock, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
        guard fd >= 0 else { return true }
        defer { close(fd) }
        return flock(fd, LOCK_SH | LOCK_NB) != 0
    }

    private static func target(_ name: String) -> String { "gui/\(getuid())/\(label(name))" }
    @discardableResult
    private static func launchctl(_ args: [String], wait: Bool) -> String {
        let p = Process(), pipe = Pipe()
        p.executableURL = URL(fileURLWithPath: "/bin/launchctl"); p.arguments = args
        p.standardOutput = pipe; p.standardError = FileHandle.nullDevice
        do { try p.run() } catch { Log.shared.event("launchctl_failed", ["command": args.first ?? "", "error": error.localizedDescription]); return "" }
        guard wait else { return "" }
        let out = pipe.fileHandleForReading.readDataToEndOfFile(); p.waitUntilExit()
        return String(decoding: out, as: UTF8.self)
    }
}
