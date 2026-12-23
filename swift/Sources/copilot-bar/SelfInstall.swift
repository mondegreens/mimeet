// Self-install: what install/install.sh did from the repo, done by the app itself, so a person
// who downloads Mimeet from GitHub and opens it gets a working app. One implementation: `Mimeet --install` (the window program) (install.sh
// calls it after copying the app) and the first open of the app (main.swift) both run `SelfInstall.run`.
// It makes the data folders, fills only the missing config keys, links the `copilot` command, writes the four launchd agents to
// ~/Library/LaunchAgents with THIS user's paths (the build carries placeholders), starts them with `launchctl bootstrap` (the
// proven path: SMAppService breaks after an ad-hoc rebuild) and checks that each one runs. `--uninstall` undoes
// the agents, the command and (on request) the app, keeping the meetings, settings and keys.
import Foundation
import CopilotKit

enum SelfInstall {
    static let agents = ["capture", "localspeech", "engine", "bar"]
    /// A test names its own agents' folder, labels, app id and Trash, so it never touches the Mimeet installed on the Mac it runs on
    /// (COPILOT_TEST only).
    static func testEnv(_ k: String) -> String? { isTestMode ? ProcessInfo.processInfo.environment[k].flatMap { $0.isEmpty ? nil : $0 } : nil }
    static var launchAgents: String { testEnv("MC_LAUNCH_AGENTS") ?? NSHomeDirectory() + "/Library/LaunchAgents" }
    static func label(_ n: String) -> String { Helpers.label(n) }
    static func plistPath(_ n: String) -> String { launchAgents + "/\(label(n)).plist" }
    static var appBundleID: String { testEnv("MC_APP_BUNDLE_ID") ?? "io.meetingcopilot" }

    struct Report { var lines: [String] = []; var failed: [String] = []; var ok: Bool { failed.isEmpty } }

    /// Where the app may run from: /Applications or ~/Applications. A copy opened from Downloads, a disk image or a translocated
    /// path (macOS runs a quarantined app from a random read-only folder) would point the agents at a folder that goes away.
    static func locationProblem(_ appPath: String = Bundle.main.bundlePath) -> String? {
        let ok = ["/Applications/", NSHomeDirectory() + "/Applications/"].contains { appPath.hasPrefix($0) }
        if ok && !appPath.contains("/AppTranslocation/") { return nil }
        return "Move Mimeet to your Applications folder first, then open it from there."
    }

