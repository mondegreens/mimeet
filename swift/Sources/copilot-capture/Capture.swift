// copilot-capture controller: sessions, rebuilds, liveness, off switch, call state, commands.
import AVFoundation
import AudioToolbox
import CAtomics
import CoreAudio
import CoreGraphics
import CopilotKit
import Foundation
import IOKit.pwr_mgt

final class Capture {
    let epoch: UInt64
    let rings: [Channel: RingWriter]
    let pipes: [Channel: ChannelPipe]       // remote, mic (mic mirrors into mic_raw)
    let marks: Marks                        // created after Paths.ensureDirs(): on a fresh install ring/ does not exist yet
    let events: EventStore
    let server = IPCServer(name: "capture", src: "capture")
    let ctl = DispatchQueue(label: "mc.capture.ctl", qos: .userInitiated)
    let wlock = NSLock()                    // held while the worker drains and while sources change
    let flags = RTFlags()
    let config: [String: Any]
    let callApps: [String]
    let autostart: Bool

    // Session state (ctl queue).
    enum Kind: String { case call, test }
    enum Source: String { case real, synthetic, pattern, file }
    struct Session { var kind: Kind; var source: Source; var app: String?; var callID: String?; var files: [String: String] = [:]; var voiceDevices = false; var rateMult: Double = 200; var patternBoth = false; var silenceEveryS = 0.0; var silenceS = 0.0; var shape = SyntheticSource.Shape() }
    var session: Session?
    var remote: AudioSource?
    var mic: AudioSource?
    var pattern: PatternWriter?
    var tapMode = "per_process"
    /// echo cancellation on the mic, decided at the start of each recording (`echoCancellationWanted`)
    var aec: AecStage?
    var aecListen: ListenEcho?
    var enabled = true
    var enabledSetBy = "default"
    var pendingOffForNextCall = false
    /// With autostart off, recording starts only when the person turns it on (menu, key, voice); it then covers the current call
    /// and later ones until the person turns it off.
    var manualOn = false
    /// On for one call (the window's Start now and Record this call, with autostart off): off again when that call ends.
    var oneCall = false
    var devices: [[String: Any]] = []
    var reference: SCKReference?
    var referenceOverrideDb: Double?
    var probeTimer: DispatchSourceTimer?
    var probeForceFail = false
    var lastProbe: (String, Int32) = ("ok", 0)
    var probeFailures = 0
    /// faults the person sees for a tap that runs but hears nothing (two liveness rebuilds still zero) and for a failed permission
    /// probe; each is said once and taken back when the sound or the probe is fine again (faults CAPTURE_ZERO_TAP, CAPTURE_PROBE_FAIL:
    /// capture's own liveness events alone do not reach the window)
    var silentTapFault = false, probeFault = false
    var rebuilds = 0, livenessAlarms = 0, consecutiveLivenessRebuilds = 0
    var globalFallbackSince: UInt64?
    // I/O watchdog: on macOS 26 an app-bound tap rebuilt after a device change (headphones in) can
    // start without error and never deliver another buffer; the zero-run alarm needs buffers, so without this the other
    // side silently drops out of the record. A channel with no I/O for `ioStallNs` is down: said at once (the window says it is
    // not hearing them), rebuilt, and the other side's channel moves to the global tap for the rest of the call.
    static let ioStallNs: UInt64 = 3_000_000_000
    static let ioStallRetryNs: UInt64 = 5_000_000_000, ioStallRetryMaxNs: UInt64 = 60_000_000_000
    /// Rebuilding for a silent microphone also cuts the other side, whose sound is fine: each further try waits twice as long.
    private var ioStallWaitNs = Capture.ioStallRetryNs
    var ioWatch: DispatchSourceTimer?
    var sourcesStartedNs: UInt64 = 0
    var ioStallSince: [Channel: UInt64] = [:]
    private var theirPlaybackStartNs: UInt64?
    /// The call whose tap by bundle ID never delivered: its sources are opened by process from then on.
    private var silentNameTapCall: String?
    var ioStallRebuildAt: UInt64 = 0
    var ioStalls = 0
    /// The call whose app-bound tap stalled: it stays on the global tap (no return to the app-bound tap every 30 s).
    var noTapRetryCall: String?
    var tappedProcs: Set<AudioObjectID> = []
    var rebuildStart: UInt64 = 0
    var microphoneOpenedNs: UInt64 = 0
    var wakeAssertion: IOPMAssertionID = 0
    var engineSpeech: [Channel: UInt64] = [:]
    var engineSpeechAt: UInt64 = 0
    var call: CallMachine!
    var lastGap: [Channel: [String: Any]] = [:]
    var deviceListeners: [(AudioObjectID, AudioObjectPropertyAddress, AudioObjectPropertyListenerBlock)?] = []
    let listenQ = DispatchQueue(label: "mc.hal.listen")
    var rebuildPending = false
    private var devicePace = RebuildPace()
    /// The rate each listened device had when the sources were opened on it.
    private var openedRates: [AudioObjectID: Double] = [:]
    var externalDevices: Set<String> = []
    var testCapTimer: DispatchWorkItem?
    var zeroWork: DispatchWorkItem?
    /// The devices the call app used when the sources last started; `appDevicesOverride` is the test seam for the real lookup.
    var activeAppDevices: (out: String?, mic: String?)?
    var appDevicesOverride: (out: String?, mic: String?)?
    /// The reference stream is recreated after it dies; `referenceFactory` lets a test use a stand-in that never starts a stream.
    var referenceFactory: () -> SCKReference = { SCKReference() }
    var referenceRestarts = 0
    var referenceRetryAt: UInt64 = 0
    var referenceBackoffS = 10.0
    var ringZeroPending = false
    let ringZeroDelayS: Double = 2
    /// This capture process's identity on every voice message; a restarted capture is a new instance.
    let captureInstance = UUID().uuidString.lowercased()
    /// The current call's voice state; sessions whose worker still drains after a call end or Recording Off are kept until it exits.
    var voice: VoiceSession?
    var finishedVoice: [VoiceSession] = []
    /// The 16 kHz local views (`voice-source/<kind>.ring`) the processed sources mirror into.
    let localViews: VoiceSession.PerSourcePipes
    /// The call tap's original audio for the clock bridge: filled by the tap callback, drained by the worker thread.
    let originalQueue: OpaquePointer
    var idleVoiceRevision: Int64 = 0
    /// Replies of `set_capture` per peer and command id, so a repeated command is applied once.
    var controlResults: [String: [String: Any]] = [:]
    var controlWaiters: [String: [Connection]] = [:]

