// The main window's screens: the shared sidebar, Home, New meeting, the live meeting and
// the notes after the call. Settings (Keys, General) are in MWSettings.swift.
import AppKit
import CopilotKit
import SwiftUI
import UniformTypeIdentifiers

struct RootView: View {
    @ObservedObject var m = AppModel.shared
    @ObservedObject var live = AppModel.shared.live
    /// Whether the window follows the recorder and the engine; a picture of it (tests) shows what it was given.
    var follows = true
    var body: some View {
        NavigationSplitView(columnVisibility: $m.sidebar) {
            SidebarView().sidebarGround().navigationSplitViewColumnWidth(min: 230, ideal: 260, max: 340)
        } detail: { page }
        .frame(minWidth: 940, minHeight: 620).looked(ground: false)
        .sheet(isPresented: $m.showShortcuts) { ShortcutsView().looked().cov("app.shortcuts") }
        .alert(m.alertText ?? "", isPresented: Binding(get: { m.alertText != nil }, set: { if !$0 { m.alertText = nil } })) { Button("OK") { m.alertText = nil } }
        .onAppear { if follows { m.appear() } }
    }
    /// The open screen beside the sidebar.
    var page: some View {
        Group {
            switch m.screen ?? .home {
            case .home: HomeView()
            // keyed by the form object, not the folder: a new meeting's first Prepare gives it a folder mid-run, and the view must
            // keep observing the same form (keyed by folder it was rebuilt and its Preparation panel stopped updating)
            case .setup(let dir): let sm = m.setupModel(dir); SetupView(model: sm).id(ObjectIdentifier(sm))
            case .meeting(let dir): if dir == live.callDir { LiveView() } else { DoneView(dir: dir).id(dir) }
            }
        }
        .frame(minWidth: 640, maxWidth: .infinity, maxHeight: .infinity).looked().pageBar()
        // a call that could not be started has no live screen to show it on: it is said on top of every screen
        .safeAreaInset(edge: .top, spacing: 0) {
            if let f = live.faults["call_start"], (f["state"] as? String) == "down" {
                Label("Mimeet could not start on this call, so it has no notes yet. Recording continues. \(f["reason"] as? String ?? "")", systemImage: "exclamationmark.octagon")
                    .font(.callout).foregroundStyle(.red).lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 16).padding(.vertical, 8).background(Color.red.opacity(0.1)).cov("app.call_start_failed")
            }
        }
    }
}

/// A status line led by a small coloured dot (Home's recording line).
struct StatusDotLabel: LabelStyle {
    var color: Color
    func makeBody(configuration: Configuration) -> some View { HStack(spacing: 6) { Circle().fill(color).frame(width: 7, height: 7); configuration.title } }
}

// ---- shared surfaces ----
extension View {
    /// Who said it, as the site draws a line of a call: a bar in their colour down its side. Classic colours the name instead.
    @ViewBuilder func saidBy(_ color: Color) -> some View {
        if Look.isMimeet { self.padding(.leading, 11).overlay(alignment: .leading) { Capsule().fill(color).frame(width: 3) } } else { self }
    }
    /// The chosen row of the sidebar: a shade off its ground, for the page beside it is what is read; Classic leaves it to the Mac.
    @ViewBuilder func chosenRow(_ on: Bool) -> some View {
        if Look.isMimeet {
            self.foregroundStyle(Look.ink).listRowBackground(RoundedRectangle(cornerRadius: 10).fill(on ? Look.chosen : .clear).padding(.horizontal, 10).background(PlainSelection()))
        } else { self }
    }
    @ViewBuilder func sidebarGround() -> some View {
        if Look.isMimeet { self.scrollContentBackground(.hidden).background { Look.side.ignoresSafeArea() } } else { self }
    }
    /// The one text field look (the system's bordered field draws a white box with a grey frame inside a white card in the
    /// light theme): no frame, a soft fill that reads in both themes
    @ViewBuilder func fieldSurface(_ radius: CGFloat = 8, vertical: CGFloat = 6) -> some View {
        let field = self.textFieldStyle(.plain).padding(.horizontal, 10).padding(.vertical, vertical)
        if Look.isMimeet { field.controlGround(radius + 2) } else { field.background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: radius)) }
    }
    /// A raised surface: Liquid Glass on macOS 26 and later (`glass`), a card that stays raised in both themes before it; the site's flat
    /// soft ground in its look.
    /// `typed`: a field or a button, so it has the tone of one.
    @ViewBuilder func surface(_ radius: CGFloat = 12, glass: Bool = false, typed: Bool = false) -> some View {
        if Look.isMimeet {
            if glass || typed { self.background(Look.soft, in: RoundedRectangle(cornerRadius: 16)) }
            else { self.environment(\.onCard, true).background(Look.card, in: RoundedRectangle(cornerRadius: radius + 4)) }
        }
        else if glass, #available(macOS 26.0, *) { self.glassEffect(.regular, in: .rect(cornerRadius: radius)) }
        else { self.background(TS.card, in: RoundedRectangle(cornerRadius: radius)).overlay(RoundedRectangle(cornerRadius: radius).strokeBorder(Color.primary.opacity(0.08))) }
    }
}

/// Mimi's one shape, on the menu bar's 18-pt grid (the icon's round five; one Mimi everywhere, the menu bar's, with a
/// shy smile; the bar's Mimi has a mouth too, or its cut-out eyes read as a snout). Scaled into any square.
enum MimiShape {
    static let grid: CGFloat = 18
    /// Her body: a rounder crown than a plain ellipse, so at 18 pt the top does not read as cut off.
    static func body() -> CGPath {
        let p = CGMutablePath(), x: CGFloat = 1.75, y: CGFloat = 2.25, w: CGFloat = 14.5, h: CGFloat = 14
        p.move(to: CGPoint(x: x + w * 0.5, y: y))
        p.addCurve(to: CGPoint(x: x + w, y: y + h * 0.56), control1: CGPoint(x: x + w * 0.8, y: y), control2: CGPoint(x: x + w, y: y + h * 0.24))
        p.addCurve(to: CGPoint(x: x + w * 0.5, y: y + h), control1: CGPoint(x: x + w, y: y + h * 0.88), control2: CGPoint(x: x + w * 0.79, y: y + h))
        p.addCurve(to: CGPoint(x: x, y: y + h * 0.56), control1: CGPoint(x: x + w * 0.21, y: y + h), control2: CGPoint(x: x, y: y + h * 0.88))
        p.addCurve(to: CGPoint(x: x + w * 0.5, y: y), control1: CGPoint(x: x, y: y + h * 0.24), control2: CGPoint(x: x + w * 0.2, y: y))
        p.closeSubpath(); return p
    }
    /// Two tall oval eyes, their tops at 47 % of the body.
    static let eyes = [CGRect(x: 9 - 3.4 - 1.05, y: 8.83, width: 2.1, height: 2.9), CGRect(x: 9 + 3.4 - 1.05, y: 8.83, width: 2.1, height: 2.9)]
    /// The shy smile under the eyes; `wide` is the menu bar's, wide enough to read at 18 pt.
    static func smile(wide: Bool = false) -> CGPath {
        let p = CGMutablePath(), half: CGFloat = wide ? 1.3 : 0.95, top: CGFloat = wide ? 12.45 : 12.55
        p.move(to: CGPoint(x: 9 - half, y: top)); p.addQuadCurve(to: CGPoint(x: 9 + half, y: top), control: CGPoint(x: 9, y: top + (wide ? 1.15 : 1.0)))
        return p
    }
    static let smileWidth: CGFloat = 0.62, barSmileWidth: CGFloat = 1.05
    static let blush = [CGRect(x: 4.15 - 1.25, y: 13.05 - 0.62, width: 2.5, height: 1.24), CGRect(x: 13.85 - 1.25, y: 13.05 - 0.62, width: 2.5, height: 1.24)]
}

/// Mimi greeting in empty places (no calls yet, nothing found, nothing said yet): the menu bar's Mimi in strawberry with blush
/// and the shy smile, drawn, so it is sharp at any size.
struct MimiView: View {
    var size: CGFloat = 56
    private static let ink = Color(red: 0x2B / 255, green: 0x12 / 255, blue: 0x33 / 255)
    var body: some View {
        Canvas { ctx, sz in
            let k = sz.width / MimiShape.grid; var t = CGAffineTransform(scaleX: k, y: k)
            guard let body = MimiShape.body().copy(using: &t), let smile = MimiShape.smile().copy(using: &t) else { return }
            ctx.fill(Path(body), with: .linearGradient(Gradient(stops: [.init(color: Color(red: 1, green: 0x8F / 255, blue: 0xA6 / 255), location: 0),
                .init(color: Color(red: 1, green: 0x4D / 255, blue: 0x6D / 255), location: 0.45), .init(color: Color(red: 0xD2 / 255, green: 0x1F / 255, blue: 0x4C / 255), location: 1)]),
                startPoint: CGPoint(x: 0, y: 2.25 * k), endPoint: CGPoint(x: 0, y: 16.25 * k)))
            for b in MimiShape.blush { ctx.fill(Path(ellipseIn: b.applying(t)), with: .color(Color(red: 1, green: 0x9E / 255, blue: 0xBB / 255).opacity(0.8))) }
            for e in MimiShape.eyes { ctx.fill(Path(ellipseIn: e.applying(t)), with: .color(Self.ink)) }
            ctx.stroke(Path(smile), with: .color(Self.ink), style: StrokeStyle(lineWidth: MimiShape.smileWidth * k, lineCap: .round))
        }.frame(width: size, height: size).accessibilityHidden(true)
    }
}
/// Mimi for the menu bar, 18 pt high. Off: its outline; on: filled; in a call: filled with an orange dot.
/// Off and on are template images (macOS tints them for the bar); in a call Mimi is drawn in the bar's own ink (`darkBar`: white
/// on a dark bar, black on a light one) so the dot can keep its colour. Its eyes are cut out so it stays recognisable at this size.
@MainActor enum MimiMark {
    enum Look { case off, on, inCall }
    private static var cache: [String: NSImage] = [:]
    static func image(_ look: Look, darkBar: Bool = false) -> NSImage {
        let key = "\(look)-\(look == .inCall && darkBar)"
        if let i = cache[key] { return i }
        let ink = look == .inCall ? (darkBar ? NSColor.white : NSColor.black) : NSColor.black
        // an 18 x 18 square like the system's own marks; the figure sits 1 pt below the middle, where the bar's other icons sit
        // (centred, Mimi sits 1.5 pt higher than its neighbours)
        let size = NSSize(width: 18, height: 18)
        let img = NSImage(size: size, flipped: true) { _ in
            guard let cg = NSGraphicsContext.current?.cgContext else { return false }
            let blob = MimiShape.body(), eyes = MimiShape.eyes, smile = MimiShape.smile(wide: true)
            cg.setFillColor(ink.cgColor); cg.setStrokeColor(ink.cgColor); cg.setLineCap(.round)
            switch look {
            case .off:
                cg.addPath(blob); cg.setLineWidth(1.35); cg.strokePath()
                for e in eyes { cg.fillEllipse(in: e) }
                cg.addPath(smile); cg.setLineWidth(MimiShape.barSmileWidth); cg.strokePath()
            case .on, .inCall:
                cg.addPath(blob); for e in eyes { cg.addEllipse(in: e) }
                cg.fillPath(using: .evenOdd)
                // the mouth cut out, like the eyes: without it the two holes read as a snout
                cg.setBlendMode(.clear); cg.addPath(smile); cg.setLineWidth(MimiShape.barSmileWidth); cg.strokePath(); cg.setBlendMode(.normal)
                if look == .inCall {
                    // the dot sits in the corner with a clear ring around it, so it reads apart from Mimi's head
                    cg.setBlendMode(.clear); cg.fillEllipse(in: CGRect(x: 11.6, y: 0.2, width: 6.4, height: 6.4))
                    cg.setBlendMode(.normal); cg.setFillColor(NSColor.systemOrange.cgColor); cg.fillEllipse(in: CGRect(x: 12.8, y: 1.4, width: 4.0, height: 4.0))
                }
            }
            return true
        }
        img.isTemplate = look != .inCall; cache[key] = img; return img
    }
}

/// An empty place: Mimi, one line, and at most one action.
struct EmptyState<Action: View>: View {
    var text: String
    var size: CGFloat = 52
    @ViewBuilder var action: () -> Action
    var body: some View {
        VStack(spacing: 10) { MimiView(size: size); Text(text).foregroundStyle(.secondary).multilineTextAlignment(.center); action() }
            .frame(maxWidth: .infinity).padding(.vertical, 18)
    }
}
extension EmptyState where Action == EmptyView { init(text: String, size: CGFloat = 52) { self.init(text: text, size: size) { EmptyView() } } }

