// Whether a newer Mimeet is out. The person asks with Check for Updates in Settings › General, or lets Mimeet ask once a day (off until
// they turn it on). Only the number of the latest release is read; the page Mimeet opens is its own fixed address, and nothing is
// downloaded or installed. A check that Mimeet makes by itself says nothing when it fails, and no notice shows during a call.
import AppKit
import CopilotKit
import SwiftUI

/// A version as its numbers, so that 0.1.10 is newer than 0.1.9. A pre-release ("0.2.0-beta") is not a version to offer.
struct AppVersion: Comparable, CustomStringConvertible {
    let parts: [Int]
    init?(_ text: String) {
        let numbers = (text.hasPrefix("v") ? text.dropFirst() : Substring(text)).split(separator: ".", omittingEmptySubsequences: false)
        let read = numbers.compactMap { $0.count <= 6 && $0.allSatisfy { $0.isASCII && $0.isNumber } ? Int($0) : nil }
        guard read.count == numbers.count, (2...4).contains(read.count) else { return nil }
        parts = read
    }
    var description: String { parts.map(String.init).joined(separator: ".") }
    private func at(_ i: Int) -> Int { i < parts.count ? parts[i] : 0 }
    static func == (a: AppVersion, b: AppVersion) -> Bool { !(a < b) && !(b < a) }
    static func < (a: AppVersion, b: AppVersion) -> Bool {
        for i in 0..<max(a.parts.count, b.parts.count) where a.at(i) != b.at(i) { return a.at(i) < b.at(i) }
        return false
    }
}

@MainActor final class Updates: ObservableObject {
    static let shared = Updates()
    enum Answer: Equatable { case newest, newer(AppVersion), unreachable, refused }
    nonisolated static let page = URL(string: "https://github.com/mondegreens/mimeet/releases/latest")!
    nonisolated static let latest = URL(string: "https://api.github.com/repos/mondegreens/mimeet/releases/latest")!
    static let day: TimeInterval = 86_400
    /// longer than any answer with one release in it
    nonisolated static let maxBytes = 1_000_000

    @Published private(set) var answer: Answer?
    @Published private(set) var checking = false
    /// The version the Home window tells of; nil once the person answered the notice, and for good for that version.
    @Published private(set) var notice: AppVersion?

    let current: AppVersion
    private let source: URL, store: UserDefaults, timeout: TimeInterval
    init(current: AppVersion? = Updates.installed, source: URL = MWTest.updateSource ?? Updates.latest, store: UserDefaults = .standard, timeout: TimeInterval = 10) {
        self.current = current ?? AppVersion("0.0")!; self.source = source; self.store = store; self.timeout = timeout
    }
    /// per app folder, as the other notices are: a test's folder is its own
    private static let folder = Paths.mc
    private var checkedKey: String { "updates.checked:" + Updates.folder }
    private var toldKey: String { "updates.told:" + Updates.folder }

    static var automatic: Bool { Config.section("updates")["automatic"] as? Bool ?? false }
    /// The number in the app's Info.plist (the bar runs from Mimeet.app/Contents/MacOS).
    nonisolated static var installed: AppVersion? {
        let exe = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath()
        let plist = exe.deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Info.plist").path
        return (NSDictionary(contentsOfFile: plist)?["CFBundleShortVersionString"] as? String).flatMap(AppVersion.init)
    }

    /// The button: always answers.
    func check() async {
        guard !checking else { return }
        checking = true
        answer = await ask()
        checking = false
    }
    /// The daily check: due once a day while the switch is on, never during a call. One that failed is tried again at the next tick.
    func checkIfDue(now: Date = Date(), inCall: Bool) async {
        guard Updates.automatic, !inCall, !checking else { return }
        let last = store.double(forKey: checkedKey), since = now.timeIntervalSince1970 - last
        guard last == 0 || since >= Updates.day || since < 0 else { return }
        checking = true
        let got = await ask()
        checking = false
        guard got != .unreachable, got != .refused else { return }
        store.set(now.timeIntervalSince1970, forKey: checkedKey)
        answer = got
        if case .newer(let v) = got, store.string(forKey: toldKey).flatMap(AppVersion.init).map({ $0 < v }) ?? true { notice = v }
    }
    /// Looks a minute after the start, and then every hour, whether the daily check is due.
    func watch() {
        let look: @Sendable (Timer) -> Void = { _ in Task { @MainActor in await Updates.shared.checkIfDue(inCall: callIsLive()) } }
        Timer.scheduledTimer(withTimeInterval: 60, repeats: false, block: look)
        Timer.scheduledTimer(withTimeInterval: 3600, repeats: true, block: look)
    }
    /// The person read the notice: this version is not told of again.
    func told() {
        if let notice { store.set(notice.description, forKey: toldKey) }
        notice = nil
    }
    func openPage() { told(); if MWTest.enabled { Log.shared.event("updates_page", ["url": Updates.page.absoluteString]) } else { NSWorkspace.shared.open(Updates.page) } }

