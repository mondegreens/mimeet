// Settings (⌘,): Keys (the four service keys, checked live, saved to the Keychain, the engine restarted to use them; the same
// checks and storage as the bar's Keys; Another Mac: keys and settings carried over in one locked file, MWTransfer.swift) and General (config.json: recording by itself, names, meetings folder;
// shortcuts, version, spend, logs).
import AppKit
import CopilotKit
import SwiftUI

enum SettingsTab: Hashable { case keys, general, voiceOut }

/// The Settings pages as the window's toolbar tabs (macOS's own settings style, each page its own view).
enum SettingsPages {
    static let size = CGSize(width: 640, height: 560)
    @MainActor static var all: [(tab: SettingsTab, title: String, symbol: String, view: AnyView)] {
        var pages: [(tab: SettingsTab, title: String, symbol: String, view: AnyView)] = [
            (.general, "General", "gearshape", AnyView(GeneralTab().cov("settings.general"))),
            (.keys, "Keys", "key", AnyView(KeysTab().cov("settings.keys")))]
        pages.append((.voiceOut, "Translation", "character.bubble", AnyView(VoiceOutSettings().cov("settings.voice_out"))))
        return pages
    }
}
@MainActor final class SettingsNav: ObservableObject { @Published var tab: SettingsTab = .general }