// ---- sidebar ----
struct SidebarView: View {
    @ObservedObject var m = AppModel.shared
    @AppStorage("sidebar.showAllPast") private var showAllPast = false
    var body: some View {
        List(selection: $m.screen) {
            Label { Text("Home") } icon: { Image(systemName: "house") }.fontWeight(Look.isMimeet ? .semibold : nil).tag(Screen.home).chosenRow(m.screen ?? .home == .home)
            let notHeld = m.notHeld, held = Set(notHeld.map(\.id))
            let now = m.items.filter { $0.kind == .live }, up = m.items.filter { $0.kind == .pending && !held.contains($0.id) }.sorted { ($0.start ?? .distantPast) < ($1.start ?? .distantPast) }
            let past = m.items.filter { $0.kind == .past }
            if !now.isEmpty { Section("Now") { ForEach(now) { row($0).tag(Screen.meeting($0.id)).chosenRow(m.screen == .meeting($0.id)) } } }
            // an empty section is not shown: Home says what to do when there is nothing yet
            if !up.isEmpty { Section("Upcoming") {
                ForEach(up) { it in row(it).tag(Screen.setup(it.id)).chosenRow(m.screen == .setup(it.id)).cov("sidebar.upcoming_row")
                    .contextMenu {
                        Button("Start Now") { m.screen = .setup(it.id); Task { await m.startNow(m.setupModel(it.id)) } }
                        Button("Move to Trash") { m.alertText = m.deleteMeeting(it.id) }
                    } }
            } }
            // a meeting whose time passed with no call is not "upcoming" any more
            if !notHeld.isEmpty {
                Section("Not held") {
                    ForEach(notHeld) { it in row(it).tag(Screen.setup(it.id)).chosenRow(m.screen == .setup(it.id)).cov("sidebar.not_held_row")
                        .contextMenu {
                            Button("Start Now") { m.screen = .setup(it.id); Task { await m.startNow(m.setupModel(it.id)) } }
                            Button("Move to Trash") { m.alertText = m.deleteMeeting(it.id) }
                        } }
                    Button("Clear All") { m.alertText = m.clearNotHeld() }.buttonStyle(.borderless).font(.callout).foregroundStyle(.secondary).help("Move these meetings to the Trash").cov("sidebar.clear_not_held")
                }
            }
            // finished calls leave the list by themselves (as finished work does in Claude's own app): Past keeps the ones that still
            // ask something of the person; the rest are one click away and findable by asking on Home
            let open = past.filter(\.needsYou), rest = past.count - open.count
            if !past.isEmpty { Section("Past") {
                ForEach(showAllPast ? Array(past.prefix(200)) : open) { it in row(it).tag(Screen.meeting(it.id)).chosenRow(m.screen == .meeting(it.id)).cov("sidebar.past_row")
                    .contextMenu { Button("Move to Trash") { m.alertText = m.deleteMeeting(it.id) } } }
                if rest > 0 {
                    Button(showAllPast ? "Show Only Calls That Need You" : "\(rest) earlier call\(rest == 1 ? "" : "s"), all done") { showAllPast.toggle() }
                        .buttonStyle(.borderless).font(.callout).foregroundStyle(.secondary).cov("sidebar.past_more")
                }
            } }
        }
        .listStyle(.sidebar)
        .toolbar {
            ToolbarItem { Button { SettingsWindow.shared.show() } label: { Image(systemName: "gearshape") }.buttonStyle(.automatic).help("Settings and keys (⌘,)") }.flat()
            ToolbarItem { Button { m.newMeeting() } label: { Image(systemName: "square.and.pencil") }.buttonStyle(.automatic).help("New Meeting (⌘N)").cov("sidebar.new") }.flat()
        }
    }
    func row(_ it: MeetingItem) -> some View {
        HStack(spacing: 10) {
            Circle().fill(color(it.dot)).frame(width: 8, height: 8)
            VStack(alignment: .leading, spacing: 1) {
                Text(it.title).fontWeight(Look.isMimeet ? .semibold : nil).lineLimit(1)
                HStack(spacing: 4) {
                    ItemSub(it: it).font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
                    Spacer(minLength: 2)
                    if let cost = it.spendUSD { Text(Fmt.usd(cost)).font(.caption.monospacedDigit()).foregroundStyle(.secondary) }
                    else if it.spendState == "running" || it.spendState == "waiting_retry" { Text("Cost updating").font(.subheadline).foregroundStyle(.secondary) }
                    if it.spendUnsure { Circle().fill(Color.orange).frame(width: 6, height: 6).help("The spend breakdown contains estimated, lost, or unpriced usage.") }
                }
            }
        }.padding(.vertical, 2)
    }
    func color(_ d: Dot) -> Color { switch d { case .ready: .green; case .draft: .orange; case .live: Look.recording; case .past: Look.isMimeet ? Look.them : Color(nsColor: .tertiaryLabelColor) } }
}

// ---- 1 · Home ----
struct HomeView: View {
    @ObservedObject var m = AppModel.shared
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                // a part that stopped is said with its restart, not as a dead "Recording unavailable"
                if !m.partsDown.isEmpty {
                    HStack(spacing: 12) {
                        Image(systemName: "exclamationmark.octagon").foregroundStyle(.red)
                        Text("Not running: the \(m.partsDown.joined(separator: " and the ")). Calls are not recorded until it is back.")
                        Spacer()
                        Button("Restart") { for p in m.partsDown { kickstart(p == "recorder" ? "capture" : "engine") } }.cov("home.restart_parts")
                    }.padding(12).background(Color.red.opacity(0.1), in: RoundedRectangle(cornerRadius: 12))
                }
                if !m.keyLines.isEmpty { keysBanner }
                if m.voiceReady && !TranslationTip.seen { TranslationTip() }
                else if m.voiceReady && m.liveDir == nil && SpeakAsTip.due { SpeakAsTipView() }
                UpdateNotice(inCall: m.liveDir != nil)
                // One hierarchy. Ask your meetings first, one way to start a
                // call and one to plan one, then what is coming and what just happened
                VStack(alignment: .leading, spacing: 4) {
                    Text(Fmt.longDay(m.now)).font(.callout).foregroundStyle(.secondary)
                    Look.heading(greeting, 26, classic: .system(size: 28, weight: .bold))
                }
                if let live = currentMeeting { currentCallReturn(live) }
                LibraryAskBox()
                VStack(alignment: .leading, spacing: 8) {
                    HStack(alignment: .center, spacing: 10) {
                        Button { Task { await m.startBlank() } } label: { Label("Start Now", systemImage: "record.circle") }
                            .mainButton().controlSize(.large).frame(height: 32)
                            .help("Start a meeting now: records your microphone and this Mac's sound, in any call app").cov("home.start_blank")
                        sayBox
                    }
                    Label(m.recording.sub.isEmpty ? m.recording.text : "\(m.recording.text): \(m.recording.sub.prefix(1).lowercased() + m.recording.sub.dropFirst())", systemImage: "circle.fill")
                        .labelStyle(StatusDotLabel(color: m.recording.on ? Look.recording : Color(nsColor: .tertiaryLabelColor))).font(.subheadline).foregroundStyle(.secondary).cov("home.recording_line")
                    if !m.sayNote.isEmpty { Text(m.sayNote).font(.callout).foregroundStyle(.secondary).cov("home.say_note") }
                }
                VStack(alignment: .leading, spacing: 10) {
                    Look.heading("Upcoming", 17, classic: .headline)
                    ForEach(preparedSoon) { it in prepared(it) }
                    if preparedSoon.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 10) {
                        Image(systemName: "calendar").foregroundStyle(.secondary)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(CalendarPrep.shared.healthText).foregroundStyle(.secondary)
                            if let feedback = CalendarPrep.shared.accessFeedback {
                                Text(feedback).foregroundStyle(.orange).font(.subheadline)
                            }
                        }
                        Spacer()
                        Button(CalendarPrep.enabled ? "Refresh" : "Use My Calendar") {
                            Task {
                                if CalendarPrep.enabled { await CalendarPrep.shared.tick() }
                                else { _ = await CalendarPrep.shared.turnOn() }
                                m.refresh(force: true)
                            }
                        }.cov("home.use_calendar")
                    }.font(.callout)
                    if CalendarPrep.shared.heldCount > 0 {
                        HStack(spacing: 10) {
                            Image(systemName: "calendar.badge.exclamationmark").foregroundStyle(.secondary)
                            Text("\(CalendarPrep.shared.heldCount) prep item\(CalendarPrep.shared.heldCount == 1 ? " is" : "s are") held because the event was missing from the latest Mac Calendar check. Nothing was deleted; it returns if the same event reappears.").foregroundStyle(.secondary)
                            Spacer()
                            Button("Open Held Folder") { CalendarPrep.shared.openHeldDirectory() }.cov("home.calendar_held")
                        }.font(.callout)
                    }
                    }.padding(12).surface(12)
                    }
                }
                owedCard
                recentSection
            }.padding(.horizontal, 36).padding(.vertical, 28).frame(maxWidth: 780, alignment: .leading).frame(maxWidth: .infinity)
        }
        .navigationTitle("")
    }
    var greeting: String {
        let h = Calendar.current.component(.hour, from: m.now)
        let part = h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening"
        let name = Config.names.first.map { $0.prefix(1).uppercased() + $0.dropFirst() } ?? ""
        return name.isEmpty ? part : "\(part), \(name)"
    }
    /// The last calls, newest first, one line each; Mimi when there is none yet.
    @ViewBuilder var recentSection: some View {
        let past = Array(m.items.filter { $0.kind == .past }.prefix(5))
        VStack(alignment: .leading, spacing: 10) {
            Look.heading("Recent", 17, classic: .headline)
            if past.isEmpty { EmptyState(text: "No calls yet. When a call starts in any app, Mimeet asks to record it.").surface(12).cov("home.recent_empty") }
            else {
                VStack(spacing: 0) {
                    ForEach(Array(past.enumerated()), id: \.element.id) { n, it in
                        if n > 0 { RowThread() }
                        Button { m.screen = .meeting(it.id) } label: {
                            HStack(spacing: 10) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(it.title).foregroundStyle(.primary)
                                    Text(lastLine(it.id)).font(.subheadline).foregroundStyle(.secondary).cov("home.recent_line", text: lastLine(it.id))
                                }
                                Spacer()
                                ItemSub(it: it).font(.subheadline).foregroundStyle(Look.quiet).lineLimit(1)
                                Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(Look.quiet)
                            }.padding(.horizontal, 12).padding(.vertical, 9).contentShape(Rectangle())
                        }.buttonStyle(.plain).cov("home.recent_row")
                    }
                }.surface(12)
            }
        }
    }
    var currentMeeting: MeetingItem? { m.items.first { $0.kind == .live } }
    @ViewBuilder func currentCallReturn(_ live: MeetingItem) -> some View {
        Group {
            HStack(spacing: 14) {
                VStack(alignment: .leading, spacing: 4) {
                    Label("Current call", systemImage: "waveform").font(.callout).foregroundStyle(.secondary)
                    Look.heading(live.title, 18, classic: .title3.weight(.semibold))
                    if !live.sub.isEmpty { ItemSub(it: live).font(.callout).foregroundStyle(.secondary) }
                }
                Spacer(minLength: 8)
                Button("Return to Call") { m.screen = .meeting(live.id) }.mainButton().cov("home.current_call")
            }.frame(maxWidth: .infinity, alignment: .leading).padding(14)
        }.surface(12)
    }
    // one field instead of a form: who, when and what for, typed or dictated
    @FocusState private var sayFocused: Bool
    var sayBox: some View {
        HStack(alignment: .center, spacing: 8) {
            TextField("Plan a meeting: who, when, what for?", text: $m.sayText, axis: .vertical)
                .lineLimit(1...4).textFieldStyle(.plain).focused($sayFocused).onSubmit { Task { await m.prepareFromSentence() } }.disabled(m.sayBusy)
                .help("Example: Thursday 3 pm with Anna from the Fund about pricing, use the October report.")
                .cov("home.say")
            DictateButton(field: "home.say", text: $m.sayText) { sayFocused = true }.cov("home.say_mic")
            if m.sayBusy { ProgressView().controlSize(.small) }
            else {
                Button { Task { await m.prepareFromSentence() } } label: { Image(systemName: "arrow.up.circle.fill").font(.system(size: 20)) }
                    .buttonStyle(.plain).foregroundStyle(m.sayText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? Color.secondary.opacity(0.5) : Look.accent)
                    .disabled(m.sayText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .help("Describe a meeting to prepare it (a question goes to Ask your meetings)").accessibilityLabel("Send")
                    .cov("home.send_sentence")
            }
        }
        .padding(.horizontal, 12).frame(minHeight: 32).surface(12, typed: true)
    }
    /// Meetings prepared for the next week, nearest first: each one as what the copilot did, with one line to correct it.
    var preparedSoon: [MeetingItem] {
        m.items.filter { $0.kind == .pending && ($0.start ?? .distantPast) > m.now.addingTimeInterval(-1800) && ($0.start ?? .distantFuture) < m.now.addingTimeInterval(7 * 86400) }
            .sorted { ($0.start ?? .distantFuture) < ($1.start ?? .distantFuture) }
    }
    @ViewBuilder func prepared(_ it: MeetingItem) -> some View {
        let s = Meetings.setupFor(it.id), steps = SetupModel.stepsFrom(it.id), sm = m.setupModel(it.id)
        let who = s.people.map { $0.org.isEmpty ? $0.name : "\($0.name) (\($0.org))" }.joined(separator: ", ")
        let files = s.materials.map { ($0 as NSString).lastPathComponent }
        let check = steps.first { $0.id == "check" }
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Look.heading(it.title, 19, classic: .title2.weight(.semibold))
                Text("\(Fmt.dayTime(s.start)) · \(CallApp.by(s.app).label)\(CalendarPrep.shared.isFromCalendar(it.id) ? " · from your calendar" : "")").foregroundStyle(.secondary)
                Spacer()
                Button("Start Now") { m.screen = .setup(it.id); Task { await m.startNow(sm) } }.disabled(sm.running).help("Starts this meeting now: records your microphone and this Mac's sound. A call already running takes this meeting.").cov("home.prepared_start_now")
                Button("Edit Details") { m.screen = .setup(it.id) }
            }
            Text([who.isEmpty ? nil : "With \(who).", s.goal.isEmpty ? nil : "Goal: \(s.goal)" + (".!?".contains(s.goal.last ?? ".") ? "" : "."),
                  files.isEmpty ? "No files found yet: name them in a correction, or drop them in Edit details." : "Files: \(files.prefix(4).joined(separator: ", "))\(files.count > 4 ? " and \(files.count - 4) more" : "")."].compactMap { $0 }.joined(separator: " "))
                .fixedSize(horizontal: false, vertical: true)
            if let b = m.briefs[it.id] { briefing(b) }
            if sm.running { HStack(spacing: 6) { ProgressView().controlSize(.small); Text("Preparing…").foregroundStyle(.secondary) } }
            // Home says only what needs the person: a real problem in red, else ready; notes (no files, no goal, a missing key the banner
            // already names) stay in the meeting's Preparation panel
            else if let c = check, c.state == .fail {
                HStack {
                    Label(c.detail.first ?? c.text, systemImage: "exclamationmark.circle").font(.callout).foregroundStyle(.red)
                    if c.detail.contains(where: { $0.hasPrefix("Recorder: recording is off") }) { Button("Turn On Recording") { m.turnOnRecordingFor(it.id) }.cov("home.turn_on_recording") }
                }
            }
            else if check?.state == .ok || check?.state == .warn { Label("Ready. It starts with the call, or click Start Now.", systemImage: "checkmark.circle").font(.callout).foregroundStyle(.green) }
            TextField("To correct it: “it's Wednesday, not Thursday”, “also Mark from finance”, “use the budget sheet”", text: Binding(get: { m.corrections[it.id] ?? "" }, set: { m.corrections[it.id] = $0 }), axis: .vertical)
                .lineLimit(1...3).textFieldStyle(.plain).padding(.horizontal, 10).padding(.vertical, 7).background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 8)).onSubmit { Task { await m.correct(it.id) } }.disabled(sm.running).cov("home.correct")
        }
        .padding(16).surface(12).cov("home.prepared")
    }
    /// The briefing: per person what the person owes them, what they owe the person, what is open, what the person knows about them; then
    /// what they will likely ask, with the person's answer. Only lines that have something; nothing for a first meeting but that fact.
    @ViewBuilder func briefing(_ b: [String: Any]) -> some View {
        let ppl = b["people"] as? [[String: Any]] ?? []
        let first = { (n: String) in String(n.split(separator: " ").first ?? Substring(n)) }
        let what = { (o: [String: Any]) in (o["what"] as? String ?? "") + dueParen(o["when"] as? String) }
        let lines: [(String, String)] = ppl.flatMap { p -> [(String, String)] in
            let n = first(p["name"] as? String ?? "")
            if (p["meetings"] as? Int ?? 0) == 0 { return [("person.crop.circle.badge.plus", "First meeting with \(n).")] }
            return (p["you_owe"] as? [[String: Any]] ?? []).prefix(2).map { ("arrow.up.right", "You owe \(n): \(what($0))") }
                + (p["they_owe"] as? [[String: Any]] ?? []).prefix(2).map { ("arrow.down.left", "\(n) owes you: \(what($0))") }
                + (p["open"] as? [String] ?? []).prefix(1).map { ("questionmark.bubble", "Still open with \(n): \($0)") }
                + (p["notes"] as? [String] ?? []).prefix(1).map { ("person.text.rectangle", "\(n): \($0)") }
        }
        // a promise to the group shows once, not once per person
        let unique = lines.reduce(into: [(String, String)]()) { acc, l in if !acc.contains(where: { $0.1.split(separator: ":").dropFirst().joined(separator: ":") == l.1.split(separator: ":").dropFirst().joined(separator: ":") && l.1.hasPrefix("You owe") && $0.1.hasPrefix("You owe") }) { acc.append(l) } }
        if !unique.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(unique.prefix(8).enumerated()), id: \.offset) { _, l in Label(l.1, systemImage: l.0).font(.callout).fixedSize(horizontal: false, vertical: true) }
            }.cov("home.briefing")
        }
    }
    /// Rows shown before "and N more".
    static let owedShown = 6
    /// What other people promised the person and have not delivered (ticked off), newest first; Done ticks it in that call's notes, Clear
    /// All ticks every item, and either can be undone for a few seconds (an undo, not a confirmation: Apple's guidance for actions
    /// that can be reversed).
    @ViewBuilder var owedCard: some View {
        if !m.owed.isEmpty || !m.owedCleared.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .firstTextBaseline) {
                    Look.heading("Owed to You", 17, classic: .headline)
                    Spacer()
                    if m.owed.count > 1 { Button("Clear All") { m.markOwedDone(m.owed) }.controlSize(.small).cov("home.owed_clear_all") }
                }
                if !m.owedCleared.isEmpty {
                    HStack(spacing: 8) {
                        Text(m.owedCleared.count == 1 ? "Marked done." : "\(m.owedCleared.count) marked done.").foregroundStyle(.secondary)
                        Button("Undo") { m.undoOwed() }.controlSize(.small).cov("home.owed_undo")
                    }.font(.subheadline)
                }
                if !m.owed.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(Array(m.owed.prefix(Self.owedShown).enumerated()), id: \.offset) { _, o in
                        HStack(alignment: .firstTextBaseline) {
                            VStack(alignment: .leading, spacing: 1) {
                                Text("\(o["who"] as? String ?? ""): \(o["what"] as? String ?? "")\(dueText(o["when"] as? String))")
                                Text("\(o["meeting"] as? String ?? "") · \(Fmt.isoDay(o["date"] as? String ?? ""))").font(.subheadline).foregroundStyle(.secondary)
                            }
                            Spacer()
                            Button("Done") { m.markOwedDone([o]) }.controlSize(.small).cov("home.owed_done")
                        }
                    }
                    if m.owed.count > Self.owedShown { Text("and \(m.owed.count - Self.owedShown) more").font(.subheadline).foregroundStyle(.secondary) }
                }.frame(maxWidth: .infinity, alignment: .leading).padding(14).surface(12)
                }
            }.cov("home.owed")
        }
    }
    /// What is off for want of a key, in the engine's one set of words (keys/capabilities.ts), and the one way to fix it.
    var keysBanner: some View {
        KeysNotice(lines: m.keyLines, compact: false).cov("home.keys_missing")
    }
    var upcoming: MeetingItem? {
        m.items.filter { $0.kind == .pending && ($0.start ?? .distantPast) > m.now.addingTimeInterval(-1800) }.min { ($0.start ?? .distantFuture) < ($1.start ?? .distantFuture) }
    }
    func lastLine(_ dir: String) -> String {
        guard let aj = readJSON(dir + "/after.json") else {
            let now = Meetings.notesNow(dir, callId: readJSON(dir + "/call.json")?["call_id"] as? String ?? "").last ?? "no notes"
            return now.prefix(1).uppercased() + now.dropFirst()
        }
        let done = Meetings.ticks(dir); let names = Set(Config.names.map { $0.lowercased() } + ["you", "me"])
        let mine = (aj["actions"] as? [[String: Any]] ?? []).enumerated().filter { names.contains(($0.element["who"] as? String ?? "").lowercased()) && !done.contains($0.offset) }.count
        var notes = 0; if case .saved(let s) = PeopleNotes.state(dir) { notes = s.filter { !$0.undone }.count }
        return "\(mine) promise\(mine == 1 ? "" : "s") to keep · \(notes) people note\(notes == 1 ? "" : "s") saved"
    }
}

