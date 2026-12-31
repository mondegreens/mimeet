// Call state machine: HAL process running-state → call_candidate / call_started / call_ended.
import CoreAudio
import CopilotKit
import Foundation

final class CallMachine {
    struct Current { var callID: String; var app: String; var pids: [Int]; var since: UInt64; var started: Bool
        var startSample: [String: UInt64]; var inputStoppedSince: UInt64?; var lastRemoteSpeech: UInt64; var lastAnySpeech: UInt64
        var lastHeld: UInt64 = 0 }
    /// When a call starts and ends (target ≤ 2 s each): the offer comes `startS` after the app holds the microphone and speakers; the
    /// call ends `leftS` after the app lets go of the microphone and speakers, or, when it keeps its output (a browser after leaving
    /// Meet, an app that drops the mic on mute), once the other side has also been quiet for `quietS`. No delay guards against splitting a call:
    /// the same app taking the microphone again within `rejoinS` continues the same meeting (same call id, same folder). A silence
    /// never ends a call while its app holds input and output. Test builds read MC_T_* (seconds) so a check runs in seconds.
    struct Limits {
        var startS = 1.0, leftS = 1.0, quietS = 5.0, rejoinS = 60.0, silentS = 600.0, noRemoteS = 900.0, adoptS = 120.0, resumeS = 120.0
        init() {
            guard isTestMode else { return }
            let e = ProcessInfo.processInfo.environment
            if let v = e["MC_T_START_S"].flatMap(Double.init) { startS = v }
            if let v = e["MC_T_LEFT_S"].flatMap(Double.init) { leftS = v }
            if let v = e["MC_T_QUIET_S"].flatMap(Double.init) { quietS = v }
            // test stands run call after call with the same stand-in app: the rejoin minute is on only where a check asks for it
            rejoinS = e["MC_T_REJOIN_S"].flatMap(Double.init) ?? 0
            if let v = e["MC_T_SILENT_S"].flatMap(Double.init) { silentS = v }
            if let v = e["MC_T_NOREMOTE_S"].flatMap(Double.init) { noRemoteS = v }
            if let v = e["MC_T_ADOPT_S"].flatMap(Double.init) { adoptS = v }
            if let v = e["MC_T_RESUME_S"].flatMap(Double.init) { resumeS = v }
        }
        func ns(_ s: Double) -> UInt64 { UInt64(s * 1e9) }
    }
    let limits = Limits()
    /// When two call apps hold input and output at once, the app already in a call wins, then this fixed order, then the name.
    static let priority = ["us.zoom.xos", "com.microsoft.teams", "Cisco-Systems.Spark", "com.cisco.webex", "com.webex", "com.tinyspeck.slackmacgap",
                           "com.apple.FaceTime", "com.google.Chrome", "com.apple.Safari", "com.microsoft.edgemac", "org.mozilla.firefox", "company.thebrowser.Browser",
                           "company.thebrowser.dia", "app.zen-browser.zen", "com.brave.Browser", "com.vivaldi.Vivaldi", "com.operasoftware.Opera",
                           "ru.keepcoder.Telegram", "com.tdesktop.Telegram", "net.whatsapp.WhatsApp", "com.hnc.Discord", "org.whispersystems.signal-desktop"]
    static func rank(_ app: String) -> Int { priority.firstIndex { app.hasPrefix($0) } ?? priority.count }
    static func choose(_ candidates: [String], saved: String?) -> String? {
        if let s = saved, candidates.contains(s) { return s }
        return candidates.min { (rank($0), $0) < (rank($1), $1) }
    }
    unowned let capture: Capture
    var current: Current?
    var fake: [String: (input: Bool, output: Bool)] = [:]      // test_fake_app (COPILOT_TEST only)
    var fakeFiles: [String: [String: String]] = [:]          // audio files a test call plays (COPILOT_TEST only)
    var fakeVoiceDevices: Set<String> = []                    // test calls that open the real voice audio graph (COPILOT_TEST only)
    private var endedByUser = Set<String>()
    /// The call its app just left: the same app back within `rejoinS` continues it, recorded again if it was being recorded.
    private var lastLeft: (app: String, callID: String, at: UInt64, recording: Bool, once: Bool)?
    /// A recording by hand meeting a call app that holds the microphone and speakers: since when (it adopts the app after `startS`).
    private var adopting: (app: String, since: UInt64)?
    private var endedByUserFile: String { Paths.run + "/capture-call-ended-by-user.json" }
    private var procListener: (AudioObjectID, AudioObjectPropertyAddress, AudioObjectPropertyListenerBlock)?
    private var cached: [HAL.Proc] = []
    private var dirty = true
    /// Test stands only: audio processes added to the system list as Core Audio would list them, with NO notification (as can
    /// happen in practice). Only the poll finds them.
    var injectedProcs: [HAL.Proc] = []
    /// Test stands only: the files a call by hand records (start_call's remote_file/mic_file)
    var manualFiles: [String: String] = [:]
    func isStandIn(_ app: String) -> Bool { fake[app] != nil || injectedProcs.contains { $0.works(for: app) } }
    static let injectedObjBase: AudioObjectID = 0x7F00_0000
    private var lastRefresh: UInt64 = 0
    /// The process list is read again at least this often, notified or not (a process-list notification can be
    /// missing for over a minute while a browser holds the mic and speakers;
    /// the offer must come within 2 s of the app taking the mic).
    static let pollNs: UInt64 = 500_000_000
    private var perProc: [AudioObjectID: [(AudioObjectID, AudioObjectPropertyAddress, AudioObjectPropertyListenerBlock)?]] = [:]
    private var timer: DispatchSourceTimer?
    init(capture: Capture) { self.capture = capture; restoreEndedByUser() }

