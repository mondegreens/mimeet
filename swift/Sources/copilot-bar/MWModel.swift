// The main window's state: which screen is open, the meetings list, the agents' status (from the bar's own links to
// capture and the engine), and the New meeting form with its Prepare steps.
import AppKit
import CopilotKit
import Foundation
import SwiftUI

enum Screen: Hashable { case home, setup(String?), meeting(String) }   // setup(nil): a new meeting not prepared yet

@MainActor final class AppModel: ObservableObject {
    static let shared = AppModel()
    @Published var screen: Screen? = .home
    /// ⌘B shows and hides the sidebar; ⌘/ lists every shortcut (as Claude's own desktop app does)
    @Published var sidebar: NavigationSplitViewVisibility = .all
    @Published var showShortcuts = false
    @Published var items: [MeetingItem] = []
    @Published var keysMissing: [String] = []
    /// What is off or reduced for want of a key, in the engine's words (`copilot capabilities`, engine keys/capabilities.ts)
    @Published var keyLines: [String] = []
    /// The keys voice translation needs are in (the engine's capability table): Home says once that it can be turned on
    @Published var voiceReady = false
    /// A key for a service that writes down speech is in: the microphone buttons use it instead of the Mac's own dictation
    @Published var speechReady = false
    /// keys saved during a call: the engine restarts to read them once the call has ended (MWSettings.swift saveAll)
    var restartEngineAfterCall = false
    @Published var captureState = "off"
    @Published var captureFresh = false
    @Published var liveSessionControlError: String?
    @Published var engineFresh = false
    @Published var overlayUp = false
    @Published var autostart = Config.autostart
    @Published var now = Date()
    let live = LiveStream()
    private var timer: Timer?
    private var setups: [String: SetupModel] = [:]   // forms kept while the window is open, so a switch never loses typing
    private var draft: SetupModel?
    private var lastCallDir: String?
    private var keysCheckedAt = Date.distantPast

