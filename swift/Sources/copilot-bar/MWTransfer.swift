// Settings › Keys › Another Mac: the keys and settings carried to the other
// Mac in one file locked with a passphrase the person chooses. The work is the CLI's (`copilot setup export|import`,
// engine/src/setup/transfer.ts); the passphrase travels on its stdin, never in arguments, logs or files. After an import the
// engine restarts here (the window stand carries the restart out on its own processes) and the keys are checked live.
import AppKit
import CopilotKit
import SwiftUI
import UniformTypeIdentifiers

enum SetupTransfer {
    static let fileType = UTType(filenameExtension: "mcsetup") ?? .data
    static let minPassphrase = 12
    static let keyTitles = ["anthropic": "Anthropic", "elevenlabs": "ElevenLabs", "deepgram": "Deepgram", "soniox": "Soniox", "pokee": "Pokee"]
    static func names(_ v: Any?) -> String { ((v as? [String]) ?? []).map { keyTitles[$0] ?? $0 }.joined(separator: ", ") }
    /// Writes the file; the answer is what the person reads under the buttons.
    static func export(to url: URL, passphrase: String) async -> (ok: Bool, note: String) {
        let r = await CLI.run(["setup", "export", "--out", url.path], stdin: passphrase + "\n")
        Log.shared.event("setup_export", ["code": Int(r.code), "keys": (r.json["keys"] as? [String])?.count ?? 0])
        guard r.code == 0 else { return (false, "Not written: \(r.error ?? "Mimeet could not write the file").") }
        let missing = (r.json["missing_keys"] as? [String]) ?? []
        return (true, "Written: \(url.lastPathComponent) with \(names(r.json["keys"]))\(missing.isEmpty ? "" : " (not stored here: \(names(missing)))") and your settings. Send it with AirDrop; on the other Mac open Settings › Keys › Bring from another Mac and type the same passphrase. Delete the file from both Macs afterwards.")
    }
    static func importFile(_ url: URL, passphrase: String) async -> (ok: Bool, note: String) {
        let r = await CLI.run(["setup", "import", "--in", url.path, "--no-restart"], stdin: passphrase + "\n")
        let keys = (r.json["keys"] as? [String]) ?? []
        Log.shared.event("setup_import", ["code": Int(r.code), "keys": keys.count, "settings": (r.json["settings"] as? [String])?.count ?? 0])
        if !keys.isEmpty || !((r.json["settings"] as? [String]) ?? []).isEmpty { kickstart("engine") }
        if let e = r.error { return (false, "Not brought in: \(e).") }
        let bad = ((r.json["failed_keys"] as? [String]) ?? []) + ((r.json["refused_keys"] as? [String]) ?? [])
        if !bad.isEmpty { return (false, "Brought in \(keys.isEmpty ? "no keys" : names(keys)); could not store \(names(bad)): add \(bad.count == 1 ? "it" : "them") above.") }
        return (true, "Brought in: \(keys.isEmpty ? "no keys" : names(keys)) and your settings (names, meetings folder). Mimeet restarted and uses them now; recording by itself stays as this Mac had it.")
    }
}

struct AnotherMacBox: View {
    /// the window stand opens the passphrase sheet as the Copy button does (MWTest "another_mac_sheet")
    static let openSheet = Notification.Name("io.meetingcopilot.another-mac-sheet")
    var onImported: () -> Void
    /// in a grouped form (Settings › Keys) the form draws the box: no box of its own
    var boxed = true
    enum Step: Identifiable { case export, bring(URL); var id: String { if case .bring(let u) = self { return "bring:" + u.path }; return "export" } }
    @State private var step: Step? = nil
    @State private var note = ""
    @State private var written: URL? = nil
    @State private var brought: URL? = nil
    var body: some View {
        Group { if boxed { GroupBox { content.padding(6) } } else { content } }
        .cov("settings.another_mac")
        .onReceive(NotificationCenter.default.publisher(for: AnotherMacBox.openSheet)) { _ in step = .export }
        .sheet(item: $step) { s in
            PassphraseSheet(step: s) { ok, text, file in
                step = nil; note = text
                if case .export = s { written = ok ? file : nil; brought = nil } else { brought = ok ? file : nil; written = nil; onImported() }
            } cancel: { step = nil }
        }
    }
    var content: some View {
            VStack(alignment: .leading, spacing: 8) {
                if boxed { Text("Another Mac").bold() }
                Text("Move your keys and settings to another Mac without retyping them; meetings stay here. Copy to Another Mac saves one file locked with a passphrase. Send it with AirDrop, then on the other Mac choose Bring from Another Mac and type the same passphrase.")
                    .font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                HStack {
                    if !boxed { Spacer() }
                    Button("Copy to Another Mac…") { step = .export }
                    Button("Bring from Another Mac…", action: pickFile)
                    if boxed { Spacer() }
                }.controlSize(.large)
                if !note.isEmpty { Text(note).font(.callout).fixedSize(horizontal: false, vertical: true) }
                if let w = written {
                    HStack {
                        Button("Send with AirDrop") { NSSharingService(named: .sendViaAirDrop)?.perform(withItems: [w]) }
                        Button("Show in Finder") { NSWorkspace.shared.activateFileViewerSelecting([w]) }
                    }.controlSize(.large)
                }
                if let b = brought {
                    Button("Move the setup file to Trash") {
                        NSWorkspace.shared.recycle([b]) { _, err in DispatchQueue.main.async { if err == nil { brought = nil; note += " The setup file is in the Trash." } } }
                    }.controlSize(.large)
                }
            }.frame(maxWidth: .infinity, alignment: .leading)
    }
    func pickFile() {
        let o = NSOpenPanel(); o.allowedContentTypes = [SetupTransfer.fileType]; o.canChooseDirectories = false; o.prompt = "Bring In"
        WindowCapturePrivacy.configure(o)
        o.directoryURL = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
        o.message = "Choose the setup file you sent from your other Mac (AirDrop puts it in Downloads)."
        guard o.runModal() == .OK, let u = o.url else { return }
        step = .bring(u)
    }
}