    func start() {
        // Event-driven: the process list and each process's running flags are listened to; the 250 ms tick reads the cache.
        procListener = HAL.listen(HAL.system, kAudioHardwarePropertyProcessObjectList, capture.ctl) { [weak self] in self?.dirty = true }
        let t = DispatchSource.makeTimerSource(queue: capture.ctl)
        t.schedule(deadline: .now() + .milliseconds(250), repeating: .milliseconds(250))
        t.setEventHandler { [weak self] in self?.tick() }
        t.resume(); timer = t
    }

    private func refresh() {
        let now = HostClock.ns()
        guard dirty || HostClock.since(lastRefresh, now: now) >= CallMachine.pollNs else { return }
        dirty = false; lastRefresh = now
        // A test stand sees only its stand-in apps: a real call that is on while a test runs must not be recorded
        cached = isTestMode ? injectedProcs : HAL.processes()
        let objs = Set(cached.map { $0.obj })
        for o in perProc.keys where !objs.contains(o) { perProc[o]?.forEach { HAL.unlisten($0, capture.ctl) }; perProc[o] = nil }
        for p in cached where p.obj < CallMachine.injectedObjBase && perProc[p.obj] == nil && capture.callApps.contains(where: { p.works(for: $0) }) {
            perProc[p.obj] = [kAudioProcessPropertyIsRunningInput, kAudioProcessPropertyIsRunningOutput].map {
                HAL.listen(p.obj, $0, capture.ctl) { [weak self] in self?.dirty = true }
            }
            // The app switching its own mic or output (AirPods, its settings) changes this list, in the input or output scope
            perProc[p.obj]?.append(HAL.listen(p.obj, kAudioProcessPropertyDevices, capture.ctl, scope: kAudioObjectPropertyScopeWildcard) { [weak self] in
                self?.capture.appDevicesChanged("process_devices", after: 0.3) })
        }
    }

    /// Per app: (input running, output running, pids).
    private func observe() -> [String: (Bool, Bool, [Int])] {
        refresh()
        var out: [String: (Bool, Bool, [Int])] = [:]
        for app in capture.callApps {
            let ps = cached.filter { $0.works(for: app) }
            if ps.isEmpty { continue }
            out[app] = (ps.contains { $0.input }, ps.contains { $0.output }, ps.map { Int($0.pid) })
        }
        for (app, f) in fake { out[app] = (f.input, f.output, [0]) }
        return out
    }

    /// Whether macOS reports sound output running for this call app, or, with no app, for any process but Mimeet's own. ctl queue.
    func plays(_ app: String?) -> Bool {
        let apps = observe()
        if let app { return apps[app]?.1 ?? cached.contains { $0.works(for: app) && $0.output } }
        let own = Set(capture.ownProcesses())
        return cached.contains { $0.output && !own.contains($0.obj) }
    }

