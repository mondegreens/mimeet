// How Mimeet looks: the colours and shapes of its site ("Mimeet"), or the Mac's own ("Classic"). Every window takes them from
// here, so a look is one column of this table. Light and dark are a choice of their own (Appearance) and work with both.
import AppKit
import CopilotKit
import SwiftUI

enum Look: String, CaseIterable, Identifiable {
    case mimeet, classic
    var id: String { rawValue }
    var label: String { self == .mimeet ? "Mimeet" : "Classic" }

    /// Set at the start and in Settings, on the main thread; the windows are drawn anew after a change.
    nonisolated(unsafe) fileprivate(set) static var current = saved
    static var saved: Look { (Config.section("window")["look"] as? String).flatMap(Look.init) ?? .mimeet }
    static var isMimeet: Bool { current == .mimeet }

    // ---- colours ----
    /// A colour of the site with its counterpart for a dark window.
    private static func pair(_ light: Int, _ dark: Int) -> Color {
        func color(_ hex: Int) -> NSColor {
            NSColor(srgbRed: CGFloat(hex >> 16 & 0xff) / 255, green: CGFloat(hex >> 8 & 0xff) / 255, blue: CGFloat(hex & 0xff) / 255, alpha: 1)
        }
        let (day, night) = (color(light), color(dark))
        return Color(nsColor: NSColor(name: nil) { $0.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? night : day })
    }
    /// The dark column is a plain dark grey: on a whole window a coloured ground tires the eye. The main button is the light one's mirror:
    /// dark on a white page, light on a dark one. The colours left are people's and the recording's.
    private enum Site {
        static let ink = pair(0x23122b, 0xf3f1f4), page = pair(0xffffff, 0x1c1b1d), side = pair(0xf6f4f8, 0x171618)
        static let card = pair(0xf6f4f8, 0x262428), line = pair(0xebe7ee, 0x322f35), raised = pair(0xffffff, 0x3a383d)
        static let soft = pair(0xebe7ef, 0x343237)
        static let you = pair(0xf4677f, 0xf4778c), them = pair(0x6cb4ee, 0x6cb4ee)
        static let recording = pair(0xe5383b, 0xf0575a)
        static let quiet = pair(0x6b5a73, 0xaba6b0)
        static let tip = pair(0xeee8fb, 0x2b292f)
        static let unsettled = pair(0xd9d2de, 0x55505a)
        static let accent = pair(0x23122b, 0xe6e2ea), button = pair(0x23122b, 0xe6e2ea), onButton = pair(0xffffff, 0x1c1b1d)
        static let chosen = pair(0xe7e2ec, 0x312f34), tint = pair(0x23122b, 0x4a8fcb)
        /// The other side's people: the site's blue first, then the grounds its callers stand on; never the colour that means "You".
        static let people = [them, pair(0xe0a800, 0xf2c53d), pair(0x9a80dc, 0xb9a4ee), pair(0x3fa67a, 0x6cc79f), pair(0xe08a3c, 0xf5a962), pair(0x2f9aa8, 0x62c3cf), pair(0xa8745a, 0xcb9a82)]
    }
    /// Text on the page.
    static var ink: Color { isMimeet ? Site.ink : .primary }
    static var page: Color { isMimeet ? Site.page : Color(nsColor: .windowBackgroundColor) }
    static var side: Color { Site.side }
    // Tone and air set things apart in this look, not frames: a card is a shade off its page, and what is pressed or typed into is a shade
    // darker than the page or, on a card, raised from it.
    /// The ground of a card.
    static var card: Color { Site.card }
    /// The thread between two rows of a card.
    static var line: Color { Site.line }
    /// A button or a field on the page.
    static var soft: Color { Site.soft }
    /// A button or a field on a card.
    static var raised: Color { Site.raised }
    static func control(onCard: Bool) -> Color { onCard ? raised : soft }
    /// Icons, links and marks of a choice.
    static var accent: Color { isMimeet ? Site.accent : .accentColor }
    /// The ground of a hint on the page.
    static var tip: Color { isMimeet ? Site.tip : Color.blue.opacity(0.08) }
    /// The ground of a question or a hint across the top of a call.
    static var strip: Color { isMimeet ? Site.tip : Color.accentColor.opacity(0.08) }
    /// Small words beside the main ones, such as the time of a line.
    static var quiet: AnyShapeStyle { isMimeet ? AnyShapeStyle(Site.quiet) : AnyShapeStyle(.tertiary) }
    /// The ground of the main button and the words on it.
    static var button: Color { isMimeet ? Site.button : .accentColor }
    static var onButton: Color { isMimeet ? Site.onButton : .white }
    /// The Mac's own switches when they are on: their knob is white, so they cannot take the light ground of a dark window's main button.
    static var tint: Color { Site.tint }
    /// The chosen row of the sidebar.
    static var chosen: Color { Site.chosen }
    static var recording: Color { isMimeet ? Site.recording : .red }
    /// The person: their lines, and what they hear (Listen as).
    static var you: Color { isMimeet ? Site.you : .accentColor }
    /// The other side: their lines, and what they hear (Speak as).
    static var them: Color { isMimeet ? Site.them : .primary }
    /// Words still being said: nobody's yet.
    static var unsettled: Color { Site.unsettled }
    static var youChip: Color { isMimeet ? Site.you : .blue }
    static var themChip: Color { isMimeet ? Site.them : .teal }
    /// Muted on purpose: the colours mark who is who, they are not meant to be looked at.
    private static let classicPeople: [Color] = ([.teal, .orange, .purple, .pink, .green, .brown, .indigo, .mint] as [Color]).map { $0.opacity(0.8) }
    static var people: [Color] { isMimeet ? Site.people : classicPeople }
    /// Words on the colour of a person, in both themes.
    static let onPerson = Color(nsColor: NSColor(srgbRed: 0x23 / 255, green: 0x12 / 255, blue: 0x2b / 255, alpha: 1))

