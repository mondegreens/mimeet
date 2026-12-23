// Interface coverage, active only under MC_WINDOW_TEST=1: every marked element reports that it appeared and where it is in the
// window (top-left origin, points), so a test can check the layout and see which parts it has not reached yet.
import SwiftUI

@MainActor final class Coverage {
    static let shared = Coverage()
    private(set) var seen: [String: Int] = [:]
    private(set) var frames: [String: CGRect] = [:]
    // how many on-screen views carry each id: SwiftUI may show the new view before the old one leaves (moving from one
    // meeting's notes to another's), so a plain set would drop an id that is still on screen
    private var onScreen: [String: Int] = [:]
    var visible: Set<String> { Set(onScreen.filter { $0.value > 0 }.keys) }
    func hit(_ id: String, _ f: CGRect) { seen[id, default: 0] += 1; frames[id] = f; onScreen[id, default: 0] += 1 }
    func gone(_ id: String) { onScreen[id] = max(0, (onScreen[id] ?? 0) - 1) }
    func frame(_ id: String, _ f: CGRect) { frames[id] = f }
    /// The words an element draws (`.cov(id, text:)`): a check reads what the person sees, not the model or a file behind it
    private(set) var texts: [String: String] = [:]
    func text(_ id: String, _ t: String) { texts[id] = t }
    /// The size of the window each element is in, to tell an element inside it from one clipped or scrolled out
    private(set) var windowSizes: [String: CGSize] = [:]
    func windowSize(_ id: String, _ s: CGSize) { windowSizes[id] = s }
    /// The AppKit place of each marked element, read when a click needs it: SwiftUI's own frames can be stale in a scrolling form
    /// (Settings rows can report the place of the row below after a scroll), an anchor view under the element is not.
    private var anchors: [String: [Weak]] = [:]
    struct Weak { weak var view: NSView? }
    func anchor(_ id: String, _ v: NSView) { var list = (anchors[id] ?? []).filter { $0.view != nil && $0.view !== v }; list.append(Weak(view: v)); anchors[id] = list }
    /// The element's anchor in `window`, drawn and not hidden; the latest one when SwiftUI keeps two for a moment.
    func anchor(_ id: String, in window: NSWindow) -> NSView? { anchors[id]?.compactMap(\.view).last { $0.window === window && !$0.isHiddenOrHasHiddenAncestor } }
    var state: [String: Any] {
        ["seen": seen, "visible": Array(visible).sorted(),
         "frames": frames.filter { visible.contains($0.key) }.mapValues { ["x": Int($0.minX), "y": Int($0.minY), "w": Int($0.width), "h": Int($0.height)] },
         "texts": texts.filter { visible.contains($0.key) },
         "windows": windowSizes.filter { visible.contains($0.key) }.mapValues { ["w": Int($0.width), "h": Int($0.height)] }]
    }
}

/// An empty AppKit view the size of the element it sits under; it never takes a click.
private final class CovAnchorView: NSView { override func hitTest(_ point: NSPoint) -> NSView? { nil } }
private struct CovAnchor: NSViewRepresentable {
    let id: String
    func makeNSView(context: Context) -> NSView { let v = CovAnchorView(); Coverage.shared.anchor(id, v); return v }
    func updateNSView(_ v: NSView, context: Context) {
        Coverage.shared.anchor(id, v)
        if let w = v.window?.contentView?.bounds.size { Coverage.shared.windowSize(id, w) }
    }
}

private struct CovMod: ViewModifier {
    let id: String
    var text: String? = nil
    @ViewBuilder func body(content: Content) -> some View {
        if MWTest.enabled {
            content.onAppear { if let text { Coverage.shared.text(id, text) } }.onChange(of: text) { _, t in if let t { Coverage.shared.text(id, t) } }
            .background(GeometryReader { g in
                Color.clear.id(id)
                    .onAppear { Coverage.shared.hit(id, g.frame(in: .global)) }
                    .onDisappear { Coverage.shared.gone(id) }
                    .onChange(of: g.frame(in: .global)) { _, f in Coverage.shared.frame(id, f) }
            }).background(CovAnchor(id: id))
        } else { content }
    }
}

extension View {
    /// Marks an element for the explorer's coverage map and layout rules (no effect outside the test seam).
    func cov(_ id: String) -> some View { modifier(CovMod(id: id)) }
    /// The same, and the words the element shows, for checks that must read what is on screen (a notes view drawing
    /// another meeting's notes passes a check of the file alone)
    func cov(_ id: String, text: String) -> some View { modifier(CovMod(id: id, text: text)) }
}