    init() {
        live.onCall = { [weak self] dir in
            guard let self else { return }
            // a call that starts opens its own meeting (the window opens by itself on call_started, MWWindow)
            if let dir, dir != self.lastCallDir { self.screen = .meeting(dir) }
            self.lastCallDir = dir; self.refresh()
        }
    }
    func appear() {
        live.start(); refresh(force: true)
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.refresh() } }
    }
    func disappear() { timer?.invalidate(); timer = nil; live.stop() }
    var liveDir: String? { live.callDir ?? (engine.fresh ? engine.snapshot["call_dir"] as? String : nil) }

    func refresh(force: Bool = false) {
        now = Date()
        // equal values are not assigned: every assignment to a published value redraws the windows that read it
        if captureFresh != capture.fresh { captureFresh = capture.fresh }; if engineFresh != engine.fresh { engineFresh = engine.fresh }
        for (part, up) in [("recorder", captureFresh), ("copilot", engineFresh)] { if up { downSince[part] = nil } else if downSince[part] == nil { downSince[part] = Date() } }
        let down = downSince.filter { Date().timeIntervalSince($0.value) >= 10 }.keys.sorted(); if partsDown != down { partsDown = down }
        let state = capture.snapshot["state"] as? String ?? "off"; if captureState != state { captureState = state }
        let overlay = engine.snapshot["overlay_up"] as? Bool ?? false; if overlayUp != overlay { overlayUp = overlay }
        let auto = Config.autostart; if autostart != auto { autostart = auto }
        items = Meetings.scan(liveDir: liveDir)
        if restartEngineAfterCall && liveDir == nil { restartEngineAfterCall = false; kickstart("engine"); keysCheckedAt = .distantPast }
        // the live row says what is true: "Recording" only while it records (a call with recording off must not say Recording)
        if captureState != "capturing" { items = items.map { $0.kind == .live ? MeetingItem(id: $0.id, kind: .live, title: $0.title, sub: $0.sub.replacingOccurrences(of: "Recording ·", with: captureState == "off" ? "Not recorded ·" : "Connecting audio ·"), dot: .past, start: $0.start, slug: $0.slug) : $0 } }
        // the keys, and what works without which: every 15 s, but every 2 minutes during a call (each check starts a Node process;
        // a key added mid-call is seen at once through keysChanged)
        if force || Date().timeIntervalSince(keysCheckedAt) > (liveDir == nil ? 15 : 120) {
            keysCheckedAt = Date()
            DispatchQueue.global(qos: .utility).async { let miss = Keys.names.filter { !Keys.optional.contains($0) && !Keys.stored($0) }
                DispatchQueue.main.async { MainActor.assumeIsolated { AppModel.shared.keysMissing = miss } } }
            Task { let r = await CLI.run(["capabilities"]); if r.code == 0 { keyLines = r.json["lines"] as? [String] ?? []
                let on = Set((r.json["items"] as? [[String: Any]] ?? []).filter { $0["on"] as? Bool == true }.compactMap { $0["feature"] as? String })
                voiceReady = on.contains("voice"); speechReady = on.contains("speech_you") } }
        }
    }
    func keysChanged() { keysCheckedAt = .distantPast; refresh() }

    // The pre-call check by itself (no extra steps for the person): 3 minutes before a prepared
    // meeting, even with the window closed, the copilot runs the check. Quiet when it passes; when something is red (a key,
    // the documents, a part not running, the microphone blocked) the window opens on that meeting with the failing step shown,
    // while there is still time to fix it. Each meeting is checked at most once in 10 minutes.
    private var preCallChecked: [String: Date] = [:]
    private var preCallTimer: Timer?
    func startPreCallWatch() {
        guard preCallTimer == nil else { return }
        preCallTimer = Timer.scheduledTimer(withTimeInterval: 20, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.preCallTick() } }
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in MainActor.assumeIsolated { self?.preCallTick() } }
    }
    // The readiness Home and the sidebar show stays true by itself (a check run only in
    // a meeting's last 3 minutes would leave Home saying Ready while recording is off): every meeting of the next 24 hours is checked again when its check is
    // over 10 minutes old, and at once when recording is turned on or off. Quiet: it never opens the window (preCallTick does).
    private var checkedCapture: String?
    private var quietChecking = false
    func refreshChecks(_ pending: [MeetingItem]) {
        guard !quietChecking, liveDir == nil else { return }
        let cap = capture.fresh ? (capture.snapshot["state"] as? String ?? "off") : "down", changed = checkedCapture != nil && checkedCapture != cap
        let age = { (dir: String) in Date().timeIntervalSince(((try? FileManager.default.attributesOfItem(atPath: dir + "/preflight.json")[.modificationDate] as? Date) ?? nil) ?? .distantPast) }
        let due = pending.filter { ($0.start ?? .distantPast) > Date().addingTimeInterval(-1800) && ($0.start ?? .distantFuture) < Date().addingTimeInterval(86_400) && (changed || age($0.id) > 600) }
        checkedCapture = cap
        guard !due.isEmpty else { return }
        quietChecking = true
        Task { @MainActor in for it in due { _ = await CLI.run(["preflight", "--slug", it.slug]) }; self.quietChecking = false; self.refresh() }
    }
    private var autoKeeping = false
    /// People notes save themselves once a call's notes are written, with the window open or not.
    func autoKeepNotes(_ past: [MeetingItem]) {
        guard !autoKeeping else { return }
        let due = past.filter { Date().timeIntervalSince($0.start ?? .distantPast) < 7 * 86_400 && FileManager.default.fileExists(atPath: $0.id + "/pending_write.json") }
        guard !due.isEmpty else { return }
        autoKeeping = true
        Task { @MainActor in for it in due { _ = await PeopleNotes.autoKeep(it.id) }; self.autoKeeping = false; self.refresh() }
    }
    func preCallTick() {
        let now = Date()
        let scanned = Meetings.scan(liveDir: liveDir)
        refreshChecks(scanned.filter { $0.kind == .pending }); autoKeepNotes(scanned.filter { $0.kind == .past }); refreshMemory(scanned.filter { $0.kind == .pending })
        // two minutes before a meeting the briefing comes to the person: the window opens on Home, once per meeting, never over a live call
        for it in scanned where it.kind == .pending && !briefOpened.contains(it.id) {
            guard let st = it.start, st.timeIntervalSince(now) <= 120, st.timeIntervalSince(now) >= -60 else { continue }
            briefOpened.insert(it.id)
            // the person may be in the app already (editing this very meeting): then nothing moves; else the window comes up quietly on Home
            if liveDir == nil && !(engine.fresh && (engine.snapshot["call_active"] as? Bool) == true) {
                refreshMemory([it], force: true)
                if !MainWindow.shared.isOpen { MainWindow.shared.show(quiet: true); screen = .home }
                Log.shared.event("brief_opened", ["slug": it.slug, "window_was_open": MainWindow.shared.isOpen])
            }
        }
        for it in Meetings.scan(liveDir: liveDir) where it.kind == .pending {
            guard let st = it.start, st.timeIntervalSince(now) <= 180, st.timeIntervalSince(now) >= -60 else { continue }
            if let t = preCallChecked[it.id], now.timeIntervalSince(t) < 600 { continue }
            preCallChecked[it.id] = now
            let slug = it.slug, dir = it.id
            Task { @MainActor in
                let pf = await CLI.run(["preflight", "--slug", slug])
                let rows = pf.json["items"] as? [[String: Any]] ?? []
                let bad = rows.filter { ($0["state"] as? String) == "red" || (($0["id"] as? String) == "permissions" && ($0["detail"] as? String ?? "").contains(" denied")) }
                Log.shared.event("precall_auto_check", ["slug": slug, "items": rows.count, "bad": bad.map { $0["id"] as? String ?? "" }])
                guard rows.isEmpty || !bad.isEmpty else { return }
                // never pull the window away from a live call: the next meeting's problem waits until this call ends
                // a call may have started while the check ran (or the window is pulled onto the form at call start):
                // ask the engine itself, check the meeting is still waiting, and stay quiet within 30 s of its start
                let callOn = self.liveDir != nil || (engine.fresh && (engine.snapshot["call_active"] as? Bool) == true)
                let stillWaiting = FileManager.default.fileExists(atPath: dir + "/setup.json") && (it.start ?? .distantPast).timeIntervalSinceNow > 30
                if callOn || !stillWaiting { Log.shared.event("precall_auto_check_deferred", ["slug": slug, "call_on": callOn]); if callOn { self.preCallChecked[dir] = nil }; return }
                MainWindow.shared.show(); self.screen = .setup(dir)
            }
        }
    }

    func newMeeting() { if draft == nil { draft = SetupModel(dir: nil) }; screen = .setup(nil) }

    // ---- a meeting from one sentence the person types or says who, when and what for; the
    // copilot reads it (on this Mac first, `copilot prep understand`), finds the files and runs the same Prepare as the form.
    // A correction is another sentence on that meeting. The form stays as "Edit details". ----
    @Published var sayText = ""
    @Published var sayBusy = false
    @Published var sayNote = ""
    @Published var corrections: [String: String] = [:]   // meeting folder -> the correction being typed
    @Published var alertText: String?
    /// Parts of the copilot not running for 10 s or more (a short gap at start is not a problem), each restartable from Home.
    @Published var partsDown: [String] = []
    /// The briefing per prepared meeting (copilot brief) and what other people owe the person (copilot owed): the person's own record, read on
    /// this Mac every few minutes, shown on Home without the person's asking.
    @Published var briefs: [String: [String: Any]] = [:]
    @Published var owed: [[String: Any]] = []
    private var briefAt: [String: Date] = [:], owedAt = Date.distantPast, memoryBusy = false
    private var briefOpened: Set<String> = []
    func refreshMemory(_ pending: [MeetingItem], force: Bool = false) {
        guard !memoryBusy else { return }
        let soon = pending.filter { ($0.start ?? .distantPast) > Date().addingTimeInterval(-1800) && ($0.start ?? .distantFuture) < Date().addingTimeInterval(7 * 86_400) }
        let due = soon.filter { force || Date().timeIntervalSince(briefAt[$0.id] ?? .distantPast) > 300 }, owedDue = force || Date().timeIntervalSince(owedAt) > 300
        guard !due.isEmpty || owedDue else { return }
        memoryBusy = true
        Task { @MainActor in
            for it in due { let r = await CLI.run(["brief", "--slug", it.slug]); if r.code == 0 { self.briefs[it.id] = r.json }; self.briefAt[it.id] = Date() }
            if owedDue { let r = await CLI.run(["owed"]); if r.code == 0 { self.owed = r.json["owed"] as? [[String: Any]] ?? [] }; self.owedAt = Date() }
            self.memoryBusy = false
        }
    }
    /// What the last Done or Clear All took off Owed to You, for its Undo; cleared after `owedUndoSeconds` or by the next one.
    @Published var owedCleared: [[String: Any]] = []
    private var owedUndoTask: Task<Void, Never>?
    static let owedUndoSeconds: UInt64 = 8
    /// Ticks one owed item on or off: its open loop, the action that says the same thing (so the meeting page agrees), and every
    /// copy of a promise repeated in another meeting.
    private func setOwed(_ o: [String: Any], _ on: Bool) {
        for r in [o] + (o["same"] as? [[String: Any]] ?? []) {
            guard let dir = r["dir"] as? String else { continue }
            if let k = r["loop"] as? Int { Meetings.setTick(dir, k, on, list: "loops_done") }
            if let i = r["index"] as? Int { Meetings.setTick(dir, i, on) }
        }
    }
    static func owedKey(_ o: [String: Any]) -> String { "\(o["dir"] as? String ?? "")#\(o["loop"] as? Int ?? -1)#\(o["index"] as? Int ?? -1)" }
    func markOwedDone(_ items: [[String: Any]]) {
        guard !items.isEmpty else { return }
        for o in items { setOwed(o, true) }
        let gone = Set(items.map(Self.owedKey)); owed.removeAll { gone.contains(Self.owedKey($0)) }
        owedCleared = items
        owedUndoTask?.cancel()
        owedUndoTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: Self.owedUndoSeconds * 1_000_000_000)
            if !Task.isCancelled { self.owedCleared = [] }
        }
    }
    func undoOwed() {
        guard !owedCleared.isEmpty else { return }
        for o in owedCleared { setOwed(o, false) }
        owed = (owedCleared + owed).sorted { ($0["date"] as? String ?? "") > ($1["date"] as? String ?? "") }
        owedCleared = []; owedUndoTask?.cancel()
    }
    private var downSince: [String: Date] = [:]                    // a refused delete or start from the sidebar, said in a dialog
    static func setup(from d: [String: Any], into s: Setup) -> Setup {
        var s = s
        if let v = d["title"] as? String, !v.isEmpty { s.title = v }
        // the wall-clock time in the person's zone, turned into an instant by this Mac's time zone rules (newer than the engine's Node)
        if let v = d["startLocal"] as? String, let t = Self.localTime(v) { s.start = t } else if let v = d["start"] as? String, let t = isoDate(v) { s.start = t }
        if let v = d["lengthMin"] as? Int { s.lengthMin = Setup.lengths.min { abs($0 - v) < abs($1 - v) } ?? 60 }
        if let v = d["app"] as? String { s.app = v }
        if let v = d["people"] as? [[String: Any]] { s.people = v.map { Person(name: $0["name"] as? String ?? "", org: $0["org"] as? String ?? "", role: $0["role"] as? String ?? "") } }
        if let v = d["goal"] as? String, !v.isEmpty { s.goal = v }
        if let v = d["materials"] as? [String] { s.materials = v }
        return s
    }
    static func nowLocal() -> String { let f = DateFormatter(); f.dateFormat = "yyyy-MM-dd'T'HH:mm"; return f.string(from: Date()) }
    static func localTime(_ v: String) -> Date? {
        let p = v.split { $0 == "-" || $0 == "T" || $0 == ":" }.compactMap { Int($0) }; guard p.count >= 5 else { return nil }
        return Calendar.current.date(from: DateComponents(timeZone: .current, year: p[0], month: p[1], day: p[2], hour: p[3], minute: p[4]))
    }
    static func details(_ s: Setup) -> [String: Any] {
        ["title": s.title, "start": isoString(s.start), "startLocal": { let f = DateFormatter(); f.dateFormat = "yyyy-MM-dd'T'HH:mm"; return f.string(from: s.start) }(), "lengthMin": s.lengthMin, "app": s.app, "people": s.people.map { ["name": $0.name, "org": $0.org, "role": $0.role] }, "goal": s.goal,
         "materials": s.materials]
    }
    /// One sentence -> a prepared meeting. When the start is not clear, nothing is prepared: the note asks for it.
    func prepareFromSentence() async {
        let text = sayText.trimmingCharacters(in: .whitespacesAndNewlines); guard !text.isEmpty, !sayBusy else { return }
        sayBusy = true; sayNote = "Reading it…"; defer { sayBusy = false }
        // a question goes to Ask your meetings (MWLibraryAsk.swift: all meetings and files); anything else prepares a meeting
        let q = await CLI.run(["is-question", "--text", text])
        if (q.json["question"] as? Bool) == true { sayText = ""; sayNote = ""; await LibraryAsk.shared.ask(text); return }
        let r = await CLI.run(["prep", "understand", "--text", text, "--now-local", Self.nowLocal()])
        guard r.code == 0, let d = r.json["details"] as? [String: Any] else { sayNote = r.error ?? r.refused.joined(separator: "; "); return }
        let unclear = r.json["unclear"] as? [String] ?? []
        // no time in the sentence: the meeting is set for the next full hour and said so, never refused; Start now
        // or a correction moves it
        let noTime = unclear.contains("when it starts"), rest = unclear.filter { $0 != "when it starts" }
        let sm = SetupModel(dir: nil); sm.s = Self.setup(from: d, into: Setup()); if noTime { sm.s.start = SetupModel.nextSlot() }
        sayNote = "Preparing \(sm.s.title)…"
        await sm.prepare()
        if let dir = sm.dir {
            setups[dir] = sm; sayText = ""
            sayNote = ([noTime ? "No time given: set for \(Fmt.dayTime(sm.s.start)). Correct it below, or click Start Now when the call begins." : nil,
                        rest.isEmpty ? nil : "Not clear yet: \(rest.joined(separator: ", ")). Correct it below.",
                        (r.json["note"] as? String).flatMap { $0.isEmpty ? nil : $0 }] as [String?]).compactMap { $0 }.joined(separator: " ")
        } else { sayNote = sm.message.isEmpty ? "Could not prepare it." : sm.message }
        refresh(force: true)
    }
    /// A correction on a prepared meeting: only what the sentence names changes, then Prepare runs again.
    func correct(_ dir: String) async {
        let text = (corrections[dir] ?? "").trimmingCharacters(in: .whitespacesAndNewlines); guard !text.isEmpty else { return }
        let sm = setupModel(dir); guard !sm.running else { return }
        let r = await CLI.run(["prep", "understand", "--text", text, "--now-local", Self.nowLocal(), "--current", "-"], stdin: JSONLine.encode(Self.details(sm.s)))
        guard r.code == 0, let d = r.json["details"] as? [String: Any] else { sm.message = r.error ?? r.refused.joined(separator: "; "); return }
        sm.s = Self.setup(from: d, into: sm.s); corrections[dir] = ""
        await sm.prepare(); refresh(force: true)
    }
    func setupModel(_ dir: String?) -> SetupModel {
        guard let dir else { if draft == nil { draft = SetupModel(dir: nil) }; return draft! }
        if let m = setups[dir] { return m }
        let m = SetupModel(dir: dir); setups[dir] = m; return m
    }
    /// Discard: the unsaved New meeting form is dropped and a blank one opens (nothing was written for it).
    func discardDraft() { draft?.cancelSave(); draft = SetupModel(dir: nil); screen = .setup(nil); Log.shared.event("window_draft_discarded", [:]) }

    /// Delete a meeting, prepared or past: its folder goes to the Trash (recoverable in Finder), never removed outright. Refused
    /// only while something still uses the folder: its Prepare running, the live call, notes being written.
    func deleteMeeting(_ dir: String) -> String? {
        if setups[dir]?.running == true { return "Wait until Prepare finishes, then delete it." }
        if dir == liveDir { return "This call is live: it can be deleted after it ends." }
        var put: NSURL?
        do { try FileManager.default.trashItem(at: URL(fileURLWithPath: dir), resultingItemURL: &put) }
        catch { return "Could not move it to the Trash: \(error.localizedDescription)" }
        setups[dir] = nil; corrections[dir] = nil
        Log.shared.event("window_meeting_deleted", ["dir": dir, "trash": put?.path ?? ""])
        if screen == .setup(dir) || screen == .meeting(dir) { screen = .home }
        refresh(force: true); return nil
    }

    /// Start now (a meeting starts when the person says so, not only inside its time window, and with no field filled).
    /// A call already live without a prepared meeting takes this one at once: its files join the call's folder and the engine
    /// restarts to read them (an engine restart continues the same call); recording turns on for it. With no call yet, the
    /// meeting starts now (without waiting for a call app):
    /// its start moves to now in any app, then capture starts a call by hand that records the microphone and the Mac's sound at
    /// once, and the window opens on it; End meeting stops it. An unsaved form is prepared first.
    func startNow(_ sm: SetupModel, record: Bool = true) async {
        await sm.idle()   // a save in progress finishes first (otherwise Start now pressed during a save does nothing)
        if let live = liveDir {
            if record && captureFresh && captureState == "off" { resumeRecording() }
            // a call that started on another prepared meeting keeps it: two briefs in one call would mix their files and rules
            if FileManager.default.fileExists(atPath: live + "/brief.md") {
                let cj = readJSON(live + "/call.json") ?? [:]
                sm.message = "The call now running already has its meeting (\(Meetings.title(live, slug: cj["slug"] as? String ?? ""))): it is shown under Now."; return
            }
            if sm.dir == nil || sm.dirty { await sm.prepare() }
            guard let dir = sm.dir else { if sm.message.isEmpty { sm.message = "Could not save the meeting." }; return }
            let fm = FileManager.default
            do {
                for f in try fm.contentsOfDirectory(atPath: dir) where !fm.fileExists(atPath: live + "/" + f) { try fm.copyItem(atPath: dir + "/" + f, toPath: live + "/" + f) }
                try fm.removeItem(atPath: dir)
            } catch { sm.message = "Could not join the live call: \(error.localizedDescription)"; return }
            setups[dir] = nil
            Log.shared.event("window_start_now", ["into_live": true, "dir": live])
            kickstart("engine"); screen = .meeting(live); refresh(force: true); return
        }
        // a prepared meeting with no other edits only moves its start (no second Claude call); a new or edited one is prepared
        let onlyTime = sm.dir != nil && !sm.dirty
        sm.s.start = Date(); sm.s.app = "any"
        if onlyTime { guard await sm.retime() else { return } } else { await sm.prepare() }
        guard sm.dir != nil else { if sm.message.isEmpty { sm.message = "Could not save the meeting." }; return }
        Log.shared.event("window_start_now", ["into_live": false, "dir": sm.dir ?? ""])
        refresh(force: true)
        guard captureFresh else {
            sm.message = "Saved, but the recorder is not running, so nothing can be recorded: quit and reopen Mimeet, then click Start Now again."
            return
        }
        askPermissionsIfNeeded()
        sm.message = ""
        // the engine takes the meeting whose start is now (matchBrief), so the call starts only after the meeting is saved above
        let ack: [String: Any]? = await withCheckedContinuation { k in capture.cmd("start_call", ["by": "window"], timeout: 8) { k.resume(returning: $0) } }
        let ok = (ack?["ok"] as? Bool) ?? false && ack?["state"] as? String != "off"
        Log.shared.event("window_start_call", ["ok": ok, "call_id": ack?["call_id"] as? String ?? "", "started": ack?["started"] as? Bool ?? false])
        // success says nothing here: the window turns to the live meeting, which shows the recording;
        // only a failure is written, with what to do
        sm.message = ok ? "" : "Could not start the recording. Quit and reopen Mimeet, then click Start Now again."
        if ok { MainWindow.shared.show(quiet: true) }
    }
    // ---- predicted next steps ----
    /// A call running with no meeting of its own: the prepared meeting it most likely is, the nearest one within 12 hours (for example,
    /// one set for 00:00 with the call at 10:00). Offered with one click, never joined by itself: a wrong meeting is worse than none.
    func guess(forLive live: String) -> MeetingItem? {
        guard !FileManager.default.fileExists(atPath: live + "/brief.md") else { return nil }
        return items.filter { $0.kind == .pending && abs(($0.start ?? .distantPast).timeIntervalSince(now)) < 12 * 3600 }
            .min { abs(($0.start ?? now).timeIntervalSince(now)) < abs(($1.start ?? now).timeIntervalSince(now)) }
    }
    /// Prepared meetings whose time passed with no call: out of Upcoming, into "Not held" (kept until the person clears them).
    var notHeld: [MeetingItem] { items.filter { $0.kind == .pending && ($0.start ?? .distantFuture) < now.addingTimeInterval(-1800) } }
    func clearNotHeld() -> String? { for it in notHeld { if let e = deleteMeeting(it.id) { return e } }; return nil }
    /// A call is on and has no meeting yet: a new meeting is for this call.
    var liveWithoutMeeting: Bool { liveDir.map { !FileManager.default.fileExists(atPath: $0 + "/brief.md") } ?? false }
    /// Recording turned on from a failed pre-call check: the check runs again at once, so the meeting says ready without a wait.
    func turnOnRecordingFor(_ dir: String) {
        resumeRecording()
        let slug = (dir as NSString).lastPathComponent
        Task { @MainActor in try? await Task.sleep(nanoseconds: 1_200_000_000); _ = await CLI.run(["preflight", "--slug", slug]); self.refresh(force: true) }
    }

    /// Start now from Home with nothing filled in: a blank meeting, named by its time.
    @discardableResult func startBlank() async -> SetupModel { let sm = SetupModel(dir: nil); draft = sm; screen = .setup(nil); await startNow(sm); return sm }

    /// The first Prepare of a new meeting gives it a folder: the form moves under that folder's key.
    func prepared(_ m: SetupModel) {
        if let d = m.dir, draft === m { draft = nil; if screen == .setup(nil) { screen = .setup(d) } }
        registerPreparing(m)
        refresh()
    }

    /// Calendar-created folders become visible to Home as soon as `prep init` makes prep.json.
    /// Register the complete model immediately so a Home refresh cannot cache that partial
    /// filesystem fallback as the user's form. Keep any active or edited form intact.
    func registerPreparing(_ m: SetupModel) {
        guard let d = m.dir else { return }
        if let current = setups[d], current !== m {
            guard SetupCachePolicy.mayAdoptPreparedModel(existingHadSetupFile: current.hasPersistedSetup,
                                                         existingRunning: current.running, existingDirty: current.dirty) else { return }
        }
        setups[d] = m
    }

    // ---- recording (capture): the same commands as the bar, marked as the window's (a person's action, Capture.swift) ----
    /// The next call will be recorded: the recorder runs and is not switched off (idle = waiting for a call). Home's words follow this,
    /// never the wish: with recording off a call still opens its window, but nothing is recorded or transcribed.
    var recordsCalls: Bool { captureFresh && captureState != "off" }
    var recording: (text: String, sub: String, on: Bool) {
        if !captureFresh { return ("Recording unavailable", "The recorder is not running", false) }
        switch captureState {
        case "capturing":
            let t = items.first { $0.kind == .live }
            return ("Recording", [live.callApp, t?.title ?? ""].filter { !$0.isEmpty }.joined(separator: " · "), true)
        case "rebuilding": return ("Reconnecting audio", "Audio devices changed", true)
        case "idle": return ("Ready to record", "Starts by itself with your next call", false)
        default:
            if liveDir != nil { return ("Recording off", "Resume recording in this meeting", false) }
            return ("Recording off", autostart ? Config.globalShortcuts ? "Turn it on in the menu bar or with ⌃⌥⌘C" : "Turn it on in the menu bar" : "A small window asks when a call starts", false)
        }
    }
    /// "Record calls by themselves": config capture.autostart, recording on or off to match, then capture restarts to read it.
    func setAutostart(_ on: Bool) {
        do { try Config.set("capture", "autostart", on) } catch { NSSound.beep(); return }
        autostart = on
        capture.cmd("set_capture", ["enabled": on, "by": "window"]) { _ in DispatchQueue.main.async { kickstart("capture") } }
        if on { askPermissionsIfNeeded() }
    }
    /// owner.names: the engine reads them at start, so it restarts (a call in progress continues).
    func saveNames(_ n: [String]) -> String {
        let clean = n.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }.filter { !$0.isEmpty }
        guard !clean.isEmpty else { return "Keep at least one name." }
        do { try Config.set("owner", "names", clean); kickstart("engine"); return "Names saved." }
        catch { return "Could not save the names: \(error.localizedDescription)" }
    }
    /// paths.meetings: the engine reads it at start. Meetings already in the old folder stay there.
    func setMeetingsFolder(_ p: String) -> String {
        let old = Config.meetingsDir
        do { try FileManager.default.createDirectory(atPath: p, withIntermediateDirectories: true); try Config.set("paths", "meetings", MW.tilde(p)) }
        catch { return "Could not change the folder: \(error.localizedDescription)" }
        kickstart("engine"); setups = [:]; draft = nil; screen = .home; refresh()
        return "New calls and setups go to \(MW.tilde(p)). What is already in \(MW.tilde(old)) stays there."
    }
    @Published var doneTab = 0
    /// Record from the window (Start now, Record this call, Turn on recording) is for this call only: with "record calls by
    /// themselves" off, capture goes back to off when that call ends (a one-off Start now must not record every later call).
    func resumeRecording() { capture.cmd("set_capture", ["enabled": true, "by": "window", "once": true]) { ack in Log.shared.event("window_resume_recording", ["ok": (ack?["ok"] as? Bool) ?? false]) }; askPermissionsIfNeeded() }
    /// macOS asks for the microphone and system audio once; asked when the person turns recording on, not in the middle of the person's first call.
    func askPermissionsIfNeeded() {
        guard liveDir == nil else { return }
        capture.cmd("permissions_status") { ack in
            let mic = ack?["mic"] as? String ?? ""
            guard mic == "not_determined" else { return }
            // the window stand never raises a real macOS dialog on the screen of the person running it
            if MWTest.enabled { Log.shared.event("permissions_would_ask", ["mic": mic]); return }
            capture.cmd("request_permissions") { _ in Log.shared.event("permissions_asked", ["mic": mic]) }
        }
    }
    /// End meeting on a meeting started by hand: the call ends now and its notes are written, as when a call app leaves a call.
    func endManualCall() { capture.cmd("end_call", ["by": "window"]) { ack in Log.shared.event("window_end_call", ["ok": (ack?["ok"] as? Bool) ?? false, "err": ack?["err"] as? String ?? ""]) } }
    func endCopilotSession() { capture.cmd("end_call", ["by": "window"]) { ack in Log.shared.event("window_end_copilot_session", ["ok": (ack?["ok"] as? Bool) ?? false, "err": ack?["err"] as? String ?? ""]) } }
    func stopRecording() { capture.cmd("set_capture", ["enabled": false, "by": "window"]) { ack in Log.shared.event("window_stop_recording", ["ok": (ack?["ok"] as? Bool) ?? false]) } }
    func setLiveRecording(_ enabled: Bool, expectedCallID: String) {
        capture.cmd("set_capture", ["enabled": enabled, "by": "window", "once": enabled, "expected_call_id": expectedCallID]) { [weak self] ack in
            let ok = (ack?["ok"] as? Bool) ?? false
            let err = ack?["err"] as? String
            Log.shared.event(enabled ? "window_resume_recording" : "window_stop_recording", ["ok": ok, "err": err ?? ""])
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.liveSessionControlError = ok ? nil : Self.sessionControlError(err) } }
        }
    }
    /// The call whose Stop Recording was clicked and not answered yet: a recorder that is reconnecting audio answers a moment later.
    @Published var stoppingCallID: String?
    func endCopilotSession(expectedCallID: String) {
        stoppingCallID = expectedCallID
        capture.cmd("end_call", ["by": "window", "expected_call_id": expectedCallID]) { [weak self] ack in
            let ok = (ack?["ok"] as? Bool) ?? false
            let err = ack?["err"] as? String
            Log.shared.event("window_end_copilot_session", ["ok": ok, "err": err ?? ""])
            DispatchQueue.main.async { MainActor.assumeIsolated {
                self?.liveSessionControlError = ok ? nil : Self.sessionControlError(err)
                self?.stoppingCallID = nil
            } }
        }
    }
    private static func sessionControlError(_ err: String?) -> String {
        if err == "stale_call_id" { return "This call has changed. Reopen the current call before changing its recording." }
        if err == "no_active_call" { return "This meeting has already ended." }
        return "Could not change the recording. Quit and reopen Mimeet, then try again."
    }
}