    // ---- a call started by hand (no call app at all) ----
    /// The pseudo app of a call started by hand: there is no call app to watch, so it records the default microphone and all of
    /// the Mac's sound (the global tap, this app's own sound excluded). It adopts the first call app that holds the microphone and
    /// speakers (people press Start Now before they join), and from then on ends with that app; until then only Stop or
    /// 10 minutes of silence end it.
    static let manualApp = "manual"
    var isManual: Bool { current?.app == CallMachine.manualApp }
    /// Starts a call now (the window's Start now with no call running). Recording turns on for this call only. A call already
    /// running (detected or by hand) is kept and its id returned, so the window joins it. If it is not being recorded (the person
    /// answered Not Now, then pressed Start Now), it is recorded from here on; a practice never records it. ctl queue.
    func startManual(by: String) -> (id: String, started: Bool) {
        if let c = current, c.started || c.app == CallMachine.manualApp {
            guard capture.session == nil || !capture.enabled, by != "practice" else { return (c.callID, false) }
            capture.setEnabled(true, by: by, callID: c.callID, once: true)
            return (c.callID, true)
        }
        if current != nil { end(reason: "not_a_call") }        // a candidate still inside its 3 s: the call by hand wins
        // a call app in use right now is the call this recording is asked for, also when the person ended an earlier recording of it
        let held = observe().filter { $0.value.0 && $0.value.1 }.map(\.key)
        if !endedByUser.isDisjoint(with: held) { endedByUser.subtract(held); saveEndedByUser() }
        let id = uuidv7()
        capture.setEnabled(true, by: by, callID: id, once: true)
        capture.pendingOffForNextCall = false
        openManual(id: id, resumed: false)
        return (id, true)
    }
    /// End this copilot session without sending any command to the call app. A detected app stays suppressed until it releases
    /// both input and output, so the next tick cannot immediately reopen the session the user just ended. A session started by
    /// hand suppresses every call app holding input and output at that moment: the call it recorded was in one of them
    /// (ending a by-hand session during a Teams meeting would offer "Call in Teams" 3 s later). ctl queue.
    func endByUser() -> Bool {
        guard let c = current, c.started else { return false }
        if c.app != CallMachine.manualApp { endedByUser.insert(c.app); saveEndedByUser() }
        else {
            let held = observe().filter { $0.value.0 && $0.value.1 }.map(\.key)
            if !held.isEmpty { endedByUser.formUnion(held); saveEndedByUser() }
        }
        end(reason: c.app == CallMachine.manualApp ? "stopped_by_user" : "ended_by_user")
        return true
    }

    private func restoreEndedByUser() {
        guard let data = try? Data(contentsOf: URL(fileURLWithPath: endedByUserFile)),
              let value = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              value["v"] as? Int == 1, let apps = value["apps"] as? [String], apps.count <= capture.callApps.count else { return }
        endedByUser = Set(apps.filter { app in !app.isEmpty && capture.callApps.contains(where: { HAL.belongs(app, to: $0) }) })
    }

    private func saveEndedByUser() {
        guard !endedByUser.isEmpty else { unlink(endedByUserFile); return }
        guard let data = try? JSONSerialization.data(withJSONObject: ["v": 1, "apps": endedByUser.sorted()], options: [.sortedKeys]) else { return }
        do { try Paths.atomicWrite(data, to: endedByUserFile) }
        catch { Log.shared.event("call_end_suppression_save_failed", ["count": endedByUser.count]) }
    }

