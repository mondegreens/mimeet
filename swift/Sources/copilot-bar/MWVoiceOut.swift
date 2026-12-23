// Settings › Translation: voice translation both ways. Listen as needs no setup; Speak as needs a virtual microphone,
// which this page installs (the official BlackHole 2ch installer). Writes config.json `voice_out`: capture reads the devices and the
// call app at each call start, the voice worker the voice and the translation settings.
import AppKit
import CopilotKit
import CoreAudio
import CryptoKit
import SwiftUI

enum VirtualMic {
    struct Device: Identifiable, Hashable { let uid: String; let name: String; let virtual: Bool; var id: String { uid } }
    private struct Found { let uid: String; let name: String; let virtual: Bool; let input: Bool; let output: Bool }
    private static func found() -> [Found] {
        var a = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &size) == noErr, size > 0 else { return [] }
        var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &size, &ids) == noErr else { return [] }
        func str(_ d: AudioObjectID, _ sel: AudioObjectPropertySelector) -> String {
            var pa = AudioObjectPropertyAddress(mSelector: sel, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
            var v: Unmanaged<CFString>?; var s = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
            guard AudioObjectGetPropertyData(d, &pa, 0, nil, &s, &v) == noErr, let r = v?.takeRetainedValue() else { return "" }
            return r as String
        }
        func has(_ d: AudioObjectID, _ scope: AudioObjectPropertyScope) -> Bool {
            var pa = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreams, mScope: scope, mElement: kAudioObjectPropertyElementMain); var s: UInt32 = 0
            return AudioObjectGetPropertyDataSize(d, &pa, 0, nil, &s) == noErr && s > 0
        }
        func transport(_ d: AudioObjectID) -> UInt32 {
            var pa = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyTransportType, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
            var v: UInt32 = 0; var s = UInt32(MemoryLayout<UInt32>.size); _ = AudioObjectGetPropertyData(d, &pa, 0, nil, &s, &v); return v
        }
        return ids.map { Found(uid: str($0, kAudioDevicePropertyDeviceUID), name: str($0, kAudioObjectPropertyName),
                               virtual: transport($0) == kAudioDeviceTransportTypeVirtual,
                               input: has($0, kAudioObjectPropertyScopeInput), output: has($0, kAudioObjectPropertyScopeOutput)) }
            .filter { !$0.uid.isEmpty && !$0.uid.hasPrefix("io.meetingcopilot.") }
    }
    /// Output devices that a call app could hear as a microphone: virtual loopback devices (BlackHole and the like) come first.
    static func outputs() -> [Device] {
        found().filter { $0.input && $0.output }.map { Device(uid: $0.uid, name: $0.name, virtual: $0.virtual) }
            .sorted { ($0.virtual ? 0 : 1, $0.name) < ($1.virtual ? 0 : 1, $1.name) }
    }
    /// Real devices for one direction: where Listen as plays (`output`) or the microphone Speak as hears (`input`).
    static func physical(input: Bool) -> [Device] {
        found().filter { !$0.virtual && (input ? $0.input : $0.output) }.map { Device(uid: $0.uid, name: $0.name, virtual: false) }
            .sorted { $0.name < $1.name }
    }
    static let defaultUID = "BlackHole2ch_UID"
    static let installCommand = "brew install --cask blackhole-2ch"
    static let homepage = URL(string: "https://existential.audio/blackhole/")!
}

/// Installs the virtual microphone Speak as needs: the official BlackHole 2ch package from its maker, checked against the SHA-256
/// pinned here and macOS's signature check, then installed by Mimeet in one admin step (Apple's `installer`, then a Core Audio
/// restart): one Mac password prompt, no Installer window and no Mac restart (the Installer app ends with
/// Restart, which is easy to press during a call). BlackHole's binaries are its maker's ("all rights reserved"), so Mimeet never
/// ships them: the person's Mac downloads them from the maker. The pin is the one Homebrew's cask records for 0.7.1.
@MainActor final class VirtualMicInstaller: ObservableObject {
    nonisolated static let version = "0.7.1"
    nonisolated static let url = URL(string: "https://existential.audio/downloads/BlackHole2ch-0.7.1.pkg")!
    nonisolated static let sha256 = "57b540f27a3e29c37e310e01bee0fdfab76733087e47f997ef9dccf851400dcf"
    enum Step: Equatable { case idle, downloading, installing, failed(String) }
    @Published var step: Step = .idle
    /// One installer for the page, the call's end and the window test seam, so the page shows an install started elsewhere.
    static let shared = VirtualMicInstaller()
    /// Asked during a call (refused then): offered again once when the call ends.
    private var offerAfterCall = false
    private var watch: Timer?
    private var folder: URL?
    struct Failure: Error { let why: String }

