// The small "Record this call?" window (ask at the start of a call instead of recording every call by itself).
// A call starts while recording is off: a small panel at the top right of the screen asks, above every app and every Space.
// It never takes the keyboard from the app the person is typing in: it is non-activating and never becomes key, and its buttons take
// the first click. Record: this call only, the same as the window's "Record this call", and the meeting window opens.
// Not now: nothing is recorded and nothing else opens. It goes away by itself when the call ends, or when recording is turned
// on another way (the menu bar, ⌃⌥⌘C), in which case the meeting window opens as if the person had pressed Record.
import AppKit
import CopilotKit
import SwiftUI

/// The sentence with which the person asks the others about the recording. The person says it, or sends it in the call's chat: a call
/// app hears Mimeet itself only while Speak as is on. The switch in Settings › Translation turns it off.
@MainActor enum TellOthers {
    static let before = "I'd like to record this call for notes. Is that okay?"
    static let recording = "I'm recording this call for notes. Is that okay?"
    static var enabled: Bool { Config.section("voice_out")["notice"] as? Bool ?? true }
    private static let doneKey = "tell_others_done"
    /// The person has seen the sentence in this call; kept, so that it does not come back when Mimeet starts again.
    static func done(callID: String) { UserDefaults.standard.set(callID, forKey: doneKey) }
    static func isDone(callID: String) -> Bool { UserDefaults.standard.string(forKey: doneKey) == callID }
}

@MainActor final class RecordAskModel: ObservableObject {
    @Published var app = ""
    @Published var title = ""
}

@MainActor final class RecordAsk: NSObject {
    static let shared = RecordAsk()
    private var panel: NSPanel?
    private let model = RecordAskModel()
    private var callID: String?
    private var titleTimer: Timer?
    var isVisible: Bool { panel?.isVisible ?? false }
    var win: NSWindow? { panel }
    var state: [String: Any] { ["visible": isVisible, "app": model.app, "title": model.title, "call_id": callID ?? NSNull()] }

    func show(callID id: String, app bundle: String) {
        callID = id; model.app = appName(bundle); model.title = ""
        if panel == nil { panel = makePanel() }
        guard let p = panel else { return }
        if let v = p.contentView { p.setContentSize(v.fittingSize) }
        let screen = NSScreen.main ?? NSScreen.screens.first
        if let vf = screen?.visibleFrame { p.setFrameOrigin(NSPoint(x: vf.maxX - p.frame.width - 16, y: vf.maxY - p.frame.height - 12)) }
        p.orderFrontRegardless()
        Log.shared.event("record_ask_shown", ["app": bundle, "call_id": id])
        watchTitle()
    }
    func hide(_ why: String) {
        titleTimer?.invalidate(); titleTimer = nil
        guard isVisible else { return }
        panel?.orderOut(nil)
        Log.shared.event("record_ask_hidden", ["why": why, "call_id": callID ?? ""])
    }
    func record() {
        hide("record")
        if TellOthers.enabled, let callID { TellOthers.done(callID: callID) }
        AppModel.shared.resumeRecording()
        // the person pressed the button, so the meeting comes to the front, also from a call app in full screen
        MainWindow.shared.show()
    }
    func notNow() { UserDefaults.standard.set(callID, forKey: Self.refusedKey); hide("not_now") }
    private static let refusedKey = "record_ask_refused"
    /// Not Now was the answer for this call; kept, so that the question does not come back when Mimeet starts again.
    static func refused(callID: String) -> Bool { UserDefaults.standard.string(forKey: refusedKey) == callID }
    /// Capture says recording turned on (the menu bar, the shortcut): the question is answered.
    func recordingTurnedOn() {
        guard isVisible else { return }
        hide("recording_on")
        MainWindow.shared.show(quiet: true)
    }
    func callEnded(_ id: String?) {
        guard isVisible, id == nil || id == callID else { return }
        hide("call_ended")
    }
    /// The meeting's name once the engine has opened the call's folder (a prepared meeting shows its title; a call with no
    /// meeting of its own shows only the app).
    private func watchTitle() {
        var tries = 0
        titleTimer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] t in
            MainActor.assumeIsolated {
                guard let self else { t.invalidate(); return }
                tries += 1
                if let d = AppModel.shared.liveDir, let cj = readJSON(d + "/call.json"), (cj["call_id"] as? String).map({ $0 == self.callID }) ?? true {
                    let slug = cj["slug"] as? String ?? ""
                    let title = Meetings.title(d, slug: slug, app: self.model.app)
                    if !(slug.isEmpty || slug == "default") || title != "Call in \(self.model.app)" { self.model.title = title }
                    if let v = self.panel?.contentView, let p = self.panel {
                        let top = p.frame.maxY; p.setContentSize(v.fittingSize); p.setFrameOrigin(NSPoint(x: p.frame.minX, y: top - p.frame.height))
                    }
                    t.invalidate(); return
                }
                if tries >= 20 { t.invalidate() }
            }
        }
    }
    private func makePanel() -> NSPanel {
        let p = AskPanel(contentRect: NSRect(x: 0, y: 0, width: 320, height: 96), styleMask: [.nonactivatingPanel, .borderless], backing: .buffered, defer: false)
        p.isFloatingPanel = true; p.level = .statusBar; p.hidesOnDeactivate = false; p.isReleasedWhenClosed = false
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        p.backgroundColor = .clear; p.isOpaque = false; p.hasShadow = true; p.isMovableByWindowBackground = true
        p.title = "Record this call?"
        p.contentView = FirstClickHostingView(rootView: RecordAskView(model: model, record: { [weak self] in self?.record() }, notNow: { [weak self] in self?.notNow() }))
        return p
    }
}

