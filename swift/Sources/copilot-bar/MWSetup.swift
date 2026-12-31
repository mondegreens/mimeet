// First-run setup: the window a person sees after the app
// installed itself. Four short pages and a last one, after Apple's onboarding and privacy guidance (brand on the welcome page,
// a permission explained on our own screen before macOS asks, defaults so nothing is required): Welcome (what the person wants
// first, and their language), Your name, Keys (optional; the ones that wish needs come first), Hearing the call (microphone and system
// audio, confirmed by a silent tone), Done (what is left to a translated call). What the Mac already knows is filled in.
// The speech and search models download in the background from the first page; their state shows at the foot of every page.
// It opens by itself only when a live check fails and was not skipped, so an installed, set-up Mac never sees it; the menu bar
// and Settings › About reopen it. Skips are kept in config.json `setup.skipped`; the passed check in `setup.check_version`.
import AppKit
import CopilotKit
import SwiftUI

enum FirstRunStep: Int, CaseIterable { case welcome, name, keys, hearing, done }

/// The live state each step is judged by (never a stored "done" flag, except the check per app version).
enum FirstRunChecks {
    static var version: String { Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "" }
    static var skipped: [String] { Config.section("setup")["skipped"] as? [String] ?? [] }
    static func skip(_ step: String) { var s = skipped; if !s.contains(step) { s.append(step) }; try? Config.set("setup", "skipped", s) }
    static var namesSet: Bool { !Config.names.isEmpty }
    /// speech works with Soniox alone, or ElevenLabs + Deepgram; notes need Anthropic. Any one counts as "keys looked at".
    static var anyKey: Bool { Keys.names.contains { Keys.stored($0) } }
    static var speechModelsReady: Bool {
        guard let d = FileManager.default.contents(atPath: Paths.mc + "/models/manifest.json"), let s = String(data: d, encoding: .utf8) else { return false }
        return !s.contains("\"ok\":false")
    }
    static var embedderReady: Bool {
        (try? FileManager.default.contentsOfDirectory(atPath: Paths.mc + "/models"))?.contains { $0.hasPrefix("multilingual-e5-base@") && FileManager.default.fileExists(atPath: Paths.mc + "/models/\($0)/SHA256SUMS") } ?? false
    }
    static var modelsReady: Bool { speechModelsReady && embedderReady }
    /// passed once on this Mac (an update does not reopen setup: every build has a new version; a broken recording shows in the
    /// window's own warnings)
    static var checkPassed: Bool { Config.section("setup")["check_version"] is String }
    /// The page the window should open on, or nil when nothing is missing (the mic is judged by capture, asynchronously): Welcome on
    /// a new Mac, otherwise straight at the first missing step.
    static func firstMissing(micOK: Bool) -> FirstRunStep? {
        let fresh = !namesSet && !anyKey && !checkPassed
        if fresh && !(skipped.contains("name") && skipped.contains("keys")) { return .welcome }
        if !namesSet && !skipped.contains("name") { return .name }
        if !anyKey && !skipped.contains("keys") { return .keys }
        if !micOK { return .hearing }
        if !checkPassed && !skipped.contains("check") { return .hearing }
        return nil
    }
}

@MainActor final class FirstRunModel: ObservableObject {
    static let shared = FirstRunModel()
    @Published var step: FirstRunStep = .welcome
    @Published var names = ""
    @Published var nameNote = ""
    @Published var models: String = ""              // "", "downloading …", "ready", "failed: …"
    @Published var modelsBusy = false
    @Published var mic = "unknown"                   // authorized | denied | not_determined | …
    @Published var permNote = ""
    @Published var wish: FirstWish = .understand
    @Published var language = CallLanguage.ofThisMac
    @Published var languages: [SpokenLanguage] = SpokenLanguage.common
    @Published var anyKey = false
    @Published var translationKeys = false            // read when the last page opens: both keys that translation needs are there
    @Published var virtualMic = false                 // read there too: the microphone Speak as needs is on this Mac
    @Published var notesCome = false                 // read when the last page opens: there is a key that writes the notes
    @Published var checkState = ""                   // "", "running", "pass", "fail: …"
    private var checkID = ""

