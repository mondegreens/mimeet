// copilot-bar: the menu bar item and the controls that must never fail.
// - Capture state is always visible in the menu bar: Off, Idle, In call, Rebuilding, Fault (from capture's heartbeat).
// - Capture on/off goes straight to copilot-capture, so it works with the engine down; the other controls go to the
//   engine as `cmd hotkey {action}`; "hide" falls back to hiding the Claude app when the engine does not ack in 300 ms.
// - Global hotkeys through Carbon RegisterEventHotKey (no Accessibility permission); a failed registration is shown.
// - Sleep and wake (IORegisterForSystemPower) go to capture and the engine; sleep waits for the engine's ack or 20 s.
// - Status: the engine's fault matrix while its heartbeat is fresh, else the bar's own heartbeat table and
//   "engine down since <t>".
// - The self-test tone for capture stays here: the bar is the HAL client capture mutes.
// Outside launchd: opened by a person it opens the window, and on the first open installs itself (SelfInstall.swift);
// `--install` / `--uninstall` are the same for install/install.sh; `--register` / `--unregister` keep the SMAppService path for the launchd check.
import AppKit
import AVFoundation
import Carbon.HIToolbox
import CopilotKit
import CoreAudio
import Foundation
import IOKit.pwr_mgt
import ServiceManagement

// a write to a pipe whose reader is gone (the window's attach child after it exited) is an error to handle, never a silent
// death of the bar by SIGPIPE; capture and local speech ignore it the same way
signal(SIGPIPE, SIG_IGN)
#if arch(x86_64)
// An Intel Mac: the rest of Mimeet is Apple silicon only, so this slice of the window program only says so, in plain
// words, and quits before anything is installed; macOS's own "not supported" message reads like a broken app.
NSApplication.shared.setActivationPolicy(.regular); NSApp.activate(ignoringOtherApps: true)
let intel = NSAlert(); intel.alertStyle = .informational
intel.messageText = "Mimeet needs a Mac with Apple silicon"
intel.informativeText = "This Mac has an Intel processor. Mimeet runs on Macs with Apple silicon (M1 or later). Nothing was installed; you can move Mimeet to the Trash."
intel.addButton(withTitle: "Quit"); intel.addButton(withTitle: "Learn More")
if intel.runModal() == .alertSecondButtonReturn, let u = URL(string: "https://github.com/mondegreens/mimeet#requirements") { NSWorkspace.shared.open(u) }
exit(0)
#endif
let args = CommandLine.arguments
// launchd names the job by its label; a test runs its own agent under its own label (SelfInstall.label), as macOS checks
// permissions for a launchd job in its own bundle and not for the process that started it
let inLaunchd = Helpers.runsUnderLaunchd(as: "bar")

/// A call is being recorded (capture-state.json names one): no update while it runs.
func callIsLive() -> Bool {
    guard let d = FileManager.default.contents(atPath: Paths.mc + "/capture-state.json"),
          let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any] else { return false }
    return (j["call_id"] as? String).map { !$0.isEmpty } ?? false
}
func statusName(_ s: SMAppService.Status) -> String {
    switch s { case .notRegistered: "notRegistered"; case .enabled: "enabled"; case .requiresApproval: "requiresApproval"; case .notFound: "notFound"; @unknown default: "unknown" }
}
if !inLaunchd {
    if args.contains("--install") {
        // install/install.sh (developer path) and the first open both use this (SelfInstall.swift)
        let r = SelfInstall.run(captureOn: args.contains("--capture-off") ? false : args.contains("--capture-on") ? true : nil)
        exit(r.ok ? 0 : 1)
    }
    // the same removal as Uninstall Mimeet… (Settings › About); each flag adds one choice of that window
    if args.contains("--uninstall") {
        let w = SelfInstall.Removal(app: args.contains("--remove-app"), permissions: args.contains("--permissions"), data: args.contains("--data"),
                                    keys: args.contains("--keys"), meetings: args.contains("--meetings"))
        exit(SelfInstall.remove(w).ok ? 0 : 1)
    }
    // the check the window program runs every 10 s, once, for the uninstall test: 0 cleaned up, 3 the app is there
    if args.contains("--cleanup-if-gone") { guard SelfInstall.cleanUpIfAppGone() else { exit(3) }; SelfInstall.stopSelf(); exit(0) }
    if args.contains("--register") || args.contains("--unregister") {
        var out: [String: Any] = [:]
        for l in ["io.meetingcopilot.capture", "io.meetingcopilot.bar"] {
            let svc = SMAppService.agent(plistName: "\(l).plist")
            var r: [String: Any] = ["before": statusName(svc.status)]
            do { if args.contains("--unregister") { try svc.unregister() } else { try svc.register() }; r["ok"] = true }
            catch { let e = error as NSError; r["ok"] = false; r["error_code"] = e.code; r["error"] = e.localizedDescription }
            r["after"] = statusName(svc.status); out[l] = r
        }
        print(JSONLine.encode(out))
    } else {
        // Opened by a person (Finder, Spotlight, Launchpad, the Dock): the menu bar agent shows the window. A request file
        // covers an agent that is starting (it reads the file at start); the notification covers one already running.
        try? Paths.ensureDirs()
        FileManager.default.createFile(atPath: Paths.run + "/open-window-request", contents: Data("\(Date().timeIntervalSince1970)".utf8))
        // an update: the person dragged a new Mimeet over the old one and opened it. The agents still run the old program; they
        // are set up again from this copy (not during a call: the same freeze as install.sh)
        if SelfInstall.installedVersionDiffers() && SelfInstall.locationProblem() == nil && !callIsLive() {
            let r = SelfInstall.run(); Log.shared.event("self_update", ["ok": r.ok, "failed": r.failed])
        }
        if !Helpers.windowProgramRuns() {
            let p = Process(); p.executableURL = URL(fileURLWithPath: "/bin/launchctl"); p.arguments = ["kickstart", "gui/\(getuid())/io.meetingcopilot.bar"]
            try? p.run(); p.waitUntilExit()
            // the first open of a downloaded app installs it;
            // the bar agent then opens the setup window
            if p.terminationStatus != 0 {
                let app = NSApplication.shared; app.setActivationPolicy(.accessory)
                let r = SelfInstall.run()
                if !r.ok {
                    app.activate(ignoringOtherApps: true)
                    let a = NSAlert(); a.alertStyle = .warning
                    a.messageText = SelfInstall.locationProblem() != nil ? "Move Mimeet to Applications" : "Mimeet could not finish setting itself up"
                    // a helper macOS would not start is most often Mimeet turned off in Login Items: say where, not "launchctl" (the
                    // details stay in the log)
                    let blocked = r.failed.contains { $0.contains("bootstrap failed") || $0.contains("is not running") }
                    a.informativeText = SelfInstall.locationProblem() != nil ? r.failed.joined(separator: "\n")
                        : blocked ? "macOS did not let Mimeet start its background helpers. In System Settings › General › Login Items & Extensions, allow Mimeet to run in the background, then open Mimeet again."
                        : r.failed.joined(separator: "\n")
                    Log.shared.event("setup_failed", ["failed": r.failed])
                    a.addButton(withTitle: "OK"); a.runModal(); exit(1)
                }
            }
        }
        DistributedNotificationCenter.default().postNotificationName(Notification.Name("io.meetingcopilot.open-window"), object: nil, userInfo: nil, deliverImmediately: true)
        Thread.sleep(forTimeInterval: 0.3)
    }
    exit(0)
}

