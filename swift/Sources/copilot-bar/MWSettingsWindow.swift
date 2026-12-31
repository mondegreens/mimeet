// The Settings window (⌘,): the pages in a list on the left, the chosen one on the right, and the rows and cards every page is made of.
import AppKit
import Combine
import CopilotKit
import SwiftUI

/// The raw values are the names the window checks use.
enum SettingsTab: String, Hashable {
    case general, meetings, keys, about
    case voiceOut = "voice"
}

struct SettingsPageItem: Identifiable {
    let tab: SettingsTab, title: String, symbol: String, view: AnyView
    var id: SettingsTab { tab }
}

@MainActor enum SettingsPages {
    static var all: [SettingsPageItem] {
        var pages = [SettingsPageItem(tab: .general, title: "General", symbol: "gearshape", view: AnyView(GeneralTab().cov("settings.general"))),
                     SettingsPageItem(tab: .meetings, title: "Meetings", symbol: "person.2", view: AnyView(MeetingsTab().cov("settings.meetings")))]
        pages += [SettingsPageItem(tab: .voiceOut, title: "Translation", symbol: "character.bubble", view: AnyView(VoiceOutSettings().cov("settings.voice_out"))),
                  SettingsPageItem(tab: .keys, title: "Keys", symbol: "key", view: AnyView(KeysTab().cov("settings.keys"))),
                  SettingsPageItem(tab: .about, title: "About", symbol: "info.circle", view: AnyView(AboutTab().cov("settings.about")))]
        return pages
    }
}

@MainActor final class SettingsNav: ObservableObject { @Published var tab: SettingsTab = .general }

struct SettingsView: View {
    @ObservedObject var nav: SettingsNav
    private let pages = SettingsPages.all
    var body: some View {
        NavigationSplitView(columnVisibility: .constant(.all)) {
            SettingsList(nav: nav, pages: pages).toolbar(removing: .sidebarToggle).navigationSplitViewColumnWidth(min: 180, ideal: 200, max: 260)
        } detail: {
            SettingsDetail(nav: nav, pages: pages).frame(minWidth: 560, maxWidth: .infinity, maxHeight: .infinity).looked().pageBar()
        }
        .frame(minWidth: 760, minHeight: 460).looked(ground: false)
    }
}
struct SettingsList: View {
    @ObservedObject var nav: SettingsNav
    let pages: [SettingsPageItem]
    var body: some View {
        List(selection: Binding<SettingsTab?>(get: { nav.tab }, set: { if let tab = $0 { nav.tab = tab } })) {
            ForEach(pages) { page in
                Label(page.title, systemImage: page.symbol).tag(page.tab).chosenRow(nav.tab == page.tab).cov("settings.list.\(page.tab.rawValue)")
            }
        }.listStyle(.sidebar).sidebarGround()
    }
}
struct SettingsDetail: View {
    @ObservedObject var nav: SettingsNav
    let pages: [SettingsPageItem]
    var body: some View {
        // keyed by the page: each opens at its top, not where the last one was scrolled to
        if let page = pages.first(where: { $0.tab == nav.tab }) { page.view.id(page.tab) }
    }
}

@MainActor final class SettingsWindow: NSObject, NSWindowDelegate {
    static let shared = SettingsWindow()
    private static let frameName = "MimeetSettings"
    /// The longest page (Translation) with the window's bar.
    nonisolated private static let longestPage: CGFloat = 990
    /// The size it opens in the first time: tall enough for the longest page, so nothing is scrolled away, and always
    /// inside the screen. After that it keeps the size the person gave it.
    nonisolated static func opening(in screen: NSSize) -> NSSize { NSSize(width: min(900, screen.width - 40), height: min(longestPage, screen.height - 40)) }
    private var window: NSWindow?
    private var titled: AnyCancellable?
    private let nav = SettingsNav()
    /// `tab` nil: the page that was open last.
    func show(_ tab: SettingsTab? = nil) {
        if let tab { nav.tab = tab }
        let w = window ?? make()
        if !AppModel.shared.live.connected { AppModel.shared.refresh(force: true) }
        Dock.show(); w.makeKeyAndOrderFront(nil)
    }
    /// The window, not yet on screen.
    func make() -> NSWindow {
        let size = Self.opening(in: NSScreen.main?.visibleFrame.size ?? NSSize(width: 1280, height: 720))
        let w = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        w.titleVisibility = .hidden; w.isReleasedWhenClosed = false; w.delegate = self
        w.contentViewController = NSHostingController(rootView: SettingsView(nav: nav))
        w.setContentSize(size); w.center(); w.setFrameAutosaveName(Self.frameName)
        // the page names itself; the window's title is for the Window menu and VoiceOver
        titled = nav.$tab.sink { [weak w] tab in w?.title = SettingsPages.all.first { $0.tab == tab }?.title ?? "Settings" }
        window = w
        return w
    }
    var isOpen: Bool { window?.isVisible ?? false }
    var win: NSWindow? { window }
    var current: SettingsTab { nav.tab }
    func close() { window?.performClose(nil) }
    func windowWillClose(_ notification: Notification) { DispatchQueue.main.async { Dock.hideIfNoWindows() } }
}

// ---- what a page is made of ----
/// A page: its name, then its cards, no wider than text is easy to read.
struct SettingsPage<Content: View>: View {
    let title: String
    @ViewBuilder var content: Content
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                Look.heading(title, 22, classic: .title2.weight(.semibold)).accessibilityAddTraits(.isHeader)
                content
            }.frame(maxWidth: 680, alignment: .leading).padding(.horizontal, 28).padding(.top, 6).padding(.bottom, 28).frame(maxWidth: .infinity)
        }
    }
}
/// Rows that belong together, under a name when they need one.
struct SettingsCard<Content: View>: View {
    var title: String? = nil
    @ViewBuilder var content: Content
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let title { Text(title).font(.subheadline.weight(.medium)).foregroundStyle(.secondary).padding(.leading, 14).accessibilityAddTraits(.isHeader) }
            // the clip hides the thread above the first row
            VStack(alignment: .leading, spacing: 0) { content }.clipShape(RoundedRectangle(cornerRadius: Look.isMimeet ? 16 : 12)).surface(12)
        }
    }
}
/// A setting: its name and what it does on the left, its control on the right.
struct SettingsRow<Control: View>: View {
    let title: String
    let detail: String?
    let control: Control
    init(_ title: String, _ detail: String? = nil, @ViewBuilder control: () -> Control) { self.title = title; self.detail = detail; self.control = control() }
    var body: some View {
        HStack(spacing: 16) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                if let detail { Text(detail).font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
            }.frame(maxWidth: .infinity, alignment: .leading)
            control
        }.settingsRow()
    }
}
/// A setting that is on or off.
struct SettingsSwitch: View {
    let title: String
    let detail: String?
    let isOn: Binding<Bool>
    init(_ title: String, _ detail: String? = nil, isOn: Binding<Bool>) { self.title = title; self.detail = detail; self.isOn = isOn }
    var body: some View { SettingsRow(title, detail) { Toggle(title, isOn: isOn).labelsHidden().toggleStyle(.switch) } }
}
extension View {
    /// A choice from a menu at the end of a row, which has its name.
    func settingsMenu() -> some View { self.labelsHidden().pickerStyle(.menu).frame(width: 230, alignment: .trailing) }
    /// A row of a card, parted from the one above it by a thread.
    func settingsRow() -> some View {
        self.padding(.horizontal, 14).padding(.vertical, 11).frame(maxWidth: .infinity, alignment: .leading).overlay(alignment: .top) { RowThread().offset(y: -1) }
    }
}