    // ---- type ----
    /// A heading in the Mac's own face, as the site sets them inside its windows; `classic` is its font in the other look.
    static func heading(_ text: String, _ size: CGFloat, classic: Font) -> Text {
        Text(text).font(isMimeet ? .system(size: size, weight: .semibold) : classic)
    }
}

/// The chosen look, for the windows to follow.
@MainActor final class LookStore: ObservableObject {
    static let shared = LookStore()
    @Published private(set) var look = Look.current
    func choose(_ next: Look) {
        do { try Config.set("window", "look", next.rawValue) } catch { Log.shared.event("window_config_failed", ["key": "window.look"]) }
        Look.current = next; look = next
    }
}

/// The root of a window: its ground, its text and its accent in the chosen look; drawn anew when the look changes.
private struct Looked: ViewModifier {
    @ObservedObject private var store = LookStore.shared
    let ground: Bool
    func body(content: Content) -> some View {
        if store.look == .mimeet {
            content.buttonStyle(SiteButton()).foregroundStyle(Look.ink).tint(Look.tint).scrollContentBackground(ground ? .hidden : .automatic).background { if ground { Look.page.ignoresSafeArea() } }.id(store.look)
        } else { content.id(store.look) }
    }
}
extension View {
    /// `ground` false: the view paints its own.
    func looked(ground: Bool = true) -> some View { modifier(Looked(ground: ground)) }
}

// ---- motion ----
extension Animation {
    /// The one pace of this look's changes.
    static let look = Animation.smooth(duration: 0.22)
}