// ---- one instance ----
try? Paths.ensureDirs()
Log.shared.open(name: "copilot-bar")
if !Helpers.claimWindowLock() { Log.shared.event("bar_already_running"); exit(0) }

// ---- self-test tone: become a HAL client now so capture finds this process object before the tone ----
var outAddr = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultOutputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
var outDev = AudioObjectID(0); var outSize = UInt32(MemoryLayout<AudioObjectID>.size)
AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &outAddr, 0, nil, &outSize, &outDev)
let toneEngine = AVAudioEngine(); let tonePlayer = AVAudioPlayerNode()
toneEngine.attach(tonePlayer)
let toneFmt = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1)!
toneEngine.connect(tonePlayer, to: toneEngine.mainMixerNode, format: toneFmt)
func playTone(hz: Double, dbfs: Double, ms: Int) -> Bool {
    let n = AVAudioFrameCount(48_000 * ms / 1000)
    guard let b = AVAudioPCMBuffer(pcmFormat: toneFmt, frameCapacity: n) else { return false }
    b.frameLength = n
    let amp = Float(pow(10, dbfs / 20) * 2.0.squareRoot())
    for i in 0..<Int(n) { b.floatChannelData![0][i] = amp * sin(Float(2 * Double.pi * hz * Double(i) / 48_000)) }
    do { if !toneEngine.isRunning { try toneEngine.start() } } catch { Log.shared.event("tone_error", ["error": "\(error)"]); return false }
    tonePlayer.scheduleBuffer(b) { DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { toneEngine.stop() } }
    tonePlayer.play(); return true
}

// ---- links to capture, local speech and the engine (role "bar"), with cmd/ack ----
final class Link {
    let name: String
    let client: IPCClient
    private let lock = NSLock()
    private var pending: [String: ([String: Any]?) -> Void] = [:]
    private var next = 0
    private(set) var lastSeen: Date?
    private(set) var last: [String: Any] = [:]           // the latest heartbeat or status fields
    var onEvent: (([String: Any]) -> Void)?
    var onCmd: ((String, String, [String: Any]) -> Void)?   // id, name, args
    init(_ name: String) {
        self.name = name
        client = IPCClient(name: name, role: "bar", src: "bar")
        client.onMessage = { [weak self] _, m in self?.receive(m) }
    }
    func start() { client.start() }
    private func receive(_ m: [String: Any]) {
        let type = m["type"] as? String ?? ""
        lock.lock(); lastSeen = Date()
        if type == "hb" || type == "status" { last = m }
        let cb: (([String: Any]?) -> Void)? = type == "ack" ? pending.removeValue(forKey: m["id"] as? String ?? "") : nil
        lock.unlock()
        if let cb { cb(m); return }
        if type == "cmd" { onCmd?(m["id"] as? String ?? "", m["name"] as? String ?? "", m["args"] as? [String: Any] ?? [:]); return }
        if type != "hb" { onEvent?(m) }
    }
    var fresh: Bool { lock.lock(); defer { lock.unlock() }; return lastSeen.map { Date().timeIntervalSince($0) < 3 } ?? false }
    var snapshot: [String: Any] { lock.lock(); defer { lock.unlock() }; return last }
    var connected: Bool { client.conn != nil }
    /// Sends `cmd <name>`; `done` gets the ack, or nil on timeout or when not connected.
    func cmd(_ cmd: String, _ a: [String: Any] = [:], timeout: Double = 2, done: (([String: Any]?) -> Void)? = nil) {
        lock.lock(); next += 1; let id = "bar-\(name)-\(next)"
        if let done { pending[id] = done }
        lock.unlock()
        guard connected else { lock.lock(); pending.removeValue(forKey: id); lock.unlock(); done?(nil); return }
        var f: [String: Any] = ["id": id, "name": cmd, "args": a]
        for (k, v) in a { f[k] = v }                       // the engine reads fields at the top level, capture reads args
        client.send("cmd", f)
        DispatchQueue.global().asyncAfter(deadline: .now() + timeout) { [weak self] in
            guard let self else { return }
            self.lock.lock(); let cb = self.pending.removeValue(forKey: id); self.lock.unlock()
            cb?(nil)
        }
    }
}