    func next() { left(step); if let n = FirstRunStep(rawValue: step.rawValue + 1) { step = n; enter(n) } }
    /// Going on from the keys page answers it, with keys or without: setup does not open there again at the next start. Going on from
    /// the first page keeps what the person wants and their language.
    func left(_ s: FirstRunStep) {
        switch s {
        case .welcome:
            do { try Config.set("setup", "first_call", wish.rawValue); if wish.translates { try Config.set("voice_out", "my_language", language) } }
            catch { Log.shared.event("window_config_failed", ["key": "setup.first_call"]) }
        case .keys: FirstRunChecks.skip("keys")
        default: break
        }
    }
    /// The services the keys page shows open: those a wish needs, the most needed first, then the one that answers Ask.
    var servicesFirst: [String] { (wish == .notes ? ["anthropic", "elevenlabs"] : ["elevenlabs", "anthropic"]) + ["pokee"] }
    /// What the others call the owner of a Mac account: the given name, wherever it stands in the full one.
    static func givenName(account: String) -> String {
        let full = account.trimmingCharacters(in: .whitespaces)
        guard full.contains(where: \.isLetter) else { return "" }
        return PersonNameComponentsFormatter().personNameComponents(from: full)?.givenName ?? full
    }
    /// The stands name the account: a picture of setup never shows the name of whoever runs them.
    private static var account: String { MWTest.enabled ? ProcessInfo.processInfo.environment["MC_ACCOUNT_NAME"] ?? "" : NSFullUserName() }
    private func loadLanguages() {
        guard languages == SpokenLanguage.common else { return }
        Task { languages = await SpokenLanguage.all() }
    }
    /// The key or the mouse button pressed in the last half second, if any (which key it was is not read).
    static func pressedJustNow() -> String {
        guard let e = NSApp.currentEvent, ProcessInfo.processInfo.systemUptime - e.timestamp < 0.5 else { return "none" }
        switch e.type { case .keyDown, .keyUp: return "key"; case .leftMouseDown, .leftMouseUp: return "mouse"; default: return "none" }
    }
    func back() { if let p = FirstRunStep(rawValue: step.rawValue - 1) { step = p; Log.shared.event("setup_step", ["step": p.rawValue, "via": "back"]) } }
    func enter(_ s: FirstRunStep) {
        // every page in the log, with what brought it: a newcomer stuck on one, or a page passed by a stray key, is visible there
        Log.shared.event("setup_step", ["step": s.rawValue, "by": Self.pressedJustNow()])
        switch s {
        case .welcome:
            startModels(); loadLanguages()
            wish = FirstWish.saved ?? wish
            language = (Config.section("voice_out")["my_language"] as? String) ?? language
        case .name: names = Config.names.isEmpty ? Self.givenName(account: Self.account) : Config.names.joined(separator: ", ")
        case .keys: anyKey = FirstRunChecks.anyKey
        case .hearing: refreshMic(); watchMic(); watchReturns()
        case .done:
            notesCome = Keys.stored("anthropic"); translationKeys = notesCome && Keys.stored("elevenlabs")
            findVirtualMic()
        }
    }

    func findVirtualMic() { virtualMic = VirtualMic.outputs().contains { $0.uid == Self.virtualMicUID } }
    static var virtualMicUID: String { Config.section("voice_out")["device"] as? String ?? VirtualMic.defaultUID }