    @discardableResult
    static func run(captureOn: Bool? = nil, appPath: String = Bundle.main.bundlePath, log: (String) -> Void = { print($0) }) -> Report {
        var r = Report()
        func say(_ s: String) { r.lines.append(s); log(s) }
        func fail(_ s: String) { r.failed.append(s); log("! " + s) }
        if let p = locationProblem(appPath) { fail(p); return r }
        // a downloaded app carries the quarantine mark, and launchd will not start agents from a marked bundle
        _ = sh("/usr/bin/xattr", ["-dr", "com.apple.quarantine", appPath])

        // folders: $MC (bin, run, ring, models), the logs, the meetings folder
        do { try Paths.ensureDirs() } catch { fail("could not create \(Paths.mc): \(error.localizedDescription)"); return r }
        let cfgPath = Paths.mc + "/config.json"
        var cfg = (try? JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: cfgPath)))) as? [String: Any] ?? [:]
        // only the keys install owns, and only when missing (everything the person set stays as it is)
        var paths = cfg["paths"] as? [String: Any] ?? [:]; if paths["meetings"] == nil { paths["meetings"] = "~/meetings" }; cfg["paths"] = paths
        var capture = cfg["capture"] as? [String: Any] ?? [:]
        if let on = captureOn { capture["autostart"] = on } else if capture["autostart"] == nil { capture["autostart"] = false }
        cfg["capture"] = capture
        if let d = try? JSONSerialization.data(withJSONObject: cfg, options: [.prettyPrinted, .sortedKeys]) {
            let tmp = cfgPath + ".tmp"
            if FileManager.default.createFile(atPath: tmp, contents: d + Data("\n".utf8)), rename(tmp, cfgPath) == 0 {
                let names = ((cfg["owner"] as? [String: Any])?["names"] as? [String] ?? []).joined(separator: ", ")
                say("config: owner names \(names.isEmpty ? "not set yet" : names); meetings in \(paths["meetings"] ?? "~/meetings"); records calls by itself: \(capture["autostart"] as? Bool ?? false)")
            } else { fail("could not write \(cfgPath)") }
        }
        let meetings = ((paths["meetings"] as? String) ?? "~/meetings").replacingOccurrences(of: "~", with: NSHomeDirectory(), options: .anchored)
        try? FileManager.default.createDirectory(atPath: meetings, withIntermediateDirectories: true)

        // the `copilot` command (the prep skill and Terminal use it)
        let cli = Paths.mc + "/bin/copilot"
        try? FileManager.default.removeItem(atPath: cli)
        do { try FileManager.default.createSymbolicLink(atPath: cli, withDestinationPath: appPath + "/Contents/MacOS/copilot"); say("command: \(cli)") }
        catch { fail("could not link \(cli): \(error.localizedDescription)") }

        // the four agents: the bundle's plists with this user's logs folder and the app's absolute program path
        try? FileManager.default.createDirectory(atPath: launchAgents, withIntermediateDirectories: true)
        let uid = getuid()
        for n in agents {
            let src = appPath + "/Contents/Library/LaunchAgents/io.meetingcopilot.\(n).plist"
            guard var text = try? String(contentsOfFile: src, encoding: .utf8) else { fail("\(n): \(src) is missing"); continue }
            text = text.replacingOccurrences(of: "@LOGS@", with: Paths.logs)
                .replacingOccurrences(of: "<key>BundleProgram</key><string>Contents/MacOS/", with: "<key>Program</key><string>\(appPath)/Contents/MacOS/")
            _ = sh("/bin/launchctl", ["bootout", "gui/\(uid)/io.meetingcopilot.\(n)"])
            do { try text.write(toFile: plistPath(n), atomically: true, encoding: .utf8) } catch { fail("\(n): could not write its agent file"); continue }
        }
        // launchd unloads asynchronously: a bootstrap right after bootout can fail with "service already loaded"
        for n in agents where r.failed.allSatisfy({ !$0.hasPrefix("\(n):") }) {
            var started = false
            for _ in 0..<10 {
                if sh("/bin/launchctl", ["bootstrap", "gui/\(uid)", plistPath(n)]).code == 0 { started = true; break }
                Thread.sleep(forTimeInterval: 0.5)
            }
            if !started { fail("\(n): launchctl bootstrap failed") }
        }
        Thread.sleep(forTimeInterval: 3)
        for n in agents {
            if let pid = pid(of: n) { say("\(n) running (pid \(pid))") } else if !r.failed.contains(where: { $0.hasPrefix("\(n):") }) { fail("\(n) is not running: see \(Paths.logs)/copilot-\(n).err.log") }
        }
        let info = Bundle(path: appPath)?.infoDictionary ?? [:]
        let stamp: [String: Any] = ["bundle_version": info["CFBundleVersion"] as? String ?? "", "sha": info["MCBuildSHA"] as? String ?? "",
                                    "app": appPath, "at": ISO8601DateFormatter().string(from: Date())]
        if let d = try? JSONSerialization.data(withJSONObject: stamp, options: [.sortedKeys]) { FileManager.default.createFile(atPath: Paths.mc + "/install.json", contents: d) }
        return r
    }

    // ---- removal ----
    // Apple's system does not stop an app's background helpers when the app is deleted, and it leaves the app's privacy grants and
    // keychain items behind (Apple DTS on the developer forums; Apple Support: "use the app's own uninstaller"). So Mimeet removes
    // itself: Uninstall Mimeet… (Settings › General, the app menu) takes everything it put on the Mac, with the person's choice for
    // their data; and the window program notices the app was moved to the Trash and stops the helpers (data stays, as with any app).

    /// What goes besides the helpers and the `copilot` command.
    struct Removal { var app = false; var permissions = false; var data = false; var keys = false; var meetings = false }
    /// The privacy services Mimeet asks for (`tccutil` names: microphone, system audio, screen recording for screen reading, the
    /// calendar for upcoming meetings and Reminders for promises).
    static let tccServices = ["Microphone", "AudioCapture", "ScreenCapture", "Calendar", "Reminders"]
    static var tccBundleIDs: [String] {
        if let t = testEnv("MC_TCC_IDS") { return t.split(separator: ",").map(String.init) }
        return [appBundleID] + ["bar", "capture", "localspeech", "engine", "voiceout"].map { "io.meetingcopilot.\($0)" }
    }

    /// Stops and removes the helpers and the command, then what `what` names. The window program's own agent is left to the caller
    /// when `keepSelf` (it says what was done first, then `stopSelf`). Everything deleted goes to the Trash (Put Back works).
    @discardableResult
    static func remove(_ what: Removal, appPath: String? = nil, keepSelf: Bool = false, log: (String) -> Void = { print($0) }) -> Report {
        var r = Report()
        func say(_ s: String) { r.lines.append(s); log(s) }
        func fail(_ s: String) { r.failed.append(s); log("! " + s) }
        // a test that forgot to name its own helpers, ids or Trash would remove the Mimeet installed on the Mac it runs on
        if isTestMode, ["MC_LAUNCH_AGENTS", "MC_AGENT_LABEL_PREFIX", "MC_APP_BUNDLE_ID", "MC_TCC_IDS", "MC_TEST_TRASH", "MC_KEYCHAIN"].contains(where: { ProcessInfo.processInfo.environment[$0]?.isEmpty ?? true }) {
            fail("test mode without its own helpers, ids, keychain and Trash: nothing removed"); return r
        }
        // permissions first: tccutil only resets a bundle id that Launch Services still knows (the app is moved last)
        if what.permissions {
            var reset = 0
            for svc in tccServices { for id in tccBundleIDs where sh("/usr/bin/tccutil", ["reset", svc, id]).code == 0 { reset += 1 } }
            say("permissions reset (\(reset) of \(tccServices.count * tccBundleIDs.count) service and program pairs)")
        }
        let installedApp = installedAppPath()
        let uid = getuid()
        for n in ["engine", "localspeech", "capture", "bar"] where !(keepSelf && n == "bar") {
            _ = sh("/bin/launchctl", ["bootout", "gui/\(uid)/\(label(n))"])
            try? FileManager.default.removeItem(atPath: plistPath(n)); say("stopped \(n)")
        }
        try? FileManager.default.removeItem(atPath: Paths.mc + "/bin/copilot")
        try? FileManager.default.removeItem(atPath: Paths.mc + "/install.json")
        if what.keys {
            let had = Keys.names.filter { Keys.stored($0) }
            for k in had { _ = Keys.run(["delete-generic-password", "-s", Keys.service, "-a", k]) }
            let left = had.filter { Keys.stored($0) }
            if left.isEmpty { say("keys deleted (\(had.count))") } else { fail("could not delete the keys: \(left.joined(separator: ", "))") }
        }
        if what.meetings { trashMeetings(say: say, fail: fail) }
        if what.data {
            for (dir, name) in [(Paths.logs, "logs"), (Paths.mc, "settings and speech models")] where FileManager.default.fileExists(atPath: dir) {
                if let e = trash(dir) { fail("could not move the \(name) to the Trash: \(e)") } else { say("\(name) moved to the Trash") }
            }
        }
        // the app: where the install put it (install.json; a program run from a build folder is no app), and only a Mimeet bundle
        // (never the build folder the program runs from)
        if what.app {
            // the app's own preferences (window frame, the promises already added to Reminders) go with it
            for id in tccBundleIDs where sh("/usr/bin/defaults", ["delete", id]).code == 0 { say("preferences of \(id) deleted") }
            let app = appPath ?? installedApp ?? (isTestMode ? "" : Bundle.main.bundlePath)
            if !app.isEmpty && appPresent(app) {
                if let e = trash(app) { fail("could not move the app to the Trash: \(e)") } else { say("moved \(app) to the Trash") }
            } else if !app.isEmpty && FileManager.default.fileExists(atPath: app) { fail("\(app) is not Mimeet: left where it is") }
        }
        return r
    }
    /// The window program's own agent, last: its plist goes and launchd stops it (this process ends here when it is the agent).
    static func stopSelf() {
        try? FileManager.default.removeItem(atPath: plistPath("bar"))
        _ = sh("/bin/launchctl", ["bootout", "gui/\(getuid())/\(label("bar"))"])
    }
    /// The meetings folder may be one the person chose (say ~/Documents): only what Mimeet made there goes, and the folder only when
    /// nothing else is left in it.
    static func trashMeetings(say: (String) -> Void, fail: (String) -> Void) {
        let dir = Config.meetingsDir, fm = FileManager.default
        let home = NSHomeDirectory()
        guard fm.fileExists(atPath: dir), dir != home, dir != "/", !home.hasPrefix(dir + "/") else { say("no meetings folder to delete"); return }
        let names = (try? fm.contentsOfDirectory(atPath: dir)) ?? []
        // a folder with a call.json is a meeting Mimeet wrote; the other names are Mimeet's only beside its own databases (a meetings
        // folder the person pointed at Documents may hold a "library" or "people" folder of their own)
        let mimeetFolder = names.contains { $0.hasPrefix("spend.sqlite") || $0.hasPrefix("people.sqlite") }
        let ours = names.filter { n in
            if fm.fileExists(atPath: dir + "/" + n + "/call.json") { return true }
            guard mimeetFolder else { return false }
            if ["pending", "people", "people-log", "me", "synth", "library", "quality.jsonl"].contains(n) { return true }
            return ["people.sqlite", "spend.sqlite", "people-log"].contains { n.hasPrefix($0) }
        }
        var failed = 0
        for n in ours where trash(dir + "/" + n) != nil { failed += 1 }
        let left = ((try? fm.contentsOfDirectory(atPath: dir)) ?? []).filter { $0 != ".DS_Store" }
        if left.isEmpty { _ = trash(dir) }
        if failed > 0 { fail("could not move \(failed) meeting items to the Trash") }
        say("meetings moved to the Trash (\(ours.count - failed) items\(left.isEmpty ? "" : "; \(left.count) of your own files stay in \(dir)"))")
    }
    /// The Trash, so Put Back works (a test names its own folder). Returns the error, nil when moved.
    static func trash(_ path: String) -> String? {
        if let t = testEnv("MC_TEST_TRASH") {
            let dest = t + "/" + URL(fileURLWithPath: path).lastPathComponent + "-" + UUID().uuidString.prefix(8)
            do { try FileManager.default.createDirectory(atPath: t, withIntermediateDirectories: true); try FileManager.default.moveItem(atPath: path, toPath: dest); return nil }
            catch { return error.localizedDescription }
        }
        do { try FileManager.default.trashItem(at: URL(fileURLWithPath: path), resultingItemURL: nil); return nil } catch { return error.localizedDescription }
    }
    /// Where the installed app is (install.json, written at install), or nil when this Mac never ran the install.
    static func installedAppPath() -> String? {
        guard let d = FileManager.default.contents(atPath: Paths.mc + "/install.json"),
              let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any], let a = j["app"] as? String, !a.isEmpty else { return nil }
        return a
    }
    /// The app is still there: a Mimeet bundle at its installed path (an update dragged over it keeps the same id).
    static func appPresent(_ path: String) -> Bool {
        (NSDictionary(contentsOfFile: path + "/Contents/Info.plist")?["CFBundleIdentifier"] as? String) == appBundleID
    }
    /// The app was moved to the Trash (or deleted): its helpers go, like any app's would; data, keys and permissions stay, and
    /// opening the app again (Put Back) sets it all up again. Returns true when it cleaned up.
    static func cleanUpIfAppGone(log: (String) -> Void = { print($0) }) -> Bool {
        guard let app = installedAppPath(), !appPresent(app) else { return false }
        log("the app is gone from \(app): stopping the helpers")
        remove(Removal(), appPath: app, keepSelf: true, log: log)
        return true
    }

    /// `--uninstall`: the helpers and the command; with `removeApp`, the app goes to the Trash. Meetings, settings and keys stay.
    @discardableResult
    static func uninstall(removeApp: Bool, appPath: String? = nil, log: (String) -> Void = { print($0) }) -> Report {
        remove(Removal(app: removeApp), appPath: appPath, log: log)
    }

    /// The install the bar agent runs from is the one on disk now (an update replaced the app): no.
    static func installedVersionDiffers(appPath: String = Bundle.main.bundlePath) -> Bool {
        guard let d = FileManager.default.contents(atPath: Paths.mc + "/install.json"),
              let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any] else { return false }
        let now = Bundle(path: appPath)?.infoDictionary?["CFBundleVersion"] as? String ?? ""
        return !now.isEmpty && (j["bundle_version"] as? String ?? "") != now
    }

    static func pid(of n: String) -> Int? {
        let out = sh("/bin/launchctl", ["print", "gui/\(getuid())/io.meetingcopilot.\(n)"]).out
        for line in out.split(separator: "\n") where line.trimmingCharacters(in: .whitespaces).hasPrefix("pid = ") {
            return Int(line.split(separator: "=").last?.trimmingCharacters(in: .whitespaces) ?? "")
        }
        return nil
    }

    @discardableResult
    static func sh(_ exe: String, _ a: [String]) -> (code: Int32, out: String) {
        let p = Process(); p.executableURL = URL(fileURLWithPath: exe); p.arguments = a
        let pipe = Pipe(); p.standardOutput = pipe; p.standardError = Pipe()
        do { try p.run() } catch { return (-1, "") }
        let d = pipe.fileHandleForReading.readDataToEndOfFile(); p.waitUntilExit()
        return (p.terminationStatus, String(decoding: d, as: UTF8.self))
    }
}