struct KeysTab: View {
    /// In first-run setup (MWSetup.swift): no intro (the page has its own), no Another Mac box (no room; Settings has it), and keys
    /// pasted there are saved when the page is left, since Continue is what a newcomer presses (otherwise they are lost).
    var inSetup = false
    @State private var values: [String: String] = [:]
    @State private var status: [String: (String, Bool?)] = [:]
    static let intro = "Paste a key and press Check Keys to test it. Save and Use stores keys in your Mac's Keychain. Each service handles your data under your account and its terms; Mimeet itself receives nothing."
    @State private var note = KeysTab.intro
    /// the engine's default until the person chooses (engine/src/main.ts DEEPGRAM_KEEP_DEFAULT): keep it equal to that
    @State private var deepgramKeeps = Config.section("privacy")["deepgram_keep_audio"] as? Bool ?? false
    // Settings: a grouped form like the other pages; setup keeps the plain rows that fit its page
    var body: some View {
        Group {
            if inSetup { setupBody } else { settingsBody }
        }.onAppear(perform: loadStatus)
        .onDisappear { if inSetup && values.values.contains(where: { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) { saveAll() } }
    }
    func roleOf(_ k: String) -> (name: String, role: String) {
        let t = Keys.titles[k] ?? k
        return (t.components(separatedBy: " (").first ?? t, String(t.components(separatedBy: " (").dropFirst().first?.dropLast() ?? ""))
    }
    func field(_ k: String) -> some View {
        // the label is for VoiceOver only: a grouped form would print it beside the field
        SecureField("\(roleOf(k).name) key", text: Binding(get: { values[k] ?? "" }, set: { values[k] = $0 }), prompt: Text(status[k]?.0 == "Stored" ? "stored · paste to replace" : "paste key"))
            .labelsHidden().fieldSurface()
    }
    var settingsBody: some View {
        Form {
            Section {
                ForEach(Keys.names, id: \.self) { k in keyRow(k) }
            } footer: {
                VStack(alignment: .leading, spacing: 10) {
                    // Deepgram keeps request audio to improve its models unless the request opts out; the person decides
                    Toggle(isOn: Binding(get: { deepgramKeeps }, set: { on in
                        deepgramKeeps = on; try? Config.set("privacy", "deepgram_keep_audio", on)
                        if AppModel.shared.liveDir != nil { AppModel.shared.restartEngineAfterCall = true } else { kickstart("engine") }
                    })) {
                        Text("Let Deepgram keep my microphone audio to improve its models").font(.subheadline)
                    }.toggleStyle(.checkbox).help("Off (default): Mimeet asks Deepgram not to keep your audio.").cov("settings.deepgram_keep")
                    Text(note).font(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                    HStack { Spacer(); Button("Check Keys") { checkAll() }; Button("Save and Use") { saveAll() }.buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction) }.controlSize(.large)
                }.frame(maxWidth: .infinity, alignment: .leading)
            }
            // the keys and settings carried to the other Mac in one file locked with a passphrase (MWTransfer.swift)
            Section { AnotherMacBox(onImported: { AppModel.shared.keysChanged(); loadStatus(); checkAll() }, boxed: false) } header: { Text("Another Mac") }
        }.formStyle(.grouped)
    }
    /// Settings' status: an icon and grey words, as System Settings shows a state (setup keeps the capsule)
    func statusMark(_ s: (String, Bool?)) -> some View {
        let ok = s.1 == true || (s.1 == nil && s.0 == "Stored"), bad = s.1 == false
        return Label { Text(s.0).font(.subheadline).foregroundStyle(.secondary).lineLimit(2) } icon: {
            Image(systemName: ok ? "checkmark.circle.fill" : bad ? "xmark.circle.fill" : "circle.dashed").foregroundStyle(ok ? .green : bad ? .red : .secondary)
        }.help(s.0)
    }
    /// The same rows as Settings › Keys, in one card that fits the setup page.
    /// Keys typed here are saved when the page is left (Continue or Skip): no Save button of its own.
    var setupBody: some View {
        VStack(alignment: .leading, spacing: 10) {
            VStack(spacing: 0) {
                ForEach(Array(Keys.names.enumerated()), id: \.element) { n, k in
                    if n > 0 { Divider().padding(.leading, 14) }
                    keyRow(k).padding(.horizontal, 14).padding(.vertical, 9)
                }
            }.surface(12)
            HStack {
                if note != Self.intro { Text(note).font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
                Spacer()
                Button("Check Keys") { checkAll() }
            }.controlSize(.large)
        }
    }
    func keyRow(_ k: String) -> some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 1) {
                Text(roleOf(k).name).fontWeight(.medium)
                Text(roleOf(k).role.prefix(1).uppercased() + roleOf(k).role.dropFirst()).font(.subheadline).foregroundStyle(.secondary)
            }.frame(width: 120, alignment: .leading)
            field(k)
            statusMark(status[k] ?? ("…", nil)).frame(width: 84, alignment: .leading)
            if let page = Keys.pages[k], let url = URL(string: page) {
                SwiftUI.Link(destination: url) { Text("Get Key") }.buttonStyle(.bordered).controlSize(.large)
                    .help("Get a key: opens \(roleOf(k).name)'s key page").accessibilityLabel("Get a \(roleOf(k).name) key")
            }
        }
    }
    func loadStatus() {
        for k in Keys.names { status[k] = Keys.stored(k) ? ("Stored", nil) : ("Missing", nil) }
    }
    func key(_ k: String) -> String? { let t = (values[k] ?? "").trimmingCharacters(in: .whitespacesAndNewlines); return t.isEmpty ? Keys.read(k) : t }
    func checkAll() {
        for k in Keys.names {
            guard let v = key(k) else { status[k] = ("Missing", nil); continue }
            status[k] = ("Checking…", nil)
            Keys.check(k, v) { text, ok in status[k] = (text.prefix(1).uppercased() + text.dropFirst(), ok) }
        }
    }
    func saveAll() {
        var saved: [String] = [], failed: [String] = []
        for k in Keys.names {
            let t = (values[k] ?? "").trimmingCharacters(in: .whitespacesAndNewlines); if t.isEmpty { continue }
            if Keys.save(k, t) { saved.append(k); values[k] = "" } else { failed.append(k) }
        }
        Log.shared.event("keys_saved", ["saved": saved.count, "failed": failed.count, "from": "settings"])
        // the engine reads keys at its start: restarted now, or after the call when one is on (a restart mid-call
        // would break the call just to pick up a key)
        let inCall = AppModel.shared.liveDir != nil
        if !saved.isEmpty { if inCall { AppModel.shared.restartEngineAfterCall = true } else { kickstart("engine") } }
        note = failed.isEmpty ? (saved.isEmpty ? "Nothing new to save." : "Saved \(saved.joined(separator: ", ")). " + (inCall ? "Mimeet uses them from the end of this call." : "Mimeet uses them now.")) : "Could not store: \(failed.joined(separator: ", ")). Try again."
        AppModel.shared.keysChanged()
        checkAll()
    }
}