    // ---- models: speech (copilot-localspeech --provision) and document search (provision-embedder.sh in the app) ----
    func startModels() {
        if FirstRunChecks.modelsReady { models = "ready"; return }
        guard !modelsBusy else { return }
        modelsBusy = true; models = Self.modelsLine(percent: 0)
        watchModelsProgress()
        let app = Bundle.main.bundlePath
        DispatchQueue.global().async {
            var failed: [String] = []
            // the models take about 1.5 GB: with less free, say so first (a full disk otherwise reads as a network failure)
            let free = (try? URL(fileURLWithPath: NSHomeDirectory()).resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]))?.volumeAvailableCapacityForImportantUsage ?? .max
            var diskFull = free < 2_000_000_000
            let speechCame = !diskFull && !FirstRunChecks.speechModelsReady
            if speechCame {
                let r = SelfInstall.sh(app + "/Contents/MacOS/copilot-localspeech", ["--provision"])
                if r.code != 0 || r.out.contains("\"ok\":false") { failed.append("speech models") }
            }
            if !diskFull && !FirstRunChecks.embedderReady {
                let p = Process(); p.executableURL = URL(fileURLWithPath: "/bin/zsh"); p.arguments = [app + "/Contents/Resources/provision-embedder.sh"]
                p.environment = ProcessInfo.processInfo.environment.merging(["MC_HOME": Paths.mc]) { $1 }
                p.standardOutput = Pipe(); p.standardError = Pipe()
                do { try p.run(); p.waitUntilExit(); if p.terminationStatus == 3 { diskFull = true }; if p.terminationStatus != 0 { failed.append("document search model") } } catch { failed.append("document search model") }
            }
            // local speech and the engine load their models at start. Local speech had none, so it restarts at once and a call that
            // started during the download is transcribed from here on; the engine is not cut and restarts when the call ends
            if speechCame { kickstart("localspeech") }
            while callIsLive() { Thread.sleep(forTimeInterval: 5) }
            if !speechCame { kickstart("localspeech") }
            kickstart("engine")
            DispatchQueue.main.async { MainActor.assumeIsolated {
                self.modelsBusy = false
                self.models = diskFull ? "Not enough free disk space for the speech models (about 1.5 GB). Free about 2 GB and click Try Again."
                    : failed.isEmpty ? "ready" : "Could not download the \(failed.joined(separator: " and ")). Check the internet connection and click Try Again."
                Log.shared.event("setup_models", ["ok": failed.isEmpty && !diskFull, "failed": failed, "disk_full": diskFull])
            } }
        }
    }

    /// What the download has written so far, against what it writes in all (measured on a new Mac, 1.48 GB): the models
    /// folder plus the downloads still in progress (URLSession's temporary files, curl's .part files). A line with no number looks
    /// like a hang on a slow network.
    static let modelsTotalBytes = 1_480_000_000.0
    static func modelsLine(percent: Int) -> String { "Getting the speech models ready in the background (about 1.5 GB, once): \(percent)%" }
    private static func bytes(under dir: String, matching keep: (String) -> Bool = { _ in true }) -> Double {
        guard let e = FileManager.default.enumerator(at: URL(fileURLWithPath: dir), includingPropertiesForKeys: [.fileSizeKey], options: [.skipsHiddenFiles]) else { return 0 }
        var n = 0.0
        for case let u as URL in e where keep(u.lastPathComponent) { n += Double((try? u.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0) }
        return n
    }
    private func watchModelsProgress() {
        let models = Paths.mc + "/models", tmp = NSTemporaryDirectory()
        Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] t in
            MainActor.assumeIsolated {
                guard let self, self.modelsBusy else { t.invalidate(); return }
                DispatchQueue.global(qos: .utility).async {
                    let done = Self.bytes(under: models) + Self.bytes(under: tmp) { $0.hasPrefix("CFNetworkDownload_") }
                    let pct = min(99, Int(done / Self.modelsTotalBytes * 100))
                    DispatchQueue.main.async { MainActor.assumeIsolated { if self.modelsBusy { self.models = Self.modelsLine(percent: pct) } } }
                }
            }
        }
    }

    // ---- name ----
    func saveNames() -> Bool {
        let n = names.split(whereSeparator: { $0 == "," || $0 == "\n" }).map { $0.trimmingCharacters(in: .whitespaces).lowercased() }.filter { !$0.isEmpty }
        guard !n.isEmpty else { nameNote = "Type at least one name, or click Skip for Now."; return false }
        do { try Config.set("owner", "names", n); kickstart("engine"); nameNote = ""; return true }
        catch { nameNote = "Could not save: \(error.localizedDescription)"; return false }
    }

    // ---- permissions: microphone and system audio (capture asks) ----
    func refreshMic() {
        // no answer (the recorder is starting) says nothing about the microphone: the state stays and the page asks again
        capture.cmd("permissions_status") { ack in DispatchQueue.main.async { MainActor.assumeIsolated { if let mic = ack?["mic"] as? String { self.mic = mic } } } }
    }
    /// macOS answers the microphone prompt whenever the person clicks, and they may allow it later in System Settings: the page
    /// reads the state every second while it is open, until the microphone is allowed (a single read
    /// would miss a later click on Allow).
    private func watchMic() {
        Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] t in
            MainActor.assumeIsolated {
                guard let self, self.step == .hearing, self.mic != "authorized" else { t.invalidate(); return }
                self.refreshMic()
            }
        }
    }
    /// A running process keeps the permission state it started with. The capture helper reads both statuses and runs on under
    /// launchd when the person changes them in System Settings, and Quit & Reopen restarts only this window: without a restart the
    /// page stays on "not allowed" after the person allows it. So when the person comes back to Mimeet on this page with the
    /// microphone still missing, the helper is restarted (never during a call or a sound check, which the restart would cut) and asked
    /// again. A helper that has not answered yet is not one with the microphone missing.
    private var returnObserver: NSObjectProtocol?
    private func watchReturns() {
        guard returnObserver == nil else { return }
        returnObserver = NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { guard let self, self.step == .hearing, !["authorized", "unknown"].contains(self.mic), self.checkState != "running" else { return }; self.restartCaptureAndAsk() }
        }
    }
    func restartCaptureAndAsk() {
        guard AppModel.shared.liveDir == nil else { refreshMic(); return }
        kickstart("capture")
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { MainActor.assumeIsolated { self.refreshMic() } }
    }
    func askPermissions() {
        permNote = "macOS asks twice, once for the microphone and once for the system audio: choose Allow both times."
        capture.cmd("request_permissions", ["screen": false]) { _ in
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { MainActor.assumeIsolated { self.refreshMic() } }
        }
    }

    // ---- quick check: capture plays a tone through this app and records it from the Mac's sound ----
    func runCheck() {
        checkState = "running"; checkID = UUID().uuidString
        let id = checkID
        capture.cmd("self_test", ["id": id]) { ack in
            if (ack?["ok"] as? Bool) != true {
                DispatchQueue.main.async { MainActor.assumeIsolated { self.checkFailed(ack?["err"] as? String ?? "no_answer") } }
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 12) { MainActor.assumeIsolated { if self.checkState == "running" && self.checkID == id { self.checkFailed("no_result") } } }
    }
    private func checkFailed(_ err: String) {
        checkState = "fail: " + Self.plain(err)
        Log.shared.event("setup_check", ["pass": false, "err": err])
    }
    func selfTestResult(_ m: [String: Any]) {
        guard !checkID.isEmpty, (m["id"] as? String) == checkID else { return }
        guard (m["pass"] as? Bool) == true else { checkFailed(m["err"] as? String ?? "tone_not_recorded"); return }
        checkState = "pass"; try? Config.set("setup", "check_version", FirstRunChecks.version)
        Log.shared.event("setup_check", ["pass": true])
    }
    static func plain(_ err: String) -> String {
        switch err {
        case "no_answer": return "the recorder did not answer; try again in a few seconds"
        case "no_result": return "the check did not finish; try again"
        case "tone_not_recorded": return "the test sound was not recorded"
        case "session_active": return "a call is being recorded; try again after it"
        case "bar_not_connected", "bar_not_in_hal": return "the menu bar part of Mimeet is not running; quit and open Mimeet again"
        case "tap_start": return "macOS did not allow recording the Mac's sound: System Settings › Privacy & Security › Screen & System Audio Recording › allow Mimeet"
        default: return err.replacingOccurrences(of: "_", with: " ")
        }
    }
}

