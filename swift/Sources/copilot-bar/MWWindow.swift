// The main window and the Settings window. While either is open the app is a regular (Dock) app with a main menu
// (Settings ⌘,, Edit for copy and paste, Window); when both are closed it goes back to a menu bar accessory.
import AppKit
import CopilotKit
import SwiftUI

/// Whether a window shows in screenshots and screen sharing.
@MainActor enum WindowCapturePrivacy {
    static func configure(_ window: NSWindow) { window.sharingType = .readOnly }
}

@MainActor final class MainWindow: NSObject, NSWindowDelegate {
    static let shared = MainWindow()
    private var window: NSWindow?
    /// `quiet`: the window comes to the front by itself (a call started, the briefing) without taking the keyboard from the app the person
    /// is typing in; it is never made key (a key window would take their keystrokes).
    func show(quiet: Bool = false) {
        if window == nil {
            let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1240, height: 780), styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
            w.title = "Mimeet"; w.isReleasedWhenClosed = false; w.delegate = self
            WindowCapturePrivacy.configure(w)
            w.contentViewController = NSHostingController(rootView: RootView())
            w.setContentSize(NSSize(width: 1240, height: 780)); w.center(); w.setFrameAutosaveName("MeetingCopilotMain")
            window = w
        }
        AppModel.shared.appear()
        if quiet { Dock.showQuietly(); window?.orderFrontRegardless() } else { Dock.show(); window?.makeKeyAndOrderFront(nil) }
        Log.shared.event("window_open", ["quiet": quiet])
    }
    /// A call started (capture's call_started): the window opens by itself on that meeting; the stream's `call` selects it.
    func openForCall() { show(quiet: true) }
    var isOpen: Bool { window?.isVisible ?? false }
    var win: NSWindow? { window }
    func close() { window?.performClose(nil) }
    func windowWillClose(_ notification: Notification) {
        AppModel.shared.disappear(); Log.shared.event("window_close", [:])
        DispatchQueue.main.async { Dock.hideIfNoWindows() }
    }
}

@MainActor final class SettingsWindow: NSObject, NSWindowDelegate, NSTabViewDelegate {
    static let shared = SettingsWindow()
    private var window: NSWindow?
    private var tabs: NSTabViewController?
    private let nav = SettingsNav()
    func show(_ tab: SettingsTab) {
        nav.tab = tab
        if window == nil {
            // toolbar tabs, as macOS's own settings windows (the redesign)
            let tc = NSTabViewController(); tc.tabStyle = .toolbar
            for p in SettingsPages.all {
                let vc = NSHostingController(rootView: p.view.frame(width: SettingsPages.size.width, height: SettingsPages.size.height))
                vc.title = p.title   // the window title follows the selected page
                // the tab controller sizes the window to each page's preferred size: without it the window was narrower than the
                // page and cut it on both sides
                vc.preferredContentSize = SettingsPages.size
                let item = NSTabViewItem(viewController: vc); item.label = p.title; item.identifier = p.title
                item.image = NSImage(systemSymbolName: p.symbol, accessibilityDescription: p.title)
                tc.addTabViewItem(item)
            }
            let w = NSWindow(contentViewController: tc)
            w.styleMask = [.titled, .closable]; w.toolbarStyle = .preference
            w.isReleasedWhenClosed = false; w.delegate = self
            WindowCapturePrivacy.configure(w)
            tabs = tc; window = w
        }
        if let i = SettingsPages.all.firstIndex(where: { $0.tab == tab }) { tabs?.selectedTabViewItemIndex = i }
        window?.center()
        if !AppModel.shared.live.connected { AppModel.shared.refresh(force: true) }
        Dock.show(); window?.makeKeyAndOrderFront(nil)
    }
    var isOpen: Bool { window?.isVisible ?? false }
    var win: NSWindow? { window }
    var current: SettingsTab { nav.tab }
    func close() { window?.performClose(nil) }
    func windowWillClose(_ notification: Notification) { DispatchQueue.main.async { Dock.hideIfNoWindows() } }
}