/// A call goes on: the window opens on it, or, when nothing of it is recorded, the small window asks first, once.
func openForLiveCall(id: String, app: String, recorded: Bool, via: String) {
    Log.shared.event(recorded ? "window_auto_open" : "record_ask", ["app": app, "via": via])
    DispatchQueue.main.async { MainActor.assumeIsolated {
        if recorded { MainWindow.shared.openForCall(id) } else if !RecordAsk.refused(callID: id) { RecordAsk.shared.show(callID: id, app: app) }
    } }
}

// Capture's own fault events, so the bar shows a recording failure even while the engine is down
var captureFaults: [String: String] = [:]
capture.onEvent = { m in
    if m["type"] as? String == "fault", let dep = m["dep"] as? String { DispatchQueue.main.async { captureFaults[dep] = (m["state"] as? String) == "down" ? (m["reason"] as? String ?? "down") : nil } }
    // a call starts (a replay after a reconnect is not a new call): recording on, the main window opens by itself; recording
    // off, the small "Record this call?" window asks first (never record a call unasked)
    if m["type"] as? String == "call_started", (m["replayed"] as? Bool) != true {
        let id = m["call_id"] as? String ?? "", app = m["app_bundle_id"] as? String ?? ""
        capture.cmd("status") { r in
            // asked unless this call is being recorded (capture not answering: the window opens as before)
            let off = r != nil && !["capturing", "rebuilding"].contains(r?["state"] as? String ?? "")
            openForLiveCall(id: id, app: app, recorded: !off, via: "call_started")
        }
    }
    if m["type"] as? String == "self_test_result" { DispatchQueue.main.async { MainActor.assumeIsolated { FirstRunModel.shared.selfTestResult(m) } } }
    if m["type"] as? String == "call_ended" {
        let id = m["call_id"] as? String
        DispatchQueue.main.async { MainActor.assumeIsolated { RecordAsk.shared.callEnded(id); if !MWTest.enabled { VirtualMicInstaller.shared.callEnded() } } }
    }
    if m["type"] as? String == "capture_state", (m["enabled"] as? Bool) == true, (m["replayed"] as? Bool) != true {
        DispatchQueue.main.async { MainActor.assumeIsolated { RecordAsk.shared.recordingTurnedOn() } }
    }
}
// a window process that starts while a call is already live (a crash and restart mid-call, a login during a call) gets no
// call_started: it asks capture once at startup and opens on that call, or asks about it
var startupCallChecked = false
func checkLiveCallAtStartup(_ tries: Int = 0) {
    guard !startupCallChecked, tries < 30 else { return }
    capture.cmd("status") { r in
        guard let r else { DispatchQueue.main.asyncAfter(deadline: .now() + 1) { checkLiveCallAtStartup(tries + 1) }; return }
        startupCallChecked = true
        // a recorded call opens, paused or not; a call nothing was recorded of is asked about
        for (key, recorded) in [("call", true), ("unrecorded_call", false)] {
            if let c = r[key] as? [String: Any], let id = c["call_id"] as? String, !id.isEmpty {
                openForLiveCall(id: id, app: c["app_bundle_id"] as? String ?? "", recorded: recorded, via: "startup_live_call")
            }
        }
    }
}
DispatchQueue.main.asyncAfter(deadline: .now() + 1) { checkLiveCallAtStartup() }
// the setup window, only when something a call needs is missing (MWSetup.swift); models download in the background
MainActor.assumeIsolated { ComposerKeys.install() }   // Shift-Return: a new line in the multi-line fields
DispatchQueue.main.asyncAfter(deadline: .now() + 2) { MainActor.assumeIsolated { FirstRunWindow.shared.openIfNeeded() } }
DispatchQueue.main.async { MainActor.assumeIsolated { AppModel.shared.startPreCallWatch(); CalendarPrep.shared.start() } }
capture.onCmd = { id, name, a in
    if name == "play_tone" {
        DispatchQueue.main.async {
            let ok = playTone(hz: a["hz"] as? Double ?? 1000, dbfs: a["dbfs"] as? Double ?? -20, ms: a["ms"] as? Int ?? 2000)
            capture.client.send("ack", ["id": id, "ok": ok, "err": ok ? NSNull() : "tone_failed"])
        }
    } else { capture.client.send("ack", ["id": id, "ok": false, "err": "unknown_command"]) }
}

// ---- the menu bar item ----
final class Bar: NSObject, NSMenuDelegate {
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    let menu = NSMenu()
    var hotkeyErrors: [String] = []
    var engineDownSince: Date?
    var lastState = ""