struct FirstRunView: View {
    @ObservedObject var m = FirstRunModel.shared
    @ObservedObject private var installer = VirtualMicInstaller.shared
    var close: () -> Void
    static let width: CGFloat = 640
    var body: some View {
        VStack(spacing: 0) {
            StepDots(current: m.step).padding(.top, 34)
            VStack(alignment: .leading, spacing: 14) { page }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                .padding(.horizontal, 44).padding(.top, 22)
            modelsFooter.padding(.horizontal, 44).padding(.bottom, 10)
            if !Look.isMimeet { Divider() }
            buttons.padding(.horizontal, 24).padding(.vertical, 14)
        }
        .frame(width: Self.width, height: FirstRunWindow.height).cov("firstrun.window")
    }

    @ViewBuilder var page: some View {
        switch m.step {
        case .welcome:
            VStack(spacing: 10) {
                AppIconImage(size: 76)
                Look.heading("Welcome to Mimeet", 26, classic: .system(size: 26, weight: .bold))
                Text("Your calls, translated aloud and written down. No bot joins.").font(.title3).foregroundStyle(.secondary)
            }.frame(maxWidth: .infinity).padding(.bottom, 4)
            Look.heading("What do you want first?", 17, classic: .headline)
            VStack(spacing: 8) { ForEach(FirstWish.allCases, id: \.self) { WishRow(wish: $0, chosen: $m.wish) } }
            if m.wish.translates {
                HStack(spacing: 8) { Text("My language").accessibilityHidden(true); Picker("My language", selection: $m.language) {
                    if !m.languages.contains(where: { $0.tag == m.language }) { Text(CallLanguage.name(m.language)).tag(m.language) }
                    ForEach(m.languages) { Text($0.name).tag($0.tag) }
                }.labelsHidden().fixedSize().cov("firstrun.language") }.padding(.leading, 12)
            }
            FeatureRow(icon: "lock", title: "Yours",
                       text: "Transcripts and notes stay on this Mac as files. Audio and text go only to the services whose keys you add. Mimeet itself receives nothing.")
        case .name:
            PageTitle(title: "What do people call you?",
                      text: "Mimeet labels your lines and notices when someone speaks to you. Add every name people use for you, separated by commas.")
            VStack(alignment: .leading, spacing: 6) {
                TextField("Your names", text: $m.names, prompt: Text("Alexander, Alex, Sasha")).labelsHidden().font(.title3)
                    .onSubmit(saveName).cov("firstrun.names")
                    .fieldSurface(10, vertical: 10)
                Text("Example: a question to “Sasha” is a question to you.").font(.subheadline).foregroundStyle(.secondary).padding(.leading, 4)
            }
            if !m.nameNote.isEmpty { Text(m.nameNote).font(.callout).foregroundStyle(.orange) }
        case .keys:
            PageTitle(title: "Connect your services", text: Self.keysText(for: m.wish))
            // every service open, with what each is for, is taller than the page: the keys scroll, the buttons stay
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    KeysTab(inSetup: true, first: m.servicesFirst) { if $0 != m.anyKey { m.anyKey = $0 } }
                    Text("Already set up on another Mac? Bring the keys over in Settings › Keys › Bring from Another Mac.").font(.callout).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }.padding(.bottom, 10)
            }
        case .hearing:
            PageTitle(title: "Let Mimeet hear your calls",
                      text: "Your voice comes from the microphone, the other side from the Mac's sound. macOS asks once for each.")
            PermissionRow(icon: "mic.fill", title: "Microphone", text: "Your side of the call.") { micControl }
            PermissionRow(icon: "speaker.wave.2.fill", title: "System audio",
                          text: "The other side of the call. A tone you cannot hear tests it.") { soundControl }
            if !m.permNote.isEmpty && m.mic != "authorized" { Text(m.permNote).font(.callout).foregroundStyle(.secondary) }
            if m.checkState.hasPrefix("fail") {
                Label(String(m.checkState.dropFirst(6)), systemImage: "exclamationmark.triangle.fill").font(.callout).foregroundStyle(.orange)
                    .fixedSize(horizontal: false, vertical: true).cov("firstrun.check_failed")
            }
        case .done:
            VStack(spacing: 10) {
                AppIconImage(size: 88)
                Look.heading("You're all set", 26, classic: .system(size: 26, weight: .bold))
            }.frame(maxWidth: .infinity).padding(.bottom, 8)
            FeatureRow(icon: "menubar.rectangle", title: "Mimeet lives in the menu bar", text: "Mimi, the small face at the top right of the screen.")
            FeatureRow(icon: "record.circle", title: "It asks before it records", text: "When a call starts in a common call app or browser, a small window asks “Record this call?”.")
            if m.wish.translates { translationLeft }
            let after = Self.afterCall(notes: m.notesCome)
            FeatureRow(icon: "doc.text", title: after.title, text: after.text)
            Text("Let people know when you record them.").font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true).padding(.top, 4)
        }
    }

    /// What the keys are for, by what the person wants, and what works with none.
    static func keysText(for wish: FirstWish) -> String {
        let without = "Mimeet transcribes on this Mac, in 25 European languages"
        switch wish {
        case .understand, .beUnderstood:
            return "Voice translation needs two paid accounts: ElevenLabs speaks, Anthropic translates. Each bills you directly; Help › Models shows typical costs. Without keys there is no translation, but \(without)."
        case .notes:
            return "You can start without keys: \(without). An Anthropic key adds notes and Ask, an ElevenLabs key a better transcript. Each service bills you directly; Help › Models shows typical costs."
        }
    }
    /// What stands between the person and their first translated call, or what will happen in it.
    enum TranslationStep: Equatable { case keys, virtualMic, chooseMic, ready }
    static func translationStep(wish: FirstWish, keys: Bool, virtualMic: Bool) -> TranslationStep {
        guard keys else { return .keys }
        guard wish == .beUnderstood else { return .ready }
        return virtualMic ? .chooseMic : .virtualMic
    }
    @ViewBuilder var translationLeft: some View {
        switch Self.translationStep(wish: m.wish, keys: m.translationKeys, virtualMic: m.virtualMic) {
        case .keys:
            FeatureRow(icon: "character.bubble", title: "Translation waits for its keys", text: "Add an ElevenLabs key and an Anthropic key in Settings › Keys.")
        case .ready:
            tryRow("When the other side speaks another language, the call\u{2019}s window offers to play them in \(CallLanguage.name(m.language)).")
        case .chooseMic:
            tryRow("In your call app, choose BlackHole 2ch as the microphone. When the other side speaks another language, the call\u{2019}s window offers Speak as.")
        case .virtualMic:
            HStack(alignment: .top, spacing: 12) {
                FeatureRow(icon: "character.bubble", title: "One more step to be understood", text: Self.installText(installer.step))
                Spacer(minLength: 0)
                Button("Install BlackHole 2ch…") { installer.request(uid: FirstRunModel.virtualMicUID) { m.findVirtualMic() } }
                    .disabled(installer.step == .downloading || installer.step == .installing).cov("firstrun.install_mic")
            }
        }
    }
    private func tryRow(_ text: String) -> some View {
        HStack(alignment: .top, spacing: 12) {
            FeatureRow(icon: "character.bubble", title: "Translation is one click away", text: text)
            Spacer(minLength: 0)
            TryOutButton()
        }
    }
    static func installText(_ step: VirtualMicInstaller.Step) -> String {
        switch step {
        case .idle: return "Your call app hears the translation through BlackHole 2ch, a free virtual microphone. You type your Mac password once."
        case .downloading: return "Downloading and checking the installer…"
        case .installing: return "Type your Mac password when macOS asks."
        case .failed(let why): return "Could not install it: \(why)."
        }
    }

    /// What waits in the window when a call ends: notes are written only with an Anthropic key.
    static func afterCall(notes: Bool) -> (title: String, text: String) {
        notes ? ("Notes after each call", "They appear in the Mimeet window when you hang up.")
            : ("A transcript of each call", "It stays in the Mimeet window. For notes as well, add an Anthropic key in Settings › Keys.")
    }

    /// The buttons sit in the same places on every page: Back on the left, the page's one main action on the right, a skip
    /// (where a step may wait) just before it.
    @ViewBuilder var buttons: some View {
        HStack(spacing: 10) {
            if m.step != .welcome && m.step != .done { Button("Back") { m.back() }.controlSize(.large) }
            Spacer()
            switch m.step {
            case .welcome:
                Button("Get Started") { m.next() }.keyboardShortcut(.defaultAction).mainButton().controlSize(.large).cov("firstrun.start")
            case .name:
                Button("Skip for Now") { FirstRunChecks.skip("name"); m.next() }.controlSize(.large).cov("firstrun.name_skip")
                Button("Continue", action: saveName).keyboardShortcut(.defaultAction).mainButton().controlSize(.large).cov("firstrun.name_save")
            case .keys:
                // one button, and it says that no key is needed to go on
                Button(m.anyKey ? "Continue" : "Continue Without Keys") { m.next() }.keyboardShortcut(.defaultAction).mainButton().controlSize(.large).cov("firstrun.keys_next")
            case .hearing:
                if m.checkState != "pass" { Button("Skip for Now") { FirstRunChecks.skip("check"); m.next() }.controlSize(.large).cov("firstrun.check_skip") }
                Button("Continue") { m.next() }.keyboardShortcut(.defaultAction).mainButton().controlSize(.large).disabled(m.checkState != "pass").cov("firstrun.check_next")
            case .done:
                Button("Open Mimeet") { close(); MainWindow.shared.show() }.keyboardShortcut(.defaultAction).mainButton().controlSize(.large).cov("firstrun.finish")
            }
        }
    }

    @ViewBuilder var micControl: some View {
        switch m.mic {
        case "authorized": StatusMark(text: "Allowed")
        case "denied", "restricted":
            Button("Open System Settings") { NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone")!) }.cov("firstrun.open_privacy")
        default: Button("Allow…") { m.askPermissions() }.cov("firstrun.allow")
        }
    }
    @ViewBuilder var soundControl: some View {
        if m.checkState == "pass" { StatusMark(text: "Working") }
        else if m.checkState == "running" { HStack(spacing: 6) { ProgressView().controlSize(.small); Text("Checking…").foregroundStyle(.secondary) } }
        else if m.checkState.hasPrefix("fail") {
            HStack(spacing: 8) {
                Button("Open System Settings") { NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")!) }
                Button("Try Again") { m.runCheck() }.cov("firstrun.check_again")
            }
        } else {
            // a disabled button needs a reason beside it
            VStack(alignment: .trailing, spacing: 4) {
                Button("Check") { m.runCheck() }.disabled(m.mic != "authorized").cov("firstrun.check")
                if m.mic != "authorized" { Text("Allow the microphone first").font(.caption).foregroundStyle(.secondary) }
            }
        }
    }

    /// The models' state at the foot of every page: quiet while they download, a line with Try again when they could not.
    @ViewBuilder var modelsFooter: some View {
        if m.modelsBusy {
            HStack(spacing: 8) { ProgressView().controlSize(.small); Text(m.models).font(.callout).foregroundStyle(.secondary) }
                .frame(maxWidth: .infinity, alignment: .leading).cov("firstrun.models_busy")
        } else if !m.models.isEmpty && m.models != "ready" {
            HStack(spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
                Text(m.models).font(.callout).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 8)
                Button("Try Again") { m.startModels() }.cov("firstrun.models_retry")
            }
        }
    }

    func saveName() { if m.saveNames() { m.next() } }
}