struct GeneralTab: View {
    @ObservedObject var m = AppModel.shared
    @State private var names: [String] = Config.names
    @State private var newName = ""
    @State private var folder = Config.meetingsDir
    @State private var spend: Double? = nil
    @State private var note = ""
    /// The build id install/build-app.sh writes into the app's Info.plist (the bar runs from Mimeet.app/Contents/MacOS).
    let version: String = {
        let exe = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath()
        let plist = exe.deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Info.plist").path
        return (NSDictionary(contentsOfFile: plist)?["MCBuildSHA"] as? String) ?? (Bundle.main.infoDictionary?["MCBuildSHA"] as? String) ?? "dev"
    }()
    @State private var shortcutsOn = Config.globalShortcuts
    @State private var appearance = Appearance.mode
    var body: some View {
        Form {
            // the core is a note taker: it joins any call, writes who said what and the notes after it; the rest is opt-in
            Section("In a call") {
                VStack(alignment: .leading) {
                    Text("Voice translation")
                    Text("Choose Speak as and Listen as in the meeting window: you hear them in your language, they hear you in theirs. Speak as needs a virtual microphone (Translation tab).").font(.subheadline).foregroundStyle(.secondary)
                }
            }
            Section {
                Picker("Appearance", selection: Binding(get: { appearance }, set: { v in appearance = v; Appearance.set(v) })) {
                    ForEach(Appearance.modes, id: \.id) { Text($0.label).tag($0.id) }
                }.pickerStyle(.segmented).cov("settings.appearance")
                Toggle(isOn: Binding(get: { m.autostart && m.captureState != "off" }, set: { m.setAutostart($0) })) {
                    VStack(alignment: .leading) { Text("Record calls automatically"); Text("Starts when an app uses the microphone and speakers for about a second. Off: a small window asks first.").font(.subheadline).foregroundStyle(.secondary) }
                }.toggleStyle(.switch).disabled(!m.captureFresh)
                Toggle(isOn: Binding(get: { shortcutsOn }, set: { on in shortcutsOn = on; try? Config.set("shortcuts", "global", on); MainActor.assumeIsolated { setGlobalShortcuts(on) } })) {
                    VStack(alignment: .leading) { Text("Keyboard shortcuts from any app"); Text("Shortcuts use ⌃⌥⌘ and a letter; hold ⌃⌥⌘Space to ask by voice (mute yourself in the call first). Turn this off to disable them.").font(.subheadline).foregroundStyle(.secondary) }
                }.toggleStyle(.switch).cov("settings.global_shortcuts")
            }
            Section("Screen sharing privacy") {
                Text("Screen sharing can show Mimeet's windows.")
                    .font(.callout).fixedSize(horizontal: false, vertical: true)
                Text("Before you share your screen, check the preview in your call app and close Mimeet's windows if they show.")
                    .font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }.cov("settings.sharing_privacy")
            Section {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Your names"); Text("A question with one of these is a question to you.").font(.subheadline).foregroundStyle(.secondary)
                    HStack {
                        ForEach(names, id: \.self) { n in
                            HStack(spacing: 4) { Text(n); Button { saveNames(names.filter { $0 != n }) } label: { Image(systemName: "xmark.circle.fill") }.buttonStyle(.borderless).disabled(names.count == 1) }
                                .padding(.horizontal, 8).padding(.vertical, 3).background(.quaternary, in: Capsule())
                        }
                        TextField("Add a name", text: $newName, prompt: Text("Add a name")).labelsHidden().fieldSurface(vertical: 7).frame(width: 150).onSubmit(addName)
                        Button("Add", action: addName).disabled(newName.trimmingCharacters(in: .whitespaces).isEmpty).controlSize(.large)
                    }
                }
                HStack {
                    VStack(alignment: .leading) { Text("Meetings folder"); Text("\(MW.tilde(folder)) · notes, transcripts and prepared meetings are stored here.").font(.subheadline).foregroundStyle(.secondary) }
                    Spacer()
                    Button("Change…", action: changeFolder)
                    Button("Show in Finder") { try? FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true); NSWorkspace.shared.open(URL(fileURLWithPath: folder)) }
                }.controlSize(.large)
            }
            Section("Shortcuts (⌘/ in the main window lists them all)") { ShortcutTable(items: Shortcuts.global) }
            Section {
                if !note.isEmpty { Text(note).font(.callout).foregroundStyle(.secondary) }
                HStack {
                    // CostGovernor reduces optional work around this active-call target; it does not enforce a billing cap.
                    Text("Version \(version) · spent this month, estimated: \(Fmt.usd(spend))")
                        .font(.subheadline).foregroundStyle(.secondary)
                        .help("Mimeet cuts optional AI work as a call gets costly. It is not a hard cap. Notes cost extra; each meeting shows its total.")
                    Spacer()
                    Button("Open Logs") { NSWorkspace.shared.open(URL(fileURLWithPath: MW.logsDir)) }.controlSize(.large)
                }
                HStack {
                    Spacer()
                    Button("Uninstall Mimeet…") { Uninstall.ask() }.cov("settings.uninstall").controlSize(.large)
                    Button("Run Setup Again") { FirstRunWindow.shared.show() }.cov("settings.setup_again").controlSize(.large)
                }
            }
        }.formStyle(.grouped).onAppear { spend = Spend.monthToDate(Config.meetingsDir); folder = Config.meetingsDir; names = Config.names }
    }
    func sc(_ t: String, _ k: String) -> some View { HStack { Text(t); Text(k).bold() } }
    func addName() {
        let n = newName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(); newName = ""
        guard !n.isEmpty, !names.contains(n) else { return }
        saveNames(names + [n])
    }
    /// owner.names: the engine reads them at start, so it restarts (a call in progress continues).
    func saveNames(_ n: [String]) { note = m.saveNames(n); names = Config.names }
    func changeFolder() {
        let o = NSOpenPanel(); o.canChooseFiles = false; o.canChooseDirectories = true; o.canCreateDirectories = true; o.prompt = "Use this folder"
        WindowCapturePrivacy.configure(o)
        o.directoryURL = URL(fileURLWithPath: folder)
        guard o.runModal() == .OK, let u = o.url else { return }
        note = m.setMeetingsFolder(u.path); folder = Config.meetingsDir
    }
}