/// What is off or slower for want of a key: one line and the one way to fix it; the engine's own sentences, one per missing key, open
/// on click (the full list, one line per function, is too much to read first).
struct KeysNotice: View {
    let lines: [String]
    let compact: Bool
    @State private var open = false
    var body: some View {
        HStack(alignment: .top, spacing: compact ? 10 : 12) {
            Image(systemName: "key.fill").foregroundStyle(.orange).padding(.top, compact ? 0 : 2)
            VStack(alignment: .leading, spacing: compact ? 3 : 4) {
                HStack(spacing: 8) {
                    Text("Some features are off or slower until keys are added.").fixedSize(horizontal: false, vertical: true)
                    Button(open ? "Hide Details" : "Show Details") { open.toggle() }.buttonStyle(.link)
                }
                if open { ForEach(lines, id: \.self) { Text($0).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) } }
            }.font(compact ? .callout : .body)
            Spacer(minLength: 8)
            Button("Add Keys") { SettingsWindow.shared.show(.keys) }.controlSize(compact ? .small : .regular)
        }
        .padding(.horizontal, compact ? 20 : 12).padding(.vertical, compact ? 8 : 12)
        .background(Color.orange.opacity(compact ? 0.08 : 0.12), in: RoundedRectangle(cornerRadius: compact ? 0 : 12))
    }
}

/// A note on Home about translation, until the person answers it.
struct HomeTip: View {
    let title: String, text: String, id: String
    let answered: () -> Void
    @State private var gone = false
    var body: some View {
        if !gone {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: "character.bubble").foregroundStyle(Look.isMimeet ? Look.accent : .blue).padding(.top, 2)
                VStack(alignment: .leading, spacing: 4) {
                    Text(title).fontWeight(.medium)
                    Text(text).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 8)
                Button("Not Now") { answer() }.cov("\(id).not_now")
                Button("Open Translation") { answer(); SettingsWindow.shared.show(.voiceOut) }.mainButton().cov("\(id).open")
            }.padding(12).background(Look.tip, in: RoundedRectangle(cornerRadius: 12)).cov(id)
        }
    }
    private func answer() { answered(); gone = true }
}
/// After a call in which Listen as worked: the other direction, and the one thing it needs.
struct SpeakAsTipView: View {
    var body: some View {
        HomeTip(title: "The other side can hear you in their language, too.",
                text: "Turn on Speak as in a call. It needs a virtual microphone, which Settings › Translation sets up.",
                id: "home.speak_as_tip", answered: SpeakAsTip.done)
    }
}
/// Once the keys translation needs are in, Home says once how a call is translated and what Speak as needs (otherwise
/// nobody finds it).
struct TranslationTip: View {
    /// per app folder: a test stand's folder is new each run, the person's is one (a test never hides the tip from the person)
    static let key = "tip.translation.seen:" + Paths.mc
    static var seen: Bool { UserDefaults.standard.bool(forKey: key) }
    var body: some View {
        HomeTip(title: "Voice translation is ready.",
                text: "When the other side speaks another language, the call\u{2019}s window offers Listen as: you hear them in yours. Speak as lets them hear you in theirs; it also needs a virtual microphone, which Settings › Translation sets up.",
                id: "home.translation_tip") { UserDefaults.standard.set(true, forKey: TranslationTip.key) }
    }
}

// ---- 2 · New meeting ----
struct SetupView: View {
    @ObservedObject var model: SetupModel
    @State private var dropping = false
    // one column, as macOS's own pages are: the title, one status line and the
    // actions on top; the details in a grouped form below (the system look, the same in light and dark).
    var body: some View {
        VStack(spacing: 0) {
            header.padding(.top, 16).padding(.bottom, 4)
            Form { formSections }.formStyle(.grouped).scrollContentBackground(.hidden)
                .frame(maxWidth: 760).frame(maxWidth: .infinity)
        }
        .onChange(of: model.s) { _, _ in model.changed() }
        .navigationTitle("").toolbar { setupToolbar }
    }