/// The app's icon (Mimi), drawn as macOS draws it. A test window started outside the app bundle has no icon of its own;
/// the stands name the icon file in MC_APP_ICON.
struct AppIconImage: View {
    var size: CGFloat
    var body: some View {
        Image(nsImage: Self.image).resizable().interpolation(.high).frame(width: size, height: size).accessibilityLabel("Mimeet")
    }
    @MainActor static let image: NSImage = {
        if MWTest.enabled, let f = ProcessInfo.processInfo.environment["MC_APP_ICON"], let i = NSImage(contentsOfFile: f) { return i }
        return NSApp.applicationIconImage
    }()
}

private struct StepDots: View {
    var current: FirstRunStep
    var body: some View {
        HStack(spacing: 7) {
            ForEach(FirstRunStep.allCases, id: \.self) { s in
                Capsule().fill(s == current ? (Look.isMimeet ? Look.them : Look.accent) : Color.secondary.opacity(s.rawValue < current.rawValue ? 0.55 : 0.22))
                    .frame(width: s == current ? 18 : 7, height: 7)
            }
        }.animation(.easeInOut(duration: 0.2), value: current).accessibilityLabel("Step \(current.rawValue + 1) of \(FirstRunStep.allCases.count)")
    }
}

private struct PageTitle: View {
    var title: String, text: String
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Look.heading(title, 24, classic: .system(size: 26, weight: .bold))
            Text(text).font(.body).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }.padding(.bottom, 6)
    }
}