    private func clearReleasedEndedApps(_ observed: [String: (Bool, Bool, [Int])]) {
        let released = endedByUser.filter { app in
            guard let state = observed[app] else { return true }
            return !state.0 && !state.1
        }
        guard !released.isEmpty else { return }
        endedByUser.subtract(released); saveEndedByUser()
    }
    /// The recording by hand belongs to this call app from now on: it ends with it, and records its sound alone, which Listen as needs.
    private func adopt(_ app: String, pids: [Int], now: UInt64) {
        guard var c = current else { return }
        adopting = nil
        c.app = app; c.pids = pids; c.lastHeld = now; c.inputStoppedSince = nil; current = c; saveLive(c)
        capture.events.emit("call_app", ["call_id": c.callID, "app_bundle_id": app, "by_hand": true])
        Log.shared.event("manual_call_adopted", ["call_id": c.callID, "app": app])
        capture.followCallApp(app)
    }
    /// Listen as was asked for in a recording by hand that has no call app yet: the app holding the microphone and speakers now is the
    /// call, however long ago the recording started. Returns whether there is one. ctl queue.
    func adoptHeldApp() -> Bool {
        guard isManual else { return false }
        let holding = observe().filter { $0.value.0 && $0.value.1 && !endedByUser.contains($0.key) }
        guard let app = CallMachine.choose(Array(holding.keys), saved: nil) else { return false }
        adopt(app, pids: holding[app]?.2 ?? [], now: HostClock.ns())
        return true
    }
    private func openManual(id: String, resumed: Bool) {
        let now = HostClock.ns()
        // the test benches never open real devices: the stand-in sources play tones
        capture.openSession(.init(kind: .call, source: isTestMode ? .synthetic : .real, app: nil, callID: id, files: isTestMode ? manualFiles : [:]))
        let c = Current(callID: id, app: CallMachine.manualApp, pids: [], since: now, started: true,
                        startSample: ["remote": capture.rings[.remote]!.writeIndex, "mic": capture.rings[.mic]!.writeIndex],
                        inputStoppedSince: nil, lastRemoteSpeech: now, lastAnySpeech: now, lastHeld: now)
        current = c
        capture.holdWake(true)
        capture.events.emit("call_candidate", ["call_id": id, "app_bundle_id": c.app, "pid": 0])
        var f: [String: Any] = ["call_id": id, "app_bundle_id": c.app, "pid": 0, "start_sample": c.startSample, "by_hand": true]
        if resumed { f["resumed"] = true }
        capture.events.emit("call_started", f.merging(["voice_worker_sock": VoicePaths.workerSocket(Paths.mc, id)]) { a, _ in a })
        saveLive(c)
    }
    /// For a call by hand: a capture restart within 2 minutes continues it (same id, same meeting folder). Called once at start.
    /// A saved call that cannot be continued (another boot, or older than 2 minutes) is gone, and so is a "this call only" recording
    /// made for it: Record is not left on for the next call (otherwise, after the Mac restarts, Start Now would record
    /// it with no offer).
    func resumeManualIfSaved() {
        if FileManager.default.fileExists(atPath: liveFile), peekLiveApp() == nil {
            unlink(liveFile)
            let oneCall = capture.oneCall
            if oneCall { capture.setEnabled(false, by: "one_call_done", callID: nil) }
            Log.shared.event("saved_call_dropped", ["one_call_recording_off": oneCall])
            return
        }
        guard current == nil, peekLiveApp() == CallMachine.manualApp, let id = loadLive(app: CallMachine.manualApp) else { return }
        openManual(id: id, resumed: true)
        Log.shared.event("manual_call_resumed", ["call_id": id])
    }

