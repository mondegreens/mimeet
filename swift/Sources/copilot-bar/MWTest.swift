// Test seam for the main window, active only when MC_WINDOW_TEST=1 is in the bar's environment
// (the installed agent never has it). Commands come one JSON per line from $MC/run/window-test.in.jsonl and call the same
// functions the window's controls call; each result goes to $MC/run/window-test.out.jsonl. "shot" renders a window's content
// to a PNG from inside the app (no screen-recording permission needed). Real mouse clicks are not covered by this seam.
import AppKit
import CopilotKit
import Foundation

enum MWTest {
    static let enabled = ProcessInfo.processInfo.environment["MC_WINDOW_TEST"] == "1"
    /// A stand-in for the release service.
    static var updateSource: URL? { enabled ? ProcessInfo.processInfo.environment["MC_UPDATE_URL"].flatMap(URL.init(string:)) : nil }
    private static var offset: UInt64 = 0
    @MainActor static func start() {
        guard enabled else { return }
        Log.shared.event("window_test_seam_on", [:])
        Timer.scheduledTimer(withTimeInterval: 0.3, repeats: true) { _ in MainActor.assumeIsolated { poll() } }
    }
    @MainActor private static func poll() {
        let f = Paths.run + "/window-test.in.jsonl"
        guard let h = FileHandle(forReadingAtPath: f) else { return }
        defer { try? h.close() }
        try? h.seek(toOffset: offset)
        let d = h.readDataToEndOfFile(); guard !d.isEmpty, let s = String(data: d, encoding: .utf8), s.hasSuffix("\n") else { return }
        offset += UInt64(d.count)
        for l in s.split(separator: "\n") { if let m = JSONLine.decode(l) { Task { @MainActor in out(await run(m)) } } }
    }
    private static func out(_ r: [String: Any]) {
        let f = Paths.run + "/window-test.out.jsonl"
        if !FileManager.default.fileExists(atPath: f) { FileManager.default.createFile(atPath: f, contents: nil) }
        if let h = FileHandle(forWritingAtPath: f) { h.seekToEndOfFile(); h.writeSafely(Data((JSONLine.encode(r) + "\n").utf8)); try? h.close() }
    }
    @MainActor private static func run(_ m: [String: Any]) async -> [String: Any] {
        let id = m["id"] as? String ?? "", cmd = m["cmd"] as? String ?? ""
        var r: [String: Any] = ["id": id, "cmd": cmd, "ok": true]
        let a = AppModel.shared
        // no command keeps the keyboard (or a test window takes the user's keystrokes):
        // a window a command shows may come to the front, and the app that was in front gets the keyboard back when it is done
        let frontApp = NSWorkspace.shared.frontmostApplication
        // a click told to keep the focus (it opened a popover the next click goes into) leaves it: giving it back closes the popover
        let keepFocus = cmd == "click" && (m["keep"] as? Bool) == true
        defer { if !keepFocus, let f = frontApp, f.processIdentifier != ProcessInfo.processInfo.processIdentifier, NSApp.isActive, cmd != "activate" { f.activate() } }
        switch cmd {
        case "open": MainWindow.shared.show()
        case "close_main": MainWindow.shared.close()
        case "screen":
            let to = m["to"] as? String ?? "home"
            if to == "home" { a.screen = .home } else if to == "new" { a.newMeeting() }
            else if to.hasPrefix("setup:") { a.screen = .setup(String(to.dropFirst(6))) } else if to.hasPrefix("meeting:") { a.screen = .meeting(String(to.dropFirst(8))) }
        case "setup":
            guard case .setup(let dir) = a.screen ?? .home else { r["ok"] = false; r["error"] = "not on a setup screen"; break }
            let sm = a.setupModel(dir); let f = m["fields"] as? [String: Any] ?? [:]
            if let v = f["title"] as? String { sm.s.title = v }; if let v = f["goal"] as? String { sm.s.goal = v }
            if let v = f["start"] as? String, let d = isoDate(v) { sm.s.start = d }; if let v = f["lengthMin"] as? Int { sm.s.lengthMin = v }
            if let v = f["app"] as? String { sm.s.app = v }
            if let v = f["materials"] as? [String] { sm.s.materials = v }
            if let v = f["people"] as? [[String: String]] { sm.s.people = v.map { Person(name: $0["name"] ?? "", org: $0["org"] ?? "", role: $0["role"] ?? "") } }
        case "prepare":
            guard case .setup(let dir) = a.screen ?? .home else { r["ok"] = false; r["error"] = "not on a setup screen"; break }
            // the same result whether the form saved itself first or not, and never a second paid call for the same form
            let sm = a.setupModel(dir); sm.cancelSave(); await sm.idle(); if sm.dir == nil || sm.dirty { await sm.prepare() }; await sm.idle()
            r["dir"] = sm.dir ?? ""; r["message"] = sm.message
            r["steps"] = sm.steps.map { ["id": $0.id, "state": "\($0.state)", "text": $0.text, "detail": $0.detail] as [String: Any] }
        // Start now, Discard and Move to Trash: the same functions their buttons call
        case "start_now":
            let dir: String?
            if let d = m["dir"] as? String { a.screen = .setup(d); dir = d } else if case .setup(let d) = a.screen ?? .home { dir = d } else { r["ok"] = false; r["error"] = "not on a setup screen"; break }
            let sm = a.setupModel(dir); await a.startNow(sm); r["dir"] = sm.dir ?? ""; r["message"] = sm.message
        case "start_blank":
            let sm = await a.startBlank(); r["dir"] = sm.dir ?? ""; r["message"] = sm.message; r["title"] = sm.s.title
        case "virtual_mic_install":   // the same as Install BlackHole 2ch… (or turning translation on), the alert answered by `answer`
            VirtualMicInstaller.shared.request(uid: VirtualMic.defaultUID, answer: m["answer"] as? Bool ?? true) {}
            try? await Task.sleep(nanoseconds: 2_000_000_000)
        case "virtual_mic_call_ended":   // what the end of a call does (main.swift, call_ended)
            VirtualMicInstaller.shared.callEnded(uid: m["uid"] as? String, answer: m["answer"] as? Bool ?? true); try? await Task.sleep(nanoseconds: 2_000_000_000)
        case "end_call": a.endManualCall(); try? await Task.sleep(nanoseconds: 1_000_000_000)
        case "live_recording_control":
            guard let on = m["on"] as? Bool, let expectedID = m["expected_call_id"] as? String, !expectedID.isEmpty else { r["ok"] = false; r["error"] = "expected on and expected_call_id"; break }
            a.setLiveRecording(on, expectedCallID: expectedID)
        case "end_copilot_session":
            guard let expectedID = m["expected_call_id"] as? String, !expectedID.isEmpty else { r["ok"] = false; r["error"] = "expected expected_call_id"; break }
            a.endCopilotSession(expectedCallID: expectedID)
        case "spend_open": NotificationCenter.default.post(name: SpendLine.openNote, object: (m["open"] as? Bool) ?? true); try? await Task.sleep(nanoseconds: 600_000_000)
        case "use_guess": if let l = a.liveDir, let g = a.guess(forLive: l) { r["guess"] = g.title; await a.startNow(a.setupModel(g.id), record: false) } else { r["ok"] = false; r["error"] = "no guess" }
        case "clear_not_held": r["refused"] = a.clearNotHeld() ?? NSNull()
        case "turn_on_recording": a.turnOnRecordingFor(m["dir"] as? String ?? ""); try? await Task.sleep(nanoseconds: 3_000_000_000)
        case "undo_note": r["refused"] = await PeopleNotes.undo(m["dir"] as? String ?? "", m["n"] as? Int ?? 0) ?? NSNull()
        case "refresh_memory": a.refreshMemory(a.items.filter { $0.kind == .pending }, force: true); try? await Task.sleep(nanoseconds: 4_000_000_000)
        case "owed_done": if let o = a.owed.first(where: { "\($0["who"] as? String ?? ""): \($0["what"] as? String ?? "")" == (m["item"] as? String ?? "") }) { a.markOwedDone([o]) } else { r["ok"] = false }
        case "owed_clear_all": a.markOwedDone(a.owed)
        case "owed_undo": a.undoOwed()
        case "restart_parts": for p in a.partsDown { kickstart(p == "recorder" ? "capture" : "engine") }   // the same as Home's Restart it
        case "discard": a.discardDraft(); r["form_title"] = a.setupModel(nil).s.title; r["form_goal"] = a.setupModel(nil).s.goal
        case "delete": r["refused"] = a.deleteMeeting(m["dir"] as? String ?? "") ?? NSNull()
        case "tick": Meetings.setTick(m["dir"] as? String ?? "", m["i"] as? Int ?? 0, m["on"] as? Bool ?? true)
        case "keep":
            let dir = m["dir"] as? String ?? ""
            guard case .proposals(let ps) = PeopleNotes.state(dir) else { r["ok"] = false; r["error"] = "no proposals"; break }
            let untick = Set(m["untick"] as? [String] ?? [])
            r["result"] = await PeopleNotes.keep(dir, ticked: Set(ps.flatMap { $0.items.map(\.id) }).subtracting(untick))
        case "live":
            let c = m["c"] as? String ?? ""
            if c == "ask" { a.live.send(["cmd": "ask", "text": m["text"] as? String ?? ""]) }
            else if c == "catch_up" { a.live.send(["cmd": "catch_up"]) }   // the "Catch me up" button: no card needed
            else if c == "add_material" { a.live.send(["cmd": "add_material", "paths": m["paths"] as? [String] ?? []]) }   // Add file… or a drop on Ask
            else if c == "speaker_name" { a.live.send(["cmd": "speaker_name", "chip_id": m["chip_id"] as? String ?? "", "choice": m["choice"] as? String ?? ""]) }   // a pick in a voice's name menu
            else if let hid = m["hint"] as? String, !hid.isEmpty { a.live.send(["cmd": c, "hint_id": hid]) }   // a named card ("the current card" would race with a new one)
            else { r["ok"] = false; r["error"] = "no card" }
        case "appearance": NSApp.appearance = NSAppearance(named: (m["dark"] as? Bool ?? false) ? .darkAqua : .aqua)   // the UI matrix: light and dark
        // a key press through the app's own menu, as the keyboard sends it ("b" with ["cmd"] is ⌘B)
        case "key":
            await focusLikeAClick(); r["active"] = NSApp.isActive   // a key press needs the window focused, as the person's click on it would do
            let mods = (m["mods"] as? [String] ?? ["cmd"]).reduce(into: NSEvent.ModifierFlags()) { f, x in f.insert(x == "shift" ? .shift : x == "ctrl" ? .control : x == "alt" ? .option : .command) }
            let ch = m["key"] as? String ?? ""
            if let e = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: mods, timestamp: 0, windowNumber: MainWindow.shared.win?.windowNumber ?? 0, context: nil, characters: ch, charactersIgnoringModifiers: ch, isARepeat: false, keyCode: 0) {
                r["handled"] = NSApp.mainMenu?.performKeyEquivalent(with: e) ?? false }
            r["sidebar"] = a.sidebar == .detailOnly ? "hidden" : "shown"; r["shortcuts"] = a.showShortcuts
        case "talk_key": bar.pushToTalk(m["down"] as? Bool ?? true)   // the same as the talk key's press or release
        case "dismiss_sheet": a.showShortcuts = false   // the same as its Done button
        case "split": UserDefaults.standard.set(m["share"] as? Double ?? 0.5, forKey: "split.\(m["key"] as? String ?? "")")   // the same as dragging that divider
        case "say": a.sayText = m["text"] as? String ?? ""; await a.prepareFromSentence(); r["note"] = a.sayNote   // the same as typing on Home and pressing Return
        case "correct": let d = m["dir"] as? String ?? ""; a.corrections[d] = m["text"] as? String ?? ""; await a.correct(d)
        case "calendar_tick": await CalendarPrep.shared.tick()   // the same as the 10-minute calendar check
        case "add_reminder": r["ok"] = await Reminders.add(action: ["what": m["title"] ?? "", "when": m["when"] ?? NSNull(), "due": m["due"] ?? NSNull()], call: m, dir: m["dir"] as? String ?? "", index: m["i"] as? Int ?? 0) == nil   // the same as its button
        case "text_scale": a.live.setTextScale(m["scale"] as? Double ?? 1)
        case "window_size": if let w = m["w"] as? Double, let h = m["h"] as? Double { MainWindow.shared.win?.setContentSize(NSSize(width: w, height: h)) }   // the showcase: phone-readable widths
        case "voice_lang":   // the same as a pick in the header's Speak / Listen menus
            if let sp = m["speak"] as? String { a.live.setSpeakLang(sp) }
            if m.keys.contains("listen") { a.live.setListenLang(m["listen"] as? String) }
        case "feed": for x in (m["msgs"] as? [[String: Any]] ?? []) { a.live.handle(x) }   // stream messages as the engine would send them (no seq)
        case "hide": a.live.send(["cmd": "hide"])
        case "stop_recording": a.stopRecording()
        case "resume_recording": a.resumeRecording()
        case "ask_record": RecordAsk.shared.record()   // the small "Record this call?" window's buttons
        case "ask_not_now": RecordAsk.shared.notNow()
        case "copy": copyToClipboard(m["text"] as? String ?? "")
        case "pasteboard": r["text"] = appPasteboard.string(forType: .string) ?? ""   // what a Copy button put on the test's own pasteboard
        case "autostart": a.setAutostart(m["on"] as? Bool ?? true)
        case "settings": SettingsWindow.shared.show((m["tab"] as? String).flatMap(SettingsTab.init) ?? .general)
        case "close_settings": SettingsWindow.shared.close()
        case "record_voice": SettingsWindow.shared.show(.voiceOut); VoiceSheet.shared.demo = m["state"] as? String; VoiceSheet.shared.open = true   // Settings › Translation › Record Your Voice
        case "close_record_voice": VoiceSheet.shared.open = false
        case "first_run": FirstRunWindow.shared.show(at: FirstRunStep(rawValue: m["step"] as? Int ?? 0) ?? .welcome)   // the menu bar's "Set up Mimeet…", opened at one page
        case "close_first_run": FirstRunWindow.shared.close()
        // the app opened again (Finder's reopen, the app's launch), as main.swift receives it; the keyboard goes straight back to the
        // app that had it (so the user's typing never lands in the test window)
        case "open_request": openFromRequest("test"); MWTest.giveBackFocus()
        // the window in front for a screenshot, then the app that was in front gets it back at once (a window
        // left in front would take the user's typing)
        case "activate":
            switch m["which"] as? String { case "settings": await focusWindow(SettingsWindow.shared.win); case "setup": await focusWindow(FirstRunWindow.shared.win); default: await focusLikeAClick() }
            r["active"] = NSApp.isActive
        case "give_back_focus": MWTest.giveBackFocus()
        case "library_ask": LibraryAsk.shared.text = m["text"] as? String ?? ""; await LibraryAsk.shared.ask()   // typed in Home's Ask your meetings, then Ask
        // Settings › Keys › Another Mac: the same functions as its buttons, with the file chosen here instead of in a panel
        case "setup_export": let x = await SetupTransfer.export(to: URL(fileURLWithPath: m["path"] as? String ?? ""), passphrase: m["passphrase"] as? String ?? ""); r["ok"] = x.ok; r["note"] = x.note
        case "setup_import": let x = await SetupTransfer.importFile(URL(fileURLWithPath: m["path"] as? String ?? ""), passphrase: m["passphrase"] as? String ?? ""); r["ok"] = x.ok; r["note"] = x.note
        case "another_mac_sheet": NotificationCenter.default.post(name: AnotherMacBox.openSheet, object: nil); try? await Task.sleep(nanoseconds: 600_000_000)
        case "shot": r["png"] = shot(m["which"] as? String ?? "main", m["path"] as? String ?? (Paths.run + "/shot.png"))
        case "names": r["note"] = a.saveNames(m["names"] as? [String] ?? [])
        case "folder": r["note"] = a.setMeetingsFolder(m["path"] as? String ?? "")
        case "done_tab": a.doneTab = m["tab"] as? Int ?? 0
        case "ask_focus": await focusLikeAClick(); a.live.focusAsk += 1; r["active"] = NSApp.isActive; try? await Task.sleep(nanoseconds: 300_000_000); MWTest.giveBackFocus()   // clicking into Ask focuses the window too
        // real key presses into the window's focused field, as the keyboard sends them: [{"chars": "abc"}, {"key": "return", "mods": ["shift"]}]
        case "keys":
            // into the main window, or the first-run window (which: setup) without bringing the main window over it
            let toSetup = (m["which"] as? String) == "setup"
            if toSetup { await focusWindow(FirstRunWindow.shared.win) } else { await focusLikeAClick() }
            r["active"] = NSApp.isActive   // the same: the person types into the window after clicking it
            guard let w = toSetup ? FirstRunWindow.shared.win : MainWindow.shared.win else { r["error"] = "no window"; break }
            for k in m["seq"] as? [[String: Any]] ?? [] {
                let mods = (k["mods"] as? [String] ?? []).reduce(into: NSEvent.ModifierFlags()) { f, x in f.insert(x == "shift" ? .shift : x == "alt" ? .option : x == "ctrl" ? .control : .command) }
                let isReturn = (k["key"] as? String) == "return", chars = isReturn ? "\r" : (k["chars"] as? String ?? "")
                for ch in (isReturn ? [chars] : chars.map(String.init)) {
                    // macOS may refuse to make the stand active while the person works in another app (macOS 14+); a menu shortcut
                    // then reaches no menu, so an edit command goes to the window's focused field as the Edit menu sends it
                    // (otherwise ⌘A is lost and typed text is appended)
                    if mods.contains(.command), !NSApp.isActive, let sel = Self.editCommands[ch] { _ = w.firstResponder?.tryToPerform(sel, with: nil); continue }
                    for type in [NSEvent.EventType.keyDown, .keyUp] {
                        if let e = NSEvent.keyEvent(with: type, location: .zero, modifierFlags: mods, timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: w.windowNumber, context: nil, characters: ch, charactersIgnoringModifiers: ch, isARepeat: false, keyCode: isReturn ? 36 : 0) { NSApp.sendEvent(e) }   // the app's path, as the keyboard's: local key monitors (ComposerKeys) see it
                    }
                }
            }
            try? await Task.sleep(nanoseconds: 300_000_000); r["draft"] = a.live.askDraft
            MWTest.giveBackFocus()
        case "click":   // a real click: mouse down and up at the element's place, through AppKit and SwiftUI as a person's goes
            // a click in an open popover leaves the focus as it is: bringing the main window forward first would close the popover
            // the window clicked comes forward and key first, as a person's first click makes it: a click on a window behind another
            // only brings it forward (Settings switches do not flip while the main window is in front)
            switch m["which"] as? String { case "popover": break; case "setup": await focusWindow(FirstRunWindow.shared.win); case "settings": await focusWindow(SettingsWindow.shared.win); case "ask": await focusWindow(RecordAsk.shared.win); default: await focusLikeAClick() }
            // the element is `target`: `id` is the request's own, which the answer must carry back
            let target = m["target"] as? String ?? ""
            // the window the element is in: main, Settings, or an open popover (Quick Ask's questions live in one)
            let which = m["which"] as? String ?? "main"
            let w: NSWindow? = which == "settings" ? SettingsWindow.shared.win : which == "setup" ? FirstRunWindow.shared.win : which == "ask" ? RecordAsk.shared.win
                : which == "popover" ? NSApp.windows.first { $0.isVisible && String(describing: type(of: $0)).contains("Popover") } : MainWindow.shared.win
            guard let w, let cv = w.contentView, Coverage.shared.visible.contains(target), Coverage.shared.frames[target] != nil else { r["ok"] = false; r["error"] = "not on screen: \(target)"; break }
            let right = (m["at"] as? String) == "right", inside = { (p: NSPoint) in cv.bounds.insetBy(dx: 0, dy: 8).contains(p) }
            // where the element is now, from its AppKit anchor; past the window's edge it is scrolled to first, as a person scrolls
            // (SwiftUI's frames in the Settings form are stale after a scroll)
            let anchor = Coverage.shared.anchor(target, in: w)
            if let a = anchor, !inside(NSPoint(x: a.convert(a.bounds, to: nil).midX, y: a.convert(a.bounds, to: nil).midY)) {
                a.scrollToVisible(a.bounds.insetBy(dx: 0, dy: -60)); Log.shared.event("test_scroll", ["to": target]); try? await Task.sleep(nanoseconds: 500_000_000) }
            guard let f0 = Coverage.shared.frames[target] else { r["ok"] = false; break }
            let spot = anchor.map { $0.convert($0.bounds, to: nil) } ?? NSRect(x: f0.minX, y: cv.bounds.height - f0.maxY, width: f0.width, height: f0.height)
            // the AppKit control drawn there (a Settings switch, a button), when there is one
            let control = controlAt(cv, spot, rightmost: right)
            // at: "right" clicks near the right edge, where a switch in a row sits (its middle is the label)
            let p: NSPoint = control.map { c in let cf = c.convert(c.bounds, to: nil); return NSPoint(x: cf.midX, y: cf.midY) }
                ?? NSPoint(x: right ? spot.maxX - 18 : spot.midX, y: spot.midY)
            guard inside(p) else { r["ok"] = false; r["error"] = "not reachable in the window, even after scrolling: \(target)"; break }
            // what is under the point, for the log: the window gives the click to it, as for a person's click
            let under = cv.superview?.hitTest(p) ?? cv.hitTest(p)
            Log.shared.event("test_click_under", ["target": target, "view": under.map { String(describing: type(of: $0)) } ?? "none", "control": control.map { String(describing: type(of: $0)) } ?? "none"])
            let ev = { (t: NSEvent.EventType) in NSEvent.mouseEvent(with: t, location: p, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: w.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: t == .leftMouseDown ? 1 : 0) }
            // a control that is pressed tracks the mouse in its own loop until the button comes up, reading the event queue: the up is
            // queued first, or that loop waits for it forever and the window stops answering
            Log.shared.event("test_click", ["target": target, "x": Int(p.x), "y": Int(p.y), "phase": "down"])
            if let up = ev(.leftMouseUp), let down = ev(.leftMouseDown) { NSApp.postEvent(up, atStart: false); w.sendEvent(down) }
            Log.shared.event("test_click", ["target": target, "phase": "done"])
            try? await Task.sleep(nanoseconds: 400_000_000); r["ok"] = true; r["at"] = ["x": Int(p.x), "y": Int(p.y)]; r["under"] = under.map { String(describing: type(of: $0)) } ?? "none"
            // `keep`: the next click needs this window active (a popover it opened closes when the app loses focus)
            if (m["keep"] as? Bool) != true { MWTest.giveBackFocus() }
        case "ax_dump":   // what a window is made of, for a click test that cannot find its control: the AppKit controls and the accessibility tree
            let which = m["which"] as? String ?? "main"
            let w: NSWindow? = which == "settings" ? SettingsWindow.shared.win : which == "setup" ? FirstRunWindow.shared.win : MainWindow.shared.win
            guard let cv = w?.contentView else { r["ok"] = false; break }
            var views: [String] = [], ax: [String] = []
            func walkViews(_ v: NSView, _ d: Int) {
                guard views.count < 300, !v.isHiddenOrHasHiddenAncestor else { return }
                if v is NSControl || d < 3 { let f = v.convert(v.bounds, to: nil); views.append("\(d) \(type(of: v)) [\(Int(f.minX)),\(Int(f.minY)) \(Int(f.width))x\(Int(f.height))] title=\((v as? NSButton)?.title ?? "") ax=\(v.accessibilityLabel() ?? "") role=\(v.accessibilityRole()?.rawValue ?? "")") }
                v.subviews.forEach { walkViews($0, d + 1) }
            }
            func walkAX(_ any: Any, _ d: Int) {
                guard ax.count < 300, d < 40, let e = any as? NSAccessibilityProtocol else { return }
                ax.append("\(d) \(type(of: e)) role=\(e.accessibilityRole()?.rawValue ?? "") sub=\(e.accessibilitySubrole()?.rawValue ?? "") label=\(e.accessibilityLabel() ?? "") title=\(e.accessibilityTitle() ?? "")")
                for c in e.accessibilityChildren() ?? [] { walkAX(c, d + 1) }
            }
            walkViews(cv, 0); walkAX(cv, 0); r["views"] = views; r["ax"] = ax
        case "ask_type": a.live.askDraft = m["text"] as? String ?? ""
        case "ask_submit": a.live.submitAsk()
        case "resize":   // the explorer tries the window at common sizes (14" laptop, 27" display) and narrower
            if let w = MainWindow.shared.win { w.setContentSize(NSSize(width: m["w"] as? Double ?? 1240, height: m["h"] as? Double ?? 780)) }
        case "coverage": r["coverage"] = Coverage.shared.state; r["window"] = MainWindow.shared.win.map { ["w": Int($0.contentView?.frame.width ?? 0), "h": Int($0.contentView?.frame.height ?? 0)] } ?? NSNull()
        case "fullscreen": if let w = MainWindow.shared.win, w.styleMask.contains(.fullScreen) != (m["on"] as? Bool ?? true) { w.toggleFullScreen(nil) }; try? await Task.sleep(nanoseconds: 1_500_000_000)
        case "state": break
        default: r["ok"] = false; r["error"] = "unknown command"
        }
        a.refresh()
        r["state"] = state()
        return r
    }
    /// What the person's click on the window does: the app becomes active and the window key. Code can only ask macOS for it.
    /// the app that was in front before a stand took the window to the front: it gets the keyboard back as soon as the stand is done
    @MainActor static var frontBefore: NSRunningApplication?
    static let editCommands: [String: Selector] = ["a": #selector(NSText.selectAll(_:)), "c": #selector(NSText.copy(_:)), "v": #selector(NSText.paste(_:)), "x": #selector(NSText.cut(_:))]
    @MainActor static func giveBackFocus() {
        if let prev = frontBefore, prev.processIdentifier != ProcessInfo.processInfo.processIdentifier { prev.activate() }
        frontBefore = nil
    }
    /// A window other than the main one (first-run, Settings) in front and key, as a click on it makes it; the main window stays where it is.
    @MainActor static func focusWindow(_ w: NSWindow?) async {
        if frontBefore == nil, let f = NSWorkspace.shared.frontmostApplication, f.processIdentifier != ProcessInfo.processInfo.processIdentifier { frontBefore = f }
        // to the desktop in use, as in focusLikeAClick; a panel that is on every desktop already must not ask for it (AppKit refuses both)
        if let w, !w.collectionBehavior.contains(.canJoinAllSpaces) { w.collectionBehavior.insert(.moveToActiveSpace) }
        NSApp.activate(); NSApp.activate(ignoringOtherApps: true); w?.makeKeyAndOrderFront(nil)
        try? await Task.sleep(nanoseconds: 300_000_000)
        Log.shared.event("test_focus", ["active": NSApp.isActive, "key": w?.isKeyWindow ?? false])
    }
    /// The AppKit control (a switch, a button, a segmented control) whose window frame lies most within `spot`, the place SwiftUI
    /// reports for an element; with `rightmost`, the right-most of them (a row's switch sits at its right). Nil when none overlaps.
    @MainActor static func controlAt(_ root: NSView, _ spot: NSRect, rightmost: Bool) -> NSControl? {
        var found: [(NSControl, NSRect)] = []
        func walk(_ v: NSView) {
            if v.isHiddenOrHasHiddenAncestor { return }
            if let c = v as? NSControl, c.isEnabled { let f = c.convert(c.bounds, to: nil); let i = f.intersection(spot); if !i.isNull, i.width * i.height >= f.width * f.height * 0.5 { found.append((c, f)); return } }
            v.subviews.forEach(walk)
        }
        walk(root)
        // the control under the point the click would have used (the middle, or near the right edge) first: an element holding
        // several controls keeps its old click place
        let aim = NSPoint(x: rightmost ? spot.maxX - 18 : spot.midX, y: spot.midY)
        if let hit = found.first(where: { $0.1.insetBy(dx: -4, dy: -4).contains(aim) }) { return hit.0 }
        return (rightmost ? found.max { $0.1.maxX < $1.1.maxX } : found.max { $0.1.width * $0.1.height < $1.1.width * $1.1.height })?.0
    }
    @MainActor static func focusLikeAClick() async {
        if frontBefore == nil, let f = NSWorkspace.shared.frontmostApplication, f.processIdentifier != ProcessInfo.processInfo.processIdentifier { frontBefore = f }
        // the window comes to the desktop in use: one left on another desktop cannot become the key window, and draws as inactive
        MainWindow.shared.win?.collectionBehavior.insert(.moveToActiveSpace)
        MainWindow.shared.show(); NSApp.activate(); NSApp.activate(ignoringOtherApps: true); MainWindow.shared.win?.makeKeyAndOrderFront(nil)
        try? await Task.sleep(nanoseconds: 400_000_000)
        Log.shared.event("test_focus", ["active": NSApp.isActive, "key": MainWindow.shared.win?.isKeyWindow ?? false])
    }
    @MainActor static func state() -> [String: Any] {
        let a = AppModel.shared, l = a.live
        var screen = "home"
        switch a.screen ?? .home { case .home: screen = "home"; case .setup(let d): screen = "setup:\(d ?? "new")"; case .meeting(let d): screen = "meeting:\(d)" }
        // what the meeting screen shows (the right meeting's own notes after moving between meetings)
        var shown: [String: Any] = [:]
        if case .meeting(let d) = a.screen ?? .home, let cj = readJSON(d + "/call.json") {
            shown = ["title": Meetings.title(d, slug: cj["slug"] as? String ?? "", app: appName(cj["app"] as? String)), "summary": (readJSON(d + "/after.json")?["summary"] as? String) ?? ""] }
        return ["screen": screen, "meeting_shown": shown, "policy": NSApp.activationPolicy() == .regular ? "regular" : "accessory", "main_open": MainWindow.shared.isOpen, "first_run_open": FirstRunWindow.shared.isOpen,
                "front_window": NSApp.orderedWindows.first { $0.isVisible && ($0 === MainWindow.shared.win || $0 === FirstRunWindow.shared.win || $0 === SettingsWindow.shared.win) }
                    .map { $0 === FirstRunWindow.shared.win ? "setup" : $0 === MainWindow.shared.win ? "main" : "settings" } ?? "none", "settings_open": SettingsWindow.shared.isOpen,
                "main_window_id": MainWindow.shared.win?.windowNumber ?? 0, "main_is_key": NSApp.isActive && MainWindow.shared.win?.isKeyWindow == true,
                "popover_window_id": NSApp.windows.first { $0.isVisible && String(describing: type(of: $0)).contains("Popover") }?.windowNumber ?? 0,
                "setup_window_id": FirstRunWindow.shared.windowNumber, "setup_is_key": NSApp.isActive && FirstRunWindow.shared.win?.isKeyWindow == true,
                "settings_is_key": NSApp.isActive && SettingsWindow.shared.win?.isKeyWindow == true,
                "popover_open": NSApp.windows.contains { $0.isVisible && String(describing: type(of: $0)).contains("Popover") },
                "settings_frame": SettingsWindow.shared.win.flatMap { $0.contentView?.frame }.map { ["w": $0.width, "h": $0.height] } ?? [:],
                // what the window checks read: Home's Ask, a file added in the call,
                // translation, and what is off for want of a key
                "library": ["answer": LibraryAsk.shared.current?.answer ?? "", "note": LibraryAsk.shared.current?.note ?? "", "sources": LibraryAsk.shared.current?.sources.map(\.place) ?? []],
                "live_core": ["transcript_who": a.live.transcript.suffix(30).flatMap { TranscriptRow.spoken($0, voice: $0.voice.flatMap { a.live.meters.voices.label($0) }, room: a.live.room).map(\.who) }, "meeting_files": ["ready": a.live.meetingFiles.ready, "reading": a.live.meetingFiles.reading, "unreadable": a.live.meetingFiles.unreadable], "capability_lines": a.live.capabilityLines, "key_lines": a.keyLines,
                              "voice_out": a.live.voiceOut.map { ["state": $0.state, "speak": $0.speakLang, "listen": $0.listenLang ?? "", "notice": a.live.voiceNotice ?? ""] } ?? [:]] as [String: Any],
                "main_window_frame": MainWindow.shared.win.map { ["x": $0.frame.minX, "y": $0.frame.minY, "w": $0.frame.width, "h": $0.frame.height] } ?? [:],
                "settings_window_id": SettingsWindow.shared.win?.windowNumber ?? 0, "ask_window_id": RecordAsk.shared.win?.windowNumber ?? 0, "record_ask": RecordAsk.shared.state,
                "items": a.items.map { ["kind": "\($0.kind)", "title": $0.title, "sub": $0.sub, "dir": $0.id] }, "keys_missing": a.keysMissing,
                "not_held": a.notHeld.map(\.title), "parts_down": a.partsDown,
                "briefs": a.briefs.mapValues { ($0["people"] as? [[String: Any]] ?? []).map { ["name": $0["name"] ?? "", "you_owe": (($0["you_owe"] as? [[String: Any]]) ?? []).map { $0["what"] ?? "" }, "they_owe": (($0["they_owe"] as? [[String: Any]]) ?? []).map { $0["what"] ?? "" }, "meetings": $0["meetings"] ?? 0] } },
                "owed": a.owed.map { "\($0["who"] as? String ?? ""): \($0["what"] as? String ?? "")" }, "guess": a.liveDir.flatMap { a.guess(forLive: $0) }?.title ?? NSNull(), "live_without_meeting": a.liveWithoutMeeting,
                "capture_state": a.captureState, "overlay_up": a.overlayUp, "autostart": a.autostart, "recording": a.recording.text,
                "live_session_control_error": a.liveSessionControlError ?? NSNull(),
                "live": ["connected": l.connected, "call_dir": l.callDir ?? NSNull(), "spend": l.spend ?? NSNull(), "levels": l.meters.summary, "transcript_named": l.transcript.filter { $0.channel != "mic" }.map { t in t.voice.flatMap { l.meters.voices.label($0)?.name } ?? "" }, "transcript": l.transcript.count, "cards": l.cards.count,
                         "epoch": l.streamPosition.epoch, "seq": l.streamPosition.seq, "card_ids": Array(l.cards.keys).sorted(), "text_scale": l.textScale,
                         "cards_all": l.cards.values.map { ["id": $0.id, "class": $0.cls, "tier": $0.tier ?? "", "answer": $0.answer, "question": $0.question, "main": $0.mainLine, "basis": $0.basis, "check": $0.check, "check_bad": Array($0.checkBad), "unverified": $0.unverified] as [String: Any] },
                         "catch_up": l.catchUp, "talk_key": l.talkKey.map { ["state": $0.state, "text": $0.text, "command": $0.command] as [String: Any] } ?? NSNull()] as [String: Any]]
    }
    /// The window's content drawn into a bitmap by AppKit itself (cacheDisplay), saved as PNG.
    @MainActor private static func shot(_ which: String, _ path: String) -> String {
        guard let w = which == "settings" ? SettingsWindow.shared.win : which == "ask" ? RecordAsk.shared.win : MainWindow.shared.win, let v = w.contentView else { return "" }
        v.layoutSubtreeIfNeeded()
        guard let rep = v.bitmapImageRepForCachingDisplay(in: v.bounds) else { return "" }
        v.cacheDisplay(in: v.bounds, to: rep)
        // the window's own background is not part of its content view: paint it first, in the window's appearance, or a dark window
        // comes out with a transparent page (white in any viewer) and its white text unreadable
        let px = NSRect(x: 0, y: 0, width: rep.pixelsWide, height: rep.pixelsHigh)
        guard let out = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: rep.pixelsWide, pixelsHigh: rep.pixelsHigh, bitsPerSample: 8, samplesPerPixel: 4,
                                         hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0),
              let ctx = NSGraphicsContext(bitmapImageRep: out) else { return "" }
        NSGraphicsContext.saveGraphicsState(); NSGraphicsContext.current = ctx
        w.effectiveAppearance.performAsCurrentDrawingAppearance { w.backgroundColor.setFill(); px.fill() }
        rep.draw(in: px)
        NSGraphicsContext.restoreGraphicsState()
        guard let png = out.representation(using: .png, properties: [:]) else { return "" }
        do { try png.write(to: URL(fileURLWithPath: path)); return path } catch { return "" }
    }
}

/// What a window test cannot drive stands in here, only under the test seam: a file chooser waits for a person, so the test names
/// the files it picks (`MC_TEST_PICK`, paths joined by "|"); dictation would turn on the microphone and send speech to Apple, so a
/// test logs it instead. Outside the test seam both do what the button says.
enum TestStandIns {
    static func pickedFiles() -> [URL]? {
        guard MWTest.enabled else { return nil }
        let s = ProcessInfo.processInfo.environment["MC_TEST_PICK"] ?? ""
        Log.shared.event("test_pick", ["set": !s.isEmpty])
        guard !s.isEmpty else { return nil }
        return s.split(separator: "|").map { URL(fileURLWithPath: String($0)) }
    }
    /// Whether a test took the press: a test never opens the microphone.
    static func dictated(_ field: String) -> Bool {
        guard MWTest.enabled else { return false }
        Log.shared.event("window_dictation", ["field": field])
        return true
    }
}
