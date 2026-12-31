// The pages of Settings (the window: MWSettingsWindow.swift). Keys: checked live, saved to the Keychain, the engine restarted to use
// them; Another Mac carries keys and settings over in one locked file (MWTransfer.swift). The rest is config.json.
import AppKit
import CopilotKit
import SwiftUI

struct KeysTab: View {
    /// In first-run setup (MWSetup.swift): no intro (the page has its own), no Another Mac box (no room; Settings has it), and keys
    /// typed there are saved when the page is left, since Continue is what a newcomer presses (otherwise they are lost).
    var inSetup = false
    /// in setup: the services shown open, in this order
    var first: [String] = []
    /// in setup: told whether there is any key, stored or in a field
    var anyStored: (Bool) -> Void = { _ in }
    @State private var refusals: [String: String] = [:]
    @State private var othersOpen = false
    @State private var values: [String: String] = [:]
    @State private var status: [String: (String, Bool?)] = [:]
    /// what the last check told about a key besides that it works
    @State private var remarks: [String: String] = [:]
    static let intro = "A key connects Mimeet to your account at that service. Paste it and click Save and Use; it stays in your Mac's Keychain."
    @State private var note = KeysTab.intro
    /// the engine's default until the person chooses (engine/src/main.ts DEEPGRAM_KEEP_DEFAULT): keep it equal to that
    @State private var deepgramKeeps = Config.section("privacy")["deepgram_keep_audio"] as? Bool ?? false
    /// Deepgram transcribes only when config.json names it (docs/guide/models.md), so its field and its switch are shown only to those who use it.
    private var usesDeepgram: Bool { Config.section("speech")["mic_primary"] as? String == "deepgram" || (status["deepgram"].map { $0.0 != "Missing" } ?? false) }
    private var shown: [String] { Keys.names.filter { $0 != "deepgram" || usesDeepgram } }
    // Settings: cards like the other pages; setup keeps the plain rows that fit its page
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
        SecureField("\(roleOf(k).name) key", text: Binding(get: { values[k] ?? "" }, set: { values[k] = $0; refusals[k] = nil; if !$0.isEmpty { anyStored(true) } }), prompt: Text(status[k]?.0 == "Stored" ? "stored · paste to replace" : "paste key"))
            .labelsHidden().fieldSurface()
    }
    var settingsBody: some View {
        SettingsPage(title: "Keys") {
            VStack(alignment: .leading, spacing: 12) {
                SettingsCard { ForEach(shown, id: \.self) { k in keyRow(k).settingsRow() } }
                VStack(alignment: .leading, spacing: 10) {
                    remarkLines
                    Text(note).font(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                }.padding(.horizontal, 14)
                HStack { Spacer(); Button("Check Keys") { checkAll() }; Button("Save and Use") { saveAll() }.mainButton().keyboardShortcut(.defaultAction) }.controlSize(.large)
            }
            // Deepgram keeps request audio to improve its models unless the request opts out; the person decides
            if usesDeepgram { SettingsCard(title: "Your audio") {
                SettingsSwitch("Let Deepgram keep my microphone audio to improve its models", "Off: Mimeet asks Deepgram not to keep it.", isOn: Binding(get: { deepgramKeeps }, set: { on in
                    deepgramKeeps = on; try? Config.set("privacy", "deepgram_keep_audio", on)
                    if AppModel.shared.liveDir != nil { AppModel.shared.restartEngineAfterCall = true } else { kickstart("engine") }
                })).cov("settings.deepgram_keep")
            } }
            // the keys and settings carried to the other Mac in one file locked with a passphrase (MWTransfer.swift)
            SettingsCard(title: "Another Mac") { AnotherMacBox(onImported: { AppModel.shared.keysChanged(); loadStatus(); checkAll() }).settingsRow() }
        }
    }
    /// Settings' status: an icon and grey words, as System Settings shows a state (setup keeps the capsule)
    func statusMark(_ s: (String, Bool?)) -> some View {
        let ok = s.1 == true || (s.1 == nil && s.0 == "Stored"), bad = s.1 == false
        return Label { Text(s.0).font(.subheadline).foregroundStyle(.secondary).lineLimit(2) } icon: {
            Image(systemName: ok ? "checkmark.circle.fill" : bad ? "xmark.circle.fill" : "circle.dashed").foregroundStyle(ok ? .green : bad ? .red : .secondary)
        }.help(s.0)
    }
    /// Setup's keys: the services that what the person asked for needs, the others folded under them. A key pasted here is checked and
    /// stored at once; one typed in is stored when the page is left (Continue), so no Save button of its own.
    var setupBody: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(first, id: \.self) { keyCard($0) }
            DisclosureGroup("More speech services (optional)", isExpanded: $othersOpen) {
                VStack(spacing: 10) { ForEach(shown.filter { !first.contains($0) }, id: \.self) { keyCard($0) } }.padding(.top, 8)
            }.cov("keys.optional")
            HStack {
                if note != Self.intro { Text(note).font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
                Spacer()
                Button("Check Keys") { checkAll() }.cov("keys.check")
            }
        }
    }
    /// One service: what it is for, how its key stands, and the two steps to it.
    func keyCard(_ k: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(roleOf(k).name).fontWeight(.medium)
                Text(roleOf(k).role.prefix(1).uppercased() + roleOf(k).role.dropFirst()).font(.subheadline).foregroundStyle(.secondary).cov("keys.role.\(k)")
                Spacer(minLength: 8)
                if let refused = refusals[k] { Text(refused).font(.subheadline).foregroundStyle(.red).multilineTextAlignment(.trailing).fixedSize(horizontal: false, vertical: true).cov("keys.refused.\(k)") }
                else { statusMark(status[k] ?? ("…", nil)) }
            }
            HStack(spacing: 8) {
                if let page = Keys.pages[k], let url = URL(string: page) {
                    SwiftUI.Link(destination: url) { Text("Get Key") }.quietButton()
                        .help("Get a key: opens \(roleOf(k).name)\u{2019}s key page").accessibilityLabel("Get a \(roleOf(k).name) key")
                }
                pasteButton(k)
                field(k)
            }
            if let remark = remarks[k] { Text(remark).font(.subheadline).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true).cov("keys.remark") }
        }.padding(.horizontal, 14).padding(.vertical, 10).surface(12)
    }
    /// The system's own Paste button: the clipboard is read only on the click, and macOS does not ask about it.
    @ViewBuilder func pasteButton(_ k: String) -> some View {
        if MWTest.enabled { Button("Paste") { accept(k, appPasteboard.string(forType: .string) ?? "") }.cov("keys.paste.\(k)") }
        else { PasteButton(payloadType: String.self) { texts in Task { @MainActor in accept(k, texts.first ?? "") } }.labelStyle(.titleOnly).cov("keys.paste.\(k)") }
    }
    func accept(_ k: String, _ pasted: String) {
        remarks[k] = nil; refusals[k] = nil
        let before = status[k]; status[k] = ("Checking…", nil)
        Keys.accept(k, pasted) { result in
            switch result {
            case .refused(let why): refusals[k] = why; status[k] = before
            case .checked(let found, let stored):
                show(k, found)
                guard found.ok != false else { return }
                guard stored else { status[k] = ("Could not store", false); return }
                values[k] = ""
                Log.shared.event("keys_saved", ["saved": 1, "failed": 0, "from": "setup"])
                useKeys(); anyStored(true)
            }
        }
    }
    private func show(_ k: String, _ found: Keys.Checked) { status[k] = (found.text.prefix(1).uppercased() + found.text.dropFirst(), found.ok); remarks[k] = found.note }
    /// The engine reads the keys at its start: restarted now, or after the call when one is on (a restart would break the call).
    private func useKeys() {
        if AppModel.shared.liveDir != nil { AppModel.shared.restartEngineAfterCall = true } else { kickstart("engine") }
        AppModel.shared.keysChanged()
    }
    @ViewBuilder var remarkLines: some View {
        ForEach(Keys.names.compactMap { remarks[$0] }, id: \.self) { Text($0).font(.subheadline).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true).cov("keys.remark") }
    }
    func keyRow(_ k: String) -> some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 1) {
                Text(roleOf(k).name).fontWeight(.medium)
                Text(roleOf(k).role.prefix(1).uppercased() + roleOf(k).role.dropFirst()).font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true).cov("keys.role.\(k)")
            }.frame(width: 176, alignment: .leading)
            field(k)
            statusMark(status[k] ?? ("…", nil)).frame(width: 84, alignment: .leading)
            if let page = Keys.pages[k], let url = URL(string: page) {
                SwiftUI.Link(destination: url) { Text("Get Key") }.quietButton().controlSize(.large)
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
            guard let v = key(k) else { status[k] = ("Missing", nil); remarks[k] = nil; continue }
            status[k] = ("Checking…", nil); remarks[k] = nil
            Keys.check(k, v) { found in show(k, found) }
        }
    }
    func saveAll() {
        var saved: [String] = [], failed: [String] = []
        for k in Keys.names {
            let t = (values[k] ?? "").trimmingCharacters(in: .whitespacesAndNewlines); if t.isEmpty || Keys.refusal(k, t) != nil { continue }
            if Keys.save(k, t) { saved.append(k); values[k] = "" } else { failed.append(k) }
        }
        Log.shared.event("keys_saved", ["saved": saved.count, "failed": failed.count, "from": "settings"])
        let inCall = AppModel.shared.liveDir != nil
        note = failed.isEmpty ? (saved.isEmpty ? "Nothing new to save." : "Saved \(saved.joined(separator: ", ")). " + (inCall ? "Mimeet uses them from the end of this call." : "Mimeet uses them now.")) : "Could not store: \(failed.joined(separator: ", ")). Try again."
        if saved.isEmpty { AppModel.shared.keysChanged() } else { useKeys() }
        checkAll()
    }
}