// ---- shapes ----
extension EnvironmentValues {
    /// The view lies on a card, not on the page.
    @Entry var onCard = false
}
/// The ground of a button or a field, in the tone that is seen where it lies.
private struct ControlGround<S: Shape>: ViewModifier {
    let shape: S
    var active = false
    @Environment(\.onCard) private var onCard
    @Environment(\.colorScheme) private var scheme
    func body(content: Content) -> some View {
        content.background {
            shape.fill(Look.control(onCard: onCard)).overlay(shape.fill(Look.ink.opacity(active ? 0.05 : 0)))
                .shadow(color: .black.opacity(!onCard ? 0 : scheme == .dark ? 0.14 : 0.16), radius: 1.5, y: 0.75)
        }
    }
}
/// The site's buttons: a dark one for the thing to do, a soft one for the rest.
struct SiteButton: ButtonStyle {
    var main = false
    func makeBody(configuration: Configuration) -> some View { Face(main: main, configuration: configuration) }
    private struct Face: View {
        let main: Bool
        let configuration: Configuration
        @State private var hovered = false
        @Environment(\.controlSize) private var size
        @Environment(\.isEnabled) private var enabled
        @Environment(\.accessibilityReduceMotion) private var still
        private var small: Bool { size == .small || size == .mini }
        var body: some View {
            configuration.label.font(.system(size: small ? 11.5 : 13, weight: main ? .semibold : .medium)).lineLimit(1)
                .foregroundStyle(main ? Look.onButton : Look.ink)
                .padding(.horizontal, small ? 11 : size == .large ? 18 : 14).frame(minHeight: small ? 22 : size == .large ? 32 : 28)
                .modifier(Ground(main: main, active: hovered && enabled))
                .scaleEffect(configuration.isPressed && !still ? 0.97 : 1)
                .opacity(!enabled ? 0.4 : configuration.isPressed ? 0.8 : 1).contentShape(Capsule())
                .onHover { hovered = $0 }.animation(.look, value: hovered).animation(.look, value: configuration.isPressed)
        }
    }
    private struct Ground: ViewModifier {
        let main: Bool, active: Bool
        func body(content: Content) -> some View {
            if main { content.background(Look.button.opacity(active ? 0.88 : 1), in: Capsule()) } else { content.modifier(ControlGround(shape: Capsule(), active: active)) }
        }
    }
}
/// Turns off the list's own highlight of the chosen row: the look draws its own, and the Mac's would show in its corners.
struct PlainSelection: NSViewRepresentable {
    private final class Finder: NSView {
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            var view = superview
            while let next = view, !(next is NSTableView) { view = next.superview }
            (view as? NSTableView)?.selectionHighlightStyle = .none
        }
    }
    func makeNSView(context: Context) -> NSView { Finder() }
    func updateNSView(_ view: NSView, context: Context) {}
}
/// Takes the line under the window's bar away while the look is on.
private struct PlainBar: NSViewRepresentable {
    private final class Finder: NSView {
        override func viewWillMove(toWindow next: NSWindow?) {
            window?.titlebarSeparatorStyle = .automatic
            super.viewWillMove(toWindow: next)
        }
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            window?.titlebarSeparatorStyle = .none
        }
    }
    func makeNSView(context: Context) -> NSView { Finder() }
    func updateNSView(_ view: NSView, context: Context) {}
}
/// What parts two rows of a card.
struct RowThread: View {
    var body: some View {
        if Look.isMimeet { Look.line.frame(height: 1).padding(.horizontal, 14) } else { Divider().padding(.leading, 12) }
    }
}
/// The site's switch between the pages of one thing: the chosen one lies raised on a soft ground.
struct SiteTabs: View {
    let titles: [String]
    @Binding var chosen: Int
    @Namespace private var space
    @Environment(\.accessibilityReduceMotion) private var still
    var body: some View {
        HStack(spacing: 0) {
            ForEach(Array(titles.enumerated()), id: \.offset) { i, title in
                let on = i == chosen
                Button { withAnimation(still ? nil : .look) { chosen = i } } label: {
                    Text(title).font(.system(size: 12.5, weight: .medium)).foregroundStyle(on ? AnyShapeStyle(Look.ink) : Look.quiet)
                        .padding(.horizontal, 15).frame(height: 24)
                        .background { if on { Capsule().fill(Look.raised).shadow(color: .black.opacity(0.14), radius: 1.5, y: 0.75).matchedGeometryEffect(id: "chosen", in: space) } }
                        .contentShape(Capsule())
                }.buttonStyle(.plain).accessibilityAddTraits(on ? .isSelected : [])
            }
        }.padding(2).background(Look.soft, in: Capsule()).fixedSize()
    }
}
/// A promise's box in the colour of the one who made it.
struct PromiseBox: ToggleStyle {
    let color: Color
    func makeBody(configuration: Configuration) -> some View {
        Button { configuration.isOn.toggle() } label: {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                RoundedRectangle(cornerRadius: 5).fill(configuration.isOn ? color : Look.raised).strokeBorder(color, lineWidth: 1.5).frame(width: 16, height: 16)
                    .overlay { if configuration.isOn { Image(systemName: "checkmark").font(.system(size: 9, weight: .heavy)).foregroundStyle(Look.onPerson) } }
                    .alignmentGuide(.firstTextBaseline) { $0[.bottom] - 3 }
                configuration.label
            }.contentShape(Rectangle())
        }.buttonStyle(.plain).accessibilityAddTraits(configuration.isOn ? .isSelected : [])
    }
}
extension ToolbarContent {
    /// The site's bar has no glass behind its controls.
    @ToolbarContentBuilder func flat() -> some ToolbarContent {
        if #available(macOS 26.0, *) { self.sharedBackgroundVisibility(Look.isMimeet ? .hidden : .automatic) } else { self }
    }
}
extension View {
    /// A field's ground; the Mac's own is a frame.
    @ViewBuilder func controlGround(_ radius: CGFloat) -> some View { modifier(ControlGround(shape: RoundedRectangle(cornerRadius: radius))) }
    /// A question or a hint at the top of a call: a card of its own with air around it.
    @ViewBuilder func strip() -> some View {
        if Look.isMimeet {
            self.padding(.leading, 14).padding(.trailing, 8).frame(minHeight: 38).environment(\.onCard, true)
                .background(Look.strip, in: RoundedRectangle(cornerRadius: 14)).padding(.horizontal, 12).padding(.top, 6)
        } else { self.padding(.horizontal, 20).padding(.vertical, 8).background(Look.strip) }
    }
    @ViewBuilder func stopButton() -> some View { if Look.isMimeet { self.buttonStyle(SiteButton()) } else { self.buttonStyle(.automatic) } }
    /// The bar of the window on the page's own ground.
    @ViewBuilder func pageBar() -> some View {
        if Look.isMimeet { self.toolbarBackground(Look.page, for: .windowToolbar).toolbarBackground(.visible, for: .windowToolbar).background(PlainBar()) } else { self }
    }
    /// The one thing to do on a page.
    @ViewBuilder func mainButton() -> some View {
        if Look.isMimeet { self.buttonStyle(SiteButton(main: true)) } else { self.buttonStyle(.borderedProminent) }
    }
    /// A quiet button where the plain one would not look like a button (a link).
    @ViewBuilder func quietButton() -> some View { if Look.isMimeet { self.buttonStyle(SiteButton()) } else { self.buttonStyle(.bordered) } }
    @ViewBuilder func promiseBox(yours: Bool) -> some View {
        if Look.isMimeet { self.toggleStyle(PromiseBox(color: yours ? Look.you : Look.them)) } else { self.toggleStyle(.checkbox) }
    }
}