// ---- New meeting: the form and its Prepare ----
enum StepState { case todo, running, ok, warn, fail }
struct PrepStep: Identifiable { let id: String; var state: StepState; var text: String; var detail: [String] = []; var needsKeys = false }

@MainActor final class SetupModel: ObservableObject {
    @Published var s: Setup
    @Published var steps: [PrepStep]
    @Published var running = false
    @Published var message = ""
    private(set) var dir: String?
    private(set) var hasPersistedSetup = false
    private var preparedForm: Setup?

    init(dir: String?) {
        self.dir = dir
        if let dir {
            hasPersistedSetup = FileManager.default.fileExists(atPath: dir + "/setup.json")
            s = Meetings.setupFor(dir)
        } else { var x = Setup(); x.start = SetupModel.nextSlot(); s = x }
        steps = SetupModel.stepsFrom(dir)
        preparedForm = dir.map { _ in s }
    }
    var dirty: Bool { preparedForm != s }
    // ---- the form saves itself ----
    private var saveTask: Task<Void, Never>?
    private var failedForm: Setup?
    func cancelSave() { saveTask?.cancel(); saveTask = nil }
    /// Waits for a running save or prepare to end (at most two minutes).
    func idle() async { var n = 0; while running && n < 600 { try? await Task.sleep(nanoseconds: 200_000_000); n += 1 } }   // a save that failed waits for the person's next edit instead of retrying the same form in a loop
    private var hasContent: Bool { [s.title, s.goal].contains { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } || !s.people.isEmpty || !s.materials.isEmpty }
    /// Called on every change of the form, 1.5 s after the last one: a new form with anything in it is prepared (as Prepare did);
    /// a saved one rewrites its setup (brief, rules, names: free) and is prepared again only when its files changed, since that is
    /// the one paid step (ready answers). A change made while it runs is saved when the run ends.
    func changed() {
        guard !running, dir != nil || hasContent, s != failedForm else { return }
        saveTask?.cancel()
        saveTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 1_500_000_000); guard !Task.isCancelled, !self.running, self.dirty || self.dir == nil else { return }
            if self.dir == nil || self.preparedForm?.materials != self.s.materials { await self.prepare() } else { await self.saveQuietly() }
        }
    }
    /// The setup rewritten without the paid step, then the check, so the one status line stays true.
    @discardableResult
    func saveQuietly() async -> Bool {
        guard let dir, !running else { return false }
        running = true; defer { running = false; if dirty { changed() } }
        let form = s, slug = (dir as NSString).lastPathComponent
        for (kind, body) in [("brief", Meetings.brief(form, slug: slug)), ("contract", JSONLine.encode(Meetings.contract(form))), ("glossary", Meetings.glossary(form))] {
            let r = await CLI.run(["prep", "put", kind, "--slug", slug], stdin: body)
            if r.code != 0 { message = "Not saved: \(kind): \(r.error ?? r.refused.joined(separator: "; "))"; failedForm = form; return false }
        }
        do { let enc = JSONEncoder(); enc.dateEncodingStrategy = .iso8601; enc.outputFormatting = [.prettyPrinted, .sortedKeys]; try Paths.atomicWrite(try enc.encode(form), to: dir + "/setup.json") }
        catch { message = "Not saved: \(error.localizedDescription)"; failedForm = form; return false }
        hasPersistedSetup = true
        preparedForm = form; message = ""; failedForm = nil
        let pf = await CLI.run(["preflight", "--slug", slug]); if pf.json["items"] != nil, let i = steps.firstIndex(where: { $0.id == "check" }) { steps[i] = Self.preflightStep(pf.json); saveSteps(dir) }
        Log.shared.event("window_autosave", ["dir": dir])
        return true
    }
    static func nextSlot() -> Date { let c = Calendar.current; let d = Date().addingTimeInterval(3600); return c.date(bySettingHour: c.component(.hour, from: d), minute: 0, second: 0, of: d) ?? d }

    /// The step list as it stands in the folder (after a restart, or for a meeting the skill prepared).
    static func stepsFrom(_ dir: String?) -> [PrepStep] {
        guard let dir else { return blank }
        if let saved = readJSON(dir + "/app-prep.json")?["steps"] as? [[String: Any]] {
            // the check is read from preflight.json itself: the 3-minute check rewrites it after Prepare, so a saved step alone could show an
            // old failure on Home while the sidebar (which reads preflight.json) says ready
            let pf = readJSON(dir + "/preflight.json")
            return saved.filter { $0["id"] as? String != "answers" }.map { $0["id"] as? String == "check" && pf != nil ? preflightStep(pf!) :   // a list saved by a build with ready answers
                PrepStep(id: $0["id"] as? String ?? "", state: ["ok": .ok, "warn": .warn, "fail": .fail][$0["state"] as? String ?? ""] ?? .todo,
                         text: $0["text"] as? String ?? "", detail: $0["detail"] as? [String] ?? [], needsKeys: $0["needs_keys"] as? Bool ?? false) }
        }
        var st = blank
        st[0] = PrepStep(id: "setup", state: exists(dir + "/brief.md") ? .ok : .todo, text: "Setup saved")
        if let ic = readJSON(dir + "/index.complete") { st[1] = PrepStep(id: "files", state: .ok, text: "\(ic["files"] as? Int ?? 0) files read and searchable") }
        let g = lineCount(dir + "/glossary.txt"); if g > 0 { st[2] = PrepStep(id: "names", state: .ok, text: "\(g) names and key terms for the speech services") }
        if let pf = readJSON(dir + "/preflight.json") { st[3] = preflightStep(pf) }
        return st
    }
    static let blank = [PrepStep(id: "setup", state: .todo, text: "Setup saved"), PrepStep(id: "files", state: .todo, text: "Materials read and searchable"),
                        PrepStep(id: "names", state: .todo, text: "Names and key terms sent to the speech services"), PrepStep(id: "check", state: .todo, text: "Pre-call check")]
    static let checkNames = ["brief": "Setup", "documents": "Files", "key_anthropic": "Anthropic key", "key_elevenlabs": "ElevenLabs key",
                             "key_deepgram": "Deepgram key", "key_soniox": "Soniox key", "key_pokee": "Pokee key", "capture": "Recorder", "permissions": "Permissions",
                             "local_speech": "Speech on this Mac", "engine": "Mimeet", "pdf_reader": "PDF reader"]
    /// Red only for what stops the call (the engine says which); amber items are notes, and the meeting still starts.
    static func preflightStep(_ pf: [String: Any]) -> PrepStep {
        let items = pf["items"] as? [[String: Any]] ?? []
        let name = { (id: String) in checkNames[id] ?? id.replacingOccurrences(of: "_", with: " ") }
        let reds = items.filter { ($0["state"] as? String) == "red" }, ambers = items.filter { ($0["state"] as? String) == "amber" }
        let lines = (reds + ambers).map { "\(name($0["id"] as? String ?? "")): \($0["detail"] as? String ?? "")" }
        let red = !reds.isEmpty
        let text = red ? "Pre-call check: \(reds.count) problem\(reds.count == 1 ? "" : "s") to fix" : ambers.isEmpty ? "Ready to start" : "Ready to start · \(ambers.count) note\(ambers.count == 1 ? "" : "s")"
        return PrepStep(id: "check", state: red ? .fail : ambers.isEmpty ? .ok : .warn, text: text, detail: lines,
                        needsKeys: items.contains { ($0["id"] as? String ?? "").hasPrefix("key_") && ($0["state"] as? String) != "green" })
    }
    private func set(_ i: Int, _ st: StepState, _ text: String, _ detail: [String] = [], keys: Bool = false) { steps[i] = PrepStep(id: steps[i].id, state: st, text: text, detail: detail, needsKeys: keys) }

    /// Prepare: setup (prep init/put), materials (index build), names (glossary), pre-call check (preflight). Each step says what
    /// it did or why not; a refused step never hides the next ones. Nothing here calls a paid model.
    func prepare() async {
        guard !running else { return }
        defer { if dirty && !running { if preparedForm == nil { failedForm = s }; changed() } }
        // no field is required: an empty title becomes the
        // meeting's time, an empty goal stays empty (answers then start from the title and the talk)
        // the date, not "Today"/"Tomorrow": the title is stored and read on later days
        if s.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { let f = DateFormatter(); f.dateFormat = "d MMM, HH:mm"; s.title = "Meeting \(f.string(from: s.start))" }
        let title = s.title.trimmingCharacters(in: .whitespacesAndNewlines)
        running = true; message = ""; defer { running = false }
        let form = s
        steps = Self.blank; set(0, .running, "Saving the setup…")
        // 1. setup: a folder (prep init, once), then the brief, the rules, the sources and the names, through the CLI
        if dir == nil {
            var a = ["prep", "init", "--title", title, "--start", isoString(form.start), "--window", String(form.windowMin)]
            if let m = CallApp.by(form.app).match { a += ["--app", m] }
            let r = await CLI.run(a)
            guard r.code == 0, let slug = r.json["slug"] as? String else { set(0, .fail, "Setup not saved", [r.error ?? r.refused.joined(separator: "; ")]); return }
            dir = Meetings.pendingDir(slug)
            AppModel.shared.registerPreparing(self)
        }
        guard let dir else { return }
        let slug = (dir as NSString).lastPathComponent
        var problems: [String] = []
        for (kind, body) in [("brief", Meetings.brief(form, slug: slug)), ("contract", JSONLine.encode(Meetings.contract(form))), ("glossary", Meetings.glossary(form))] {
            let r = await CLI.run(["prep", "put", kind, "--slug", slug], stdin: body)
            if r.code != 0 { problems.append("\(kind): \(r.error ?? r.refused.joined(separator: "; "))") }
        }
        let mats = form.materials.filter { exists($0) }
        if mats.count < form.materials.count { problems.append("not found any more: \(form.materials.filter { !exists($0) }.map { ($0 as NSString).lastPathComponent }.joined(separator: ", "))") }
        if !mats.isEmpty {
            // An empty source list is still needed so index build can add the automatic <meetings>/me path.
            let r = await CLI.run(["prep", "put", "sources", "--slug", slug], stdin: JSONLine.encode(["paths": mats.map { ["path": $0, "recursive": true] }, "web_allowed": false]))
            if r.code != 0 { problems.append("materials: \(r.error ?? r.refused.joined(separator: "; "))") }
        }
        do { let enc = JSONEncoder(); enc.dateEncodingStrategy = .iso8601; enc.outputFormatting = [.prettyPrinted, .sortedKeys]; try Paths.atomicWrite(try enc.encode(form), to: dir + "/setup.json") }
        catch { problems.append("setup.json: \(error.localizedDescription)") }
        hasPersistedSetup = FileManager.default.fileExists(atPath: dir + "/setup.json")
        set(0, problems.isEmpty ? .ok : .warn, problems.isEmpty ? "Setup saved" : "Setup saved, with problems", problems)
        AppModel.shared.prepared(self)
        // 2. materials
        if mats.isEmpty { set(1, .warn, "No materials: add files if you want Ask to search them during the call") }
        else {
            set(1, .running, "Reading the materials…")
            let r = await CLI.run(["index", "build", "--slug", slug])
            let skipped = r.json["skipped"] as? [[String: Any]] ?? []
            let lines = skipped.prefix(5).map { "\((($0["file"] as? String) ?? "") as NSString).lastPathComponent): \($0["reason"] as? String ?? "")" } + (skipped.count > 5 ? ["and \(skipped.count - 5) more"] : [])
            if r.code == 0 {
                let files = r.json["files"] as? Int ?? 0, kw = (r.json["state"] as? String) == "keywords_only"
                set(1, skipped.isEmpty && !kw ? .ok : .warn, "\(files) files read and searchable" + (skipped.isEmpty ? "" : " · \(skipped.count) skipped") + (kw ? " (keyword search only)" : ""), lines)
            } else { set(1, .fail, "Materials not read", [r.error ?? r.refused.joined(separator: "; ")]) }
        }
        // 3. names: glossary.txt goes to all three speech services at call start (E2C_glossary_to_speech)
        let names = form.people.map(\.name).filter { !$0.isEmpty }
        let g = lineCount(dir + "/glossary.txt")
        set(2, g > 0 ? .ok : .warn, g > 0 ? "\(g) names and key terms ready for all three speech services\(names.isEmpty ? "" : ", so \(names.prefix(3).joined(separator: " and ")) \(names.count == 1 ? "is" : "are") spelled right")" : "No names to send: add the people")
        // 4. pre-call check
        set(3, .running, "Checking…")
        let pf = await CLI.run(["preflight", "--slug", slug])
        steps[3] = pf.json["items"] != nil ? Self.preflightStep(pf.json) : PrepStep(id: "check", state: .fail, text: "Pre-call check failed", detail: [pf.error ?? ""])
        preparedForm = form
        saveSteps(dir)
        Log.shared.event("window_prepare", ["steps": steps.map { "\($0.id):\($0.state)" }.joined(separator: ",")])
        AppModel.shared.prepared(self)
    }
    /// Start now on a prepared meeting: only the start (now) and the app (any) change, so only the brief and setup.json are written
    /// again; files, ready answers and names stay as prepared.
    func retime() async -> Bool {
        guard let dir, !running else { return false }
        let slug = (dir as NSString).lastPathComponent
        let r = await CLI.run(["prep", "put", "brief", "--slug", slug], stdin: Meetings.brief(s, slug: slug))
        guard r.code == 0 else { message = "Could not start it: \(r.error ?? r.refused.joined(separator: "; "))"; return false }
        do { let enc = JSONEncoder(); enc.dateEncodingStrategy = .iso8601; enc.outputFormatting = [.prettyPrinted, .sortedKeys]; try Paths.atomicWrite(try enc.encode(s), to: dir + "/setup.json") }
        catch { message = "Could not save the setup: \(error.localizedDescription)"; return false }
        preparedForm?.start = s.start; preparedForm?.app = s.app
        return true
    }
    private func saveSteps(_ dir: String) {
        let name: (StepState) -> String = { switch $0 { case .ok: "ok"; case .warn: "warn"; case .fail: "fail"; default: "todo" } }
        try? writeJSONAtomic(["at": isoString(Date()), "steps": steps.map { ["id": $0.id, "state": name($0.state), "text": $0.text, "detail": $0.detail, "needs_keys": $0.needsKeys] as [String: Any] }], dir + "/app-prep.json")
    }
    var matchLine: String {
        let f = DateFormatter(); f.dateFormat = "HH:mm"
        let a = s.start.addingTimeInterval(TimeInterval(-s.windowMin * 60)), b = s.start.addingTimeInterval(TimeInterval(s.windowMin * 60))
        let app = CallApp.by(s.app).match.map { "in \(appName($0))" } ?? "in any app"
        return "When a call starts \(app) between \(f.string(from: a)) and \(f.string(from: b)), this meeting opens by itself."
    }
}