    var header: some View {
        VStack(alignment: .leading, spacing: 6) {
            TextField("Meeting title", text: $model.s.title).textFieldStyle(.plain).font(.system(size: 26, weight: .bold)).cov("setup.title")
            status
            if !model.message.isEmpty { Text(model.message).font(.callout).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true) }
        }.padding(.horizontal, 20).frame(maxWidth: 760, alignment: .leading).frame(maxWidth: .infinity)
    }
    /// Start Now and the More menu in the window toolbar.
    @ToolbarContentBuilder var setupToolbar: some ToolbarContent {
        let live = AppModel.shared.liveWithoutMeeting && model.dir == nil
        ToolbarItemGroup(placement: .primaryAction) {
            if live {
                // a call is on and has no meeting: what the person is writing is for this call
                Button { useForCall() } label: { Label("Use for This Call", systemImage: "record.circle") }.mainButton().disabled(model.running).cov("setup.use_for_call")
            } else {
                Button { useForCall() } label: { Label("Start Now", systemImage: "record.circle") }.labelStyle(.titleAndIcon).mainButton().disabled(model.running)
                    .help("Use this meeting for the call you are in or are joining now, in any app; this call is recorded").cov("setup.start_now")
            }
            Menu {
                if model.dir == nil { Button("Discard") { AppModel.shared.discardDraft() }.disabled(model.running).help("Drop this form and open a blank one").cov("setup.discard") }
                else { Button("Move to Trash") { if let d = model.dir { model.message = AppModel.shared.deleteMeeting(d) ?? "" } }.disabled(model.running).help("Delete this meeting; it can be put back from the Trash in Finder").cov("setup.delete") }
            } label: { Image(systemName: "ellipsis") }.menuIndicator(.hidden).help("More")
        }.flat()
    }

    // One line, not a checklist: what it is doing
    // while it works, the one thing that stops the meeting with its fix, or Ready. The form saves itself: no Prepare button.
    @ViewBuilder var status: some View {
        let fail = model.steps.first { $0.state == .fail }, working = model.steps.first { $0.state == .running }
        Group {
            if model.running { HStack(spacing: 6) { ProgressView().controlSize(.small); Text(working?.text ?? "Saving…").foregroundStyle(.secondary) } }
            else if model.dir == nil { Label("Type what you know. It saves automatically.", systemImage: "square.and.pencil").foregroundStyle(.secondary) }
            else if let f = fail {
                HStack(spacing: 10) {
                    Label(f.detail.first ?? f.text, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
                    if let d = model.dir, f.detail.contains(where: { $0.hasPrefix("Recorder: recording is off") }) { Button("Turn On Recording") { AppModel.shared.turnOnRecordingFor(d) }.controlSize(.small) }
                    if f.needsKeys { Button("Add the Key") { SettingsWindow.shared.show(.keys) }.controlSize(.small) }
                }
            } else { Label("Ready. The meeting opens when the call starts.", systemImage: "checkmark.circle.fill").foregroundStyle(.green) }
        }.font(.callout).cov("setup.preparation")
    }

    @ViewBuilder var formSections: some View {
        Section {
            DatePicker("When", selection: $model.s.start, displayedComponents: [.date, .hourAndMinute]).datePickerStyle(.compact).cov("setup.start")
            Picker("Length", selection: $model.s.lengthMin) { ForEach(Setup.lengths, id: \.self) { Text("\($0) min").tag($0) } }
            Picker("Call app", selection: $model.s.app) { ForEach(CallApp.all) { Text($0.label).tag($0.id) } }
        }
        Section {
            ForEach($model.s.people) { $p in
                HStack(spacing: 10) {
                    Text(String(p.name.prefix(1)).uppercased()).font(.callout.weight(.semibold)).foregroundStyle(.white)
                        .frame(width: 28, height: 28).background(Circle().fill(Color.orange.gradient)).accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 1) {
                        TextField("Name", text: $p.name, prompt: Text("Name")).labelsHidden().textFieldStyle(.plain).fontWeight(.medium)
                        HStack(spacing: 12) {
                            TextField("Role", text: $p.role, prompt: Text("Role")).labelsHidden().textFieldStyle(.plain)
                            TextField("Organization", text: $p.org, prompt: Text("Organization")).labelsHidden().textFieldStyle(.plain)
                        }.font(.subheadline).foregroundStyle(.secondary)
                    }
                    Button { model.s.people.removeAll { $0.id == p.id } } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(.tertiary) }.buttonStyle(.borderless).help("Remove")
                }
            }
            Button { model.s.people.append(Person()) } label: { Label("Add Person", systemImage: "plus") }.buttonStyle(.borderless).cov("setup.add_person")
        } header: { Text("People") }
        Section {
            TextField("What you want from this meeting", text: $model.s.goal, prompt: Text("What you want from this meeting"), axis: .vertical).labelsHidden().textFieldStyle(.plain).lineLimit(2...6)
        } header: { Text("Goal") }
        Section { materials } header: { Text("Files") } footer: { Text("Mimeet reads these before the call, so Ask and the notes can use them: PDFs, documents, text and folders.").font(.subheadline).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading) }
    }

    @ViewBuilder var materials: some View {
        ForEach(model.s.materials, id: \.self) { p in
            HStack(spacing: 10) {
                Image(systemName: isDir(p) ? "folder.fill" : "doc.text.fill").foregroundStyle(Look.accent)
                VStack(alignment: .leading, spacing: 1) {
                    Text((p as NSString).lastPathComponent)
                    Text(MW.tilde((p as NSString).deletingLastPathComponent)).font(.subheadline).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                }
                if !exists(p) { Text("not found").font(.subheadline).foregroundStyle(.red) }
                Spacer()
                Button { model.s.materials.removeAll { $0 == p } } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(.tertiary) }.buttonStyle(.borderless).help("Remove")
            }
        }
        HStack(spacing: 10) {
            Image(systemName: "tray.and.arrow.down").foregroundStyle(.secondary)
            Text("Drop files or folders here").foregroundStyle(.secondary).cov("setup.materials_drop")
            Spacer()
            Button("Choose Files…") { choose() }
        }
        .padding(.vertical, 6)
        .background(dropping ? Look.accent.opacity(0.12) : Color.clear, in: RoundedRectangle(cornerRadius: 6))
        .onDrop(of: [.fileURL], isTargeted: $dropping) { providers in
            for pr in providers { _ = pr.loadObject(ofClass: URL.self) { url, _ in if let u = url { DispatchQueue.main.async { MainActor.assumeIsolated { add(u.path) } } } } }
            return true
        }
    }
    func useForCall() { Task { await AppModel.shared.startNow(model) } }
    func isDir(_ p: String) -> Bool { var d: ObjCBool = false; return FileManager.default.fileExists(atPath: p, isDirectory: &d) && d.boolValue }
    func add(_ p: String) { if !model.s.materials.contains(p) { model.s.materials.append(p) } }
    func choose() {
        if let picked = TestStandIns.pickedFiles() { for u in picked { add(u.path) }; return }
        let o = NSOpenPanel(); o.canChooseFiles = true; o.canChooseDirectories = true; o.allowsMultipleSelection = true; o.prompt = "Add"
        if o.runModal() == .OK { for u in o.urls { add(u.path) } }
    }
}