struct GeneralTab: View {
    @State private var shortcutsOn = Config.globalShortcuts
    @State private var appearance = Appearance.mode
    @ObservedObject private var looks = LookStore.shared
    var body: some View {
        SettingsPage(title: "General") {
            SettingsCard {
                SettingsRow("Look", "Mimeet's own colors, or plain macOS.") {
                    Picker("Look", selection: Binding(get: { looks.look }, set: { looks.choose($0) })) { ForEach(Look.allCases) { Text($0.label).tag($0) } }
                        .labelsHidden().pickerStyle(.segmented).fixedSize()
                }.cov("settings.look")
                SettingsRow("Appearance") {
                    Picker("Appearance", selection: Binding(get: { appearance }, set: { v in appearance = v; Appearance.set(v) })) { ForEach(Appearance.modes, id: \.id) { Text($0.label).tag($0.id) } }
                        .labelsHidden().pickerStyle(.segmented).fixedSize()
                }.cov("settings.appearance")
            }
            SettingsCard {
                SettingsSwitch("Keyboard shortcuts from any app", "For example, hold ⌃⌥⌘Space in a call and ask Mimeet a question aloud. ⌘/ in the main window lists them all.",
                               isOn: Binding(get: { shortcutsOn }, set: { on in shortcutsOn = on; try? Config.set("shortcuts", "global", on); MainActor.assumeIsolated { setGlobalShortcuts(on) } }))
                    .cov("settings.global_shortcuts")
            }
            SettingsCard(title: "Updates") { UpdateSettings() }
        }
    }
}