/// Never key: the keyboard stays with the app the person is in.
private final class AskPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}
/// Buttons act on the first click although the panel is not key.
private final class FirstClickHostingView<V: View>: NSHostingView<V> {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

struct RecordAskView: View {
    @ObservedObject var model: RecordAskModel
    let record: () -> Void
    let notNow: () -> Void
    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: "record.circle").font(.system(size: 24, weight: Look.isMimeet ? .semibold : .regular)).foregroundStyle(Look.isMimeet ? Look.you : .red).padding(.top, 1)
            VStack(alignment: .leading, spacing: 2) {
                Text(model.app.isEmpty ? "A call started" : "A call in \(model.app)").font(.system(size: Look.isMimeet ? 15 : 13, weight: .semibold))
                Text(model.title.isEmpty ? "Record this call? Tell the others first." : "\(model.title) · record this call? Tell the others first.").font(.system(size: 12)).foregroundStyle(.secondary)
                    .lineLimit(2).fixedSize(horizontal: false, vertical: true)
                if TellOthers.enabled {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text("\u{201c}\(TellOthers.before)\u{201d}").font(.system(size: 12)).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                        CopySentence { TellOthers.before }.cov("ask.copy_sentence")
                    }.padding(.top, 6)
                }
                HStack(spacing: 8) {
                    Button("Record", action: record).buttonStyle(AskButton(prominent: true)).cov("ask.record")
                    Button("Not Now", action: notNow).buttonStyle(AskButton(prominent: false)).cov("ask.not_now")
                }.padding(.top, 8)
            }
            Spacer(minLength: 0)
        }
        .padding(14)
        .frame(width: 320, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Look.page))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Look.isMimeet ? Look.line : Color(nsColor: .separatorColor), lineWidth: 1)).looked(ground: false)
    }
}

/// The panel is never key, so the system's prominent style would draw grey: the colours are set here.
private struct AskButton: ButtonStyle {
    let prominent: Bool
    @ViewBuilder func makeBody(configuration: Configuration) -> some View {
        if Look.isMimeet { SiteButton(main: prominent).makeBody(configuration: configuration) }
        else {
            configuration.label.font(.system(size: 12, weight: prominent ? .semibold : .regular))
                .padding(.horizontal, 14).padding(.vertical, 5)
                .foregroundStyle(prominent ? Color.white : .primary)
                .background(RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill((prominent ? Color.accentColor : Color(nsColor: .controlColor)).opacity(configuration.isPressed ? (prominent ? 0.75 : 0.6) : 1)))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(prominent ? Color.clear : Color(nsColor: .separatorColor), lineWidth: 1))
                .contentShape(Rectangle())
        }
    }
}