    /// The Install button: never while a call is detected or recorded (a Core Audio restart cuts every app's sound for about a
    /// second), and only after the person says yes. `answer` stands in for the alerts under the window test seam.
    func request(uid: String, answer: Bool? = nil, onFound: @escaping @MainActor () -> Void) {
        guard step != .downloading, step != .installing else { return }
        capture.cmd("status") { r in
            let inCall = (r?["call_detected"] as? Bool ?? false) || r?["call"] is [String: Any]
            DispatchQueue.main.async { MainActor.assumeIsolated {
                if inCall || callIsLive() {
                    self.offerAfterCall = true
                    Log.shared.event("virtual_mic_install", ["step": "refused_in_call"])
                    if answer == nil { Self.alert("Install it after the call", "Installing restarts the Mac's sound for a second, which would cut the call. Mimeet offers it again when the call ends.", buttons: ["OK"]) }
                    return
                }
                let yes = answer ?? (Self.alert("Install BlackHole 2ch?", "Speak as needs it: your call app hears the translation through it. Mimeet downloads it from its maker, checks it, and installs it. macOS asks for your Mac password once. The Mac's sound stops for a second; no restart is needed.", buttons: ["Install", "Cancel"]) == .alertFirstButtonReturn)
                guard yes else { Log.shared.event("virtual_mic_install", ["step": "cancelled"]); return }
                self.install(uid: uid, onFound: onFound)
            } }
        }
    }
    /// A call ended: the install asked for during it is offered now, once, unless the microphone appeared meanwhile.
    func callEnded(uid named: String? = nil, answer: Bool? = nil) {
        guard offerAfterCall else { return }
        offerAfterCall = false
        let uid = named ?? Config.section("voice_out")["device"] as? String ?? VirtualMic.defaultUID
        guard !VirtualMic.outputs().contains(where: { $0.uid == uid }) else { return }
        Log.shared.event("virtual_mic_install", ["step": "offered_after_call"])
        if answer == nil { SettingsWindow.shared.show(.voiceOut) }
        request(uid: uid, answer: answer) {}
    }
    @discardableResult private static func alert(_ title: String, _ text: String, buttons: [String]) -> NSApplication.ModalResponse {
        NSApp.activate(ignoringOtherApps: true)
        let a = NSAlert(); a.messageText = title; a.informativeText = text
        for b in buttons { a.addButton(withTitle: b) }
        return a.runModal()
    }
    private func install(uid: String, onFound: @escaping @MainActor () -> Void) {
        step = .downloading; Log.shared.event("virtual_mic_install", ["step": "download", "version": Self.version])
        Task {
            do {
                let pkg = try await (MWTest.enabled ? Self.testPackage() : Self.fetch())
                folder = pkg.deletingLastPathComponent()
                step = .installing; Log.shared.event("virtual_mic_install", ["step": "admin"])
                try await Self.runAsAdmin(Self.adminScript(pkg: pkg.path))
                Log.shared.event("virtual_mic_install", ["step": "installed"])
                if MWTest.enabled { step = .idle; cleanUp(); return }   // the stand installs nothing: no device to wait for
                startWatching(uid: uid, onFound: onFound)
            } catch {
                let why = (error as? Failure)?.why ?? error.localizedDescription
                if why == Self.cancelled { step = .idle; Log.shared.event("virtual_mic_install", ["step": "password_cancelled"]) }
                else { step = .failed(why); Log.shared.event("virtual_mic_install", ["step": "failed", "why": why]) }
                cleanUp()
            }
        }
    }
    /// The one admin step. The package is copied into a folder only root can write, checked there again (the published checksum and
    /// Apple's signature check), and that copy is installed: the download folder is the person's own, so a program running as them
    /// could swap the file between the first check and the password prompt. Then Core Audio restarts so the device appears now
    /// (launchd starts it again at once).
    nonisolated static func adminScript(pkg: String) -> String {
        let q = { (t: String) in "'" + t.replacingOccurrences(of: "'", with: "'\\''") + "'" }
        return ["D=$(/usr/bin/mktemp -d /private/tmp/mimeet-blackhole.XXXXXX)", "/bin/chmod 700 \"$D\"",
                "/bin/cp \(q(pkg)) \"$D/BlackHole2ch.pkg\"",
                "[ \"$(/usr/bin/shasum -a 256 \"$D/BlackHole2ch.pkg\" | /usr/bin/cut -d' ' -f1)\" = \(q(sha256)) ]",
                "/usr/sbin/pkgutil --check-signature \"$D/BlackHole2ch.pkg\" >/dev/null",
                "/usr/sbin/installer -pkg \"$D/BlackHole2ch.pkg\" -target /",
                "/bin/rm -rf \"$D\"", "/usr/bin/killall coreaudiod"].joined(separator: " && ")
    }
    nonisolated static let cancelled = "cancelled"
    /// macOS's own password prompt (`do shell script … with administrator privileges`); the window test seam only logs the script.
    nonisolated static func runAsAdmin(_ script: String) async throws {
        if MWTest.enabled { Log.shared.event("virtual_mic_install", ["step": "admin_script", "script": script]); return }
        let esc = { (t: String) in t.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"") }
        let source = "do shell script \"\(esc(script))\" with prompt \"Mimeet installs BlackHole 2ch, the virtual microphone Speak as uses.\" with administrator privileges"
        try await Task.detached {
            let p = Process(); p.executableURL = URL(fileURLWithPath: "/usr/bin/osascript"); p.arguments = ["-e", source]
            let err = Pipe(); p.standardError = err; p.standardOutput = Pipe()
            do { try p.run() } catch { throw Failure(why: "macOS did not ask for the password") }
            let text = String(decoding: err.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self); p.waitUntilExit()
            guard p.terminationStatus != 0 else { return }
            if text.contains("-128") { throw Failure(why: cancelled) }
            throw Failure(why: "the install did not finish (\(text.trimmingCharacters(in: .whitespacesAndNewlines).suffix(120)))")
        }.value
    }
    /// The window test seam never downloads: an empty stand-in package in its own temporary folder.
    nonisolated static func testPackage() throws -> URL {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("mimeet-blackhole-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let pkg = dir.appendingPathComponent("BlackHole2ch-\(version).pkg"); FileManager.default.createFile(atPath: pkg.path, contents: Data())
        return pkg
    }
    /// The installer, downloaded into its own temporary folder and checked; throws with a reason a person can read.
    nonisolated static func fetch() async throws -> URL {
        let (tmp, resp) = try await URLSession.shared.download(from: url)
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard code == 200 else { throw Failure(why: "the download did not complete: try again, or install it from its maker's site") }
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("mimeet-blackhole-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let pkg = dir.appendingPathComponent("BlackHole2ch-\(version).pkg")
        try FileManager.default.moveItem(at: tmp, to: pkg)
        let digest = SHA256.hash(data: try Data(contentsOf: pkg)).map { String(format: "%02x", $0) }.joined()
        guard digest == sha256 else { try? FileManager.default.removeItem(at: dir); throw Failure(why: "the file does not match the published checksum") }
        guard signedForDistribution(pkg) else { try? FileManager.default.removeItem(at: dir); throw Failure(why: "macOS does not trust the installer's signature") }
        return pkg
    }
    /// `pkgutil --check-signature`: a package signed with an Apple-issued Developer ID certificate exits 0 and says so.
    nonisolated static func signedForDistribution(_ pkg: URL) -> Bool {
        let p = Process(); p.executableURL = URL(fileURLWithPath: "/usr/sbin/pkgutil"); p.arguments = ["--check-signature", pkg.path]
        let out = Pipe(); p.standardOutput = out; p.standardError = Pipe()
        do { try p.run() } catch { return false }
        let text = String(decoding: out.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self); p.waitUntilExit()
        return p.terminationStatus == 0 && text.contains("signed by a developer certificate issued by Apple")
    }
    /// The device appears once the installer finishes: checked every 2 s for 20 min, then the page offers "Check again".
    private func startWatching(uid: String, onFound: @escaping @MainActor () -> Void) {
        watch?.invalidate(); let until = Date().addingTimeInterval(1200)
        watch = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] t in
            MainActor.assumeIsolated {
                guard let self else { t.invalidate(); return }
                if VirtualMic.outputs().contains(where: { $0.uid == uid }) {
                    t.invalidate(); self.step = .idle; self.cleanUp(); Log.shared.event("virtual_mic_install", ["step": "found"]); onFound()
                } else if Date() > until { t.invalidate(); self.step = .idle; self.cleanUp() }
            }
        }
    }
    private func cleanUp() { if let f = folder { try? FileManager.default.removeItem(at: f) }; folder = nil }
}