/// Uninstall Mimeet… (Settings › General, the app menu): what the app put on this Mac goes, the
/// person's meetings only when they tick it. The work is SelfInstall.remove; this is the question and the answer.
@MainActor enum Uninstall {
    static func ask() {
        NSApp.activate(ignoringOtherApps: true)
        let a = NSAlert(); a.alertStyle = .warning
        a.messageText = "Uninstall Mimeet?"
        a.informativeText = (callIsLive() ? "The call being recorded now stops. " : "")
            + "Mimeet stops its background helpers, resets its microphone and system audio permissions, and moves the app to the Trash. Keys you choose to delete are deleted, not moved to the Trash. Also delete:"
        let folder = Config.meetingsDir.replacingOccurrences(of: NSHomeDirectory(), with: "~", options: .anchored)
        let data = NSButton(checkboxWithTitle: "Settings, speech models (about 1.5 GB) and logs", target: nil, action: nil); data.state = .on
        let keys = NSButton(checkboxWithTitle: "Keys in your keychain", target: nil, action: nil); keys.state = .on
        let meetings = NSButton(checkboxWithTitle: "Meetings and notes (\(folder))", target: nil, action: nil); meetings.state = .off
        let stack = NSStackView(views: [data, keys, meetings]); stack.orientation = .vertical; stack.alignment = .leading; stack.spacing = 6
        stack.setFrameSize(stack.fittingSize); a.accessoryView = stack
        a.addButton(withTitle: "Uninstall").hasDestructiveAction = true; a.addButton(withTitle: "Cancel")
        guard a.runModal() == .alertFirstButtonReturn else { Log.shared.event("uninstall_cancelled", [:]); return }
        let w = SelfInstall.Removal(app: true, permissions: true, data: data.state == .on, keys: keys.state == .on, meetings: meetings.state == .on)
        Log.shared.event("uninstall", ["data": w.data, "keys": w.keys, "meetings": w.meetings])
        let r = SelfInstall.remove(w, keepSelf: true, log: { Log.shared.event("uninstall_step", ["step": $0]) })
        let done = NSAlert(); done.alertStyle = r.ok ? .informational : .warning
        done.messageText = r.ok ? "Mimeet is uninstalled" : "Mimeet is uninstalled, but some items are left"
        done.informativeText = (r.ok ? "" : r.failed.joined(separator: "\n") + "\n\n")
            + (w.meetings ? "" : "Your meetings stay in \(folder). ") + "Deleted items are in the Trash until you empty it."
        done.addButton(withTitle: "OK"); done.runModal()
        SelfInstall.stopSelf(); exit(0)
    }
}