struct MeetingsTab: View {
    @ObservedObject var m = AppModel.shared
    @State private var names: [String] = Config.names
    @State private var newName = ""
    @State private var folder = Config.meetingsDir
    @State private var note = ""
    var body: some View {
        SettingsPage(title: "Meetings") {
            SettingsCard {
                SettingsSwitch("Record calls automatically", "Off: a small window asks at the start of each call.",
                               isOn: Binding(get: { m.autostart && m.captureState != "off" }, set: { m.setAutostart($0) })).disabled(!m.captureFresh).cov("settings.autostart")
            }
            SettingsCard {
                VStack(alignment: .leading, spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) { Text("Your names"); Text("How others call you, so the notes know what you promised.").font(.subheadline).foregroundStyle(.secondary) }
                    HStack {
                        ForEach(names, id: \.self) { n in
                            HStack(spacing: 4) { Text(n); Button { saveNames(names.filter { $0 != n }) } label: { Image(systemName: "xmark.circle.fill") }.buttonStyle(.borderless).disabled(names.count == 1) }
                                .padding(.horizontal, 8).padding(.vertical, 3).background(.quaternary, in: Capsule())
                        }
                        TextField("Add a name", text: $newName, prompt: Text("Add a name")).labelsHidden().fieldSurface(vertical: 7).frame(width: 150).onSubmit(addName)
                        Button("Add", action: addName).disabled(newName.trimmingCharacters(in: .whitespaces).isEmpty).controlSize(.large)
                    }
                }.settingsRow()
                SettingsRow("Meetings folder", "\(MW.tilde(folder)) · your transcripts and notes.") {
                    Button("Change…", action: changeFolder)
                    Button("Show in Finder") { try? FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true); NSWorkspace.shared.open(URL(fileURLWithPath: folder)) }
                }.controlSize(.large)
            }
            if !note.isEmpty { Text(note).font(.callout).foregroundStyle(.secondary).padding(.horizontal, 14) }
        }.onAppear { folder = Config.meetingsDir; names = Config.names }
    }
    func addName() {
        let n = newName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(); newName = ""
        guard !n.isEmpty, !names.contains(n) else { return }
        saveNames(names + [n])
    }
    /// owner.names: the engine reads them at start, so it restarts (a call in progress continues).
    func saveNames(_ n: [String]) { note = m.saveNames(n); names = Config.names }
    func changeFolder() {
        let o = NSOpenPanel(); o.canChooseFiles = false; o.canChooseDirectories = true; o.canCreateDirectories = true; o.prompt = "Use this folder"
        o.directoryURL = URL(fileURLWithPath: folder)
        guard o.runModal() == .OK, let u = o.url else { return }
        note = m.setMeetingsFolder(u.path); folder = Config.meetingsDir
    }
}

