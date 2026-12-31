// The Speak as and Listen as menus of a call's window.
import CopilotKit
import SwiftUI

/// What one language menu lists.
struct LanguageMenuList: Equatable {
    struct Language: Equatable { let tag: String, flag: String, title: String }
    enum Choices: Equatable {
        /// the side cannot be switched now: what is wrong and what to do, a line each; `settings`: the way there is in Settings › Translation
        case blocked([String], settings: Bool)
        case waiting
        case languages(common: [Language], more: [Language])
    }
    var choices: Choices
    /// a chosen language the voice no longer speaks, in the person's words
    var unsupported: String?

    private static let selectable: Set<RouteStatus> = [.documented, .metadataEligible, .accessConfirmed, .qualityObserved, .priceUnknown]
    /// The languages most calls are in, at the first level of both menus. The list stays shorter than a small laptop's screen, so "More
    /// Languages" under it is always in reach; the other languages are there, where none is picked by a slip.
    static let common: Set<String> = Set("ar bg cs da de el en es fi fr he hi hu id it ja ko nl no pl pt ro ru sv tr uk vi zh"
        .split(separator: " ").map(String.init))

    private static func available(_ targets: [TargetOption], lane: VoiceLane) -> [TargetOption] {
        targets.filter { $0.lanes.contains(lane) && selectable.contains($0.status) }
    }
    static func tags(_ targets: [TargetOption], lane: VoiceLane) -> [String] { available(targets, lane: lane).map(\.bcp47) }
    @MainActor static func choices(_ targets: [TargetOption], lane: VoiceLane) -> Choices {
        let all = available(targets, lane: lane)
        let languages = { (list: [TargetOption]) in list.map { option in
            Language(tag: option.bcp47, flag: LanguageFlag.of(option.bcp47), title: "\(lane == .speak ? "Speak as" : "Listen as") \(option.label)") } }
        return .languages(common: languages(all.filter { common.contains($0.bcp47) }), more: languages(all.filter { !common.contains($0.bcp47) }))
    }
    /// The call app hears another microphone, so the other side hears the person's own voice: the one step that changes it.
    static func otherMicrophone(callApp: String) -> [String] {
        ["\(callApp.isEmpty ? "Your call app" : callApp) uses another microphone, so they hear your own voice.",
         "To use Speak as, choose BlackHole 2ch as the microphone in the call\u{2019}s audio settings."]
    }
}

/// One language menu. The window around it follows the whole call and is drawn again with every word; a menu drawn again while it is
/// open rewrites each item, which makes the list flicker and shuts its submenu. So it is drawn only when what it shows changes.
struct LanguageMenu: View, Equatable {
    let lane: VoiceLane
    let icon: String
    let label: String
    let list: LanguageMenuList
    /// stands for a moment where the menu's name is
    var note: String?
    /// a language, or nil for Off
    let choose: (String?) -> Void

    nonisolated static func == (a: LanguageMenu, b: LanguageMenu) -> Bool {
        a.lane == b.lane && a.icon == b.icon && a.label == b.label && a.list == b.list && a.note == b.note
    }
    var body: some View {
        if Look.isMimeet {
            // the Mac's own menu lies under the pill, which lets the clicks through: a menu with a drawn button is SwiftUI's, and nothing
            // outside can tell whether its open list is left alone
            pill.accessibilityHidden(true).allowsHitTesting(false).background { menu.menuIndicator(.hidden).clipShape(Capsule()) }
        } else { menu }
    }
    private var menu: some View {
        Menu {
            switch lane {
            case .speak: Button("Off (Your Voice)") { choose(nil) }
            case .listen: Button("Off (Original Audio)") { choose(nil) }
            }
            Divider()
            switch list.choices {
            case .blocked(let lines, let settings):
                ForEach(lines, id: \.self) { Text($0) }
                if settings { Button("Open Translation Settings…") { SettingsWindow.shared.show(.voiceOut) } }
            case .waiting:
                Text("Languages appear when translation is ready.")
            case .languages(let common, let more):
                buttons(common)
                if !more.isEmpty { Menu("More Languages") { buttons(more) } }
            }
            if let unsupported = list.unsupported {
                Divider()
                Text(unsupported)
            }
        } label: {
            HStack(spacing: 2) {
                if !Look.isMimeet { Image(systemName: icon) }
                // as tall as the pill that covers it: the menu's button takes its height from its words
                Text(label).font(Look.isMimeet ? .system(size: Self.pillHeight * 0.8) : .callout)
            }.frame(maxWidth: Look.isMimeet ? .infinity : nil)
        }.menuStyle(.borderlessButton)
    }
    private static let pillHeight: CGFloat = 32
    /// The site's menu: a pill in the colour of the one who hears the language, its name above what is chosen.
    private var pill: some View {
        HStack(spacing: 6) {
            Image(systemName: icon).font(.system(size: 13, weight: .semibold))
            VStack(alignment: .leading, spacing: -1) {
                Text(note ?? name).font(.system(size: 9.5, weight: .semibold))
                Text(chosen).font(.system(size: 12.5, weight: .bold))
            }.lineLimit(1)
            Image(systemName: "chevron.down").font(.system(size: 8, weight: .bold))
        }.foregroundStyle(Look.onPerson).padding(.horizontal, 13).frame(height: Self.pillHeight)
            .background(lane == .speak ? Look.them : Look.you, in: Capsule())
    }
    private var name: String { lane == .speak ? "Speak as" : "Listen as" }
    private var chosen: String { label.hasPrefix(name + ": ") ? String(label.dropFirst(name.count + 2)) : label }
    private func buttons(_ languages: [LanguageMenuList.Language]) -> some View {
        ForEach(languages, id: \.tag) { language in Button("\(language.flag) \(language.title)") { choose(language.tag) } }
    }
}