// ---- 3 · The live meeting ----
/// A meeting's second line; in a live call's line the clock ticks each second on its own (so no clock
/// waits for the window's 2-second refresh).
struct ItemSub: View {
    let it: MeetingItem
    var body: some View {
        if it.kind == .live, let start = it.start {
            // the clock's text is readable by the window checks (it must move every second wherever a live call is shown)
            TimelineView(.periodic(from: .now, by: 1)) { tl in let t = Self.ticking(it.sub, since: start, now: tl.date); Text(t).cov("live.clock", text: t) }
        } else { Text(it.sub) }
    }
    /// The last part of "Recording · Chrome · 1:23" is the clock: it is replaced by the time now.
    static func ticking(_ sub: String, since start: Date, now: Date) -> String {
        var parts = sub.components(separatedBy: " · ")
        guard parts.count >= 2, let last = parts.last, last.contains(":") else { return sub }
        parts[parts.count - 1] = Fmt.clock(Int(max(0, now.timeIntervalSince(start)))); return parts.joined(separator: " · ")
    }
}
/// The live call's files, read at most once a second (they change when the call ends or a recording by hand takes on its app), not on
/// every redraw: otherwise each transcript row would read and parse them.
final class CallFileCache { var dir = ""; var at = Date.distantPast; var json: [String: Any] = [:]; var setupAt = Date.distantPast; var setup: Setup? = nil; var title = ""; var titleAt = Date.distantPast }
struct LiveView: View {
    @ObservedObject var m = AppModel.shared
    @ObservedObject var live = AppModel.shared.live
    @State private var cache = CallFileCache()
    /// the call's clock: once a second
    @State private var clock = Date()
    /// The call's pane is narrow (the window near its smallest size): the translation menus take their names above them, so Stop
    /// Recording stays in the toolbar instead of falling into its overflow.
    @State private var narrow = false
    var dir: String { live.callDir ?? "" }
    var cj: [String: Any] {
        if cache.dir != dir || Date().timeIntervalSince(cache.at) >= 1 { cache.json = readJSON(dir + "/call.json") ?? [:]; cache.dir = dir; cache.at = Date(); cache.setupAt = .distantPast }
        return cache.json
    }
    var setup: Setup? {
        if cache.dir != dir || Date().timeIntervalSince(cache.setupAt) >= 1 { cache.setup = Meetings.loadSetup(dir); cache.setupAt = Date() }
        return cache.setup
    }
    @State private var toldCall = ""
    /// The recording began without the "Record this call?" window, which has the same sentence, and nobody has told the others yet.
    private func showsTellOthers(callID: String) -> Bool {
        return m.captureState == "capturing" && TellOthers.enabled && toldCall != callID && !TellOthers.isDone(callID: callID)
            && !live.transcript.contains { $0.channel == TLine.notice }
    }
    /// one timer for the window's life: a publisher made inside `body` was made again at every redraw
    private static let secondTick = Timer.publish(every: 1, on: .main, in: .common).autoconnect()
    var body: some View {
        VStack(spacing: 0) {
            statusStrip
            // what is off in this call for want of a key, in the engine's words (keys/capabilities.ts), both builds
            if !live.capabilityLines.isEmpty {
                KeysNotice(lines: live.capabilityLines, compact: true).cov("live.keys_missing")
            }
            // what the call needs from the person, said once, with its one click
            if m.captureState == "off" {
                let transcriptSize = (try? FileManager.default.attributesOfItem(atPath: dir + "/live/transcript.jsonl")[.size]) as? NSNumber
                let hasTranscript = (transcriptSize?.intValue ?? 0) > 0
                HStack {
                    Label(hasTranscript ? "Recording is paused. The transcript so far is kept." : "Recording is off. Resume to get a transcript.", systemImage: "mic.slash").foregroundStyle(TS.caution)
                    Spacer()
                }.padding(.horizontal, 20).padding(.vertical, 8).background(Color.orange.opacity(0.1)).cov("live.not_recording")
            }
            if let id = cj["call_id"] as? String, showsTellOthers(callID: id) {
                HStack {
                    Label("Tell the others: \u{201c}\(TellOthers.recording)\u{201d}", systemImage: "person.wave.2").textSelection(.enabled)
                    CopySentence { TellOthers.recording }.cov("live.tell_others_copy")
                    Spacer()
                    Button("Done") { TellOthers.done(callID: id); toldCall = id }.controlSize(.small).cov("live.tell_others_done")
                }.strip().cov("live.tell_others")
            }
            if let offer = live.offer { TranslationOfferBar(live: live, offer: offer) }
            if live.room.on, !live.room.settled, let id = cj["call_id"] as? String { RoomQuestion(room: live.room, callID: id) { live.send($0) } }
            if let g = m.guess(forLive: dir) {
                HStack {
                    Label("Is this “\(g.title)” (\(Fmt.dayTime(g.start ?? m.now)))?", systemImage: "questionmark.circle")
                    Spacer()
                    Button("Use It") { Task { await m.startNow(m.setupModel(g.id), record: false) } }.cov("live.use_guess")
                }.strip().cov("live.guess")
            }
            if !Look.isMimeet { Divider() }
            // the reply is what the person reads, the transcript is where the person checks a mishearing (a fixed-width answer
            // column leaves the reply tall and narrow at larger text): the answer column takes 58 % of the
            // width, never under 420 pt, the transcript keeps at least 300 pt
            // The transcript takes the whole window
                // the note taker: the transcript, and under it Ask (core): the person's questions about the call and their answers
                VStack(spacing: 0) {
                    transcript.cov("live.transcript")
                    noteTakerAsk
                }.frame(maxWidth: 900).frame(maxWidth: .infinity)
        }
        .navigationTitle(callTitle).navigationSubtitle(callSubtitle)
        .toolbar { liveToolbar }
        .onGeometryChange(for: Bool.self) { $0.size.width < 900 } action: { narrow = $0 }
        .onReceive(Self.secondTick) { clock = $0 }
    }
    var callTitle: String {
        if cache.dir != dir || Date().timeIntervalSince(cache.titleAt) >= 1 { cache.title = Meetings.title(dir, slug: cj["slug"] as? String ?? "", app: live.callApp); cache.titleAt = Date() }
        return cache.title
    }
    var callSubtitle: String {
        let started = isoDate(cj["started_at"] as? String) ?? clock
        let names = live.people.compactMap { ($0["person"] as? String) ?? nil }.filter { !$0.isEmpty }
        let setupNames = (setup?.people ?? []).map(\.name).filter { !$0.isEmpty }
        return ([recWord, live.callApp, Fmt.clock(Int(max(0, clock.timeIntervalSince(started))))] + [(names.isEmpty ? setupNames : names).joined(separator: ", ")]).filter { !$0.isEmpty }.joined(separator: " · ")
    }
    /// The call's controls in the window toolbar: the title and its line are the window's title and subtitle.
    @ToolbarContentBuilder var liveToolbar: some ToolbarContent {
        let recording = m.captureState == "capturing" || m.captureState == "rebuilding"
        let displayedCallID = cj["call_id"] as? String ?? ""
        let stopping = !displayedCallID.isEmpty && m.stoppingCallID == displayedCallID
        let voiceShown = live.voiceOut.map { $0.state != "stopped" } ?? false
        ToolbarItemGroup(placement: .primaryAction) {
            // speak-as / listen-as: in the help column's header while it shows, here otherwise
            if voiceShown, let v = live.voiceOut { VoiceOutSwitch(live: live, v: v, compact: narrow).fixedSize() }   // its menus never truncate here
            SpendLine(spend: live.spend)
            Button { m.setLiveRecording(!recording, expectedCallID: displayedCallID) } label: {
                Label(recording ? "Pause Recording" : "Resume Recording", systemImage: recording ? "pause.fill" : "record.circle")
            }.buttonStyle(.automatic).disabled(!m.captureFresh || displayedCallID.isEmpty).help(recording ? "Pause recording" : "Resume recording")
                .cov(recording ? "live.pause_recording" : "live.resume_recording")
            Button(role: .destructive) { m.endCopilotSession(expectedCallID: displayedCallID) } label: {
                Label { Text(stopping ? "Stopping…" : "Stop Recording") } icon: { Image(systemName: "stop.circle.fill").foregroundStyle(Look.recording) }
            }.labelStyle(.titleAndIcon).stopButton().disabled(!m.captureFresh || displayedCallID.isEmpty || stopping)
                .help("Stops recording and writes the notes. Your call keeps going.").cov("live.end_session")
            // the rest in one More menu, so the toolbar never truncates Stop Recording on a narrow window
            Menu {
                Button("Copy Transcript") {
                    let text = TranscriptCopy.text(live.transcript, start: isoDate(cj["started_at"] as? String), room: live.room, voice: { $0.voice.flatMap { live.meters.voices.label($0)?.name } })
                    copyToClipboard(text)
                }.disabled(live.transcript.isEmpty).cov("live.copy_transcript")
                Button("Open Meeting Folder") { NSWorkspace.shared.open(URL(fileURLWithPath: dir)) }
            } label: { Label("More", systemImage: "ellipsis.circle") }.menuIndicator(.hidden).help("More").cov("live.more")
        }.flat()
    }
    /// What the toolbar has no room for, only when there is something: the speech route, the cost saving, a control's error.
    @ViewBuilder var statusStrip: some View {
        let saving = live.faults["cost_governor"].map { ($0["reason"] as? String ?? "") != "level_0" && ($0["state"] as? String ?? "") != "ok" } ?? false
        let onBackup = ["speech_mic", "speech_remote"].contains { (live.faults[$0]?["state"] as? String) == "degraded" }
        if saving || onBackup || m.liveSessionControlError != nil || !live.connected {
            HStack(spacing: 14) {
                if !live.connected { Label(live.problem.isEmpty ? "Connecting…" : live.problem, systemImage: "bolt.horizontal.circle").foregroundStyle(.orange) }
                SpeechRouteBadge(live: live, now: m.now)
                // the cost shows only when the governor is trimming answers to save money (otherwise it changes no reply)
                if saving { Text("Saving cost: optional work paused").foregroundStyle(.secondary).cov("live.cost") }
                if let error = m.liveSessionControlError { Text(error).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true).cov("live.session_control_error") }
                Spacer()
            }.font(.callout).padding(.horizontal, 20).padding(.vertical, 6).background(.bar)
        }
    }
    var recWord: String { switch m.captureState { case "off": "Recording stopped"; case "rebuilding": "Reconnecting audio"; default: "Recording" } }
    var transcript: some View {
        VStack(alignment: .leading, spacing: 0) {
            SpeakerRows(meters: live.meters, now: m.now, choices: (setup?.people ?? []).map(\.name).filter { !$0.isEmpty }, namesHeard: live.namesHeard,
                        room: live.room, callID: cj["call_id"] as? String ?? "", send: { live.send($0) }).padding(.top, 6).cov("live.speakers")
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 10) {
                        if live.transcript.isEmpty { EmptyState(text: "Nothing said yet. The transcript starts with the first words.").cov("live.transcript_empty") }
                        let start = isoDate(cj["started_at"] as? String)
                        ForEach(live.transcript) { l in LiveTranscriptRow(line: l, start: start, voices: live.meters.voices, room: live.room, mark: live.voiceMarks[l.id], live: live).id(l.id).transition(.opacity.combined(with: .move(edge: .bottom))) }
                        // the words being said now, by side, in the order they began; a stale one (no word for 6 s) is not shown
                        ForEach(live.speaking.filter { m.now.timeIntervalSince($0.value.seen) < 6 }.sorted { $0.value.start < $1.value.start }, id: \.key) { ch, sp in
                            SpeakingRow(who: ch != "mic" ? "Them" : live.room.on ? Room.someone : "You", text: sp.text).id("speaking-\(ch)").cov("live.speaking")
                        }
                    }.padding(.horizontal, 24).padding(.vertical, 12).animation(.easeOut(duration: 0.25), value: live.transcript.count)
                }
                // the newest line stays in view at the bottom. The scroll waits one
                // turn of the main loop: a row just added to a lazy stack has no place yet, and a scroll to it then stops short of the end
                .defaultScrollAnchor(.bottom)
                .onChange(of: live.transcript.count) { guard let last = live.transcript.last else { return }
                    DispatchQueue.main.async { withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo(last.id, anchor: .bottom) } } }
                .onChange(of: live.speaking.keys.sorted()) { guard let ch = live.speaking.keys.sorted().last else { return }
                    DispatchQueue.main.async { proxy.scrollTo("speaking-\(ch)", anchor: .bottom) } }
            }
        }
    }
    /// Ask in the note taker: the latest answer to what the person asked and Catch me up, in one card over the composer:
    /// at most about a third of the window, closed with its ×, so the transcript stays the main thing; earlier answers stay in the notes.
    @State private var closedAnswers: Set<String> = []
    @ViewBuilder var noteTakerAsk: some View {
        let asked = live.cards.values.filter { $0.tier == "ask" && $0.withdrawnAt == nil && !closedAnswers.contains($0.id) }.sorted { $0.seenAt < $1.seenAt }.suffix(1)
        let catching = live.catchUpAt.map { m.now.timeIntervalSince($0) < 120 } ?? false
        VStack(alignment: .leading, spacing: 10) {
            if !asked.isEmpty || (catching && !live.catchUp.isEmpty) {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        soFar(quiet: true)
                        ForEach(Array(asked)) { c in AnswerCard(card: c, live: live, bare: true).id(c.id) }
                    }.frame(maxWidth: .infinity, alignment: .leading).padding(14)
                }
                .frame(maxHeight: 260).fixedSize(horizontal: false, vertical: true)
                .surface(12, glass: true)
                .overlay(alignment: .topTrailing) {
                    Button { for c in asked { closedAnswers.insert(c.id) }; live.catchUpAt = nil } label: { Image(systemName: "xmark").font(.system(size: 11, weight: .semibold)).frame(width: 22, height: 22) }
                        .buttonStyle(.plain).foregroundStyle(.secondary).padding(8).help("Close").accessibilityLabel("Close the answer").cov("live.answer_close")
                }
                .transition(.move(edge: .bottom).combined(with: .opacity))
                .cov("live.notetaker_answers")
            }
            askBox
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
        .animation(.spring(duration: 0.35), value: asked.last?.id)
        .animation(.spring(duration: 0.35), value: catching)
    }
    /// So far (where the talk is, and the catch-up), who asked whom, and what is still open from last time: small, at the bottom.
    @ViewBuilder func soFar(quiet: Bool) -> some View {
        let sc = live.textScale
        let catching = live.catchUpAt.map { m.now.timeIntervalSince($0) < 120 } ?? false
        if catching && !live.catchUp.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    SectionTitle(title: "So far", sub: "last 3 min", scale: sc).cov("live.so_far")
                    Button("Close") { live.catchUpAt = nil }.buttonStyle(.bordered).controlSize(.small)
                }
                VStack(alignment: .leading, spacing: 3) {
                    ForEach(Array(live.catchUp.prefix(6).enumerated()), id: \.offset) { _, b in Text("• \(b)").font(TS.meta(sc)).fixedSize(horizontal: false, vertical: true) }
                }.cov("live.catch_up")
            }
        }
    }
    @FocusState private var askFocused: Bool
    var canAsk: Bool { !live.askDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && live.connected }
    /// The files Ask reads in this meeting, for as long as the meeting is on: a note that goes away would leave the person guessing whether
    /// the file is there.
    private var filesLine: some View {
        let f = live.meetingFiles
        return VStack(alignment: .leading, spacing: 2) {
            if !f.reading.isEmpty { Label("Reading \(MeetingFiles.names(f.reading))…", systemImage: "doc.badge.clock").cov("live.files_reading") }
            if !f.ready.isEmpty { Label("Ask reads \(MeetingFiles.names(f.ready))", systemImage: "doc.text").help(f.ready.joined(separator: "\n")).cov("live.files_ready") }
            if !f.unreadable.isEmpty { Label("Could not read \(MeetingFiles.names(f.unreadable))", systemImage: "exclamationmark.triangle").help(f.unreadable.joined(separator: "\n")).cov("live.files_unreadable") }
        }.font(TS.meta(live.textScale)).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
    }
    /// Ask, one line that grows (after Claude's own composer): Quick Ask, the field with its send arrow inside,
    /// then Add file, Mark and Catch me up as icons. Return asks, Shift-Return starts a new line (ComposerKeys). Files dropped on it
    /// join the meeting's files.
    var askBox: some View {
        VStack(alignment: .leading, spacing: 6) {
            if !live.meetingFiles.isEmpty { filesLine }
            HStack(alignment: .center, spacing: 8) {
                quickAskMenu
                HStack(alignment: .center, spacing: 6) {
                    TextField("Ask about this meeting…", text: $live.askDraft, axis: .vertical)
                        .lineLimit(1...6).textFieldStyle(.plain).font(TS.secondary(live.textScale)).focused($askFocused).layoutPriority(1)
                        .help(Config.globalShortcuts ? "Return asks, Shift-Return starts a new line; or hold ⌃⌥⌘Space and say it" : "Return asks, Shift-Return starts a new line")
                        .onSubmit(send)
                        .onChange(of: live.focusAsk) { askFocused = true }
                        .cov("live.ask_field")
                    Button(action: send) { Image(systemName: "arrow.up.circle.fill").font(.system(size: 20)) }
                        .buttonStyle(.plain).foregroundStyle(canAsk ? Look.accent : Color.secondary.opacity(0.5)).disabled(!canAsk)
                        .help("Ask (Return)").accessibilityLabel("Ask").cov("live.ask_send")
                }
                .padding(.leading, 12).padding(.trailing, 6).frame(minHeight: 32)
                .surface(16, glass: true)
                .overlay(RoundedRectangle(cornerRadius: 16, style: Look.isMimeet ? .circular : .continuous).strokeBorder(askFocused ? Look.accent.opacity(Look.isMimeet ? 0.22 : 0.6) : Look.isMimeet ? .clear : Color.primary.opacity(0.14), lineWidth: askFocused ? 2 : 1))   // glass alone is too faint on a light page
                .contentShape(Rectangle()).onTapGesture { askFocused = true }
                .onDrop(of: [.fileURL], isTargeted: nil) { providers in
                    for pr in providers { _ = pr.loadObject(ofClass: URL.self) { url, _ in if let u = url { DispatchQueue.main.async { MainActor.assumeIsolated { live.send(["cmd": "add_material", "paths": [u.path]]) } } } } }
                    return live.connected
                }
                askActions
            }
        }
    }
    @State private var quickAskOpen = false
    /// Quick Ask: a chip like the Ask field, opening the three questions (a Menu is drawn with the system's own button frame
    /// whatever its label, which does not match the field)
    private var quickAskMenu: some View {
        Button { quickAskOpen.toggle() } label: {
            HStack(spacing: 5) {
                Image(systemName: "sparkles").foregroundStyle(Look.accent)
                Text("Quick Ask")
                Image(systemName: "chevron.down").font(.system(size: 9, weight: .semibold)).foregroundStyle(.secondary)
            }.font(.callout.weight(.medium)).padding(.horizontal, 12).frame(height: 32).surface(16, glass: true).contentShape(Capsule())
        }
        .buttonStyle(.plain).fixedSize().disabled(!live.connected).cov("live.quick_ask_menu")
        .help("Ask one of these questions about the current meeting")
        // macOS closes the questions when another app comes to the front; the state follows, or the next click would only close them again
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)) { _ in quickAskOpen = false }
        .popover(isPresented: $quickAskOpen, arrowEdge: .top) {
            VStack(alignment: .leading, spacing: 2) {
                ForEach([("What are they asking me?", "live.chip_what_asking"), ("What did I promise?", "live.chip_promised"), ("What's still open?", "live.chip_open")], id: \.0) { q, id in
                    Button { live.send(["cmd": "ask", "text": q]); quickAskOpen = false } label: { Text(q).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 10).padding(.vertical, 6).contentShape(Rectangle()) }
                        .buttonStyle(.plain).disabled(!live.connected).cov(id)
                }
            }.padding(6).frame(width: 240)
        }
    }
    private func iconAction(_ symbol: String, _ help: String, _ id: String, _ act: @escaping () -> Void) -> some View {
        Button(action: act) { Image(systemName: symbol).font(.system(size: 14, weight: .medium)).frame(width: 32, height: 32).contentShape(Circle()) }
            .buttonStyle(.plain).surface(16, glass: true).disabled(!live.connected).help(help).accessibilityLabel(help).cov(id)
    }
    @ViewBuilder private var askActions: some View {
        HStack(spacing: 6) {
            iconAction("paperclip", "Add file: Ask uses it from now on (you can also drop files on the Ask box)", "live.add_file") { addFiles() }
            iconAction("bookmark", "Mark this moment for the notes", "live.mark") { live.send(["cmd": "mark"]) }
            iconAction("clock.arrow.circlepath", Config.globalShortcuts ? "Catch Me Up: a short summary of the last 3 minutes (⌃⌥⌘U)" : "Catch Me Up: a short summary of the last 3 minutes", "live.catch_me_up") { live.send(["cmd": "catch_up"]) }
        }
    }
    /// The talk key's line: listening while held, then what was heard and what it became (shown for 4 s).
    var talkKeyLine: String? {
        guard let k = live.talkKey else { return nil }
        if k.state == "down" { return "Listening… release to send" }
        if k.state == "up" { return "Finishing…" }
        guard k.state == "heard", m.now.timeIntervalSince(k.at) < 4 else { return nil }
        if k.text.isEmpty { return "Heard nothing" }
        let what = k.command == "ask" ? "asking" : k.command == "nothing_to_act_on" ? "nothing to act on" : k.command.replacingOccurrences(of: "_", with: " ")
        return "Heard “\(k.text)” → \(what)"
    }
    func send() { live.submitAsk() }
    /// Files for this meeting during the call: the engine indexes them into the meeting's index and Ask uses them at once.
    func addFiles() {
        if let picked = TestStandIns.pickedFiles() { live.send(["cmd": "add_material", "paths": picked.map(\.path)]); return }
        let o = NSOpenPanel(); o.canChooseFiles = true; o.canChooseDirectories = false; o.allowsMultipleSelection = true; o.prompt = "Add"
        if o.runModal() == .OK, !o.urls.isEmpty { live.send(["cmd": "add_material", "paths": o.urls.map(\.path)]) }
    }
}

/// A live line, named and coloured like its speaker row: it follows the rows' names as voices are named.
struct LiveTranscriptRow: View {
    let line: TLine; let start: Date?
    @ObservedObject var voices: VoiceNames
    /// a value of its own, so a name given to a voice redraws the lines already there
    let room: Room
    let mark: VoiceMark?
    let live: LiveStream
    /// A phrase the other side did not hear; the notice can always be said again, for someone who joins later.
    private var again: VoiceUnsaid? { line.channel == TLine.notice ? VoiceUnsaid(notice: line) : mark?.unsaid }
    var body: some View {
        TranscriptRow(line: line, start: start, voice: line.voice.flatMap { voices.label($0) }, room: room, mark: mark, reason: mark.map { live.voiceText($0.reason) } ?? "",
                      playAgain: again.map { unit in { live.replayVoice(unit) } })
    }
}