/// The passphrase: twice when the file is written (a typo here would lock the file for good), once when it is opened.
struct PassphraseSheet: View {
    let step: AnotherMacBox.Step
    let done: (Bool, String, URL) -> Void
    let cancel: () -> Void
    @State private var pass = ""
    @State private var again = ""
    @State private var busy = false
    @State private var problem = ""
    var exporting: Bool { if case .export = step { return true }; return false }
    var ready: Bool { exporting ? pass.count >= SetupTransfer.minPassphrase && pass == again : !pass.isEmpty }
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(exporting ? "Copy to Another Mac" : "Bring from Another Mac").font(.title3.bold())
            Text(exporting ? "Choose a passphrase of at least \(SetupTransfer.minPassphrase) characters; four words are easy to type and hard to guess. You type it once more on the other Mac. It is not stored anywhere: without it the file cannot be opened."
                           : "Type the passphrase you chose when you made the file.")
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            SecureField("Passphrase", text: $pass, prompt: Text("Passphrase")).labelsHidden().fieldSurface(vertical: 8)
            if exporting {
                SecureField("The same again", text: $again, prompt: Text("The same again")).labelsHidden().fieldSurface(vertical: 8)
                if !again.isEmpty && pass != again { Text("The passphrases do not match.").font(.subheadline).foregroundStyle(.red) }
                else if !pass.isEmpty && pass.count < SetupTransfer.minPassphrase { Text("\(SetupTransfer.minPassphrase - pass.count) more characters.").font(.subheadline).foregroundStyle(.secondary) }
            }
            if !problem.isEmpty { Text(problem).font(.subheadline).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true) }
            HStack {
                if busy { ProgressView().controlSize(.small); Text(exporting ? "Locking…" : "Opening…").foregroundStyle(.secondary) }
                Spacer()
                Button("Cancel", action: cancel).keyboardShortcut(.cancelAction).disabled(busy)
                Button(exporting ? "Save…" : "Bring In", action: go).keyboardShortcut(.defaultAction).buttonStyle(.borderedProminent).disabled(!ready || busy)
            }.controlSize(.large)
        }.padding(22).frame(width: 440)
    }
    func go() {
        switch step {
        case .export:
            let s = NSSavePanel(); s.allowedContentTypes = [SetupTransfer.fileType]; s.nameFieldStringValue = "Mimeet setup.mcsetup"
            WindowCapturePrivacy.configure(s)
            s.directoryURL = FileManager.default.urls(for: .desktopDirectory, in: .userDomainMask).first
            guard s.runModal() == .OK, let u = s.url else { return }
            busy = true
            Task { let r = await SetupTransfer.export(to: u, passphrase: pass); busy = false; if r.ok { done(true, r.note, u) } else { problem = r.note } }
        case .bring(let u):
            busy = true
            Task {
                let r = await SetupTransfer.importFile(u, passphrase: pass); busy = false
                // a wrong passphrase stays in the sheet to try again; anything else closes it with the answer
                if !r.ok && r.note.contains("passphrase") { problem = r.note; pass = "" } else { done(r.ok, r.note, u) }
            }
        }
    }
}