    override init() {
        super.init()
        menu.delegate = self
        item.menu = menu
        refresh()
        Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in self?.refresh() }
    }

    /// Bar states from capture's state field, Fault when a process is gone or the engine reports a dependency down.
    func state() -> (name: String, symbol: String, detail: String) {
        let cs = capture.snapshot["state"] as? String
        if !capture.fresh { return ("Fault", "exclamationmark.triangle.fill", "the recorder is not running") }
        if let (dep, why) = captureFaults.first { return ("Fault", "exclamationmark.triangle.fill", "\(dep == "capture_mic" ? "microphone" : "system audio"): \(why.replacingOccurrences(of: "_", with: " "))") }
        if !engine.fresh { return ("Fault", "exclamationmark.triangle.fill", "Mimeet stopped at \(time(engineDownSince))") }
        let faults = (engine.snapshot["fault_matrix"] as? [String: [String: Any]] ?? [:]).filter { ($0.value["state"] as? String) == "down" }
        switch cs {
        case "off": return ("Off", "waveform.slash", "recording is off")
        case "rebuilding": return ("Rebuilding", "arrow.triangle.2.circlepath", "audio devices changed; reconnecting")
        case "capturing":
            // speech on the backup (or this Mac) is no fault, but the bar says it
            let onBackup = (engine.snapshot["fault_matrix"] as? [String: [String: Any]] ?? [:]).filter { $0.key.hasPrefix("speech_") && ($0.value["state"] as? String) == "degraded" }
            let why = onBackup.values.compactMap { $0["detail"] as? String }.first { !$0.isEmpty }.map { " (\($0))" } ?? ""
            return faults.isEmpty ? ("In call", "waveform.circle.fill", onBackup.isEmpty ? "listening to this call" : "listening; speech on the backup service\(why)") : ("Fault", "exclamationmark.triangle.fill", "in call; \(faults.count) problem\(faults.count == 1 ? "" : "s")")
        default: return faults.isEmpty ? ("Idle", "waveform", "waiting for a call") : ("Fault", "exclamationmark.triangle.fill", "\(faults.count) problem\(faults.count == 1 ? "" : "s")")
        }
    }
    func time(_ d: Date?) -> String { guard let d else { return "start" }; let f = DateFormatter(); f.dateFormat = "HH:mm:ss"; return f.string(from: d) }

    func refresh() {
        if engine.fresh { engineDownSince = nil } else if engineDownSince == nil { engineDownSince = Date() }
        let s = state()
        if s.name != lastState { Log.shared.event("bar_state", ["state": s.name, "detail": s.detail]); lastState = s.name }
        if let b = item.button {
            // Mimi in the bar; a fault or a reconnect keeps the system's own warning marks, so it is seen at once
            switch s.name {
            case "Off": b.image = MainActor.assumeIsolated { MimiMark.image(.off) }
            // in a call the dot is orange, so Mimi is drawn in the bar's own ink; the bar's look is read every second (it follows
            // the wallpaper on a translucent bar, not only the system's light or dark mode)
            case "In call": let dark = b.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                b.image = MainActor.assumeIsolated { MimiMark.image(.inCall, darkBar: dark) }
            case "Idle": b.image = MainActor.assumeIsolated { MimiMark.image(.on) }
            default: b.image = NSImage(systemSymbolName: s.symbol, accessibilityDescription: nil); b.image?.isTemplate = true
            }
            b.setAccessibilityLabel("Mimeet: \(s.name)")
            // While the overlay is out, the bar shows the current must-warn lead
            let overlayUp = engine.snapshot["overlay_up"] as? Bool ?? true
            let warn = engine.snapshot["warn_lead"] as? String ?? ""
            b.title = (!overlayUp && !warn.isEmpty) ? " " + String(warn.prefix(40)) : ""
            b.imagePosition = b.title.isEmpty ? .imageOnly : .imageLeading
            b.toolTip = "Mimeet: \(s.name) — \(s.detail)"
        }
    }

    /// The menu bar menu, kept short: what the person is doing now, the
    /// window, Settings, Help, Quit. Everything else lives in the window or in Settings.
    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        let s = state()
        let missing = Keys.anyMissing()
        let line = s.name == "Fault" ? "Problem: \(s.detail)" : missing && s.name != "In call" ? "Some features are off: add keys in Settings › Keys" : s.detail.prefix(1).uppercased() + s.detail.dropFirst()
        menu.addItem(disabled(line, red: s.name == "Fault"))
        menu.addItem(.separator())
        let on = (capture.snapshot["state"] as? String ?? "off") != "off"
        menu.addItem(action(on ? "Turn Recording Off" : "Turn Recording On", "C", #selector(toggleCapture)))
        if s.name == "In call" { menu.addItem(action("Catch Me Up", "U", #selector(catchUp))) }
        menu.addItem(.separator())
        menu.addItem(action("Open Mimeet", "", #selector(openMain)))
        let settings = action("Settings…", "", #selector(openSettings)); settings.keyEquivalent = ","; settings.keyEquivalentModifierMask = [.command]; menu.addItem(settings)
        menu.addItem(action("Mimeet Help", "", #selector(helpGuide)))
        menu.addItem(.separator())
        let quit = action("Quit Mimeet", "", #selector(quitAll)); quit.keyEquivalent = "q"; quit.keyEquivalentModifierMask = [.command]; menu.addItem(quit)
        for e in hotkeyErrors { menu.addItem(disabled("⚠︎ \(e)", red: true)) }
    }
    func disabled(_ t: String, bold: Bool = false, red: Bool = false) -> NSMenuItem {
        let i = NSMenuItem(title: t, action: nil, keyEquivalent: ""); i.isEnabled = false
        var attrs: [NSAttributedString.Key: Any] = [.font: bold ? NSFont.boldSystemFont(ofSize: 13) : NSFont.menuFont(ofSize: 13)]
        if red { attrs[.foregroundColor] = NSColor.systemRed }
        i.attributedTitle = NSAttributedString(string: t, attributes: attrs); return i
    }
    func action(_ t: String, _ key: String, _ sel: Selector) -> NSMenuItem {
        let i = NSMenuItem(title: t, action: sel, keyEquivalent: key.lowercased()); i.target = self
        if !key.isEmpty { i.keyEquivalentModifierMask = [.control, .option, .command] }
        return i
    }

    // ---- actions (menu and hotkeys) ----
    @objc func toggleCapture() {
        let on = (capture.snapshot["state"] as? String ?? "off") == "off"
        capture.cmd("set_capture", ["enabled": on, "by": "bar"]) { ack in
            Log.shared.event("capture_toggle", ["enabled": on, "ok": (ack?["ok"] as? Bool) ?? false])
            if ack == nil { DispatchQueue.main.async { self.hotkeyErrors.append("the recorder did not answer") } }
        }
    }
    func toEngine(_ action: String, fallback: (() -> Void)? = nil, timeout: Double = 2) {
        engine.cmd("hotkey", ["action": action], timeout: timeout) { ack in
            Log.shared.event("bar_action", ["action": action, "ok": (ack?["ok"] as? Bool) ?? false])
            if ack == nil, let fallback { DispatchQueue.main.async(execute: fallback) }
        }
    }
    @objc func catchUp() { toEngine("catch_up") }
    /// The talk key goes through the window's attach child to capture, so a press and its release work while the engine restarts;
    /// capture's acknowledged interval reaches the engine's command recognizer from there.
    func pushToTalk(_ down: Bool) {
        MainActor.assumeIsolated {
            let live = AppModel.shared.live
            live.start()
            live.send(["cmd": down ? "ptt_start" : "ptt_release"])
        }
        Log.shared.event("ptt", ["state": down ? "down" : "up"])
    }
    @objc func status() { toEngine("status"); item.button?.performClick(nil) }
    @objc func openFolder() {
        let dir = (engine.fresh ? engine.snapshot["call_dir"] as? String : nil) ?? Config.meetingsDir   // config.json paths.meetings
        NSWorkspace.shared.open(URL(fileURLWithPath: dir))
    }
    /// Service keys now live in Settings › Keys (the same checks and Keychain storage as Keys).
    @objc func openMain() { MainActor.assumeIsolated { MainWindow.shared.show() } }
    @objc func openSettings() { MainActor.assumeIsolated { SettingsWindow.shared.show() } }
    @objc func helpGuide() { if let url = URL(string: "https://github.com/mondegreens/mimeet#readme") { NSWorkspace.shared.open(url) } }
    /// Every way to quit ends in `AppDelegate.applicationShouldTerminate`: this item, ⌘Q and Quit in the Dock.
    @objc func quitAll() { DispatchQueue.main.async { NSApp.terminate(nil) } }
    /// During a call Mimeet asks first: the call stops being recorded.
    func confirmQuit() -> Bool {
        guard callIsLive() else { return true }
        Log.shared.event("quit_asked")
        NSApp.activate(ignoringOtherApps: true)
        let a = NSAlert(); a.messageText = "Quit Mimeet during a call?"
        a.informativeText = "Mimeet stops recording this call. What it heard so far is kept."
        a.addButton(withTitle: "Quit"); a.addButton(withTitle: "Cancel")
        return a.runModal() == .alertFirstButtonReturn
    }
    /// Quit Mimeet completely. The call is ended first: a recorder that is only stopped keeps the call for two minutes, to go on with
    /// it after a crash, and opening Mimeet again would start recording by itself.
    func stopEverything() {
        let inCall = callIsLive()
        if inCall {
            let ended = DispatchSemaphore(value: 0)
            capture.cmd("end_call", ["by": "quit"], timeout: 2) { _ in ended.signal() }
            _ = ended.wait(timeout: .now() + 2)
        }
        Log.shared.event("quit_all", ["in_call": inCall])
        Helpers.stopAll(from: "bar")
    }
}

let hotkeys: [(code: Int, key: String, run: (Bar) -> Void)] = [
    (kVK_ANSI_U, "U", { $0.catchUp() }),
    (kVK_ANSI_C, "C", { $0.toggleCapture() }), (kVK_ANSI_S, "S", { $0.status() }),
    (kVK_ANSI_O, "O", { $0.openFolder() }),
]
let pttIndex = 1000                  // the talk key's hotkey id; it acts on press and on release
var hotkeyRefs: [EventHotKeyRef?] = []
func registerHotkeys(_ bar: Bar) {
    installHotkeyHandler(bar)
    guard hotkeyRefs.isEmpty else { return }
    registerKeys(bar)
}
/// Off by default; Settings turns them on and off at once.
func setGlobalShortcuts(_ on: Bool) {
    if on { registerHotkeys(bar) } else {
        for r in hotkeyRefs { if let r { UnregisterEventHotKey(r) } }; hotkeyRefs = []
        bar.hotkeyErrors.removeAll { $0.contains("⌃⌥⌘") }
    }
    Log.shared.event("global_shortcuts", ["on": on])
}
var hotkeyHandlerInstalled = false
func installHotkeyHandler(_ bar: Bar) {
    if hotkeyHandlerInstalled { return }; hotkeyHandlerInstalled = true
    var specs = [EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed)),
                 EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyReleased))]
    let ctx = Unmanaged.passUnretained(bar).toOpaque()
    InstallEventHandler(GetApplicationEventTarget(), { _, ev, ctx in
        var hk = EventHotKeyID()
        GetEventParameter(ev, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID), nil, MemoryLayout<EventHotKeyID>.size, nil, &hk)
        let bar = Unmanaged<Bar>.fromOpaque(ctx!).takeUnretainedValue()
        let i = Int(hk.id), pressed = GetEventKind(ev) == UInt32(kEventHotKeyPressed)
        if i == pttIndex { bar.pushToTalk(pressed); return noErr }
        if pressed, i < hotkeys.count { Log.shared.event("hotkey", ["key": hotkeys[i].key]); hotkeys[i].run(bar) }
        return noErr
    }, 2, &specs, ctx, nil)
}
func registerKeys(_ bar: Bar) {
    for (i, h) in hotkeys.enumerated() {
        var ref: EventHotKeyRef?
        let r = RegisterEventHotKey(UInt32(h.code), UInt32(cmdKey | optionKey | controlKey), EventHotKeyID(signature: OSType(0x4D434250), id: UInt32(i)), GetApplicationEventTarget(), 0, &ref)
        hotkeyRefs.append(ref)
        if r != noErr { bar.hotkeyErrors.append("⌃⌥⌘\(h.key) is taken by another app (error \(r))"); Log.shared.event("hotkey_failed", ["key": h.key, "err": Int(r)]) }
    }
    var pref: EventHotKeyRef?
    let pr = RegisterEventHotKey(UInt32(kVK_Space), UInt32(cmdKey | optionKey | controlKey), EventHotKeyID(signature: OSType(0x4D434250), id: UInt32(pttIndex)), GetApplicationEventTarget(), 0, &pref)
    hotkeyRefs.append(pref)
    if pr != noErr { bar.hotkeyErrors.append("⌃⌥⌘Space (hold to talk) is taken by another app (error \(pr))"); Log.shared.event("hotkey_failed", ["key": "Space", "err": Int(pr)]) }
}

// ---- sleep and wake ----
// IOMessage.h macros (iokit_common_msg) that Swift does not import
let kIOMessageCanSystemSleep: UInt32 = 0xE000_0270, kIOMessageSystemWillSleep: UInt32 = 0xE000_0280, kIOMessageSystemHasPoweredOn: UInt32 = 0xE000_0300
var rootPort: io_connect_t = 0
var notifier: io_object_t = 0
func registerPower() {
    var port: IONotificationPortRef?
    rootPort = IORegisterForSystemPower(nil, &port, { _, _, type, arg in
        let msg = Int(type), token = Int(bitPattern: arg)
        switch UInt32(msg) {
        case kIOMessageCanSystemSleep: IOAllowPowerChange(rootPort, token)
        case kIOMessageSystemWillSleep:
            Log.shared.event("power", ["event": "will_sleep"])
            capture.cmd("power", ["event": "will_sleep"], timeout: 2)
            // the engine flushes its stores and checkpoints; sleep goes on at its ack or after 20 s
            engine.cmd("power", ["event": "will_sleep"], timeout: 20) { ack in
                Log.shared.event("power_ack", ["engine": ack != nil]); IOAllowPowerChange(rootPort, token)
            }
        case kIOMessageSystemHasPoweredOn:
            Log.shared.event("power", ["event": "did_wake"])
            capture.cmd("power", ["event": "did_wake"]); engine.cmd("power", ["event": "did_wake"])
        default: break
        }
    }, &notifier)
    if let port { CFRunLoopAddSource(CFRunLoopGetMain(), IONotificationPortGetRunLoopSource(port).takeUnretainedValue(), .commonModes) }
    if rootPort == 0 { Log.shared.event("power_register_failed") }
}

// ---- run ----
let app = NSApplication.shared
app.setActivationPolicy(.regular)
MainActor.assumeIsolated { Appearance.apply(); NSApp.mainMenu = Dock.mainMenu() }

capture.start(); engine.start()
// ---- Service keys (keys are entered in the app, checked live, and picked up by themselves) ----
// Five hidden fields. Check: one free request per service with that key (Anthropic models list, ElevenLabs user,
// Deepgram projects, Soniox models, Pokee models). Save: each key goes to the login Keychain through `security -i` (the secret travels on
// stdin, never in a process list; `security` is the item's creator, as with install/keys.sh, so the engine reads it without
// a prompt), then the engine restarts by itself and reads the new keys.
/// The service keys: names, Keychain storage and the live check (Settings › Keys is the one place to enter them).
enum Keys {
    static let service = "meeting-copilot"
    /// In the order a person meets them: the two that voice translation needs, the one that answers Ask, then the two optional ones.
    static let names = ["elevenlabs", "anthropic", "pokee", "soniox", "deepgram"]
    /// Keys that turn nothing off when missing: with ElevenLabs and Anthropic everything works, the others make it sooner, stand by or
    /// do the same work. They never make the menu say "some features are off".
    static let optional: Set<String> = ["soniox", "deepgram", "pokee"]
    static let titles = ["anthropic": "Anthropic (Claude: notes, translation, Ask)", "elevenlabs": "ElevenLabs (transcript, translated voice)",
                         "deepgram": "Deepgram (optional: your microphone's transcript)", "soniox": "Soniox (optional: faster translation)", "pokee": "Pokee (Ask: answers from your meetings)"]
    /// Where each service hands out its API keys (docs/guide/models.md names the same pages).
    static let pages = ["anthropic": "https://platform.claude.com/settings/keys", "elevenlabs": "https://elevenlabs.io/app/developers/api-keys",
                        "deepgram": "https://console.deepgram.com/", "soniox": "https://console.soniox.com/", "pokee": "https://console.pokee.ai/keys"]
    static func run(_ args: [String], stdin: String? = nil) -> (Int32, String) {
        // tests: MC_KEYCHAIN names a temporary keychain file, as the engine's keychain() reads it (never in the installed agent)
        var args = args; let kc = ProcessInfo.processInfo.environment["MC_KEYCHAIN"] ?? ""
        var stdin = stdin
        if !kc.isEmpty { if args.first == "-i" { stdin = stdin.map { $0.replacingOccurrences(of: "\n", with: " \"\(kc)\"\n") } } else { args.append(kc) } }
        let p = Process(); p.executableURL = URL(fileURLWithPath: "/usr/bin/security"); p.arguments = args
        let out = Pipe(), inp = Pipe(); p.standardOutput = out; p.standardError = Pipe(); p.standardInput = inp
        do { try p.run() } catch { return (-1, "") }
        if let s = stdin { inp.fileHandleForWriting.writeSafely(Data(s.utf8)) }; try? inp.fileHandleForWriting.close()   // a child that exits early must not crash the bar
        p.waitUntilExit()
        return (p.terminationStatus, String(data: out.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? "")
    }
    static func stored(_ k: String) -> Bool { run(["find-generic-password", "-s", service, "-a", k]).0 == 0 }
    static func read(_ k: String) -> String? { let r = run(["find-generic-password", "-s", service, "-a", k, "-w"]); return r.0 == 0 ? r.1.trimmingCharacters(in: .whitespacesAndNewlines) : nil }
    static func anyMissing() -> Bool { names.contains { !optional.contains($0) && !stored($0) } }
    /// A service key is printable ASCII; anything else (a line break inside a paste) is refused before it reaches `security -i`, where
    /// a line break would start a second command.
    static func isKeyText(_ v: String) -> Bool { !v.isEmpty && v.unicodeScalars.allSatisfy { $0.value >= 0x21 && $0.value <= 0x7e } }
    /// Why a text is not sent to a service at all: it cannot be a key, or it is the key of another one. The clipboard may hold
    /// anything. Only Anthropic's keys have a start of their own to tell them by.
    static func refusal(_ k: String, _ v: String) -> String? {
        let anthropicStart = "sk-ant-", shortest = 16
        guard isKeyText(v), v.count >= shortest else { return "Not a key for \((titles[k] ?? k).components(separatedBy: " (")[0]): copy the key on the service\u{2019}s page, then paste it here." }
        if v.hasPrefix(anthropicStart) != (k == "anthropic") {
            return k == "anthropic" ? "This is not an Anthropic key: they start with \(anthropicStart)." : "This is an Anthropic key: paste it in the Anthropic row."
        }
        return nil
    }
    static func save(_ k: String, _ v: String) -> Bool {
        guard isKeyText(v), names.contains(k) else { return false }
        let q = { (x: String) in "\"" + x.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"") + "\"" }
        _ = run(["-i"], stdin: "add-generic-password -U -s \(service) -a \(k) -l \(q("Mimeet: " + k)) -j \(q("Mimeet service key")) -w \(q(v))\n")
        return read(k) == v
    }
    /// What one free request told about a key: a word or two beside it, whether it works, and what the person should know besides.
    struct Checked: Equatable { let text: String; let ok: Bool?; var note: String? = nil }
    static let freePlanNote = "Your ElevenLabs key works for the transcript. Voice translation needs a paid ElevenLabs plan."
    static let limitedKeyNote = "Your ElevenLabs key is limited, so its plan could not be checked. Voice translation needs a paid plan and a key that allows text to speech and voices."
    /// 2xx works; 401/403 rejected (a limited ElevenLabs key answers 401 "missing_permissions" here and may still do its work);
    /// anything else is "could not check". ElevenLabs' free plan does not give its stock voices to other apps, so it is told apart.
    static func judge(_ k: String, code: Int, body: String) -> Checked {
        if (200..<300).contains(code) {
            let account = JSONLine.decode(Substring(body)), tier = (account?["subscription"] as? [String: Any])?["tier"] as? String
            return k == "elevenlabs" && tier == "free" ? Checked(text: "works, free plan", ok: true, note: freePlanNote) : Checked(text: "works", ok: true)
        }
        if k == "elevenlabs" && code == 401 && body.contains("missing_permissions") { return Checked(text: "limited key", ok: nil, note: limitedKeyNote) }
        if code == 401 || code == 403 { return Checked(text: "rejected by the service: check the key", ok: false) }
        return Checked(text: "could not check now: try again in a minute", ok: nil)
    }
    /// What became of a pasted text.
    enum Pasted: Equatable { case refused(String), checked(Checked, stored: Bool) }
    /// A pasted key is checked with its service and stored unless the service refused it.
    static func accept(_ k: String, _ pasted: String, done: @escaping (Pasted) -> Void) {
        let key = pasted.trimmingCharacters(in: .whitespacesAndNewlines)
        if let why = refusal(k, key) { done(.refused(why)); return }
        check(k, key) { found in done(.checked(found, stored: found.ok != false && save(k, key))) }
    }
    /// One free request that tells whether a key works. A text that is no key for this service is not sent, wherever it came from.
    static func check(_ k: String, _ key: String, done: @escaping (Checked) -> Void) {
        if let why = refusal(k, key) { done(Checked(text: "not a key", ok: false, note: why)); return }
        var r: URLRequest
        switch k {
        case "anthropic": r = URLRequest(url: URL(string: "https://api.anthropic.com/v1/models?limit=1")!); r.setValue(key, forHTTPHeaderField: "x-api-key"); r.setValue("2023-06-01", forHTTPHeaderField: "anthropic-version")
        case "elevenlabs": r = URLRequest(url: URL(string: "https://api.elevenlabs.io/v1/user")!); r.setValue(key, forHTTPHeaderField: "xi-api-key")
        case "deepgram": r = URLRequest(url: URL(string: "https://api.deepgram.com/v1/projects")!); r.setValue("Token \(key)", forHTTPHeaderField: "Authorization")
        case "pokee": r = URLRequest(url: URL(string: "https://api.pokee.ai/v1/models")!); r.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization")
        default: r = URLRequest(url: URL(string: "https://api.soniox.com/v1/models")!); r.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization")
        }
        r.timeoutInterval = 10
        URLSession.shared.dataTask(with: r) { data, resp, err in
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0; let body = String(data: data ?? Data(), encoding: .utf8) ?? ""
            let res = err.map { Checked(text: "no connection: \($0.localizedDescription)", ok: nil) } ?? judge(k, code: code, body: body)
            Log.shared.event("key_check", ["key": k, "http": code, "ok": res.ok ?? false])
            DispatchQueue.main.async { done(res) }
        }.resume()
    }
}

let bar = Bar()
// The app moved to the Trash: macOS does not stop an app's background helpers when the app goes, and they would start again
// at every login from a missing program. Missing twice in a row, 10 s apart (an update dragged over the app keeps a Mimeet there),
// and no call recording: the helpers stop and this one quits. Data, keys and permissions stay, as with any app.
var appMissingChecks = 0
Timer.scheduledTimer(withTimeInterval: 10, repeats: true) { _ in
    guard let app = SelfInstall.installedAppPath(), !SelfInstall.appPresent(app), !callIsLive() else { appMissingChecks = 0; return }
    appMissingChecks += 1
    guard appMissingChecks >= 2 else { return }
    Log.shared.event("app_gone", ["app": app])
    _ = SelfInstall.cleanUpIfAppGone(log: { Log.shared.event("app_gone_step", ["step": $0]) })
    SelfInstall.stopSelf(); exit(0)
}
if Config.globalShortcuts { registerHotkeys(bar) }
registerPower()
MainActor.assumeIsolated { MWTest.start() }
MainActor.assumeIsolated { Updates.shared.watch(); LeftRecordings.remove() }
// Opening Mimeet.app by hand shows the window (the app's own launch posts this, see the top of this file)
func openRequested() -> Bool {
    let f = Paths.run + "/open-window-request"
    guard let t = (try? String(contentsOfFile: f, encoding: .utf8)).flatMap(Double.init) else { return false }
    try? FileManager.default.removeItem(atPath: f)
    return Date().timeIntervalSince1970 - t < 60
}
/// An open request (the app's launch, Finder's reopen): while setup is not done it brings setup forward, never the main window over
/// it, or name, keys and permissions get skipped. The main window opens from setup's last page.
@MainActor func openFromRequest(_ via: String) {
    let setupPending = FirstRunWindow.shared.isOpen || (!MWTest.enabled && FirstRunChecks.firstMissing(micOK: true) != nil)
    Log.shared.event("window_open_requested", ["via": via, "shows": setupPending ? "setup" : "main"])
    if setupPending { FirstRunWindow.shared.bringForward() } else { MainWindow.shared.show() }
}
DistributedNotificationCenter.default().addObserver(forName: Notification.Name("io.meetingcopilot.open-window"), object: nil, queue: .main) { _ in
    _ = openRequested(); MainActor.assumeIsolated { openFromRequest("launch") }
}
MainActor.assumeIsolated { openFromRequest("start") }
/// The agent is the app's own program, so opening Mimeet.app while it runs (Finder, Spotlight, Launchpad, the Dock)
/// reaches it as a "reopen": that shows the window.
final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        MainActor.assumeIsolated { openFromRequest("reopen") }; return false
    }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        // logging out, restarting or shutting down: macOS ends the helpers itself, and a question here would hold it up
        let systemReason = NSAppleEventManager.shared().currentAppleEvent?.attributeDescriptor(forKeyword: AEKeyword(kAEQuitReason))
        if systemReason != nil { return .terminateNow }
        guard bar.confirmQuit() else { return .terminateCancel }
        bar.stopEverything()
        return .terminateNow
    }
}
let appDelegate = AppDelegate()
app.delegate = appDelegate
Log.shared.event("bar_started", ["pid": Int(getpid()), "hotkey_errors": bar.hotkeyErrors.count])
app.run()