    init() throws {
        try Paths.ensureDirs()
        marks = Marks()
        Log.shared.open(name: "copilot-capture")
        // Epoch increments at every process start, persisted in $MC/ring/epoch.
        let ep = Paths.ring + "/epoch"
        let prev = (try? String(contentsOfFile: ep, encoding: .utf8)).flatMap { UInt64($0.trimmingCharacters(in: .whitespacesAndNewlines)) } ?? 0
        epoch = prev + 1
        try Paths.atomicWrite(Data("\(epoch)\n".utf8), to: ep)
        var r: [Channel: RingWriter] = [:]
        do { for ch in Channel.allCases { r[ch] = try RingWriter(channel: ch) } }
        catch { Log.shared.event("fault", ["dependency": "disk", "reason": "ring_create_failed", "error": "\(error)"]); throw error }
        rings = r
        let now = HostClock.ns()
        // A ring left by an earlier run (a crash, a kill) may still hold the last 15 minutes of a call: wipe it at start
        for ring in r.values { ring.zeroBody(); ring.startEpoch(epoch, startNs: now) }
        marks.epoch = epoch
        pipes = [.remote: ChannelPipe(channel: .remote, ring: r[.remote]!, mirror: nil, marks: marks),
                 .mic: ChannelPipe(channel: .mic, ring: r[.mic]!, mirror: r[.micRaw]!, marks: marks)]
        VoiceLeftovers.removeSound(mc: Paths.mc)
        let localDir = Paths.mc + "/run/voice-source"
        try FileManager.default.createDirectory(atPath: localDir, withIntermediateDirectories: true)
        let localMarks = Marks(dir: localDir); localMarks.epoch = epoch
        var views: [Channel: ChannelPipe] = [:]
        for ch in [Channel.mic, .remote] {
            let local = try RingWriter(channel: ch, dir: localDir)
            local.zeroBody(); local.startEpoch(epoch, startNs: now)
            views[ch] = ChannelPipe(channel: ch, ring: local, mirror: nil, marks: localMarks)
        }
        localViews = VoiceSession.PerSourcePipes(mic: views[.mic]!, remote: views[.remote]!)
        guard let original = mc_spsc_create(48_000 * ChannelPipe.queueSeconds, 4096) else { throw RingError.allocate(ENOMEM) }
        originalQueue = original
        events = EventStore(epoch: epoch, instance: captureInstance)
        config = (try? JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: Paths.mc + "/config.json")))) as? [String: Any] ?? [:]
        callApps = (config["call_apps"] as? [String]) ?? ["us.zoom.xos", "com.microsoft.teams2", "com.tinyspeck.slackmacgap", "com.google.Chrome",
                                                        "com.apple.Safari", "com.microsoft.edgemac", "org.mozilla.firefox", "company.thebrowser.Browser",
                                                        "company.thebrowser.dia", "app.zen-browser.zen", "com.brave.Browser", "com.vivaldi.Vivaldi",
                                                        "com.operasoftware.Opera",
                                                        "com.microsoft.teams", "com.apple.FaceTime", "Cisco-Systems.Spark", "com.webex.meetingmanager",
                                                        "ru.keepcoder.Telegram", "com.tdesktop.Telegram", "net.whatsapp.WhatsApp", "com.hnc.Discord",
                                                        "org.whispersystems.signal-desktop"]   // browsers included, such as Zen
        // a missing setting never means "record every call by itself" : off unless the person turned it on
        autostart = ((config["capture"] as? [String: Any])?["autostart"] as? Bool) ?? false
        for p in pipes.values { p.controller = self }
        pipes[.remote]?.forward = { [unowned self] pcm, count, hostNs in self.voice?.acceptRemote(pcm, count: count, hostNs: hostNs) }
        // main transcribes from the local views: while no processed source feeds one, the channel's own (echo-cancelled) samples do
        pipes[.remote]?.fallbackView = { [unowned self] in self.voice?.feedsLocalView(.remote) == true ? nil : self.localViews.remote.ring }
        pipes[.mic]?.fallbackView = { [unowned self] in self.voice?.feedsLocalView(.mic) == true ? nil : self.localViews.mic.ring }
        pipes[.mic]?.published = { [unowned self] pcm, count, hostNs in self.voice?.acceptMicPipe(pcm, count: count, hostNs: hostNs) }
        events.server = server
        call = CallMachine(capture: self)
        readCaptureState()
        // Autostart off means "off until turned on", shown as Off. The test benches use autostart off only to keep away from
        // real devices; they keep recording their stand-in calls unless a check asks for the real-app behaviour.
        if !autostart && !testKeepsOn {
            // only a person turning recording on counts (menu, shortcut, voice, the window); a test or check never does.
            let byUser = enabled && ["bar", "hotkey", "voice", "window", "menu"].contains(enabledSetBy)
            if byUser { manualOn = true } else { enabled = false; pendingOffForNextCall = true; setRings(.off) }
        }
    }

    func start() throws {
        server.helloFields = { [unowned self] in ["epoch": self.epoch, "role": "capture"] }
        server.heartbeatFields = { [unowned self] in
            let rp = self.pipes[.remote]!, mp = self.pipes[.mic]!
            return ["io_cycles": rp.ioCycles + mp.ioCycles, "last_io_ns": max(rp.lastIoNs, mp.lastIoNs), "state": self.stateName]
        }
        server.onMessage = { [unowned self] c, m in self.ctl.async { self.handle(c, m) } }
        try server.start()
        startWorker()
        installSystemListeners()
        call.start()
        ctl.async { [unowned self] in self.call.resumeManualIfSaved(); self.removeEndedVoiceCalls() }
        removeEndedVoiceCalls(after: call.limits.resumeS)   // a call this start could have continued, and did not
        let t = DispatchSource.makeTimerSource(queue: ctl)
        t.schedule(deadline: .now() + 10, repeating: 10)
        t.setEventHandler { [unowned self] in self.events.emit("counters", ["counters": self.counters()]) }
        t.resume(); countersTimer = t
        Log.shared.event("capture_started", ["epoch": epoch, "test_mode": isTestMode, "autostart": autostart, "mc": Paths.mc])
    }
    var countersTimer: DispatchSourceTimer?

    // MARK: worker (QoS userInteractive): drains SPSC buffers every `capture.pump_interval_ms`
    func startWorker() {
        // Between calls the value read at start paces the loop; during a call the call's own reading does, so an invalid value is
        // reported with the call's other configuration issues (config_value_invalid on both lanes).
        let idlePauseUs = useconds_t(CaptureVoiceTunables(config: config).pumpIntervalMs * 1000)
        let t = Thread { [unowned self] in
            while true {
                self.wlock.lock()
                // the far end before the mic: what the speakers played reaches the canceller before its echo does
                self.pipes[.remote]?.drain(); self.pipes[.mic]?.drain()
                self.voice?.pumpWorker()
                let pauseUs = self.voice.map { useconds_t($0.tunables.pumpIntervalMs * 1000) } ?? idlePauseUs
                self.wlock.unlock()
                usleep(pauseUs)
            }
        }
        t.qualityOfService = .userInteractive; t.name = "mc.worker"; t.start()
    }

    /// The test benches record their stand-in calls whatever autostart says, unless a check asks for the real-app behaviour.
    var testKeepsOn: Bool { isTestMode && ProcessInfo.processInfo.environment["MC_FAKE_RESPECTS_AUTOSTART"] == nil }
    var stateName: String {
        // idle = the next call will be recorded; with "record calls by themselves" off that needs a person's yes (after a
        // call the person did not record, "idle" would mean the next one records by itself, and "Record this call?" would never be asked)
        if session == nil { return enabled && (autostart || manualOn || testKeepsOn) ? "idle" : "off" }
        if !enabled { return "off" }
        return rings[.remote]!.state == .rebuilding ? "rebuilding" : "capturing"
    }

    // MARK: sessions
    /// Opens the sources for a call or a test session. ctl queue.
    /// Echo cancellation on the mic, with the call's own audio as the far end. config.json `capture.aec` "on" or "off" decides;
    /// unset, it runs when the call plays on speakers, so the other side's voice reaches the mic, and not in headphones, where nothing
    /// echoes and in double talk it took the other side's speech out of the person's (measured: 31.8 % word
    /// errors with it, 1.5 % without). Nothing in the transcript removes echo, so on speakers this is what keeps their words off the
    /// person's side. A test stand runs on whatever its machine plays through, so in test mode an unset setting follows
    /// `capture.test_output` ("speakers"), and headphones otherwise.
    static func echoCancellationWanted(setting: String?, testMode: Bool, testOutput: String?, headphones: () -> Bool) -> Bool {
        switch setting {
        case "on": return true
        case "off": return false
        default: return testMode ? testOutput == "speakers" : !headphones()
        }
    }
    /// Turns the mic's echo canceller on or off for the sources about to start: a new recording, or the same one after headphones were
    /// put on or taken off (sources stopped, under `wlock`).
    private func applyEchoCancellation() {
        let c = config["capture"] as? [String: Any] ?? [:]
        let want = Capture.echoCancellationWanted(setting: c["aec"] as? String, testMode: isTestMode, testOutput: c["test_output"] as? String,
                                                  headphones: HAL.headsetPresent)
        if want, aec == nil {
            let a = AecStage(); aec = a; pipes[.remote]!.aecFar = a; pipes[.mic]!.aec = a
            let l = ListenEcho(); aecListen = l; pipes[.mic]!.aecListen = l
        } else if !want, aec != nil {
            aec = nil; aecListen = nil; pipes[.remote]!.aecFar = nil; pipes[.mic]!.aec = nil; pipes[.mic]!.aecListen = nil
        }
        Log.shared.event("echo_cancellation", ["on": want])
    }
    func openSession(_ s: Session) {
        session = s
        if ioWatch == nil { startIOWatch() }
        if let n = noTapRetryCall, n != s.callID, tapMode == "global" { tapMode = "per_process"; globalFallbackSince = nil; noTapRetryCall = nil }
        guard enabled else { setRings(.off); return }
        startVoiceSession()
        startSources(continuing: false)
    }
    func startIOWatch() {
        let t = DispatchSource.makeTimerSource(queue: ctl)
        t.schedule(deadline: .now() + .milliseconds(500), repeating: .milliseconds(500))
        t.setEventHandler { [weak self] in self?.checkIO() }
        t.resume(); ioWatch = t
    }
    /// ctl queue, every 500 ms: a source with no buffer for `ioStallNs` is down, one that did not start at all too (a device busy for a
    /// moment, a permission given late); a buffer after that is the recovery.
    func checkIO() {
        guard let s = session, enabled, s.source != .pattern else {
            for ch in ioStallSince.keys { events.emit("fault", ["dep": ch == .remote ? "capture_remote" : "capture_mic", "state": "ok", "reason": "not_recording"]) }
            ioStallSince = [:]; return
        }
        let now = HostClock.ns()
        let runs = { [self] (ch: Channel) in ch == .remote ? remote != nil : mic != nil }
        for (ch, dep) in [(Channel.remote, "capture_remote"), (.mic, "capture_mic")] {
            let running = runs(ch)
            let p = pipes[ch]!
            if let since = ioStallSince[ch] {
                // their app stopped playing before a buffer came: nothing is missing any more, and rebuilding would only cut the mic
                let nothingToHear = ch == .remote && running && p.lastIoNs < sourcesStartedNs && theirPlaybackSince(now: now) == nil
                guard p.lastIoNs > since || nothingToHear else { continue }
                ioStallSince[ch] = nil
                events.emit("fault", ["dep": dep, "state": "ok", "reason": "recording"])
                Log.shared.event("io_recovered", ["channel": ch.name, "stalled_ms": Int((now - since) / 1_000_000), "tap_mode": tapMode])
                continue
            }
            let last = running ? max(p.lastIoNs, sourcesStartedNs) : sourcesStartedNs
            // a Mac with no microphone has nothing to start; one that is connected later is a device change
            if ch == .mic, !running, s.source == .real, HAL.defaultDevice(input: true) == kAudioObjectUnknown { continue }
            // An auto-started tap delivers nothing until the call plays: before the first buffer, the wait counts from when macOS says
            // the call's app is playing.
            var waitingSince = last
            if ch == .remote, running, p.lastIoNs < sourcesStartedNs {
                guard let since = theirPlaybackSince(now: now) else { continue }
                waitingSince = max(last, since)
            }
            guard now > waitingSince, now - waitingSince >= Capture.ioStallNs else { continue }
            ioStallSince[ch] = now; ioStalls += 1; livenessAlarms += 1
            events.emit("liveness", ["channel": ch.name, "io_stalled_ms": Int((now - waitingSince) / 1_000_000), "tap_mode": tapMode, "alarm": true])
            events.emit("fault", ["dep": dep, "state": "down", "reason": stallReason(ch)])
        }
        guard !ioStallSince.isEmpty else { ioStallWaitNs = Capture.ioStallRetryNs; return }
        guard now >= ioStallRebuildAt, !devicesSettling else { return }
        // each try cuts the side that works: one that never starts is tried further and further apart
        if ioStallSince[.remote] != nil, remote != nil { ioStallWaitNs = Capture.ioStallRetryNs }
        ioStallRebuildAt = now + ioStallWaitNs
        ioStallWaitNs = min(ioStallWaitNs * 2, Capture.ioStallRetryMaxNs)
        if ioStallSince[.remote] != nil, remote != nil, tapMode == "per_process", s.source == .real, s.app != nil {
            // a tap by bundle ID is first replaced by one of the app's own processes: Listen as can lower only a tap of the call app
            if tappedProcs.isEmpty, silentNameTapCall != s.callID { silentNameTapCall = s.callID }
            else { setTapMode("global", reason: "io_stalled"); noTapRetryCall = s.callID }
        }
        let missing = ioStallSince.keys.filter { !runs($0) }
        rebuild(cause: "io_stalled")
        // a source that was missing and has started now is judged like any other from here
        for ch in missing where runs(ch) {
            ioStallSince[ch] = nil
            events.emit("fault", ["dep": ch == .remote ? "capture_remote" : "capture_mic", "state": "ok", "reason": "recording"])
            Log.shared.event("source_started_late", ["channel": ch.name])
        }
        // the restarted source reports itself as recording before any buffer arrives: still down until one does
        for ch in ioStallSince.keys { events.emit("fault", ["dep": ch == .remote ? "capture_remote" : "capture_mic", "state": "down", "reason": stallReason(ch)]) }
    }
    /// Since when the sound to record has been playing, as macOS reports it for the call's app (for a recording by hand, for any app but
    /// this one); nil while nothing plays.
    private func theirPlaybackSince(now: UInt64) -> UInt64? {
        guard call.plays(session?.app) else { theirPlaybackStartNs = nil; return nil }
        if theirPlaybackStartNs == nil { theirPlaybackStartNs = now }
        return theirPlaybackStartNs
    }
    private func stallReason(_ ch: Channel) -> String {
        if ch == .remote { return remote == nil ? "system_audio_tap_failed" : "system_audio_stopped" }
        return mic == nil ? "microphone_start_failed" : "microphone_stopped"
    }
    func closeSession(reason: String) {
        let wasCall = session?.kind == .call
        stopSources(tail: .drain, fence: .callEnd)   // the tails reach the rings before the state turns idle (the feeds then read them)
        endVoiceSession(privacy: false)
        session = nil
        setRings(enabled ? .idle : .off)
        if wasCall { scheduleRingZero() }
        Log.shared.event("session_closed", ["reason": reason])
    }
    /// A call's voice state starts with recording: Listen original, Speak Own, a worker for the call.
    func startVoiceSession() {
        guard let callID = session?.callID, session?.kind == .call else { return }
        do {
            let created = try VoiceSession(capture: self, callId: callID, localViews: localViews)
            wlock.lock(); mc_spsc_reset(originalQueue); voice = created; wlock.unlock()
            created.begin()
        } catch {
            Log.shared.event("voice_session_failed", ["error": "\(error)"])
            events.emit("fault", ["dep": "voice", "state": "down", "reason": VoiceReason.captureUnavailable.rawValue])
        }
    }
    /// Call end (recognition drains, bounded) or Recording Off (everything stops at once); the session stays reachable until its
    /// worker exits.
    func endVoiceSession(privacy: Bool) {
        guard let ending = voice else { return }
        if privacy { ending.privacyStop() } else { ending.callEnd() }
        wlock.lock(); voice = nil; wlock.unlock()
        finishedVoice.append(ending)
        if finishedVoice.count > 4 { finishedVoice.removeFirst(finishedVoice.count - 4) }
        broadcastIdleVoice(recording: privacy ? .off : (enabled ? .on : .off))
    }
    /// Removes the voice folders of the calls that are over, `after` seconds from now: not of a call that is live, may still go on, or
    /// whose worker is still finishing. The extra second lets the window it waits for close first.
    func removeEndedVoiceCalls(after seconds: Double = 0) {
        ctl.asyncAfter(deadline: .now() + (seconds > 0 ? seconds + 1 : 0)) { [weak self] in
            guard let self else { return }
            let finishing = (self.finishedVoice + [self.voice].compactMap { $0 }).filter { !$0.isFinished }.map(\.callId)
            VoiceLeftovers.removeCalls(mc: Paths.mc, keeping: self.call.continuable.union(finishing))
        }
    }
    func broadcastIdleVoice(recording: RecordingState) {
        idleVoiceRevision += 1
        let snapshot = VoiceSession.idleSnapshot(captureInstance: captureInstance, recording: recording, revision: idleVoiceRevision)
        guard let envelope = try? VoiceWire.object(VoiceControlEnvelope(payload: snapshot)) else { return }
        for connection in server.snapshot() where connection.role == "voice_control" { connection.send("voice_control", envelope, src: "capture") }
    }
    /// The raw evidence ring of a source (the call tap, the raw microphone) as a seek map for the worker.
    func rawMap(_ kind: SourceKind) -> RawMap? {
        guard let ring = rings[kind == .remote ? .remote : .micRaw] else { return nil }
        let mapping = ring.sourceMapping
        guard let sample = mapping["anchor_sample"] as? UInt64, let ns = mapping["anchor_ns"] as? UInt64 else { return nil }
        return RawMap(viewId: SourceRef.viewId(kind: kind, role: .raw, encoding: .s16le, rate: Int64(ring.rate)), sampleRate: Int64(ring.rate),
                      anchorSample: Int64(sample), anchorNs: HostNs(ns))
    }
    func setRings(_ st: RingState) {
        for r in Array(rings.values) + [localViews.mic.ring, localViews.remote.ring] { r.setState(st, enabled: enabled) }
    }

    // MARK: privacy: no call audio stays in the ring files
    /// A call has ended: the ring bodies are zeroed after a short delay (the engine's last read of the tail finishes within
    /// well under a second); a new session starting first zeroes them at once, before its own sources run.
    func scheduleRingZero() {
        ringZeroPending = true
        zeroWork?.cancel()
        let w = DispatchWorkItem { [self] in zeroRingsNow() }
        zeroWork = w
        ctl.asyncAfter(deadline: .now() + ringZeroDelayS, execute: w)
    }
    /// Zeroes the three ring bodies unless a source is writing. ctl queue (or the signal handler on it).
    func zeroRingsNow() {
        zeroWork?.cancel(); zeroWork = nil
        guard remote == nil, mic == nil, pattern == nil else { return }
        wlock.lock(); defer { wlock.unlock() }
        for r in Array(rings.values) + [localViews.mic.ring, localViews.remote.ring] { r.zeroBody() }
        ringZeroPending = false
        Log.shared.event("rings_zeroed", [:])
    }

    func startSources(continuing: Bool) {
        guard let s = session else { return }
        sourcesStartedNs = HostClock.ns()
        if ringZeroPending, !continuing, remote == nil, mic == nil, pattern == nil { zeroRingsNow() }
        wlock.lock(); defer { wlock.unlock() }
        applyEchoCancellation()
        let rp = pipes[.remote]!, mp = pipes[.mic]!
        switch s.source {
        case .pattern:
            // pattern: int16 = sample index mod 32749 straight into remote.ring at rate_mult × real time (seqlock test at 200×,
            // engine timeline test at 1×: a vendor mock decodes each sample's ring index from the audio itself).
            // the local views get the same pattern: main transcribes from them
            let pw = PatternWriter(rings: s.patternBoth ? [rings[.remote]!, rings[.mic]!, rings[.micRaw]!, localViews.remote.ring, localViews.mic.ring]
                                                        : [rings[.remote]!, localViews.remote.ring], mult: s.rateMult)
            pw.silenceEveryS = s.silenceEveryS; pw.silenceS = s.silenceS
            pattern = pw; pw.start()
        case .synthetic:
            let r = SyntheticSource(pipe: rp, hz: 440, dbfs: -20, flags: flags, shape: s.shape)
            let m = SyntheticSource(pipe: mp, hz: 220, dbfs: -30, flags: nil, shape: s.shape)
            rp.sourceStarted(rate: r.rate, continuing: continuing); mp.sourceStarted(rate: m.rate, continuing: continuing)
            _ = r.start(); _ = m.start(); remote = r; mic = m
            devices = [["channel": "remote", "uid": "synthetic", "name": "synthetic 440 Hz", "transport": "virtual", "nominal_rate": r.rate, "latency_frames": 0, "fallback": false],
                       ["channel": "mic", "uid": "synthetic", "name": "synthetic 220 Hz", "transport": "virtual", "nominal_rate": m.rate, "latency_frames": 0, "fallback": false]]
            for d in devices { events.emit("device", d) }
        case .file:
            // Each channel plays its file, or a 440 Hz / 220 Hz tone when no file is given.
            let r: AudioSource = s.files["remote"].flatMap { FileSource(pipe: rp, path: $0) } ?? SyntheticSource(pipe: rp, hz: 440, dbfs: -20, flags: flags)
            let m: AudioSource = s.files["mic"].flatMap { FileSource(pipe: mp, path: $0) } ?? SyntheticSource(pipe: mp, hz: 220, dbfs: -30, flags: nil)
            rp.sourceStarted(rate: r.rate, continuing: continuing); mp.sourceStarted(rate: m.rate, continuing: continuing)
            _ = r.start(); _ = m.start(); remote = r; mic = m
            devices = [["channel": "remote", "uid": "file", "name": s.files["remote"] ?? "tone", "transport": "virtual", "nominal_rate": r.rate, "latency_frames": 0, "fallback": false, "app_out_uid": appDevicesOverride?.out ?? ""],
                       ["channel": "mic", "uid": "file", "name": s.files["mic"] ?? "tone", "transport": "virtual", "nominal_rate": m.rate, "latency_frames": 0, "fallback": false]]
            for d in devices { events.emit("device", d) }
            // a test call from files that asks for it gets the real voice audio graph (headphones, the virtual microphone), so
            // translation runs on recorded voices as it does in a call
            if s.voiceDevices { voice?.prepareAudio(appMicUID: nil, appOutputUID: nil) }
        case .real:
            startRealSources(app: s.app, continuing: continuing)
        }
        if s.source != .real, s.source != .pattern, let r = remote { voice?.remoteStarted(rate: r.rate, originalQueue: nil) }
        activeAppDevices = appDevices(app: s.app)
        setRings(.capturing)
    }

    /// The output and input device UIDs the call app uses now (first device of each scope), nil when it has none.
    func appDevices(app: String?) -> (out: String?, mic: String?) {
        if let o = appDevicesOverride { return o }
        guard let app else { return (nil, nil) }
        let mine = HAL.processes().filter { $0.works(for: app) }
        let out = HAL.outputDevice(of: mine).flatMap { HAL.uid($0) }
        let mic = HAL.firstDevice(of: mine, input: true).flatMap { HAL.uid(HAL.resolveInput($0)) }
        return (out, mic)
    }
    /// Called when the call app's own device list changed, or `after` seconds after a system device change (the app often
    /// switches a moment later than the system does). Rebuilds the sources only when the app's devices differ from the ones in use.
    /// A switch arrives as a burst of notices (output first, the mic tens of ms later): each notice moves the one pending check, so
    /// the burst rebuilds once, with both devices (two rebuilds were two holes in the recording).
    func appDevicesChanged(_ why: String, after: Double) {
        ctl.async { [self] in scheduleAppDeviceCheck(why, after: after) }
    }
    /// on `ctl` only (the pending check is read and replaced there)
    private func scheduleAppDeviceCheck(_ why: String, after: Double) {
        appDeviceCheck?.cancel()
        let w = DispatchWorkItem { [self] in
            guard newAppDevices() != nil else { return }
            rebuildAtRest(why, after: 0)
        }
        appDeviceCheck = w
        ctl.asyncAfter(deadline: .now() + max(after, Capture.deviceBurstS), execute: w)
    }
    private var appDeviceCheck: DispatchWorkItem?
    static let deviceBurstS = 0.15
    /// The call app's devices when they differ from the ones the sources were opened for.
    private func newAppDevices() -> (out: String?, mic: String?)? {
        guard let s = session, s.kind == .call, enabled, remote != nil || mic != nil, s.source == .real || appDevicesOverride != nil else { return nil }
        let now = appDevices(app: s.app)
        return now.out != activeAppDevices?.out || now.mic != activeAppDevices?.mic ? now : nil
    }

    // MARK: one rebuild when the devices are at rest (`ctl` only)
    /// The changes that wait for their rebuild, and when the devices are looked at next.
    private struct DeviceWait { var changes: Set<String>; var settling = DeviceSettling(); var dueNs: UInt64; let sinceNs: UInt64 }
    private var deviceWait: DeviceWait?
    /// The devices are changing now: nothing opens sound on them until they are at rest, at most `DeviceSettling.longestNs`.
    var devicesSettling: Bool { deviceWait.map { $0.dueNs <= HostClock.ns() + RebuildPace.atOnceNs } ?? false }

    /// Rebuilds once for every change that comes until the devices are at rest; they are looked at after `wait` for the first time.
    private func rebuildAtRest(_ why: String, after wait: UInt64) {
        let now = HostClock.ns(), due = now + wait
        guard var waiting = deviceWait else {
            deviceWait = DeviceWait(changes: [why], dueNs: due, sinceNs: now)
            return lookAtDevices(at: due, after: wait)
        }
        waiting.changes.insert(why)
        let sooner = due < waiting.dueNs
        if sooner { waiting.dueNs = due }
        deviceWait = waiting
        if sooner { lookAtDevices(at: due, after: wait) }
    }
    /// A look that an earlier one has replaced finds another `dueNs` and does nothing.
    private func lookAtDevices(at due: UInt64, after wait: UInt64) {
        ctl.asyncAfter(deadline: .now() + .nanoseconds(Int(wait))) { [self] in
            guard var waiting = deviceWait, waiting.dueNs == due else { return }
            let now = HostClock.ns()
            guard waiting.settling.atRest(devicePicture(), now: now) else {
                waiting.dueNs = now + DeviceSettling.lookNs
                deviceWait = waiting
                return lookAtDevices(at: waiting.dueNs, after: DeviceSettling.lookNs)
            }
            deviceWait = nil
            devicesAtRest(waiting.changes, waitedMs: Int((now - waiting.sinceNs) / 1_000_000))
        }
    }
    private func devicesAtRest(_ changes: Set<String>, waitedMs: Int) {
        let whys = changes.sorted().joined(separator: ",")
        if let now = newAppDevices() {
            Log.shared.event("app_device_change", ["why": whys, "out": now.out ?? "none", "mic": now.mic ?? "none", "waited_ms": waitedMs])
            rebuild(cause: "app_device_change")
            return
        }
        // the app went back to the devices it had, or a rate moved and came back: the sources fit as they are
        let ofSystem = changes.contains("devices") || changes.contains("alive") || changes.contains { $0.hasPrefix("system:") }
        guard session?.source == .real, ofSystem || openedRates.contains(where: { $0.value != HAL.nominalRate($0.key) }) else { return }
        Log.shared.event("device_change", ["why": whys, "waited_ms": waitedMs])
        rebuild(cause: "device_change")
    }
    private func devicePicture() -> DeviceSettling.Picture {
        let app = appDevices(app: session?.app)
        let used = Set(openedRates.keys).union([app.out, app.mic].compactMap { $0.flatMap { HAL.device(uid: $0) } })
        let formats = used.sorted().map { "\($0) \(HAL.isAlive($0)) \(HAL.nominalRate($0)) \(HAL.channelCount($0, input: false))" }
        return DeviceSettling.Picture(devices: formats + [app.out ?? "-", app.mic ?? "-"], hasBluetooth: used.contains { HAL.transport($0) == "bluetooth" },
                                      appHasNone: app.out == nil && app.mic == nil && (activeAppDevices?.out ?? activeAppDevices?.mic) != nil)
    }
    /// The reference stream that powers the liveness alarm died (permission, the app's window, an error): start a new one,
    /// backing off 10 s up to 5 min; a user-declined permission (-3801) is not retried.
    func checkReference() {
        guard let r = reference, r.dead, session?.source == .real || isTestMode else { return }
        if (r.error ?? "").hasSuffix("-3801") { return }
        let now = HostClock.ns()
        guard now >= referenceRetryAt else { return }
        referenceBackoffS = min(referenceBackoffS * 2, 300)
        referenceRetryAt = now + UInt64(referenceBackoffS * 1e9)
        r.stop()
        let n = referenceFactory(); n.start(app: session?.app); reference = n
        referenceRestarts += 1
        Log.shared.event("sck_restarted", ["why": r.error ?? "", "n": referenceRestarts])
    }

    func startRealSources(app detected: String?, continuing: Bool) {
        let rp = pipes[.remote]!, mp = pipes[.mic]!
        // A call started by hand taps the call source the person picked; without one only mixed system audio is available.
        let picked = voice.flatMap { $0.tunables.callSource == "auto" ? nil : $0.tunables.callSource }
        let app = detected ?? picked
        // Remote: per-process tap on the call app's processes, else global (a counted fallback).
        let procs = HAL.processes()
        var outUID: String?
        var mode: TapSource.Mode
        if let app, tapMode == "per_process" {
            let mine = procs.filter { $0.works(for: app) }
            let ids = Array(Set(mine.map { $0.bundleID })).sorted()
            outUID = HAL.outputDevice(of: mine).flatMap { HAL.uid($0) }
            // macOS 26 follows the app by bundle ID; before it a tap names process objects, re-tapped when the set changes
            // on any macOS, a helper whose bundle ID other apps share is named by its process, or their sound would be recorded too
            // so are the processes of an app that runs twice, and of one whose tap by bundle ID never delivered a buffer in this call
            var byProcess = mine.contains { $0.isSharedHelper(of: app) } || CallApps.twoCopies(mine.map { ($0.pid, $0.bundleID) })
                || (session?.callID != nil && session?.callID == silentNameTapCall)
            if #unavailable(macOS 26.0) { byProcess = true }
            mode = ids.isEmpty ? .global(exclude: ownProcesses()) : (byProcess ? .processes(mine.map { $0.obj }) : .bundles(ids))
            tappedProcs = byProcess && !ids.isEmpty ? Set(mine.map { $0.obj }) : []
            if ids.isEmpty { setTapMode("global", reason: "no_process") }
        } else {
            mode = .global(exclude: ownProcesses()); tappedProcs = []
            if app != nil { setTapMode("global", reason: "fallback") }   // no app (a call by hand): global is the plan, tapMode stays
        }
        if case .global(let ex) = mode {   // the proof the voice players are left out of the other side's recording
            let players = HAL.processes().filter { $0.bundleID == VoiceOutDevice.playerBundleID || VoiceOutDevice.isPlayer(pid: $0.pid) }.count
            events.emit("tap_exclude", ["excluded": ex.count, "players": players])
        }
        // Mic: the device the call app uses (kAudioProcessPropertyDevices, input), else the default input + banner.
        var micDev = AudioObjectID(kAudioObjectUnknown); var fallback = app != nil   // a call by hand means the default mic
        var appMicUID: String?
        if let app {
            if let d = HAL.firstDevice(of: procs.filter({ $0.works(for: app) }), input: true) {
                micDev = HAL.resolveInput(d); fallback = false; appMicUID = HAL.uid(micDev)
            }
        }
        if micDev == kAudioObjectUnknown { micDev = HAL.defaultDevice(input: true) }
        // The call app's mic may be BlackHole, which carries our own voice: the person's real microphone is recorded instead.
        let tunables = voice?.tunables ?? CaptureVoiceTunables()
        let blackHoleUID = VoiceRouteResolver.virtualMicUID(tunables: tunables, appMicUID: appMicUID)
        if let chosen = VoiceRouteResolver.chosenMicUID(tunables: tunables, appMicUID: appMicUID).flatMap({ HAL.device(uid: $0) }),
           HAL.isAlive(chosen), HAL.channelCount(chosen, input: true) > 0 {
            micDev = chosen; fallback = false
        } else if HAL.uid(micDev) == blackHoleUID { micDev = VoiceOutDevice.realMic(excluding: blackHoleUID); fallback = false }
        voice?.prepareAudio(appMicUID: appMicUID, appOutputUID: outUID)
        let tap = TapSource(mode: mode, muted: false, pipe: rp, flags: flags, outputUID: outUID)
        tap.originalQueue = voice == nil ? nil : originalQueue
        let st = tap.start()
        if st != noErr {
            Log.shared.event("fault", ["dependency": "tap", "reason": "start_failed", "osstatus": Int(st)])
            var perProcess = true
            if case .global = mode { perProcess = false }
            if perProcess {                                   // fall back to the global tap
                setTapMode("global", reason: "tap_failed")
                let g = TapSource(mode: .global(exclude: ownProcesses()), muted: false, pipe: rp, flags: flags, outputUID: outUID)
                g.originalQueue = voice == nil ? nil : originalQueue
                if g.start() == noErr { remote = g; rp.sourceStarted(rate: g.rate, continuing: continuing) }
            }
        } else { remote = tap; rp.sourceStarted(rate: tap.rate, continuing: continuing) }
        if let t = remote as? TapSource {
            voice?.remoteStarted(rate: t.rate, originalQueue: originalQueue)
            voice?.tapStarted(t)
        }
        // A failure is an event the engine and the bar show, not only a log line
        _ = events.emit("fault", remote == nil ? ["dep": "capture_remote", "state": "down", "reason": "system_audio_tap_failed", "osstatus": Int(st)]
                                               : ["dep": "capture_remote", "state": "ok", "reason": "recording"])
        if let t = remote as? TapSource, let d = HAL.device(uid: t.mainDeviceUID) {
            let dev: [String: Any] = ["channel": "remote", "uid": t.mainDeviceUID, "name": HAL.name(d), "transport": HAL.transport(d),
                                      "nominal_rate": HAL.nominalRate(d), "latency_frames": HAL.outputLatencyFrames(d), "fallback": app != nil && tapMode == "global",
                                      // where the call app plays: the listen-as player plays there too, not on the system output
                                      "app_out_uid": appDevices(app: app).out ?? ""]
            devices = [dev]; events.emit("device", dev)
        } else { devices = [] }
        let m = MicSource(device: micDev, pipe: mp)
        let ms = m.start()
        microphoneOpenedNs = HostClock.ns()
        if ms == noErr { mic = m; mp.sourceStarted(rate: m.rate, continuing: continuing); _ = events.emit("fault", ["dep": "capture_mic", "state": "ok", "reason": "recording"]) }
        else { Log.shared.event("fault", ["dependency": "mic", "reason": "start_failed", "osstatus": Int(ms)])
               _ = events.emit("fault", ["dep": "capture_mic", "state": "down", "reason": "microphone_start_failed", "osstatus": Int(ms)]) }
        let md: [String: Any] = ["channel": "mic", "uid": HAL.uid(micDev) ?? "?", "name": HAL.name(micDev), "transport": HAL.transport(micDev),
                                 "nominal_rate": HAL.nominalRate(micDev), "latency_frames": HAL.inputLatencyFrames(micDev), "fallback": fallback,
                                 "app_uid": appMicUID ?? ""]
        devices.append(md); events.emit("device", md)
        events.emit("headset", ["present": HAL.headsetPresent()])
        let voiceDevices = [voice?.route?.output ?? 0, voice?.route?.blackHole ?? 0, voice?.route?.mic ?? 0]
        listenDevices(([HAL.device(uid: (remote as? TapSource)?.mainDeviceUID ?? "") ?? 0, micDev] + voiceDevices).filter { $0 != 0 })
        // Liveness: SCK reference + permission probe every 10 s.
        if reference == nil { let r = referenceFactory(); r.start(app: app); reference = r; referenceBackoffS = 5; referenceRetryAt = 0 }
        startProbe()
    }

    /// Stops every source. `.drain` (ordinary call end): what the sources already delivered is completed — queued input processed,
    /// converter and framer/echo tails published with their true times — before the ring state changes. `.cancel` (Recording Off,
    /// process exit): nothing more is published; the dropped tail is counted and reported. The voice graph is fenced first with
    /// `fence`, and the call app's direct playback is restored before the original bridge retires.
    func stopSources(tail: ChannelPipe.TailPolicy = .drain, fence: FenceKind = .graphRebuild) {
        wlock.lock(); defer { wlock.unlock() }
        if let voice, !voice.beginTeardown(fence: fence) {
            remote?.stop(); remote = nil
            voice.finishTeardown(fence: fence)
        }
        pattern?.stop(); pattern = nil
        remote?.stop(); remote = nil
        flags.setReplay(false)
        silentTapFault = false; probeFault = false
        mic?.stop(); mic = nil
        // sources stopped: their delivered input ends here, with the return canceller still attached so its part frame is cleaned
        var cancelled = 0
        for p in pipes.values {
            if tail == .drain { p.drain() }
            let before = p.tailFramesCancelled; p.endStream(tail); cancelled += p.tailFramesCancelled - before
        }
        if let voice {
            if tail == .drain { voice.pumpWorker() }
            let before = voice.micSource.tailFramesCancelled + voice.remoteSource.tailFramesCancelled
            voice.endSources(drain: tail == .drain)
            cancelled += voice.micSource.tailFramesCancelled + voice.remoteSource.tailFramesCancelled - before
        }
        if tail == .cancel && cancelled > 0 { events.emit("capture_tail_cancelled", ["frames": cancelled, "reason": "privacy_stop"]) }
        for p in [localViews.mic, localViews.remote] { p.resetQueue(); p.nextNs = nil }
        for p in pipes.values { p.closeZeroRun(endSample: p.ring.writeIndex); p.resetQueue(); p.nextNs = nil }
        probeTimer?.cancel(); probeTimer = nil
        reference?.stop(); reference = nil
        for l in deviceListeners { HAL.unlisten(l, listenQ) }; deviceListeners = []
    }

    /// Processes a global tap leaves out: capture itself, and the English voice player (its sound goes to the call app's mic, it must
    /// never come back as the other side's speech).
    func ownProcesses() -> [AudioObjectID] {
        var out = HAL.processObject(pid: getpid()).map { [$0] } ?? []
        out += HAL.processes().filter { $0.bundleID == VoiceOutDevice.playerBundleID || VoiceOutDevice.isPlayer(pid: $0.pid) }.map(\.obj)
        return out
    }

    func setTapMode(_ m: String, reason: String) {
        guard tapMode != m else { return }
        tapMode = m
        globalFallbackSince = m == "global" ? HostClock.ns() : nil
        events.emit("tap_mode", ["mode": m, "reason": reason])
    }

    /// A recording that took all of the Mac's sound now belongs to this call app: its sound alone is recorded from here on.
    func followCallApp(_ app: String) {
        guard session?.kind == .call, session?.app != app else { return }
        session?.app = app
        rebuild(cause: "call_app")
    }

    // MARK: rebuild: tap + aggregate + I/O callback; padding covers the hole
    func rebuild(cause: String) {
        guard let s = session, enabled, s.source != .pattern else { return }
        rebuilds += 1
        rebuildStart = HostClock.ns()
        events.emit("rebuild_start", ["cause": cause])
        setRings(.rebuilding)
        let gapCause = cause == "sleep" ? "sleep" : (cause == "global_fallback" ? "global_fallback" : "rebuild")
        // Keep timing continuous: stop sources but keep nextNs so the next chunk pads the hole.
        wlock.lock()
        voice?.tapStopping()
        remote?.stop(); remote = nil; mic?.stop(); mic = nil; pattern?.stop(); pattern = nil
        // a route change completes what was already delivered; the timing snapshot is taken after it, so the hole is exact
        for p in pipes.values { p.drain() }
        let keep = pipes.mapValues { $0.nextNs }
        for l in deviceListeners { HAL.unlisten(l, listenQ) }; deviceListeners = []
        probeTimer?.cancel(); probeTimer = nil
        for (ch, p) in pipes { p.resetQueue(); p.nextNs = keep[ch] ?? nil; p.pendingGapCause = gapCause; p.dropUntilRebuild = false }
        wlock.unlock()
        startSources(continuing: true)
        let rp = pipes[.remote]!
        wlock.lock()
        rp.nextNs = keep[.remote] ?? nil; pipes[.mic]!.nextNs = keep[.mic] ?? nil
        rp.firstChunkAfterStart = { [weak self] in
            guard let self else { return }
            let ms = Double(HostClock.since(self.rebuildStart)) / 1e6
            let gaps = [self.lastGap[.remote]].compactMap { $0 }
            self.ctl.async { self.setRings(.capturing); self.events.emit("rebuild_done", ["cause": cause, "ms": (ms * 10).rounded() / 10, "gaps": gaps]) }
        }
        wlock.unlock()
    }

    // MARK: called from the worker thread
    func gapWritten(channel: Channel, first: UInt64, last: UInt64, cause: String, suspect: Bool, tNs: UInt64) {
        let fields: [String: Any] = ["channel": channel.name, "first_sample": first, "last_sample": last, "cause": cause, "suspect": suspect]
        let es = events.emit("gap", fields.merging(["epoch": epoch]) { a, _ in a })
        marks.add(channel: channel, type: "gap", first: first, last: last, cause: cause, tNs: tNs, eseq: es)
        lastGap[channel] = fields
    }
    func referenceDb() -> Double? { referenceOverrideDb ?? reference?.db }
    /// the remote channel has sound again after a liveness alarm: a silent-tap fault said to the person is taken back
    func remoteSoundBack() {
        ctl.async { [self] in
            guard silentTapFault else { return }
            silentTapFault = false
            events.emit("fault", ["dep": "capture_remote", "state": "ok", "reason": "recording"])
        }
    }
    func livenessAlarm(zeroStartNs: UInt64) {
        ctl.async { [self] in
            livenessAlarms += 1
            let zeroMs = Int(HostClock.since(zeroStartNs) / 1_000_000)
            events.emit("liveness", ["probe": lastProbe.0, "osstatus": Int(lastProbe.1), "tap_zero_ms": zeroMs,
                                     "sck_energy_db": referenceDb().map { ($0 * 10).rounded() / 10 } ?? NSNull(), "alarm": true])
            consecutiveLivenessRebuilds += 1
            if consecutiveLivenessRebuilds >= 2 && !silentTapFault {
                silentTapFault = true
                events.emit("fault", ["dep": "capture_remote", "state": "down", "reason": "system_audio_silent"])
            }
            if consecutiveLivenessRebuilds >= 3, tapMode == "per_process", session?.source == .real {   // 2 rebuilds still zero → global
                setTapMode("global", reason: "liveness"); rebuild(cause: "global_fallback")
            } else { rebuild(cause: "liveness") }
        }
    }

    // MARK: permission probe every 10 s; also returns to per-process taps every 30 s
    func startProbe() {
        probeTimer?.cancel()
        let t = DispatchSource.makeTimerSource(queue: ctl)
        t.schedule(deadline: .now() + 10, repeating: 10)
        t.setEventHandler { [unowned self] in
            var st: OSStatus = (self.remote as? TapSource)?.probe() ?? 0
            if self.probeForceFail { st = -50 }
            self.lastProbe = st == noErr ? ("ok", 0) : ("error", st)
            if st != noErr { self.probeFailures += 1 }
            if (st != noErr) != self.probeFault {
                self.probeFault = st != noErr
                self.events.emit("fault", ["dep": "capture_remote", "state": st != noErr ? "down" : "ok", "reason": st != noErr ? "system_audio_permission" : "recording"])
            }
            self.checkReference()
            let rp = self.pipes[.remote]!
            if rp.zeroRunStart == nil { self.consecutiveLivenessRebuilds = 0 }
            self.events.emit("liveness", ["probe": self.lastProbe.0, "osstatus": Int(st),
                                          "tap_zero_ms": rp.zeroRunStart == nil ? 0 : Int(HostClock.since(rp.zeroRunStartNs) / 1_000_000),
                                          "sck_energy_db": self.referenceDb().map { ($0 * 10).rounded() / 10 } ?? NSNull()])
            if let since = self.globalFallbackSince, self.session?.app != nil, self.session?.callID == nil || self.session?.callID != self.noTapRetryCall,
               HostClock.since(since) > 30_000_000_000 {
                self.tapMode = "per_process"; self.globalFallbackSince = nil
                self.events.emit("tap_mode", ["mode": "per_process", "reason": "retry"]); self.rebuild(cause: "tap_mode")
            }
        }
        t.resume(); probeTimer = t
    }

    /// Since when the open microphone has delivered nothing but zeros; nil while it delivers sound.
    var microphoneSilentSinceNs: UInt64? {
        guard mic != nil, let pipe = pipes[.mic], pipe.zeroRunStart != nil else { return nil }
        return pipe.zeroRunStartNs
    }

    // MARK: device and system listeners → rebuild, debounced 100 ms, further apart when changes keep coming
    func installSystemListeners() {
        for sel in [kAudioHardwarePropertyDevices, kAudioHardwarePropertyDefaultInputDevice, kAudioHardwarePropertyDefaultOutputDevice,
                    kAudioHardwarePropertyServiceRestarted] {
            _ = HAL.listen(HAL.system, sel, listenQ) { [weak self] in self?.deviceChanged(sel == kAudioHardwarePropertyDevices ? "devices" : "system:\(sel)") }
        }
        externalDevices = HAL.externalDeviceUIDs()
        _ = HAL.listen(HAL.system, kAudioHardwarePropertyProcessObjectList, listenQ) { [weak self] in self?.processesChanged() }
    }
    /// Before macOS 26, and for a helper shared by other apps, a tap names process objects, not bundle IDs: a call app that starts a new audio process (a browser tab,
    /// a helper after a crash) is re-tapped here. macOS 26 follows the app by bundle ID (isProcessRestoreEnabled).
    func processesChanged() {
        ctl.async { [self] in
            guard !tappedProcs.isEmpty, let app = session?.app, session?.source == .real, !rebuildPending else { return }
            let now = Set(HAL.processes().filter { $0.works(for: app) }.map { $0.obj })
            guard now != tappedProcs else { return }
            rebuildPending = true
            ctl.asyncAfter(deadline: .now() + .milliseconds(300)) { [self] in
                rebuildPending = false
                Log.shared.event("device_change", ["why": "process_set"])
                rebuild(cause: "process_set")
            }
        }
    }
    func listenDevices(_ ds: [AudioObjectID]) {
        openedRates = [:]
        for d in ds {
            openedRates[d] = HAL.nominalRate(d)
            deviceListeners.append(HAL.listen(d, kAudioDevicePropertyNominalSampleRate, listenQ) { [weak self] in self?.deviceChanged("rate", device: d) })
            deviceListeners.append(HAL.listen(d, kAudioDevicePropertyDeviceIsAlive, listenQ) { [weak self] in self?.deviceChanged("alive") })
        }
    }
    func deviceChanged(_ why: String, device: AudioObjectID? = nil) {
        ctl.async { [self] in
            // opening a headset's microphone changes its rate; the notice of it can arrive after the sources run at the new one
            if why == "rate", let device, openedRates[device] == HAL.nominalRate(device) { return }
            // Creating or destroying our own private aggregate fires the device-list listener in this process
            // only a change in the other devices is a rebuild trigger.
            if why == "devices" {
                let now = HAL.externalDeviceUIDs()
                if now == externalDevices { return }
                externalDevices = now
            }
            appDevicesChanged(why, after: 1.5)
            guard session?.source == .real else { return }
            if deviceWait != nil { deviceWait?.changes.insert(why) } else { rebuildAtRest(why, after: devicePace.wait(now: HostClock.ns())) }
        }
    }

    // MARK: off switch
    func setEnabled(_ on: Bool, by: String, callID: String?, once: Bool = false) {
        enabled = on; enabledSetBy = by
        oneCall = on && once && !autostart
        let st: [String: Any] = ["call_id": callID ?? session?.callID ?? NSNull(), "enabled": on, "set_by": by, "t": HostClock.ns(), "one_call": oneCall]
        try? Paths.atomicWrite(Data(JSONLine.encode(st).utf8), to: Paths.mc + "/capture-state.json")
        if !["default", "state_file"].contains(by) { manualOn = on }
        if session != nil {
            if on {
                startVoiceSession(); startSources(continuing: false)
            } else {
                // Source forwarding and translation output stop natively; the worker keeps its link only to acknowledge receipts.
                stopSources(tail: .cancel, fence: .privacyStop); setRings(.off); zeroRingsNow()   // readers see off before any zeroed body
                endVoiceSession(privacy: true)
            }
        } else if on, let c = call.current {
            // Turned on during a detected call: record it now
            pendingOffForNextCall = false
            openSession(.init(kind: .call, source: call.isStandIn(c.app) ? .synthetic : .real, app: c.app, callID: c.callID))
        } else {
            pendingOffForNextCall = !on
            setRings(on ? .idle : .off)
            if !on { zeroRingsNow() }
        }
        events.emit("capture_state", ["enabled": on, "set_by": by, "state": stateName])
    }
    func readCaptureState() {
        guard let d = try? Data(contentsOf: URL(fileURLWithPath: Paths.mc + "/capture-state.json")),
              let o = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any], let e = o["enabled"] as? Bool else { return }
        enabled = e; enabledSetBy = (o["set_by"] as? String) ?? "state_file"; oneCall = e && (o["one_call"] as? Bool ?? false)
        if !e { pendingOffForNextCall = true; setRings(.off) }
    }
    func clearCaptureState() {
        unlink(Paths.mc + "/capture-state.json")
        if pendingOffForNextCall || !enabled { enabled = true; pendingOffForNextCall = false; enabledSetBy = "call_ended" }
    }

    // MARK: wake assertion
    func holdWake(_ on: Bool) {
        if on, wakeAssertion == 0 {
            IOPMAssertionCreateWithName(kIOPMAssertionTypePreventUserIdleSystemSleep as CFString, IOPMAssertionLevel(kIOPMAssertionLevelOn),
                                        "Mimeet is recording a call" as CFString, &wakeAssertion)
        } else if !on, wakeAssertion != 0 { IOPMAssertionRelease(wakeAssertion); wakeAssertion = 0 }
    }

    func counters() -> [String: Any] {
        let rp = pipes[.remote]!, mp = pipes[.mic]!
        return ["tap_rebuilds": rebuilds, "liveness_alarms": livenessAlarms, "zero_run_ms_remote": rp.zeroRunMs, "zero_run_ms_mic": mp.zeroRunMs,
                "permission_probe_failures": probeFailures, "gaps": rp.gaps + mp.gaps, "gap_samples": rp.gapSamples + mp.gapSamples,
                "io_cycles_remote": rp.ioCycles, "io_cycles_mic": mp.ioCycles, "io_stalls": ioStalls,
                "spsc_overruns_remote": rp.ring.overrunsCount, "spsc_overruns_mic": mp.ring.overrunsCount,
                "global_fallback": tapMode == "global" ? 1 : 0, "reference_restarts": referenceRestarts]
    }

    func status() -> [String: Any] {
        var callObj: Any = NSNull()
        if let s = session, s.kind == .call, let c = call.current {
            callObj = ["call_id": s.callID ?? "", "app_bundle_id": s.app ?? c.app, "pids": c.pids, "start_sample": c.startSample]
        }
        // a call that goes on with recording off and nothing recorded of it: a window that starts now can still ask about it
        var unrecorded: Any = NSNull()
        if !enabled, session == nil, let c = call.current { unrecorded = ["call_id": c.callID, "app_bundle_id": c.app] }
        return ["state": stateName, "enabled": enabled, "epoch": epoch, "call": callObj, "unrecorded_call": unrecorded, "call_detected": call.current != nil, "resumable_call": call.resumableCallID ?? NSNull(), "devices": devices, "tap_mode": tapMode,
                "engine_speech_age_ms": engineSpeechAt == 0 ? -1 : Int((HostClock.ns() &- engineSpeechAt) / 1_000_000),   // how fresh the engine's speech activity is
                "sources_running": ["remote": remote != nil, "mic": mic != nil],   // Off lets go of the audio sources, not only the ring
                "engine_speech_ms_ago": [Channel.remote, .mic].reduce(into: [String: Int]()) { d, ch in let t = engineSpeech[ch] ?? 0; d[ch == .remote ? "remote" : "mic"] = t == 0 ? -1 : Int((HostClock.ns() &- t) / 1_000_000) },
                "liveness": ["probe": lastProbe.0, "osstatus": Int(lastProbe.1), "sck_energy_db": referenceDb().map { $0 as Any } ?? NSNull()], "our_aggregates": HAL.ourAggregates(),
                "voice": voice?.diagnostics() ?? NSNull(),
                "headset": HAL.headsetPresent(), "aec": aec.map { $0.metrics().merging(["listen": aecListen?.metrics() ?? [:]]) { a, _ in a } as Any } ?? "none", "listen_replay": flags.replaying, "duck_active": flags.duckActive, "session": session.map { ["kind": $0.kind.rawValue, "source": $0.source.rawValue] } ?? NSNull(),
                "write_index": ["remote": rings[.remote]!.writeIndex, "mic": rings[.mic]!.writeIndex, "mic_raw": rings[.micRaw]!.writeIndex],
                "counters": counters(), "last_eseq": events.last, "test_mode": isTestMode]
    }
}