/// A language the translated voice speaks.
struct SpokenLanguage: Identifiable, Equatable {
    let tag: String, name: String
    var id: String { tag }
    init(tag: String, name: String) { self.tag = tag; self.name = name }
    init?(_ m: [String: Any]) {
        guard let tag = m["tag"] as? String, let name = m["name"] as? String else { return nil }
        self.init(tag: tag, name: name)
    }
    /// The languages most calls are in, until the whole list has come.
    /// Every language translation speaks, or the common ones when the list cannot be read.
    static func all() async -> [SpokenLanguage] {
        let r = await CLI.run(["voice-out", "languages"], timeout: 20)
        let all = (r.json["languages"] as? [[String: Any]] ?? []).compactMap { SpokenLanguage($0) }
        return r.code == 0 && !all.isEmpty ? all : common
    }
    static let common = LanguageMenuList.common.map { SpokenLanguage(tag: $0, name: CallLanguage.name($0)) }.sorted { $0.name < $1.name }
}

/// One answer to "What do you want first?"
private struct WishRow: View {
    let wish: FirstWish
    @Binding var chosen: FirstWish
    private var words: (icon: String, title: String, text: String) {
        switch wish {
        case .understand: return ("ear", "Understand the others", "You hear the other side in your language.")
        case .beUnderstood: return ("waveform", "Be understood", "The other side hears you in their language.")
        case .notes: return ("doc.text", "Notes only", "A transcript of each call, a summary and who promised what.")
        }
    }
    var body: some View {
        let on = chosen == wish
        Button { chosen = wish } label: {
            HStack(spacing: 14) {
                Image(systemName: words.icon).font(.system(size: 18)).foregroundStyle(Look.accent).frame(width: 30)
                VStack(alignment: .leading, spacing: 2) {
                    Text(words.title).font(.headline)
                    Text(words.text).font(.callout).foregroundStyle(.secondary)
                }
                Spacer(minLength: 8)
                Image(systemName: on ? "checkmark.circle.fill" : "circle").font(.system(size: 18)).foregroundStyle(on ? Look.accent : .secondary)
            }.padding(.horizontal, 12).padding(.vertical, 9).contentShape(Rectangle())
        }.buttonStyle(.plain)
            .background(Look.isMimeet ? (on ? Look.tip : Look.card) : on ? Look.accent.opacity(0.08) : .clear, in: RoundedRectangle(cornerRadius: Look.isMimeet ? 16 : 12))
            .overlay { if !Look.isMimeet { RoundedRectangle(cornerRadius: 12).stroke(on ? Look.accent : Color.secondary.opacity(0.25)) } }
            .animation(.look, value: on)
            .accessibilityAddTraits(on ? .isSelected : []).cov("firstrun.wish.\(wish.rawValue)")
    }
}