    private func tick() {
        let now = HostClock.ns()
        let obs = observe()
        clearReleasedEndedApps(obs)
        if var c = current, c.app == CallMachine.manualApp {
            let (r, m) = speech()
            c.lastRemoteSpeech = max(c.lastRemoteSpeech, r); c.lastAnySpeech = max(c.lastAnySpeech, r, m); current = c
            // a call app holding the microphone and speakers for `startS` is the call this recording is for: adopt it, but only in the
            // first `adoptS` after Start Now (Start Now before joining); later it is a recording in the room, and an app that takes the
            // mic for a moment (a phone call, a voice message) must not take it over and end it with its own end
            let holding = obs.filter { $0.value.0 && $0.value.1 && !endedByUser.contains($0.key) }
            if HostClock.since(c.since, now: now) < limits.ns(limits.adoptS), let app = CallMachine.choose(Array(holding.keys), saved: nil) {
                if let a = adopting, a.app == app {
                    if HostClock.since(a.since, now: now) >= limits.ns(limits.startS) {
                        adopt(app, pids: holding[app]?.2 ?? [], now: now)
                        return
                    }
                } else { adopting = (app, now) }
            } else { adopting = nil }
            // no app to watch yet: only silence on both channels for `silentS` ends it (or Stop)
            if HostClock.since(lastLiveSave, now: now) >= liveSaveNs { lastLiveSave = now; saveLive(c) }
            if HostClock.since(c.lastAnySpeech, now: now) >= limits.ns(limits.silentS) { end(reason: "silent_10m") }
            return
        }
        if var c = current {
            let o = obs[c.app] ?? (false, false, [])
            if !c.started {
                if o.0 && o.1 {
                    if HostClock.since(c.since, now: now) >= limits.ns(limits.startS) {   // input and output for `startS` → a call
                        c.started = true; current = c
                        capture.holdWake(true)
                        capture.events.emit("call_started", ["voice_worker_sock": VoicePaths.workerSocket(Paths.mc, c.callID), "call_id": c.callID, "app_bundle_id": c.app, "pid": c.pids.first ?? 0, "start_sample": c.startSample])
                        saveLive(c)
                    }
                } else {                                            // let go before `startS` → close at once, "not a call"
                    let rw = capture.rings[.remote]!.writeIndex, mw = capture.rings[.mic]!.writeIndex
                    for (ch, end) in [(Channel.remote, rw), (.mic, mw)] {
                        let s0 = c.startSample[ch == .remote ? "remote" : "mic"] ?? end
                        if end > s0 { capture.marks.add(channel: ch, type: "gap", first: s0, last: end - 1, cause: "not_a_call", tNs: now) }
                    }
                    end(reason: "not_a_call")
                }
                return
            }
            if HostClock.since(lastLiveSave, now: now) >= liveSaveNs { lastLiveSave = now; saveLive(c) }   // Keep the saved live call fresh
            // Back-to-back calls: another app holding input and output while this call's input is off is a new call now.
            if !o.0, obs.contains(where: { $0.key != c.app && $0.value.0 && $0.value.1 }) { end(reason: "switched_app"); return }
            // End rules: (a) the app let go of the microphone for `leftS`; (b) both channels silent ≥ 10 min and (c) input running
            // with no remote speech ≥ 15 min, but both count only while the app does not hold input and output.
            if o.0 { c.inputStoppedSince = nil } else if c.inputStoppedSince == nil { c.inputStoppedSince = now }
            if o.0 && o.1 { c.lastHeld = now }
            let (remoteSpeech, micSpeech) = speech()
            c.lastRemoteSpeech = max(c.lastRemoteSpeech, remoteSpeech); c.lastAnySpeech = max(c.lastAnySpeech, remoteSpeech, micSpeech)
            current = c
            // (a) the person left. The app let go of the microphone AND the speakers: the call ends `leftS` later. It let go of the microphone
            // only (a browser keeps its output after leaving Meet; some apps drop the mic on mute): it ends once the other side has
            // also been quiet for `quietS`, so a muted listener is never cut while they talk
            // and their last words are heard out. The app taking the mic back within `rejoinS` continues the meeting.
            if let s = c.inputStoppedSince, HostClock.since(s, now: now) >= limits.ns(limits.leftS) {
                if !o.1 { end(reason: "app_released"); return }
                if HostClock.since(max(s, c.lastRemoteSpeech), now: now) >= limits.ns(limits.quietS) { end(reason: "app_released"); return }
            }
            if HostClock.since(max(c.lastAnySpeech, c.lastHeld), now: now) >= limits.ns(limits.silentS) { end(reason: "silent_10m"); return }
            if o.0, HostClock.since(max(c.lastRemoteSpeech, c.lastHeld), now: now) >= limits.ns(limits.noRemoteS) { end(reason: "no_remote_speech_15m"); return }
            return
        }
        // Idle: the first app running both input and output becomes a candidate (a browser counts only while it uses the mic).
        guard capture.session == nil || capture.session?.kind == .call else { return }
        let holding = obs.filter { $0.value.0 && $0.value.1 && !endedByUser.contains($0.key) }
        if let l = lastLeft, HostClock.since(l.at, now: now) >= limits.ns(limits.rejoinS) { lastLeft = nil }
        if let app = CallMachine.choose(Array(holding.keys), saved: peekLiveApp() ?? lastLeft?.app), let o = obs[app] {
            // the app it just left, back within `rejoinS`: the same call continues (recorded again if it was being recorded)
            let rejoin = lastLeft.flatMap { $0.app == app ? $0 : nil }
            if rejoin != nil { lastLeft = nil }
            if let r = rejoin, r.recording, capture.session == nil { capture.setEnabled(true, by: "call_rejoined", callID: r.callID, once: r.once) }
            // A capture restart mid-call continues the same call (same id, same meeting folder) when the saved call is
            // for this app and under 2 minutes old; otherwise a new call id.
            let resumed = rejoin == nil ? loadLive(app: app) : nil
            let id = rejoin?.callID ?? resumed ?? uuidv7()
            current = Current(callID: id, app: app, pids: o.2, since: now, started: false, startSample: [:], inputStoppedSince: nil,
                              lastRemoteSpeech: now, lastAnySpeech: now)
            capture.events.emit("call_candidate", ["call_id": id, "app_bundle_id": app, "pid": o.2.first ?? 0])
            let isFake = fake[app] != nil || injectedProcs.contains { $0.works(for: app) }   // stand-in apps run on the synthetic source
            // a stand-in app opens a session like any app when MC_FAKE_RESPECTS_AUTOSTART is set (the autostart check), else always
            let fakeAlways = isFake && ProcessInfo.processInfo.environment["MC_FAKE_RESPECTS_AUTOSTART"] == nil
            if capture.autostart || fakeAlways || capture.manualOn {
                if capture.pendingOffForNextCall { capture.enabled = false }
                // a test call with audio files plays them in real time (the full audio path test); otherwise tones
                let files = isFake ? fakeFiles[app] ?? [:] : [:]
                capture.openSession(.init(kind: .call, source: isFake ? (files.isEmpty ? .synthetic : .file) : .real, app: app, callID: id, files: files,
                                          voiceDevices: isFake && fakeVoiceDevices.contains(app)))
            }
            current?.startSample = ["remote": capture.rings[.remote]!.writeIndex, "mic": capture.rings[.mic]!.writeIndex]
            if resumed != nil || rejoin != nil, var c = current {  // re-announce at once: the engine ignores the same id
                c.started = true; current = c; capture.holdWake(true)
                capture.events.emit("call_started", ["voice_worker_sock": VoicePaths.workerSocket(Paths.mc, c.callID), "call_id": c.callID, "app_bundle_id": c.app, "pid": c.pids.first ?? 0, "start_sample": c.startSample,
                                                     rejoin != nil ? "rejoined" : "resumed": true])
                saveLive(c)
            }
        }
    }
    private var lastLiveSave: UInt64 = 0
    /// How often the live call is saved: at least twice inside the window a restarted capture may continue it (`resumeS`), so a capture
    /// killed at any moment finds its call still fresh (a fixed 30 s would outlive a 4 s window, and a restart would lose the call); 30 s at most.
    /// the live call is saved at least four times per resume window, so a restart's own seconds (the kill, the start, the engine's
    /// reconnect) never use the margin up: 30 s with the default 120 s window, 1 s with a test stand's 4 s one
    private var liveSaveNs: UInt64 { min(30_000_000_000, limits.ns(limits.resumeS / 4)) }
    private var liveFile: String { Paths.run + "/capture-call.json" }
    /// This start of the Mac (kern.boottime; a test may name another with MC_T_BOOT): a saved call is continued only within the
    /// same boot. A capture restart (a crash, an update) continues its call; a restart of the Mac does not (a recording
    /// by hand must not go on after it).
    static let boot: Int = {
        if isTestMode, let v = ProcessInfo.processInfo.environment["MC_T_BOOT"].flatMap(Int.init) { return v }
        var tv = timeval(), size = MemoryLayout<timeval>.size, mib: [Int32] = [CTL_KERN, KERN_BOOTTIME]
        return sysctl(&mib, 2, &tv, &size, nil, 0) == 0 ? Int(tv.tv_sec) : 0
    }()
    private func saveLive(_ c: Current) {
        let o: [String: Any] = ["call_id": c.callID, "app": c.app, "wall_ms": Int(Date().timeIntervalSince1970 * 1000), "boot": CallMachine.boot]
        try? Paths.atomicWrite(Data(JSONLine.encode(o).utf8), to: liveFile)
    }
    /// The saved live call capture will continue when its app shows again (this boot, under 2 minutes), while no call runs: the
    /// engine keeps that call's meeting open instead of ending it (a capture restart mid-call)
    var resumableCallID: String? {
        guard current == nil, peekLiveApp() != nil, let d = try? Data(contentsOf: URL(fileURLWithPath: liveFile)),
              let o = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any] else { return nil }
        return o["call_id"] as? String
    }
    /// The calls that may still go on: the live one, the one its app has just left, and the one a restarted capture will continue.
    var continuable: Set<String> {
        let left = lastLeft.flatMap { HostClock.since($0.at, now: HostClock.ns()) < limits.ns(limits.rejoinS) ? $0.callID : nil }
        return Set([current?.callID, left, resumableCallID].compactMap { $0 })
    }
    /// The app of the saved live call when it is still fresh (< 2 min): that app wins over the fixed order after a capture restart.
    private func peekLiveApp() -> String? {
        guard let d = try? Data(contentsOf: URL(fileURLWithPath: liveFile)), let o = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any],
              let t = o["wall_ms"] as? Int, Double(Int(Date().timeIntervalSince1970 * 1000) - t) < limits.resumeS * 1000, o["boot"] as? Int == CallMachine.boot else { return nil }
        return o["app"] as? String
    }
    private func loadLive(app: String) -> String? {
        guard let d = try? Data(contentsOf: URL(fileURLWithPath: liveFile)), let o = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any],
              o["app"] as? String == app, let id = o["call_id"] as? String, let t = o["wall_ms"] as? Int,
              Double(Int(Date().timeIntervalSince1970 * 1000) - t) < limits.resumeS * 1000, o["boot"] as? Int == CallMachine.boot else { unlink(liveFile); return nil }
        return id
    }

    /// Speech times: the engine's Silero VAD (cmd speech_activity) when fresh (≤ 5 s), else capture's own −45 dBFS detector.
    private func speech() -> (UInt64, UInt64) {
        let now = HostClock.ns()
        if HostClock.since(capture.engineSpeechAt, now: now) <= 5_000_000_000 {
            return (capture.engineSpeech[.remote] ?? 0, capture.engineSpeech[.mic] ?? 0)
        }
        return (capture.pipes[.remote]!.lastSpeechNs, capture.pipes[.mic]!.lastSpeechNs)
    }

    func end(reason: String) {
        guard let c = current else { return }
        lastLeft = reason == "app_released" && c.started
            ? (c.app, c.callID, HostClock.ns(), capture.session?.kind == .call && capture.enabled, capture.oneCall) : nil
        adopting = nil
        current = nil; unlink(liveFile)
        if capture.session?.kind == .call { capture.closeSession(reason: reason) }
        capture.holdWake(false)
        capture.clearCaptureState()
        capture.events.emit("call_ended", ["call_id": c.callID, "app_bundle_id": c.app, "pid": c.pids.first ?? 0, "reason": reason])
        capture.removeEndedVoiceCalls(after: limits.rejoinS)
        // recording turned on for one call goes back to off once a real call ends (a 3-second "not a call" does not count)
        if c.started && capture.oneCall { capture.setEnabled(false, by: "one_call_done", callID: nil) }
    }

    func uuidv7() -> String {
        var b = [UInt8](repeating: 0, count: 16)
        let ms = UInt64(Date().timeIntervalSince1970 * 1000)
        for i in 0..<6 { b[i] = UInt8((ms >> (8 * (5 - UInt64(i)))) & 0xFF) }
        arc4random_buf(&b[6], 10)
        b[6] = (b[6] & 0x0F) | 0x70; b[8] = (b[8] & 0x3F) | 0x80
        let h = b.map { String(format: "%02x", $0) }.joined()
        let i = h.startIndex
        func s(_ a: Int, _ z: Int) -> Substring { h[h.index(i, offsetBy: a)..<h.index(i, offsetBy: z)] }
        return "\(s(0, 8))-\(s(8, 12))-\(s(12, 16))-\(s(16, 20))-\(s(20, 32))"
    }
}