    private func ask() async -> Answer {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = timeout; config.timeoutIntervalForResource = timeout
        config.httpShouldSetCookies = false
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        var request = URLRequest(url: source)
        request.setValue("Mimeet", forHTTPHeaderField: "User-Agent")
        request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        let got: Answer
        do {
            let (bytes, response) = try await session.bytes(for: request)
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            var data = Data()
            if code == 200 { for try await byte in bytes { data.append(byte); if data.count > Updates.maxBytes { break } } }
            got = code == 200 ? Updates.read(data, current: current) : .refused
        } catch { got = .unreachable }
        Log.shared.event("updates_checked", ["answer": "\(got)"])
        return got
    }
    /// Takes the version's number from the answer and nothing else.
    nonisolated static func read(_ data: Data, current: AppVersion) -> Answer {
        guard data.count <= maxBytes, let release = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              release["draft"] as? Bool != true, release["prerelease"] as? Bool != true,
              let version = (release["tag_name"] as? String).flatMap(AppVersion.init) else { return .refused }
        return current < version ? .newer(version) : .newest
    }
    /// What Settings says of the last check.
    var line: String {
        if checking { return "Checking…" }
        switch answer {
        case nil: return "Mimeet \(current)"
        case .newest: return "Mimeet \(current) is the newest version."
        case .newer(let v): return "Mimeet \(v) is out. You have \(current)."
        case .unreachable: return "GitHub could not be reached. Check your internet connection and try again."
        case .refused: return "GitHub did not say which version is the newest. Try again later."
        }
    }
}

/// Settings › General: the switch, the last answer and the button.
struct UpdateSettings: View {
    @ObservedObject private var updates = Updates.shared
    @State private var automatic = Updates.automatic
    var body: some View {
        SettingsSwitch("Check for updates automatically", "Once a day Mimeet asks GitHub if there is a newer version. Nothing is downloaded.", isOn: Binding(get: { automatic }, set: { on in
            automatic = on
            do { try Config.set("updates", "automatic", on) } catch { Log.shared.event("window_config_failed", ["key": "updates.automatic"]) }
            if on { Task { await updates.checkIfDue(inCall: callIsLive()) } }
        })).cov("settings.updates_automatic")
        HStack {
            Text(updates.line).font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true).cov("settings.updates_line")
            Spacer()
            if case .newer = updates.answer { Button("Open Download Page") { updates.openPage() }.cov("settings.updates_page") }
            Button("Check for Updates") { Task { await updates.check() } }.disabled(updates.checking).cov("settings.updates_check")
        }.controlSize(.large).settingsRow()
    }
}

/// Home: a newer version found by the daily check.
struct UpdateNotice: View {
    @ObservedObject private var updates = Updates.shared
    let inCall: Bool
    var body: some View {
        if let version = updates.notice, !inCall {
            HStack(spacing: 12) {
                Image(systemName: "arrow.down.circle").foregroundStyle(Look.isMimeet ? Look.accent : .blue)
                Text("Mimeet \(version.description) is out.").fontWeight(.medium)
                Spacer(minLength: 8)
                Button("Not Now") { updates.told() }.cov("home.update.not_now")
                Button("Open Download Page") { updates.openPage() }.mainButton().cov("home.update.open")
            }.padding(12).background(Look.tip, in: RoundedRectangle(cornerRadius: 12)).cov("home.update")
        }
    }
}