/// The transcript as plain text for the clipboard: one line per final, "[mm:ss] Who: text", named as the window names them.
enum TranscriptCopy {
    static func text(_ lines: [TLine], start: Date?, room: Room = Room(), voice: (TLine) -> String? = { _ in nil }) -> String {
        lines.flatMap { l in
            let at = start.map { "[\(Fmt.clock(max(0, Int(l.at.timeIntervalSince($0)))))] " } ?? ""
            return TranscriptRow.spoken(l, voice: voice(l).map { ($0, .primary) }, room: room).map { "\(at)\($0.who): \($0.text)" }
        }.joined(separator: "\n")
    }
}
/// The clipboard; a window test copies to a pasteboard of its own (MWTest `pasteboard`), never the person's, who works on the same Mac.
var appPasteboard: NSPasteboard { MWTest.enabled ? NSPasteboard(name: NSPasteboard.Name("io.meetingcopilot.window-test")) : NSPasteboard.general }
func copyToClipboard(_ text: String) { let pb = appPasteboard; pb.clearContents(); pb.setString(text, forType: .string) }
/// A Copy button that says "Copied" for 2 s; the text is built only when clicked.
struct CopyButton: View {
    let label: String; let text: () -> String
    @State private var copied = false
    var body: some View {
        Button { copyToClipboard(text()); copied = true; DispatchQueue.main.asyncAfter(deadline: .now() + 2) { copied = false } } label: {
            Label(copied ? "Copied" : label, systemImage: copied ? "checkmark" : "doc.on.doc")
        }.controlSize(.small)
    }
}
/// The copy icon beside a sentence to say, so it is plain what it copies.
struct CopySentence: View {
    let text: () -> String
    var body: some View {
        CopyButton(label: "Copy for the Chat", text: text).labelStyle(.iconOnly).buttonStyle(.plain).foregroundStyle(.secondary)
            .help("Copy this sentence to paste it into the call\u{2019}s chat")
    }
}

/// The words being said now (grey, no time): "You" for the mic ("Someone" when several people share it), "Them" for the other side,
/// until the line itself comes.
struct SpeakingRow: View {
    let who: String; let text: String
    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(who).font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
            Text(text).font(TS.transcript).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }.saidBy(Look.unsettled).accessibilityLabel("\(who), speaking: \(text)")
    }
}

struct TranscriptRow: View {
    let line: TLine; let start: Date?
    /// Who said a line: "You" for the mic; the voice row's name; a real name from the speech service, never a generic one ("Speaker 1"
    /// from the speech service may be another person than the row "Speaker 1")
    static func who(_ line: TLine, voice: String?) -> String {
        let generic = line.who.range(of: #"^(Speaker \d+|Remote|Unconfirmed speaker|Someone)$"#, options: .regularExpression) != nil
        return line.channel == "mic" ? "You" : voice ?? (generic ? "Them" : line.who)
    }
    /// The line as it is read: one piece, or one per speaker when several people share the microphone.
    static func spoken(_ line: TLine, voice: (name: String, color: Color)?, room: Room) -> [Spoken] {
        // a line no voice print reached keeps a real name but not a generic one: "Speaker 1" from the speech service may be another
        // person than the row "Speaker 1"
        room.spoken(line) ?? [Spoken(who: who(line, voice: voice?.name), text: line.text, color: line.channel == "mic" ? Look.you : voice?.color ?? Look.them)]
    }
    var voice: (name: String, color: Color)? = nil
    var room = Room()
    /// the line's spoken translation was not heard whole, or may differ from what was said: the mark, why, and Play Again
    var mark: VoiceMark? = nil
    var reason = ""
    var playAgain: (() -> Void)? = nil
    static func routeMark(_ source: String) -> String? { source == "standby" ? "backup" : (source == "local" || source == "gap") ? "on this Mac" : nil }
    var body: some View {
        let pieces = TranscriptRow.spoken(line, voice: voice, room: room)
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(pieces.enumerated()), id: \.offset) { i, piece in self.piece(piece, first: i == 0) }
        }
    }
    /// The time and the marks belong to the whole line and stand with its first piece.
    private func piece(_ piece: Spoken, first: Bool) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                Text(piece.who).font(.subheadline.weight(Look.isMimeet ? .bold : .semibold)).foregroundStyle(Look.isMimeet ? Look.ink : piece.color)
                if first, let start { Text(Fmt.clock(Int(line.at.timeIntervalSince(start)))).font(.caption.monospacedDigit()).foregroundStyle(Look.quiet) }
                // a line the main speech service did not write says so (a fallback nobody can see is a second bug)
                if first, let mark = TranscriptRow.routeMark(line.source) { Text(mark).font(.caption2).foregroundStyle(.secondary).help("Written by \(mark == "backup" ? "the backup speech service" : "this Mac's own speech model"): the main speech service was not answering.").cov("live.route_mark") }
                if first, let mark {
                    Text(mark.label).font(.caption).foregroundStyle(TS.caution).help(reason).cov("live.voice_mark")
                }
                if first, let playAgain { Button("Play Again", action: playAgain).buttonStyle(.link).font(.caption).help("Speaks the translation of this line again").cov("live.voice_play_again") }
            }
            Text(piece.text).font(TS.transcript).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
        }.saidBy(piece.color)
    }
}

/// The answer card's type scale, from the glance-reading literature (character height in arc minutes) and two typical
/// screens: a 14" Retina (1 pt ≈ 0.20 mm, ~55 cm away) and a 27" QHD display at 1x (1 pt ≈ 0.23 mm, ~70 cm). SF's capital
/// height is ~0.7 em. Main line 22 pt ≈ 19′ (laptop) / 18′ (Dell): near the 20–22′ the display standard prefers, read in one
/// glance. Points 19 pt ≈ 17′ / 15′: glanced at while speaking. Secondary 15 pt ≈ 13′ / 12′: read on purpose. Meta 13 pt
/// (Apple's default body; nothing on the live card goes below it: 10 pt captions are ~8′). Semibold, never light (the
/// QHD display has no Retina smoothing). Digits are tabular. The person scales all of it with A−/A+ (0.8–1.4).

enum TS {
    /// A raised surface (cards, the Ask field) that stays raised in dark mode: white on the light page, a light veil on the dark one
    /// (`.background` draws the cards darker than the dark page, so they look sunken)
    static let card = Color(nsColor: NSColor(name: "mimeetCard") { a in
        a.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? NSColor(white: 1, alpha: 0.07) : NSColor.white })
    /// The live transcript's text (15 pt: read at a glance during a call)
    static let transcript = Font.system(size: 15)
    static func main(_ s: Double) -> Font { .system(size: 22 * s, weight: .semibold) }
    static func point(_ s: Double) -> Font { .system(size: 19 * s) }
    static func secondary(_ s: Double) -> Font { .system(size: 15 * s) }
    static func meta(_ s: Double) -> Font { .system(size: 13 * s) }
    /// Body text of the console sections (Coming up, Watch, tips): between the secondary and meta sizes.
    static func body(_ s: Double) -> Font { .system(size: 14 * s) }
    /// The caution color: system orange in dark mode; a darker orange in light mode (about 4.6:1 on white, system orange is ~2.2:1).
    static let caution = Color(nsColor: NSColor(name: nil) { a in a.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? .systemOrange : NSColor(srgbRed: 0.66, green: 0.33, blue: 0, alpha: 1) })
}

struct AnswerCard: View {
    let card: LiveCard
    @ObservedObject var live: LiveStream
    /// inside a surface of its own (the note taker's answer over the composer): no card of its own
    var bare = false
    // Stable card: the main line is the first answer shown and is never rewritten. Under it, at most one other reply,
    // a fork when the question can mean two things, the fuller answer in its own labelled block (never as a grey "or:"),
    // and why they ask. Doubt shows as a mark and a dimmed line, never as a different text. A card the person is answering from stays
    // while the person speaks; newer ones wait below. New parts are added below what the person reads, nothing above it moves.
    var body: some View {
        let sc = live.textScale
        let gone = card.withdrawnAt != nil
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Text(who).font(TS.meta(sc).weight(.semibold)).foregroundStyle(.secondary).lineLimit(1).layoutPriority(2).cov("card.asker")
                Spacer()
            }
            if !card.question.isEmpty { Text("“\(card.question)”").font(TS.secondary(sc)).foregroundStyle(.secondary).lineLimit(3).truncationMode(.tail).fixedSize(horizontal: false, vertical: true).help(card.question).cov("card.question") }
            if explain {
                AnswerText(answer: card.answer, font: TS.secondary(sc), scale: sc).cov("card.main")
                if !card.filesNote.isEmpty { Label(card.filesNote, systemImage: "doc.text").font(TS.meta(sc)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true).cov("card.files_note") }
                if !card.say.isEmpty { Text("You could say: \(card.say)").font(TS.secondary(sc)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true).cov("card.say") }
                if !deepAnswer.isEmpty && deepAnswer != card.answer {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("More").font(TS.meta(sc).weight(.semibold)).foregroundStyle(.secondary)
                        AnswerText(answer: deepAnswer, font: TS.secondary(sc), scale: sc)
                        if !deepSay.isEmpty { Text("You could say: \(deepSay)").font(TS.secondary(sc)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
                    }.cov("card.more")
                }
            } else {
                Text("Looking it up…").font(TS.main(sc)).monospacedDigit().lineSpacing(2).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true).cov("card.main")
            }
            if gone { Text("Not sure yet: checking.").font(TS.secondary(sc)).fixedSize(horizontal: false, vertical: true).cov("card.fallback") }
            if card.unverified && !gone { Text(card.check == "unavailable" ? "Not checked" : card.check == "contradicts_files" ? "contradicts your files" : "unverified").cov("card.unverified").font(TS.meta(sc).weight(.semibold)).foregroundStyle(TS.caution).help(card.checkWhy) }
            // no buttons on the card (during a call the person never has to click): where the answer comes from is quiet text,
            // a fuller answer the person asked for shows its sign here, and the card's actions are in its context menu
            if !srcs.isEmpty {
                HStack(spacing: 12) {
                    if !srcs.isEmpty {
                        Text("From " + srcs.prefix(2).map { sourceLabel($0) }.joined(separator: ", ")).foregroundStyle(.tertiary).lineLimit(1).truncationMode(.middle)
                            .help(srcs.prefix(2).map { ($0["quote"] as? String) ?? ($0["doc"] as? String ?? "") }.joined(separator: "\n"))
                    }
                    Spacer(minLength: 0)
                }.font(TS.meta(sc))
            }
        }
        // no fade with age (a dimmed reply reads as withdrawn in dark mode and changes under the person's eyes); a faint
        // edge so the card stands out when the window is not in focus, which is how the person sees it during a call
        .padding(bare ? 0 : 14).background(bare ? Color.clear : TS.card, in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Color.primary.opacity(bare ? 0 : 0.08), lineWidth: 1))
        .contentShape(RoundedRectangle(cornerRadius: 12))
        .contextMenu {
            Button("Hide") { live.send(["cmd": "dismiss", "hint_id": card.id]) }
        }
    }
    var isAsk: Bool { card.tier == "ask" }
    var explain: Bool { isAsk && !card.answer.isEmpty }
    var deepAnswer: String { live.str(card.deeper?["answer"]) }
    var deepSay: String { live.str(card.deeper?["say"]) }
    var srcs: [[String: Any]] { (card.options.first?["sources"] as? [[String: Any]]).flatMap { $0.isEmpty ? nil : $0 } ?? card.sources }
    var who: String {
        if card.tier == "ask" { return "You asked" }
        // an unsure name is a guess ("Anna or Mark?"), said as one: "Anna or Mark asks you", not "…? asks you"
        let n = live.name(card.askedBy); return n == "You" ? "You asked" : "\(n.hasSuffix("?") ? String(n.dropLast()) : n) asks you"
    }
    func sourceLabel(_ s: [String: Any]) -> String {
        let doc = ((s["doc"] as? String ?? "") as NSString).lastPathComponent, loc = s["locator"] as? String ?? ""
        let short = loc.replacingOccurrences(of: #"^.*:L(\d+).*$"#, with: "line $1", options: .regularExpression).replacingOccurrences(of: #"^.*#p(\d+).*$"#, with: "page $1", options: .regularExpression)
        return doc.isEmpty ? loc : "\(doc) · \(short)"
    }
}