struct VoiceOutSettings: View {
    @State private var cfg = Config.section("voice_out")
    @State private var devices = VirtualMic.outputs()
    @State private var outputs = VirtualMic.physical(input: false)
    @State private var inputs = VirtualMic.physical(input: true)
    @State private var apps: [(id: String, name: String)] = []
    @State private var note = ""
    @ObservedObject private var voiceSheet = VoiceSheet.shared
    @ObservedObject private var installer = VirtualMicInstaller.shared
    private func val<T>(_ k: String, _ d: T) -> T { cfg[k] as? T ?? d }
    private func set(_ k: String, _ v: Any) {
        do { try Config.set("voice_out", k, v); cfg[k] = v; note = "Saved. It applies from the next call." }
        catch { note = "Could not save: \(error.localizedDescription)"; Log.shared.event("window_config_failed", ["key": "voice_out.\(k)"]) }
    }
    /// A device picker's choice: a device UID, or none for the system default (pinned by capture when the call starts).
    private func deviceBinding(_ key: String) -> Binding<String> {
        Binding(get: { val(key, "") }, set: { set(key, $0.isEmpty ? NSNull() as Any : $0 as Any) })
    }
    private func refresh() {
        devices = VirtualMic.outputs(); outputs = VirtualMic.physical(input: false); inputs = VirtualMic.physical(input: true)
        apps = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular && $0.bundleIdentifier != nil }
            .map { (id: $0.bundleIdentifier ?? "", name: $0.localizedName ?? $0.bundleIdentifier ?? "") }
            .sorted { $0.name < $1.name }
    }
    /// A device picker's rows: the system default, a saved device that is not connected (kept by its UID), then the connected ones.
    @ViewBuilder private func deviceRows(_ key: String, _ list: [VirtualMic.Device]) -> some View {
        let chosen = val(key, "")
        Text("System Default").tag("")
        if !chosen.isEmpty && !list.contains(where: { $0.uid == chosen }) { Text("\(chosen) (not connected)").tag(chosen) }
        ForEach(list) { Text($0.name).tag($0.uid) }
    }
    var body: some View {
        let device = val("device", VirtualMic.defaultUID)
        let found = devices.first { $0.uid == device }
        Form {
            Section {
                Text("Translate calls both ways. **Listen as**: you hear the other side in your language. **Speak as**: they hear you in theirs, a second or two after you speak. Every call starts untranslated; switch in the meeting window.")
                    .font(.callout).fixedSize(horizontal: false, vertical: true)
                Text("Headphones work best. On speakers, Mimeet cancels the echo. The voice uses your ElevenLabs key, the translation your Anthropic key.")
                    .font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            Section("Speak as needs a virtual microphone") {
                Text("For the other side to hear the translation, your call app takes its sound from a virtual microphone instead of your real one. Mimeet uses BlackHole 2ch, a free virtual audio device made by Existential Audio. Mimeet itself still hears your real microphone. Listen as works without it.")
                    .font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                if let found {
                    VStack(alignment: .leading, spacing: 2) {
                        Label { Text("Installed: \(found.name)") } icon: { Image(systemName: "checkmark.circle.fill").foregroundStyle(.green) }
                        Text("In Zoom, Meet or Teams, choose it as the microphone when you use Speak as. Changing the microphone there changes nothing for other apps.").font(.subheadline).foregroundStyle(.secondary)
                    }
                } else {
                    Label { Text("Not installed on this Mac") } icon: { Image(systemName: "xmark.circle.fill").foregroundStyle(.red) }
                    HStack {
                        Button(installer.step == .downloading ? "Downloading…" : "Install BlackHole 2ch…") {
                            installer.request(uid: device) { refresh(); note = "The virtual microphone is installed." }
                        }.disabled(installer.step == .downloading || installer.step == .installing).cov("settings.voice_out.install")
                        Button("Check Again") { refresh() }
                    }.controlSize(.large)
                    switch installer.step {
                    case .idle: Text("Downloads it from its maker (existential.audio), checks it, and installs it. You type your Mac password once; no restart. Not during a call: the Mac's sound stops for a second.").font(.subheadline).foregroundStyle(.secondary)
                    case .downloading: Text("Downloading and checking the installer…").font(.subheadline).foregroundStyle(.secondary)
                    case .installing: Text("Installing: type your Mac password when macOS asks. This page turns green when the microphone appears.").font(.subheadline).foregroundStyle(.secondary)
                    case .failed(let why):
                        Text("Could not install it: \(why). You can install it from its own site, or in Terminal: \(VirtualMic.installCommand)").font(.subheadline).foregroundStyle(.red).textSelection(.enabled)
                        SwiftUI.Link("Open the BlackHole site", destination: VirtualMic.homepage).font(.subheadline)
                    }
                }
                Picker("Virtual microphone", selection: Binding(get: { device }, set: { set("device", $0) })) {
                    if found == nil { Text(device).tag(device) }
                    ForEach(devices) { d in Text(d.name + (d.virtual ? "" : " (not virtual)")).tag(d.uid) }
                }
            }
            Section("Devices") {
                Picker("Headphones", selection: deviceBinding("headphones_uid")) { deviceRows("headphones_uid", outputs) }.cov("settings.voice_out.headphones")
                Picker("Microphone", selection: deviceBinding("mic_uid")) { deviceRows("mic_uid", inputs) }.cov("settings.voice_out.mic")
                let source = val("call_source", "auto")
                Picker("Call app", selection: Binding(get: { source }, set: { set("call_source", $0) })) {
                    Text("Automatic").tag("auto")
                    if source != "auto" && !apps.contains(where: { $0.id == source }) { Text("\(source) (not running)").tag(source) }
                    ForEach(apps, id: \.id) { Text($0.name).tag($0.id) }
                }.cov("settings.voice_out.call_source")
                Text("System Default uses the device selected when the call starts, and keeps it for the whole call. Automatic finds the call app that holds the microphone and speakers; choose the app when more than one does.")
                    .font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            Section("Voices") {
                let mine = !val("voice_id", "").isEmpty
                HStack(alignment: .firstTextBaseline) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(mine ? "Speak as: your own voice" : "Speak as: a stock voice")
                        Text(mine ? "Translation speaks in your voice, in every language."
                                  : "Record your voice once to be heard as yourself.")
                            .font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer()
                    Button(mine ? "Record Again…" : "Record Your Voice…") { voiceSheet.open = true }.controlSize(.large).cov("settings.voice_out.record_open")
                }
                if mine { Button("Use a Stock Voice Instead") { set("voice_id", "") }.buttonStyle(.link).font(.subheadline) }
                // no gender is assumed: the person picks a lower or a higher voice, or lets the pitch of the voice it replaces decide
                Picker("Stock voice", selection: Binding(get: { val("stock_voice", "auto") }, set: { set("stock_voice", $0) })) {
                    Text("Automatic: matches the pitch of the voice it replaces").tag("auto")
                    Text("Lower voice").tag("lower")
                    Text("Higher voice").tag("higher")
                }.cov("settings.voice_out.stock_voice")
                Text(mine ? "Listen as always speaks in this stock voice." : "Listen as, and Speak as until you record your voice, speak in this stock voice.")
                    .font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                // no prices or plan names here: they change at the services, not with Mimeet; the guide carries dated figures
                Text("Your own voice needs an ElevenLabs plan that includes voice cloning; ElevenLabs keeps the voice in your account. The voice is billed by ElevenLabs, the translation by Anthropic.")
                    .font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 14) {
                    SwiftUI.Link("ElevenLabs Prices", destination: URL(string: "https://elevenlabs.io/pricing")!)
                    SwiftUI.Link("Anthropic Prices", destination: URL(string: "https://www.anthropic.com/pricing")!)
                }.font(.subheadline)
            }
            .sheet(isPresented: $voiceSheet.open) {
                RecordVoiceSheet { id in set("voice_id", id) }
            }
            if !note.isEmpty { Section { Label(note, systemImage: "checkmark.circle").font(.subheadline).foregroundStyle(.secondary) } }
        }.formStyle(.grouped).onAppear { refresh(); cfg = Config.section("voice_out") }
            .onChange(of: installer.step) { refresh() }   // an install started after a call shows here too
    }
}