@MainActor enum Dock {
    static func show() {
        if NSApp.activationPolicy() != .regular { NSApp.setActivationPolicy(.regular); NSApp.mainMenu = mainMenu() }
        NSApp.activate(ignoringOtherApps: true)
    }
    static func showQuietly() { if NSApp.activationPolicy() != .regular { NSApp.setActivationPolicy(.regular); NSApp.mainMenu = mainMenu() } }
    static func hideIfNoWindows() { }
    static func mainMenu() -> NSMenu {
        let main = NSMenu()
        func sub(_ title: String, _ items: [NSMenuItem]) { let i = NSMenuItem(title: title, action: nil, keyEquivalent: ""); let m = NSMenu(title: title); items.forEach(m.addItem); i.submenu = m; main.addItem(i) }
        func item(_ t: String, _ sel: Selector?, _ key: String, target: AnyObject? = nil, mods: NSEvent.ModifierFlags = .command) -> NSMenuItem {
            let i = NSMenuItem(title: t, action: sel, keyEquivalent: key); i.keyEquivalentModifierMask = mods; i.target = target; return i
        }
        sub("Mimeet", [item("About Mimeet", #selector(MenuActions.about), "", target: MenuActions.shared), .separator(),
                                item("Open Mimeet", #selector(MenuActions.openMain), "0", target: MenuActions.shared),
                                item("Settings…", #selector(MenuActions.openSettings), ",", target: MenuActions.shared), .separator(),
                                item("Hide Mimeet", #selector(NSApplication.hide(_:)), "h"), .separator(),
                                item("Uninstall Mimeet…", #selector(MenuActions.uninstall), "", target: MenuActions.shared),
                                item("Quit Mimeet", #selector(MenuActions.quit), "q", target: MenuActions.shared)])
        sub("File", [item("New Meeting", #selector(MenuActions.newMeeting), "n", target: MenuActions.shared), item("Close Window", #selector(NSWindow.performClose(_:)), "w")])
        sub("Edit", [item("Undo", Selector(("undo:")), "z"), item("Redo", Selector(("redo:")), "Z"), .separator(),
                     item("Cut", #selector(NSText.cut(_:)), "x"), item("Copy", #selector(NSText.copy(_:)), "c"), item("Paste", #selector(NSText.paste(_:)), "v"),
                     item("Select All", #selector(NSText.selectAll(_:)), "a")])
        sub("View", [item("Show or Hide the Sidebar", #selector(MenuActions.toggleSidebar), "b", target: MenuActions.shared)])
        sub("Window", [item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m")])
        // the user guide, page by page; each item opens its page
        sub("Help", [item("Mimeet Help", #selector(MenuActions.help(_:)), "?", target: MenuActions.shared), .separator()]
            + MenuActions.guidePages.map { title, page in let i = item(title, #selector(MenuActions.help(_:)), "", target: MenuActions.shared); i.representedObject = page; return i }
            + [.separator(), item("Keyboard Shortcuts", #selector(MenuActions.shortcuts), "/", target: MenuActions.shared)])
        return main
    }
}
@MainActor final class MenuActions: NSObject {
    static let shared = MenuActions()
    @objc func openMain() { MainWindow.shared.show() }
    /// The user guide lives with the code (docs/guide in the public repository), so it always matches the published version.
    static let guideBase = "https://github.com/mondegreens/mimeet/blob/main/docs/guide/"
    static let guidePages: [(String, String)] = [("Install and Set Up", "install.md"), ("Your First Call", "first-call.md"), ("Ask and Catch Me Up", "ask.md"),
                                                 ("Meetings and Notes", "meetings.md"), ("Models", "models.md"), ("Voice Translation", "translation.md"),
                                                 ("Privacy and Your Data", "privacy.md"), ("Permissions", "permissions.md"), ("Troubleshooting", "troubleshooting.md"),
                                                 ("Uninstall", "uninstall.md")]
    @objc func help(_ sender: NSMenuItem) {
        let page = sender.representedObject as? String
        if let url = URL(string: page.map { Self.guideBase + $0 } ?? "https://github.com/mondegreens/mimeet#readme") { NSWorkspace.shared.open(url) }
    }
    /// The standard About panel: icon, name, version, then short centred lines that never wrap: what Mimeet is, the licence, the
    /// code. The build number is left out ("Version 0.1", not a timestamp). The coffee lives on the GitHub page, not in the app (the
    /// the repository's Sponsor button and the top of the README).
    @objc func about() {
        Dock.show(); NSApp.activate(ignoringOtherApps: true)
        let body: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 11), .foregroundColor: NSColor.secondaryLabelColor]
        let link = { (url: URL) -> [NSAttributedString.Key: Any] in [.font: NSFont.systemFont(ofSize: 11, weight: .medium), .link: url] }
        let credits = NSMutableAttributedString(string: "Meeting notes for your Mac.\nFree and open source, MIT licence.\n\n", attributes: body)
        credits.append(NSAttributedString(string: "Source Code on GitHub", attributes: link(URL(string: "https://github.com/mondegreens/mimeet")!)))
        let p = NSMutableParagraphStyle(); p.alignment = .center; p.lineSpacing = 2
        credits.addAttribute(.paragraphStyle, value: p, range: NSRange(location: 0, length: credits.length))
        NSApp.orderFrontStandardAboutPanel(options: [.credits: credits, .applicationName: "Mimeet", .version: ""])
    }
    @objc func openSettings() { SettingsWindow.shared.show(.general) }
    /// The same full quit as the menu bar menu (the background agents leave launchd; asks first during a call).
    @objc func quit() { bar.quitAll() }
    @objc func uninstall() { MainActor.assumeIsolated { Uninstall.ask() } }
    @objc func newMeeting() { MainWindow.shared.show(); AppModel.shared.newMeeting() }
    @objc func toggleSidebar() { let a = AppModel.shared; a.sidebar = a.sidebar == .detailOnly ? .all : .detailOnly; Log.shared.event("window_sidebar", ["shown": a.sidebar != .detailOnly]) }
    @objc func shortcuts() { MainWindow.shared.show(); AppModel.shared.showShortcuts = true }
}

/// Every key the app answers to, in one place: the ⌘/ list and Settings › General read it, so the two never drift apart.
enum Shortcuts {
    static let window: [(String, String)] = [("Open Mimeet", "⌘0"), ("Settings", "⌘,"), ("New meeting", "⌘N"), ("Show or hide the sidebar", "⌘B"),
        ("This list", "⌘/"), ("Ask, or plan a meeting (the field you type in)", "Return"), ("New line in that field", "⇧Return"), ("Close the window", "⌘W"),
        ("Quit Mimeet", "⌘Q"), ("Minimize", "⌘M"), ("Hide the app", "⌘H"), ("Undo, redo", "⌘Z, ⇧⌘Z"), ("Cut, copy, paste, select all", "⌘X, ⌘C, ⌘V, ⌘A")]
    /// global: they work while the call app is in front
    static let global: [(String, String)] = [("Catch Me Up", "⌃⌥⌘U"), ("Recording on or off", "⌃⌥⌘C"), ("Talk to Mimeet", "hold ⌃⌥⌘Space"),
        ("Open Mimi's menu", "⌃⌥⌘S"), ("Open the meeting folder", "⌃⌥⌘O")]
}
struct ShortcutTable: View {
    let items: [(String, String)]
    var body: some View {
        Grid(alignment: .leading, horizontalSpacing: 24, verticalSpacing: 5) {
            ForEach(Array(items.enumerated()), id: \.offset) { _, x in GridRow { Text(x.0); Text(x.1).bold().monospacedDigit() } }
        }.font(.callout)
    }
}
struct ShortcutsView: View {
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Keyboard Shortcuts").font(.title2.weight(.semibold))
            Text("In this window").font(.headline); ShortcutTable(items: Shortcuts.window)
            Text("Anywhere, also while the call app is in front").font(.headline); ShortcutTable(items: Shortcuts.global)
            HStack { Spacer(); Button("Done") { dismiss() }.keyboardShortcut(.defaultAction) }
        }.padding(24).frame(minWidth: 460)
    }
}