// ---- 4 · After the call ----
struct DoneView: View {
    let dir: String
    @ObservedObject var m = AppModel.shared
    @State private var ticks: Set<Int> = []
    @State private var remindersAdded: Set<Int> = []
    @State private var reminderProblem: String? = nil
    @State private var keepResult = ""
    @State private var retryNote: String? = nil
    var cj: [String: Any] { readJSON(dir + "/call.json") ?? [:] }
    var aj: [String: Any]? { readJSON(dir + "/after.json") }
    var body: some View {
        VStack(spacing: 0) {
            // one column: the notes, then the people notes as a section of their own (was a side column)
            Group { if m.doneTab == 0 { ScrollView { VStack(alignment: .leading, spacing: 26) { notes; peopleAside.cov("done.people") }.padding(.horizontal, 32).padding(.vertical, 24).frame(maxWidth: 720, alignment: .leading).cov("done.notes") }.frame(maxWidth: .infinity) } else { transcriptTab } }
        }
        .onAppear { ticks = Meetings.ticks(dir) }
        .onChange(of: m.now) { let t = Meetings.ticks(dir); if t != ticks { ticks = t } }
        .navigationTitle(Meetings.title(dir, slug: cj["slug"] as? String ?? "", app: appName(cj["app"] as? String)))
        .navigationSubtitle(headerLine)
        .toolbar { notesToolbar }
    }
    var headerLine: String {
        let started = isoDate(cj["started_at"] as? String)
        let dur = (cj["duration_s"] as? NSNumber)?.intValue
        let ppl = ((aj?["people"] as? [[String: Any]]) ?? []).compactMap { $0["ref"] as? String }
        return [started.map(Fmt.longDay) ?? "", dur.map(Fmt.minutes) ?? "", appName(cj["app"] as? String), ppl.joined(separator: ", ")].filter { !$0.isEmpty }.joined(separator: " · ")
    }
    /// The notes page's controls in the window toolbar: the cost, Copy, and Notes or Transcript.
    @ToolbarContentBuilder var notesToolbar: some ToolbarContent {
        let started = isoDate(cj["started_at"] as? String)
        let after = Meetings.afterStatus(dir) ?? [:]
        let afterState = after["state"] as? String ?? ""
        let afterPending = afterState == "running" || afterState == "waiting_retry"
        let callId = cj["call_id"] as? String ?? ""
        let spendSnapshot = Meetings.spendBreakdown(dir)
        let currentSpend = Meetings.spendUSD(dir, callId: callId)
        ToolbarItemGroup(placement: .primaryAction) {
            if currentSpend != nil || spendSnapshot != nil || after["total_usd"] != nil {
                SpendLine(spend: spendSnapshot, totalOverride: currentSpend, pendingStatus: afterPending ? afterState : nil,
                          terminalStatus: ["paused", "failed"].contains(afterState) ? afterState : nil, coverageID: "done.spend")
            }
            // the notes or the transcript, whole, as plain text for a doc, a chat or an email
            if m.doneTab == 0 { CopyButton(label: "Copy Notes") { notesText }.buttonStyle(.automatic).disabled(notesText.isEmpty).cov("done.copy_notes") }
            else { CopyButton(label: "Copy Transcript") { TranscriptCopy.text(Transcript.read(dir), start: started, room: Room.read(dir)) }.buttonStyle(.automatic).cov("done.copy_transcript") }
            Menu {
                Button("Open Meeting Folder") { NSWorkspace.shared.open(URL(fileURLWithPath: dir)) }
            } label: { Label("More", systemImage: "ellipsis.circle") }.menuIndicator(.hidden).help("More")
        }.flat()
        ToolbarItem(placement: .principal) {
            if Look.isMimeet { SiteTabs(titles: ["Notes", "Transcript"], chosen: $m.doneTab) }
            else { Picker("View", selection: $m.doneTab) { Text("Notes").tag(0); Text("Transcript").tag(1) }.pickerStyle(.segmented).labelsHidden().frame(width: 180) }
        }.flat()
    }
    @ViewBuilder var notes: some View {
        if let aj {
            VStack(alignment: .leading, spacing: 20) {
                if let o = aj["outcome"] as? String, !o.isEmpty { Look.heading(o, 20, classic: .title2.weight(.semibold)).fixedSize(horizontal: false, vertical: true).cov("done.outcome") }
                // the follow-up is already written (in the notes call itself, no extra cost); the person sends it themselves
                if let fu = aj["follow_up"] as? [String: Any], let body = fu["body"] as? String, !body.isEmpty {
                    let subject = fu["subject"] as? String ?? "", to = (fu["to"] as? [String] ?? []).joined(separator: ", ")
                    section("Follow-up, ready to send") {
                        VStack(alignment: .leading, spacing: 8) {
                            if !to.isEmpty { Text("To \(to) · \(subject)").font(.callout).foregroundStyle(.secondary) }
                            Text(body).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                            HStack {
                                Button("Open in Mail") {
                                    var c = URLComponents(); c.scheme = "mailto"; c.path = ""; c.queryItems = [URLQueryItem(name: "subject", value: subject), URLQueryItem(name: "body", value: body)]
                                    if let u = c.url { NSWorkspace.shared.open(u) } }.mainButton()
                                Button("Copy") { copyToClipboard(body) }
                            }
                        }.cov("done.follow_up")
                    }
                }
                section("Summary") { Text(aj["summary"] as? String ?? "").fixedSize(horizontal: false, vertical: true).textSelection(.enabled).cov("done.summary", text: aj["summary"] as? String ?? "") }
                let dec = aj["decisions"] as? [String] ?? []
                if !dec.isEmpty { section("Decisions") { ForEach(Array(dec.enumerated()), id: \.offset) { Text("• \($0.element)").fixedSize(horizontal: false, vertical: true) } } }
                let acts = aj["actions"] as? [[String: Any]] ?? []
                if !acts.isEmpty {
                    section("Who promised what") {
                        VStack(spacing: 0) {
                        ForEach(Array(acts.enumerated()), id: \.offset) { i, a in
                            if i > 0 { RowThread() }
                            // the ticks live in after-state.json: the checkbox shows the file, so it is right after a restart or another writer
                            HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Toggle(isOn: Binding(get: { ticks.contains(i) }, set: { on in Meetings.setTick(dir, i, on); ticks = Meetings.ticks(dir) })) {
                                (Text(who(a["who"] as? String)).bold() + Text(" · \(a["what"] as? String ?? "")") + Text(dueText(a["when"] as? String)).foregroundColor(.secondary))
                                    .strikethrough(ticks.contains(i)).foregroundColor(ticks.contains(i) ? .secondary : .primary)
                            }.promiseBox(yours: who(a["who"] as? String) == "You")
                            Spacer(minLength: 8)
                            // the person's own promises go onto Reminders with one click at the row's end;
                            // the day comes from the notes
                            if who(a["who"] as? String) == "You" {
                                if Reminders.added(dir, i) || remindersAdded.contains(i) { Image(systemName: "checklist.checked").foregroundStyle(.secondary).help("In Reminders").accessibilityLabel("In Reminders") }
                                else {
                                    Button { Task {
                                        reminderProblem = await Reminders.add(action: a, call: cj, dir: dir, index: i)
                                        if reminderProblem == nil { remindersAdded.insert(i) }
                                    } } label: {
                                        Image(systemName: "checklist").font(.system(size: 12)).frame(width: 26, height: 22)
                                            .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 6))
                                    }.buttonStyle(.plain).help("Add to Reminders").accessibilityLabel("Add to Reminders").cov("done.add_reminder")
                                }
                            }
                            }.padding(.horizontal, 12).padding(.vertical, 9)
                        }
                        }.surface(12)
                        if let reminderProblem { Text(reminderProblem).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true).cov("done.reminder_problem", text: reminderProblem) }
                    }
                }
                let loops = aj["open_loops"] as? [[String: Any]] ?? []
                if !loops.isEmpty { section("Still open") { ForEach(Array(loops.enumerated()), id: \.offset) { Text("• \($0.element["text"] as? String ?? "")").fixedSize(horizontal: false, vertical: true) } } }
            }
        } else if let status = pendingNotesStatus {
            let state = status["state"] as? String ?? "queued"
            let attempts = (status["attempts"] as? NSNumber)?.intValue
            let maxAttempts = (status["max_attempts"] as? NSNumber)?.intValue
            let nextRetry = (status["next_retry_at"] as? String).flatMap(isoDate)
            let lastError = status["last_error"] as? String
            let keyNeeded = Meetings.notesNow(dir, callId: cj["call_id"] as? String ?? "").contains(Meetings.notesNeedKey)
                || lastError?.localizedCaseInsensitiveContains("claude key") == true
            VStack(alignment: .leading, spacing: 8) {
                if keyNeeded {
                    HStack {
                        Label(state == "paused" || state == "failed" ? "The notes need an Anthropic key." : "The notes need an Anthropic key: they are written as soon as it is added.", systemImage: "key")
                        Button("Add Keys") { SettingsWindow.shared.show(.keys) }.cov("done.notes_need_key")
                    }
                } else if state == "running" {
                    HStack { ProgressView().controlSize(.small); Text("The notes are being written…") }
                } else if state == "waiting_retry" {
                    Text("Notes will be tried again").font(.callout.weight(.medium))
                    if let attempts {
                        Text("Attempt \(attempts)\(maxAttempts.map { " of \($0)" } ?? "")").font(.callout).foregroundStyle(.secondary)
                    }
                    if let nextRetry { Text("Next retry: \(Fmt.dayTime(nextRetry))").font(.callout).foregroundStyle(.secondary) }
                    if let lastError, !lastError.isEmpty { Text("Last attempt: \(NotesError.words(lastError))").font(.callout).foregroundStyle(.secondary) }
                } else if state == "paused" || state == "failed" {
                    Text(state == "paused" ? "Notes paused" : "The notes were not written").font(.callout.weight(.medium))
                    if let lastError, !lastError.isEmpty { Text(NotesError.words(lastError)).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
                    if state == "failed" {
                        HStack {
                            Button("Try Again") { Task { retryNote = await NotesError.retry(dir) } }.cov("done.notes_try_again")
                            if NotesError.isKey(lastError) { Button("Add Keys") { SettingsWindow.shared.show(.keys) } }
                        }
                        if let retryNote { Text(retryNote).font(.callout).foregroundStyle(.secondary) }
                    }
                } else { Text("Notes are queued").font(.callout) }
            }
        } else if let md = try? String(contentsOfFile: dir + "/after.md", encoding: .utf8) {
            Text(md).textSelection(.enabled).font(.body.monospaced())
        } else { Text("No notes for this call.").foregroundStyle(.secondary) }
    }
    var notesJob: [String: Any]? { (cj["call_id"] as? String).flatMap { readJSON(MW.mc + "/run/after-queue/\($0).json") } }
    var pendingNotesStatus: [String: Any]? {
        guard let status = Meetings.afterStatus(dir) ?? notesJob else { return nil }
        return status["state"] as? String == "completed" ? nil : status
    }
    func who(_ w: String?) -> String { let w = w ?? ""; return Config.names.contains { $0.lowercased() == w.lowercased() } ? "You" : w }
    func section<C: View>(_ t: String, copy: String? = nil, @ViewBuilder _ c: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack { Look.heading(t, 17, classic: .system(size: 15, weight: .semibold)); if let copy, !copy.isEmpty { Spacer(); CopyButton(label: "Copy") { copy }.cov("done.copy_section") } }
            c().font(TS.transcript)
        }
    }
    /// The notes as Markdown, in the order the window shows them: outcome, summary, decisions, who promised what, still open, the
    /// follow-up. Without after.json (older calls), after.md as written.
    var notesText: String {
        guard let aj else { return (try? String(contentsOfFile: dir + "/after.md", encoding: .utf8)) ?? "" }
        var out: [String] = ["# " + Meetings.title(dir, slug: cj["slug"] as? String ?? "", app: appName(cj["app"] as? String))]
        if let st = isoDate(cj["started_at"] as? String) { out.append(Fmt.longDay(st) + ((cj["duration_s"] as? NSNumber).map { " · " + Fmt.minutes($0.intValue) } ?? "")) }
        if let o = aj["outcome"] as? String, !o.isEmpty { out.append("**" + o + "**") }
        if let sm = aj["summary"] as? String, !sm.isEmpty { out.append("## Summary\n" + sm) }
        let dec = aj["decisions"] as? [String] ?? []
        if !dec.isEmpty { out.append("## Decisions\n" + dec.map { "- " + $0 }.joined(separator: "\n")) }
        let acts = aj["actions"] as? [[String: Any]] ?? []
        if !acts.isEmpty { out.append("## Who promised what\n" + acts.map { a in
            let when = dueParen(a["when"] as? String)
            return "- \(who(a["who"] as? String)): \(a["what"] as? String ?? "")\(when)" }.joined(separator: "\n")) }
        let loops = (aj["open_loops"] as? [[String: Any]] ?? []).compactMap { $0["text"] as? String }
        if !loops.isEmpty { out.append("## Still open\n" + loops.map { "- " + $0 }.joined(separator: "\n")) }
        if let fu = aj["follow_up"] as? [String: Any], let body = fu["body"] as? String, !body.isEmpty {
            out.append("## Follow-up\n" + ((fu["subject"] as? String).map { $0.isEmpty ? "" : "Subject: \($0)\n\n" } ?? "") + body) }
        return out.joined(separator: "\n\n")
    }
    /// The people the meeting was prepared with, offered as names for its voices.
    var roomNames: [String] { (Meetings.loadSetup(dir)?.people ?? []).map(\.name).filter { !$0.isEmpty } }
    var transcriptTab: some View {
        let lines = Transcript.read(dir), start = isoDate(cj["started_at"] as? String), room = Room.read(dir)
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 10) {
                if room.on, let id = cj["call_id"] as? String { RoomPeople(room: room, callID: id, names: roomNames) { m.live.send($0) } }
                if lines.isEmpty { Text("No transcript in this call's folder.").foregroundStyle(.secondary) }
                ForEach(lines) { TranscriptRow(line: $0, start: start, room: room) }
            }.padding(24).frame(maxWidth: 760, alignment: .leading)
        }.frame(maxWidth: .infinity)
    }
    @ViewBuilder var peopleAside: some View {
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Look.heading("People notes", 17, classic: .system(size: 15, weight: .semibold))
                Text("Saved for your next meeting with them. Undo any you don't want kept.").font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            switch PeopleNotes.state(dir) {
            case .proposals(let ps):
                HStack(spacing: 6) { ProgressView().controlSize(.small); Text("Saving \(ps.reduce(0) { $0 + $1.items.count }) notes…").foregroundStyle(.secondary) }
                    .onAppear { Task { _ = await PeopleNotes.autoKeep(dir); m.refresh() } }
            case .saved(let notes):
                if notes.isEmpty { Text("Nothing to remember from this call.").foregroundStyle(.secondary) }
                Group {
                    VStack(alignment: .leading, spacing: 10) {
                        ForEach(notes) { n in
                            HStack(alignment: .firstTextBaseline) {
                                // the name on its line, the note under it (on one line they run together)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(n.ref).font(.callout.weight(.semibold))
                                    Text(n.text).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                                }.strikethrough(n.undone).opacity(n.undone ? 0.5 : 1)
                                Spacer()
                                if n.undone { Text("Removed").font(.subheadline).foregroundStyle(.secondary) }
                                else { Button("Undo") { Task { keepResult = await PeopleNotes.undo(dir, n.id) ?? ""; m.refresh() } }.buttonStyle(.link).cov("done.people_undo") }
                            }
                        }
                    }.frame(maxWidth: .infinity, alignment: .leading)
                }.cov("done.people_saved")
            case .kept(let t): Label(t, systemImage: "checkmark.circle.fill").foregroundStyle(.green)
            case .declined: Text("Nothing was kept from this call.").foregroundStyle(.secondary)
            case .none: Text(aj == nil ? "People notes come with the notes." : "Nothing to remember from this call.").foregroundStyle(.secondary)
            }
            if !keepResult.isEmpty { Text(keepResult).font(.callout).foregroundStyle(.secondary) }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }
}

