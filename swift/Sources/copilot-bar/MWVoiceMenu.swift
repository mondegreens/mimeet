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

    @MainActor static func choices(_ targets: [TargetOption], lane: VoiceLane) -> Choices {
        let all = targets.filter { $0.lanes.contains(lane) && selectable.contains($0.status) }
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
    /// a language, or nil for Off
    let choose: (String?) -> Void

    nonisolated static func == (a: LanguageMenu, b: LanguageMenu) -> Bool {
        a.lane == b.lane && a.icon == b.icon && a.label == b.label && a.list == b.list
    }
    var body: some View {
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
                Image(systemName: icon)
                Text(label).font(.callout)
            }
        }.menuStyle(.borderlessButton)
    }
    private func buttons(_ languages: [LanguageMenuList.Language]) -> some View {
        ForEach(languages, id: \.tag) { language in Button("\(language.flag) \(language.title)") { choose(language.tag) } }
    }
}