private struct FeatureRow: View {
    var icon: String, title: String, text: String
    var body: some View {
        HStack(alignment: .top, spacing: 14) {
            Image(systemName: icon).font(.system(size: 20, weight: .regular)).foregroundStyle(Look.accent).frame(width: 30)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.headline)
                Text(text).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }.padding(.horizontal, 12)
    }
}

private struct PermissionRow<Control: View>: View {
    var icon: String, title: String, text: String
    @ViewBuilder var control: () -> Control
    var body: some View {
        HStack(spacing: 14) {
            Image(systemName: icon).font(.system(size: 18)).foregroundStyle(Look.accent).frame(width: 36, height: 36)
                .background(Look.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: 9))
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.headline)
                Text(text).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 12)
            control()
        }
        .padding(14).surface(12)
    }
}

private struct StatusMark: View {
    var text: String
    var body: some View { Label(text, systemImage: "checkmark.circle.fill").foregroundStyle(.green).font(.callout.weight(.semibold)) }
}

@MainActor final class FirstRunWindow: NSObject, NSWindowDelegate {
    static let shared = FirstRunWindow()
    /// The keys page is the tallest: five services, Check Keys and the line under it, with the download line at the foot.
    static let height: CGFloat = 680
    private var window: NSWindow?
    var isOpen: Bool { window?.isVisible ?? false }
    var windowNumber: Int { window?.windowNumber ?? 0 }
    /// For the test seam's clicks (MWTest `click` with which: setup).
    var win: NSWindow? { window }
    func close() { window?.performClose(nil) }
    func show(at step: FirstRunStep = .welcome) {
        if window == nil {
            let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: FirstRunView.width, height: Self.height), styleMask: [.titled, .closable, .fullSizeContentView], backing: .buffered, defer: false)
            w.title = "Set up Mimeet"; w.titleVisibility = .hidden; w.titlebarAppearsTransparent = true; w.isMovableByWindowBackground = true
            w.isReleasedWhenClosed = false; w.delegate = self
            w.contentViewController = NSHostingController(rootView: FirstRunView(close: { [weak self] in self?.window?.performClose(nil) }).looked()); w.center()
            window = w
        }
        FirstRunModel.shared.step = step; FirstRunModel.shared.enter(step)
        Dock.show(); window?.makeKeyAndOrderFront(nil)
        Log.shared.event("setup_open", ["step": step.rawValue])
    }
    /// An open request while setup is not done: setup comes forward on the page it is on (or opens on the first missing one).
    func bringForward() {
        if isOpen { Dock.show(); window?.makeKeyAndOrderFront(nil); Log.shared.event("setup_front", ["step": FirstRunModel.shared.step.rawValue]); return }
        show(at: FirstRunChecks.firstMissing(micOK: true) ?? .welcome)
    }
    func windowWillClose(_ notification: Notification) { DispatchQueue.main.async { Dock.hideIfNoWindows() } }
    /// At the bar agent's start: open only when something a call needs is missing (the mic is asked of capture).
    func openIfNeeded() {
        if MWTest.enabled { return }
        // the models download starts at once in the background, whether or not the window is shown
        if !FirstRunChecks.modelsReady { FirstRunModel.shared.startModels() }
        // the helper may still hold the state it started with (the person changed it in System Settings and reopened Mimeet):
        // a missing microphone is asked again after one restart of the helper, never during a call
        // A recorder that has not answered is still starting, which says nothing about the microphone: it is asked again. Read as
        // "not allowed", it would open setup at every start of Mimeet and restart the recorder during the sound check.
        func ask(retried: Bool, triesLeft: Int = 20) {
            capture.cmd("permissions_status") { ack in
                guard ack?["mic"] is String || triesLeft == 0 else {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1) { ask(retried: retried, triesLeft: triesLeft - 1) }
                    return
                }
                decide(ack?["mic"] as? String, retried: retried)
            }
        }
        // nil: the recorder never answered; the menu bar shows that fault, and setup opens only for what else is missing
        func decide(_ mic: String?, retried: Bool) {
            let micOK = mic == nil || mic == "authorized"
            DispatchQueue.main.async { MainActor.assumeIsolated {
                if !micOK && !retried && AppModel.shared.liveDir == nil {
                    kickstart("capture")
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { ask(retried: true) }
                    return
                }
                if let s = FirstRunChecks.firstMissing(micOK: micOK) { self.show(at: s) }
            } }
        }
        ask(retried: false)
    }
}