struct AboutTab: View {
    @State private var spend: Double? = nil
    /// What install/build-app.sh writes into the app's Info.plist (the bar runs from Mimeet.app/Contents/MacOS).
    private static let info: NSDictionary? = {
        let exe = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath()
        return NSDictionary(contentsOfFile: exe.deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Info.plist").path) ?? Bundle.main.infoDictionary as NSDictionary?
    }()
    private let version = info?["CFBundleShortVersionString"] as? String ?? "", build = info?["MCBuildSHA"] as? String ?? "dev"
    var body: some View {
        SettingsPage(title: "About") {
            SettingsCard {
                SettingsRow("Mimeet \(version)", "Build \(build)") { EmptyView() }
                SettingsRow("Spent this month", "An estimate of what the services in Keys charge you.") { Text(Fmt.usd(spend)).monospacedDigit().foregroundStyle(.secondary) }
            }
            SettingsCard {
                SettingsRow("Setup", "Go through the first steps once more: permissions, keys, microphone.") { Button("Run Setup Again") { FirstRunWindow.shared.show() }.cov("settings.setup_again") }
                SettingsRow("Logs", "Technical records, for when something did not work.") { Button("Open Logs") { NSWorkspace.shared.open(URL(fileURLWithPath: MW.logsDir)) } }
                SettingsRow("Remove Mimeet", "You choose whether your settings, keys and meetings go too.") { Button("Uninstall Mimeet…") { Uninstall.ask() }.cov("settings.uninstall") }
            }.controlSize(.large)
        }.onAppear { spend = Spend.monthToDate(Config.meetingsDir) }
    }
}




/// Uninstall Mimeet… (Settings › About, the app menu): what the app put on this Mac goes, the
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