/// The live voice under a translation: how loud it is, or off. It stands beside Speak as and Listen as while they are on. Under Speak as
/// the others hear it, so the person sets it by what they say. In a narrow window a click on the speaker shows the slider.
struct LiveVoiceVolume: View, Equatable {
    let lane: VoiceLane
    let compact: Bool
    let send: (Double) -> Void
    @State private var volume = CaptureVoiceTunables.liveVolume
    /// What the speaker button brings back.
    @State private var audible = CaptureVoiceTunables.liveVolume
    @State private var open = false
    private static let step = 0.05

    private var key: String { lane == .speak ? "own_volume" : "original_volume" }
    private var name: String { lane == .speak ? "Your own voice" : "Their own voice" }
    private var action: String {
        lane == .speak ? (volume > 0 ? "Send only the translation" : "Send your own voice too") : (volume > 0 ? "Turn their own voice off" : "Turn their own voice on")
    }

    /// The window is drawn again with every word; the slider keeps its own value and must not be redrawn under the pointer.
    nonisolated static func == (a: LiveVoiceVolume, b: LiveVoiceVolume) -> Bool { a.lane == b.lane && a.compact == b.compact }
    var body: some View {
        Group {
            if compact {
                Button { open = true } label: { icon }.buttonStyle(.plain).accessibilityLabel(name).cov("live.live_voice_open")
                    .popover(isPresented: $open) { controls.padding(12) }
            } else { controls }
        }.help(lane == .speak ? "How loud the others hear your own voice under the translation. You do not hear it yourself: ask them."
                              : "How loud you hear the other side\u{2019}s own voice under the translation")
            .onAppear(perform: read)
    }
    private var icon: some View { Image(systemName: volume > 0 ? "speaker.wave.1.fill" : "speaker.slash.fill").frame(width: 16) }
    private var controls: some View {
        HStack(spacing: 5) {
            Button { set(volume > 0 ? 0 : audible); save() } label: { icon }.buttonStyle(.plain).help(action).accessibilityLabel(action).cov("live.live_voice")
            VStack(alignment: .leading, spacing: 0) {
                Text(name).font(.system(size: 9.5, weight: .semibold)).lineLimit(1).fixedSize().accessibilityHidden(true)
                Slider(value: Binding(get: { volume }, set: { set(($0 / Self.step).rounded() * Self.step) }), in: 0...1) { editing in if !editing { save() } }
                    .controlSize(.mini).frame(width: 84).accessibilityLabel(name).cov("live.live_volume")
            }
        }
    }
    /// The volume capture has: read once, not with every word the window is drawn for.
    private func read() {
        let tunables = CaptureVoiceTunables(config: ["voice_out": Config.section("voice_out")])
        volume = lane == .speak ? tunables.ownVolume : tunables.originalVolume
        if volume > 0 { audible = volume }
    }
    private func set(_ next: Double) {
        let next = min(1, max(0, next))
        guard next != volume else { return }
        volume = next
        if next > 0 { audible = next }
        send(next)
    }
    private func save() {
        do { try Config.set("voice_out", key, volume) } catch { Log.shared.event("window_config_failed", ["key": "voice_out.\(key)"]) }
    }
}