// ---- what the meeting has cost so far: the spend on each model, as an exact count ----
/// The total in the live header; a click opens the count by model and speech service. Every figure is the engine's spend ledger:
/// the API's own token counts for each response (answered or not) times the list prices checked on the date shown; speech is
/// connected time times the hourly price. What cannot be known exactly is said, never hidden: answers cut off before their final
/// count are estimates, requests lost before any count are counted but not priced.
struct SpendLine: View {
    let spend: [String: Any]?
    var totalOverride: Double? = nil
    var pendingStatus: String? = nil
    var terminalStatus: String? = nil
    var coverageID: String = "live.spend"
    @State private var open = false
    static let openNote = Notification.Name("mc.spend.open")
    private func num(_ k: String, _ d: [String: Any]? = nil) -> Double { ((d ?? spend)?[k] as? NSNumber)?.doubleValue ?? 0 }
    static func usd(_ v: Double) -> String { Fmt.usd(v) }
    static func model(_ id: String) -> String {
        let l = id.lowercased(); let v = l.contains("5-5") ? " 5.5" : l.contains("5-2") ? " 5.2" : ""
        if l.contains("opus") { return "Opus" + v }; if l.contains("sonnet") { return "Sonnet" + v }; if l.contains("haiku") { return "Haiku" + v }; if l.contains("fable") { return "Fable" + v }
        return id
    }
    static func vendor(_ v: String) -> String { ["elevenlabs": "ElevenLabs", "deepgram": "Deepgram", "soniox": "Soniox", "anthropic": "Anthropic"][v] ?? v.capitalized }
    static func tokens(_ n: Double) -> String { n >= 1_000_000 ? String(format: "%.1fM", n / 1_000_000) : n >= 1000 ? String(format: "%.0fk", n / 1000) : String(format: "%.0f", n) }
    var breakdownStale: Bool {
        guard let totalOverride, spend != nil else { return false }
        return abs(totalOverride - num("total_usd")) > 0.000005
    }
    var unsure: Bool { num("estimated_usd") > 0 || num("lost") > 0 || num("unpriced") > 0 || breakdownStale }
    var body: some View {
        let total = totalOverride ?? (spend == nil ? nil : num("total_usd"))
        let status = pendingStatus.map { $0 == "waiting_retry" ? "Notes will be tried again" : "Notes processing" }
            ?? terminalStatus.map { $0 == "paused" ? "Notes paused" : "Notes failed" }
        Button { open.toggle() } label: {
            HStack(spacing: 4) {
                Image(systemName: "dollarsign.circle")
                Text(total.map(SpendLine.usd) ?? "$0").monospacedDigit()
                if let status { Text(status).font(.subheadline).foregroundStyle(terminalStatus == nil ? Color.secondary : Color.orange) }
                if unsure { Circle().fill(Color.orange).frame(width: 6, height: 6) }
            }.font(.callout)
        }
        .buttonStyle(.borderless).foregroundStyle(.secondary).help("What this meeting has cost so far, by model").cov(coverageID)
        .popover(isPresented: $open, arrowEdge: .bottom) { detail.padding(16).frame(width: 360).cov("\(coverageID)_detail") }
        .onReceive(NotificationCenter.default.publisher(for: SpendLine.openNote)) { n in open = (n.object as? Bool) ?? true }   // the window stand's seam
    }
    private func row(_ name: String, _ sub: String, _ v: Double, bold: Bool = false) -> some View {
        HStack(alignment: .firstTextBaseline) {
            VStack(alignment: .leading, spacing: 1) {
                Text(name).fontWeight(bold ? .semibold : .regular)
                if !sub.isEmpty { Text(sub).font(.subheadline).foregroundStyle(.secondary) }
            }
            Spacer(); Text(SpendLine.usd(v)).monospacedDigit().fontWeight(bold ? .semibold : .regular)
        }
    }
    var detail: some View {
        let models = (spend?["models"] as? [[String: Any]]) ?? [], speech = (spend?["speech"] as? [[String: Any]]) ?? []
        let web = Int(num("web_searches")), lost = Int(num("lost")), unpriced = Int(num("unpriced")), est = num("estimated_usd")
        let total = totalOverride ?? num("total_usd")
        let translation = Spend.translation(spend), hearing = Spend.hearing(spend), translationUSD = translation.reduce(0) { $0 + $1.usd }
        let pending = pendingStatus != nil
        let incomplete = pending || terminalStatus != nil
        return VStack(alignment: .leading, spacing: 10) {
            row("This meeting so far", "", total, bold: true)
            if incomplete {
                Divider()
                Text(pending
                     ? "Notes are still processing. Their cost is included below as each attempt finishes."
                     : terminalStatus == "paused"
                       ? "Notes are paused. This is the cost so far, including failed attempts."
                       : "Notes failed. This is the cost so far, including failed attempts.")
                    .font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
                if breakdownStale {
                    Text("The total includes newer usage than this breakdown, so model details may be a little behind.")
                        .font(.subheadline).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
                }
                Divider()
                row("AI models", "", num("ai_usd"), bold: true)
                if models.isEmpty { Text("No model calls in the saved breakdown.").font(.subheadline).foregroundStyle(.secondary) }
                ForEach(Array(models.enumerated()), id: \.offset) { _, m in
                    let n = Int(num("requests", m))
                    row(SpendLine.model(m["model"] as? String ?? "?"),
                        "\(n) request\(n == 1 ? "" : "s") · in \(SpendLine.tokens(num("input", m))) · cached \(SpendLine.tokens(num("cache_read", m))) · written \(SpendLine.tokens(num("cache_write", m))) · out \(SpendLine.tokens(num("output", m)))",
                        num("usd", m)).padding(.leading, 10)
                }
                if web > 0 { Text("Includes \(web) web search\(web == 1 ? "" : "es").").font(.subheadline).foregroundStyle(.secondary).padding(.leading, 10) }
                row("Speech to text", "", max(0, num("speech_usd") - translationUSD), bold: true)
                if speech.isEmpty && hearing.isEmpty { Text("No speech service in the saved breakdown.").font(.subheadline).foregroundStyle(.secondary) }
                ForEach(Array(speech.enumerated()), id: \.offset) { _, x in
                    row(SpendLine.vendor(x["vendor"] as? String ?? "?"), String(format: "%.1f min connected", num("seconds", x) / 60), num("usd", x)).padding(.leading, 10)
                }
                ForEach(Array(hearing.enumerated()), id: \.offset) { _, x in row(SpendLine.vendor(x.service), "", x.usd).padding(.leading, 10) }
                if !translation.isEmpty {
                    row("Voice translation", "", translationUSD, bold: true)
                    ForEach(Array(translation.enumerated()), id: \.offset) { _, x in row(x.name, SpendLine.vendor(x.service), x.usd).padding(.leading, 10) }
                }
            if unsure {
                Divider()
                VStack(alignment: .leading, spacing: 4) {
                    if est > 0 { Text("\(SpendLine.usd(est)) of this is an estimate: answers cut off before the service sent its final count.") }
                    if lost > 0 { Text("\(lost) request\(lost == 1 ? "" : "s") broke off before any count arrived: not in the total, their cost cannot be known.") }
                    if unpriced > 0 { Text("\(unpriced) request\(unpriced == 1 ? "" : "s") from a service or model with no price on file: not in the total.") }
                }.font(.subheadline).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            }
            Divider()
            Text("Amounts are in USD. Model usage includes note generation. Speech is estimated from connected time; the service's bill may differ.")
                .font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }
}

/// A promise's due time after " · ": "by Monday", but "every Friday" or "before the review" as said ("by every Friday")
func dueText(_ when: String?) -> String {
    guard let w = when?.trimmingCharacters(in: .whitespaces), !w.isEmpty else { return "" }
    let said = ["every ", "each ", "by ", "before ", "after ", "until ", "till ", "on ", "in ", "at ", "within ", "next ", "this ", "today", "tomorrow", "asap", "weekly", "daily", "monthly"]
    return said.contains(where: { w.lowercased().hasPrefix($0) }) ? " · \(w)" : " · by \(w)"
}
/// The same in copied text: " (by Monday)", " (every Friday)"
func dueParen(_ when: String?) -> String { let d = dueText(when); return d.isEmpty ? "" : " (\(d.dropFirst(3)))" }

/// speech on the backup service or on this Mac shows in the header, per side, with how long; nothing while both sides run
/// on their main service (otherwise a backup can carry a whole call unnoticed)
struct SpeechRouteBadge: View {
    @ObservedObject var live: LiveStream
    let now: Date
    var body: some View {
        let sides: [(dep: String, side: String)] = [("speech_mic", "your side"), ("speech_remote", "their side")]
        let off = sides.compactMap { x -> (side: String, where_: String, since: Date?, why: String)? in
            guard let f = live.faults[x.dep], (f["state"] as? String) == "degraded" else { return nil }
            let local = (f["reason"] as? String) == "route_local"
            return (x.side, local ? "this Mac" : "backup", live.faultSince[x.dep], (f["detail"] as? String) ?? "")
        }
        if !off.isEmpty {
            let line = off.map { o in "\(o.side): \(o.where_)" + (o.since.map { " \(Fmt.clock(Int(now.timeIntervalSince($0))))" } ?? "") }.joined(separator: " · ")
            // the service's own reason under the badge (so a refusal is never unexplained)
            let whys = Array(Set(off.map(\.why).filter { !$0.isEmpty })).sorted()
            VStack(alignment: .leading, spacing: 2) {
                Label("Speech \(line)", systemImage: "arrow.triangle.branch").font(.callout).foregroundStyle(.orange)
                if !whys.isEmpty { Text(whys.joined(separator: " · ")).font(.subheadline).foregroundStyle(.secondary).lineLimit(2) }
            }
            .help("The main speech service is not answering, so \(off.map(\.side).joined(separator: " and ")) is transcribed by \(off.contains { $0.where_ == "this Mac" } ? "this Mac's own model" : "the backup service"). Lines it writes are marked.")
            .cov("live.speech_route")
        }
    }
}

/// A composer's keys: in every multi-line field (Ask in a call, Ask your meetings, Plan
/// a meeting) Return sends and Shift-Return starts a new line, as in Claude's own composer. AppKit maps Shift-Return to the same
/// "insert newline" as Return, which a SwiftUI field turns into a send, and the field's editor takes the key before any SwiftUI
/// key handler (Shift-Return would send the first line). The key is passed on as Option-Return, which the field
/// already turns into a line break. One-line fields (names, keys) are left alone: SwiftUI's multi-line field wraps, a one-line one does not.
@MainActor enum ComposerKeys {
    private static var monitor: Any?
    static func install() {
        guard monitor == nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .keyUp]) { e in
            guard e.keyCode == returnKey, e.modifierFlags.contains(.shift), e.modifierFlags.isDisjoint(with: [.command, .control, .option]),
                  let editor = e.window?.firstResponder as? NSTextView, editor.isFieldEditor,
                  let field = editor.delegate as? NSTextField, field.cell?.wraps == true else { return e }
            return NSEvent.keyEvent(with: e.type, location: e.locationInWindow, modifierFlags: e.modifierFlags.subtracting(.shift).union(.option),
                                    timestamp: e.timestamp, windowNumber: e.windowNumber, context: nil, characters: e.characters ?? "\r",
                                    charactersIgnoringModifiers: e.charactersIgnoringModifiers ?? "\r", isARepeat: e.isARepeat, keyCode: e.keyCode) ?? e
        }
    }
    private static let returnKey: UInt16 = 36
}

/// The notes job's last error in the person's words (what happened and what to do next, no codes). The engine writes
/// "<class>: <service message>" (after.ts runJob) or "parse_failed" / "schema_invalid" / "truncated" / "no Claude key".
enum NotesError {
    static func isKey(_ e: String?) -> Bool { guard let e else { return false }; return ["balance", "spend_cap", "self_limit", "config_error"].contains { e.hasPrefix($0) } }
    static func words(_ e: String) -> String {
        if e.hasPrefix("balance") || e.hasPrefix("spend_cap") || e.hasPrefix("self_limit") {
            return "Anthropic did not write them: the account is out of credit or at its spending limit. Add credit, then click Try Again."
        }
        if e.hasPrefix("config_error") { return "Anthropic refused the request: check the Anthropic key in Settings \u{203A} Keys. A new key writes them by itself." }
        if e.localizedCaseInsensitiveContains("claude key") { return "They are written once an Anthropic key is added." }
        if ["parse_failed", "schema_invalid", "truncated"].contains(where: e.hasPrefix) { return "The answer came back incomplete. Click Try Again." }
        return "Anthropic could not be reached or was busy. Click Try Again."
    }
    /// Try Again: the failed notes go back to the queue (copilot after retry); the engine writes them within a minute.
    static func retry(_ dir: String) async -> String {
        let r = await CLI.run(["after", "retry", "--call", dir])
        Log.shared.event("notes_try_again", ["ok": r.code == 0])
        return r.code == 0 ? "Writing the notes again: this takes up to a minute." : "Could not start them again: \(r.error ?? r.refused.first ?? "try once more")."
    }
}
