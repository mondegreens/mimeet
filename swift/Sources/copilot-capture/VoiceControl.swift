// One authorized call's voice state, owned by capture: the processed sources, the audio graph and its bridges, playback, the worker
// link, both lanes (Speak: microphone → BlackHole; Listen: call tap → headphones), the command interval, the persisted voice state
// and the snapshot the window shows. Control-queue methods run on `capture.ctl`; methods named for the worker thread run there under
// the capture worker lock. Own, Off, command release and Recording Off act natively, with or without the worker or the engine.
import AudioToolbox
import CAtomics
import CopilotKit
import Foundation

final class VoiceSession {
    /// A control waiting for its acknowledgement.
    private struct Waiter { let connection: Connection; let controlId: String }
    private enum SwitchStage { case preparing, ready, committing }
    private struct LaneSwitch {
        let controlId: String
        let target: String
        let generation: Int64
        var stage: SwitchStage
        var plan: VoicePlan?
        var cut: SourceCut?
        var waiters: [Waiter]
        let expiresNs: UInt64
    }
    private struct LaneControl {
        var desired: LaneDesired
        var plan: VoicePlan?
        var audibleTarget: String?
        var targets: [Int64: String] = [:]
        var allowed: Set<Int64> = []
        var change: LaneSwitch?
        var next: (target: String, waiter: Waiter)?
        var backlog = LaneBacklog()
        var health: SourceHealth = .ok
        var counts = LaneCounts()
        var timing = LaneTiming()
        var faults = LaneFaults()
        init(desired: LaneDesired) { self.desired = desired }
    }
    /// Faults of an audio graph: a graph built again has them no longer, or reports them again.
    private static let graphFaults: Set<String> = [VoiceReason.vpioFailed.rawValue, VoiceReason.uplinkUnavailable.rawValue, VoiceReason.deviceLost.rawValue,
                                                   VoiceReason.routeChanged.rawValue]

    unowned let capture: Capture
    let callId: String
    let captureInstance: String
    let tunables: CaptureVoiceTunables
    /// Whether the others hear the person's own voice under Speak as: the setting, until the person turns it the other way in the call.
    private var ownVolume: Double, originalVolume: Double
    private let mc = Paths.mc
    private let statePath: String
    private(set) var playback: VoicePlayback?
    private var link: VoiceWorkerLink?
    /// The worker is gone and nothing of this session writes to the call's folder.
    var isFinished: Bool { link == nil }
    private var outbox: VoiceReceiptOutbox
    private var lanes: PerLaneBox
    private var listenSelector = ListenSelectorMachine()
    private var arbiter = SpeakArbiter()
    private var sourceGenerations: PerLaneSource
    private var outputEpochs: PerLane<Int64>
    private var voicePlans: [VoicePlan] = []
    private var commandIntervals: [CommandInterval] = []
    private var commandGeneration: Int64 = 0
    private var talkKey = TalkKeyHold()
    private static let reprepareDelaysMs = [500, 1000, 2000]
    private var stateRevision: Int64 = 0
    private var lastControlSeq: Int64 = 0
    private var replies: [Int32: [(id: String, fields: [String: Any])]] = [:]
    private var waiting: [String: [Waiter]] = [:]
    private var workerPhase: VoiceWorkerLink.Phase = .absent
    private var workerInstance: String?
    private var workerReason: String?
    private var targets: [TargetOption] = []
    private(set) var recording: RecordingState = .on
    private(set) var privacyStopped = false
    private(set) var callEnded = false
    private var conferenceInputSilent = false
    private var lastBroadcastNs: UInt64 = 0
    private var broadcastScheduled = false
    private var routeTimer: DispatchSourceTimer?
    private var viewsRevision: Int64 = 0
    private var heartbeatLock = NSLock()
    private var heartbeat: Heartbeat

    // Audio side: touched on the worker thread under the worker lock, and on the control queue with it held.
    private var hub: VoiceAudioHub?
    private var originalBridge: ClockBridge?
    private var ownBridge: ClockBridge?
    let micSource: ProcessedSource
    let remoteSource: ProcessedSource
    /// The output in use; kept when every output is gone, so the route reads as lost until one returns.
    private var outputUID: String?
    private(set) var route: VoiceRoute?
    private var uplinkObservation: UplinkObservation = .unknown
    private var uplinkStatus = Uplink(status: .unavailable, reason: VoiceReason.uplinkUnavailable.rawValue)
    private var headphonesState: HeadphonesState = .unknown
    private var tapOwnsOriginal = false
    private var originalReturning = false
    private var tapPerApp = false
    private weak var tap: TapSource?
    private var originalSPSC: OpaquePointer?
    private var routeGeneration: Int64 = 0
    private var graphRetry = GraphRetry()
    private var headphonePace = HeadphonePace()
    private var routePace = RebuildPace()
    private var silentMicrophone = SilentMicrophone()
    /// Set while the sources open again because of a silent microphone: the graph on the same devices is not kept then.
    private var opensGraphAgain = false
    private var routeChangeDueNs: UInt64?
    private var echoSinceNs: UInt64?
    /// Listen waits this long for an output that does not echo before it is switched off and says why.
    private static let echoWaitNs: UInt64 = 10_000_000_000
    private var micScratch = [Float](repeating: 0, count: 96_000)
    private var ownScratch = [Float](repeating: 0, count: 96_000)
    private var originalScratch = [Float](repeating: 0, count: 96_000)
    private var referenceScratch = [Float](repeating: 0, count: 96_000)
    private var ownHeld = false, originalHeld = false
    private var liveCatchUp = LiveCatchUp(), leftOutToldMs = 0.0
    /// The microphone's source is fed by capture's own mic pipe while the voice graph's processed input does not feed it.
    private var micFromPipe = false
    private var micPipeStarting = false
    private var micPipeScratch = [Float](repeating: 0, count: 16_000)
    /// The talk key's mask for the mic pipe's samples, set and cleared with the voice graph's: a command is never recognized as speech
    /// on either path.
    private let pipeGate: OpaquePointer
    private var pipeMaskApplied: UInt64 = 0
    private var lastOverflows: (UInt64, UInt64) = (0, 0)
    private var pins: SourcePinTable
    private var configFaultSent = false

    private struct PerLaneBox {
        var speak: LaneControl
        var listen: LaneControl
        subscript(lane: VoiceLane) -> LaneControl {
            get { lane == .speak ? speak : listen }
            set { if lane == .speak { speak = newValue } else { listen = newValue } }
        }
    }

    init(capture: Capture, callId: String, localViews: PerSourcePipes) throws {
        self.capture = capture; self.callId = callId; captureInstance = capture.captureInstance
        let config = (try? JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: Paths.mc + "/config.json")))) as? [String: Any] ?? [:]
        tunables = CaptureVoiceTunables(config: config)
        ownVolume = tunables.ownVolume; originalVolume = tunables.originalVolume
        guard let gate = mc_voice_gate_create() else { throw VoiceWireError(VoiceReason.captureUnavailable.rawValue, "command gate") }
        pipeGate = gate
        statePath = VoicePaths.voiceState(Paths.mc, callId)
        micSource = ProcessedSource(kind: .mic, localView: localViews.mic, tunables: tunables)
        remoteSource = ProcessedSource(kind: .remote, localView: localViews.remote, tunables: tunables)
        outbox = VoiceReceiptOutbox(path: VoicePaths.receipts(Paths.mc, callId), callId: callId, captureInstance: capture.captureInstance,
                                    capacity: tunables.receiptsMax)
        pins = SourcePinTable(limit: tunables.pinsMax)
        playback = try VoicePlayback(callId: callId, captureInstance: captureInstance, mc: Paths.mc, tunables: tunables)
        let own = LaneDesired(mode: .own, target: nil, targetGeneration: 0, cut: nil, voicePlanId: nil)
        let off = LaneDesired(mode: .off, target: nil, targetGeneration: 0, cut: nil, voicePlanId: nil)
        lanes = PerLaneBox(speak: LaneControl(desired: own), listen: LaneControl(desired: off))
        sourceGenerations = PerLaneSource(mic: 1, remote: 1)
        outputEpochs = PerLane(speak: 0, listen: 0)
        heartbeat = Heartbeat(rawMaps: PerSource(), viewsRevision: 0, hostNs: HostNs(HostClock.ns()))
        if let data = FileManager.default.contents(atPath: statePath), let saved = try? VoiceWire.decode(CaptureVoiceState.self, from: data),
           saved.callId == callId {
            lanes.speak.desired = saved.lanes.speak; lanes.listen.desired = saved.lanes.listen
            // a hold cannot outlive this process: an interval the old capture left open has no end and nothing would ever close it,
            // so it is dropped (its generation still counts, below) and a late release gets the lateRelease answer
            voicePlans = saved.voicePlans; commandIntervals = saved.commandIntervals.filter { $0.endExclusive != nil }
            if commandIntervals.count != saved.commandIntervals.count { Log.shared.event("voice_command_interval_dropped_on_restore", ["count": saved.commandIntervals.count - commandIntervals.count]) }
            sourceGenerations = PerLaneSource(mic: saved.sourceGenerations.mic + 1, remote: saved.sourceGenerations.remote + 1)
            outputEpochs = saved.outputEpochs
            commandGeneration = saved.commandIntervals.map(\.commandGeneration).max() ?? 0
            for lane in VoiceLane.allCases {
                let planId = lanes[lane].desired.voicePlanId
                lanes[lane].plan = voicePlans.first { $0.voicePlanId == planId }
            }
        }
        for source in [micSource, remoteSource] {
            let kind = source.kind
            source.beforeOverwritingPinned = { [unowned self] oldestKept in self.pinsOverwritten(kind, oldestKept: oldestKept) }
        }
        if !tunables.issues.isEmpty {
            Log.shared.event("voice_config_invalid", ["keys": tunables.issues])
            noteFault(.speak, VoiceReason.configValueInvalid.rawValue); noteFault(.listen, VoiceReason.configValueInvalid.rawValue)
        }
    }
    struct PerSourcePipes { let mic: ChannelPipe; let remote: ChannelPipe }
    deinit { mc_voice_gate_destroy(pipeGate) }

    // MARK: lifetime (control queue)

    func begin() {
        persist()
        let link = VoiceWorkerLink(callId: callId, captureInstance: captureInstance, mc: mc, tunables: tunables, deliver: capture.ctl)
        link.onMessage = { [weak self] type, object in self?.workerMessage(type, object) }
        link.onPhase = { [weak self] phase, instance, reason in self?.workerPhaseChanged(phase, instance: instance, reason: reason) }
        link.onHelloReply = { [weak self] reply in self?.helloReplied(reply) }
        link.helloBody = { [weak self] in self?.helloBody() }
        link.heartbeatBody = { [weak self] in self?.currentHeartbeat() ?? Heartbeat(rawMaps: PerSource(), viewsRevision: 0, hostNs: HostNs(HostClock.ns())) }
        self.link = link
        link.start()
        let timer = DispatchSource.makeTimerSource(queue: capture.ctl)
        let poll = Int(tunables.routePollMs)
        timer.schedule(deadline: .now() + .milliseconds(poll), repeating: .milliseconds(poll))
        timer.setEventHandler { [weak self] in self?.pollRoute(); self?.passFaults() }
        timer.resume(); routeTimer = timer
        changed()
    }

    // MARK: audio graph (control queue, worker lock held)

    /// The devices to use now, or nil while the call has never had an output.
    private func currentRoute(appMicUID: String?, appOutputUID: String?) -> VoiceRoute? {
        if let now = VoiceRouteResolver.outputUID(tunables: tunables, appOutputUID: appOutputUID) { outputUID = now }
        return outputUID.map { VoiceRouteResolver.resolve(tunables: tunables, outputUID: $0, appMicUID: appMicUID) }
    }
    /// Builds or keeps the graph for the call's devices. Called while sources start, before the tap. A route identical to the running
    /// one keeps the graph and its playback; any change fences the old output, reads back the new devices and formats, and resumes
    /// known PCM on the new route.
    func prepareAudio(appMicUID: String?, appOutputUID: String?) {
        uplinkObservation = VoiceRouteResolver.uplink(
            appMicUID: appMicUID, blackHoleUID: VoiceRouteResolver.virtualMicUID(tunables: tunables, appMicUID: appMicUID))
        guard let next = currentRoute(appMicUID: appMicUID, appOutputUID: appOutputUID) else {
            headphonesState = .unknown; noteFault(.listen, VoiceReason.deviceLost.rawValue); updateUplink(); return
        }
        if let hub, hub.running, route == next, !opensGraphAgain { updateUplink(); return }
        rebuildGraph(next)
    }
    private func rebuildGraph(_ next: VoiceRoute) {
        let old = route
        if old != next { graphRetry = GraphRetry(); headphonePace = HeadphonePace() }
        route = next
        routeGeneration += 1
        for lane in VoiceLane.allCases { lanes[lane].faults.over(Self.graphFaults) }
        let hub: VoiceAudioHub
        if let existing = self.hub { existing.stop(); hub = existing }
        else {
            guard let playback, let created = try? VoiceAudioHub(listenProgress: playback.lanes.listen.progress, speakProgress: playback.lanes.speak.progress,
                                                                 stallNs: UInt64(tunables.deviceStallMs) * 1_000_000)
            else { noteFault(.listen, VoiceReason.vpioFailed.rawValue); return }
            hub = created; self.hub = created
        }
        headphonesState = next.outputPresent ? .present : .lost
        listenSelector.suspended = !next.outputPresent
        let renderOutput = next.output ?? fallbackRenderDevice()
        var status: OSStatus = kAudioUnitErr_NoConnection
        if let mic = next.mic, let output = renderOutput { status = hub.prepareVoiceProcessing(mic: mic, output: output) }
        if status != noErr, let output = renderOutput {
            if next.mic != nil { noteFault(.speak, VoiceReason.vpioFailed.rawValue) }
            status = hub.prepareListenOnly(output: output)
        }
        guard status == noErr else {
            noteFault(.listen, VoiceReason.vpioFailed.rawValue)
            Log.shared.event("voice_graph_failed", ["osstatus": Int(status)]); updateUplink(); changed(); return
        }
        if let blackHole = next.blackHole, hub.microphoneReady {
            let bh = hub.prepareBlackHole(device: blackHole)
            if bh != noErr { noteFault(.speak, VoiceReason.uplinkUnavailable.rawValue); Log.shared.event("voice_blackhole_failed", ["osstatus": Int(bh)]) }
        } else { hub.stopBlackHole() }
        listenSelector.wouldEcho = next.outputPresent && !echoFree
        let lead = max(tunables.bridgeLeadMinMs, Double(hub.outputLatencyNs) / 1e6)
        do {
            originalBridge = try ClockBridge(name: "original", config: .init(inputRate: originalBridge?.config.inputRate ?? hub.clientRate,
                outputRate: hub.clientRate, leadMs: lead, fifoMs: tunables.bridgeFifoMs, reserveMs: tunables.bridgeReserveMs))
            ownBridge = hub.microphoneReady && hub.blackHoleRate > 0 ? try ClockBridge(name: "own", config: .init(inputRate: hub.clientRate,
                outputRate: hub.blackHoleRate, leadMs: max(tunables.bridgeLeadMinMs, Double(hub.blackHoleLatencyNs) / 1e6),
                fifoMs: tunables.bridgeFifoMs, reserveMs: tunables.bridgeReserveMs)) : nil
        } catch {
            noteFault(.listen, VoiceReason.routeChanged.rawValue); Log.shared.event("voice_bridge_failed", ["error": "\(error)"])
        }
        var events: [PlaybackEvent] = []
        if let playback {
            if old?.outputRecord != next.outputRecord || playback.lanes.listen.schedule == nil || playback.lanes.listen.outputRate != hub.clientRate {
                outputEpochs.listen += 1
                events += (try? playback.prepareOutput(lane: .listen, rate: hub.clientRate, latencyNs: hub.outputLatencyNs, epoch: outputEpochs.listen)) ?? []
            }
            if hub.blackHoleRate > 0 && (old?.blackHoleRecord != next.blackHoleRecord || playback.lanes.speak.schedule == nil) {
                outputEpochs.speak += 1
                events += (try? playback.prepareOutput(lane: .speak, rate: hub.blackHoleRate, latencyNs: hub.blackHoleLatencyNs, epoch: outputEpochs.speak)) ?? []
            }
            hub.attach(original: originalBridge?.queue, own: ownBridge?.queue, listenSchedule: playback.lanes.listen.schedule,
                       speakSchedule: playback.lanes.speak.schedule)
        }
        hub.setListenProgram(tapOwnsOriginal ? listenSelector.program : .silent)
        hub.setSpeakProgram(arbiter.program)
        hub.setLiveVolume(.speak, ownVolume); hub.setLiveVolume(.listen, originalVolume)
        if let held = talkKey.held { _ = mc_voice_gate_begin(hub.commandGate, UInt64(held.commandGeneration), held.startHostNs.value) }
        let started = hub.start()
        if started != noErr { noteFault(.listen, VoiceReason.vpioFailed.rawValue) }
        if hub.blackHoleRate > 0, hub.startBlackHole() != noErr { noteFault(.speak, VoiceReason.uplinkUnavailable.rawValue) }
        startMicSource(hub)
        capture.microphoneOpenedNs = HostClock.ns()
        updateUplink()
        persist()
        let capturedEvents = events
        capture.ctl.async { [weak self] in
            guard let self else { return }
            self.handle(capturedEvents)
            self.sendDeviceRoutes()
            self.changed()
        }
    }
    /// Whether what the output plays stays out of the microphone: headphones, or speakers whose sound the voice graph cancels.
    static func echoFree(headphones: Bool, airPlay: Bool, mode: VoiceAudioHub.Mode, microphoneReady: Bool) -> Bool {
        headphones || (!airPlay && mode == .voiceProcessing && microphoneReady)
    }
    private var echoFree: Bool {
        guard let hub, let route else { return false }
        return Self.echoFree(headphones: route.outputIsHeadphones, airPlay: route.outputIsAirPlay, mode: hub.mode, microphoneReady: hub.microphoneReady)
    }
    /// The call is on speakers that nothing cancels: the original already plays instead of the translation, which would be heard as the
    /// person's words. Devices settle within seconds after a change; past that Listen is off, with the reason.
    private func checkListenEcho(now: UInt64) {
        guard listenSelector.wouldEcho, lanes.listen.desired.mode == .translate || lanes.listen.change != nil else { echoSinceNs = nil; return }
        guard let since = echoSinceNs else { echoSinceNs = now; return }
        guard now - since >= Self.echoWaitNs else { return }
        echoSinceNs = nil
        stopLane(.listen, mode: .off, reason: VoiceReason.headphonesNeeded.rawValue)
        noteFault(.listen, VoiceReason.headphonesNeeded.rawValue)
    }
    /// With every output gone, VoiceProcessingIO still needs an output to keep the microphone processed: the built-in output,
    /// fed only silence (Listen is suspended, never moved to speakers).
    private func fallbackRenderDevice() -> AudioObjectID? {
        HAL.array(HAL.system, kAudioHardwarePropertyDevices).first {
            HAL.transport($0) == "builtin" && HAL.channelCount($0, input: false) > 0
        }
    }
    private func startMicSource(_ hub: VoiceAudioHub) {
        micFromPipe = false
        guard hub.microphoneReady else { micSource.stop(state: .off); return }
        let rate = Int64(hub.clientRate.rounded())
        if micSource.ring?.sampleRate == rate { micSource.reconfigure(inputRate: hub.clientRate, upstreamDelayNs: hub.inputDelayNs, echo: nil); return }
        do {
            let ring = try VoiceRingWriter(path: VoicePaths.master(mc, .mic), kind: .mic, sampleRate: rate, ringSeconds: tunables.ringSeconds,
                                           captureEpoch: nextCaptureEpoch(), sourceGeneration: sourceGenerations.mic, startNs: HostClock.ns(), captureRate: rate)
            micSource.begin(ring: ring, inputRate: hub.clientRate, upstreamDelayNs: hub.inputDelayNs, echo: nil)
            ringReplaced(.mic)
        } catch { noteFault(.speak, VoiceReason.captureUnavailable.rawValue); Log.shared.event("voice_ring_failed", ["kind": "mic", "error": "\(error)"]) }
    }
    /// The remote source (re)started at `rate`; called for every session type once its remote input runs (worker lock held).
    func remoteStarted(rate: Double, originalQueue: OpaquePointer?) {
        originalSPSC = originalQueue
        originalBridge?.setInputRate(rate)
        let master: Int64 = [16_000, 32_000, 48_000].contains(Int64(rate.rounded())) ? Int64(rate.rounded()) : 48_000
        let decision = ReturnEcho.eligibility(uplink: uplinkObservation, blackHoleRunning: hub?.blackHoleRunning ?? false)
        let echo = ReturnEcho(rate: Int(master), filters: tunables.aecFilters, ringSeconds: tunables.aecReferenceRingSeconds, timing: ReturnEcho.Timing(tunables),
                              eligible: decision.enabled, reason: decision.reason, routeGeneration: routeGeneration)
        if remoteSource.ring?.sampleRate == master { remoteSource.reconfigure(inputRate: rate, upstreamDelayNs: 0, echo: echo); return }
        do {
            let ring = try VoiceRingWriter(path: VoicePaths.master(mc, .remote), kind: .remote, sampleRate: master, ringSeconds: tunables.ringSeconds,
                                           captureEpoch: nextCaptureEpoch(), sourceGeneration: sourceGenerations.remote, startNs: HostClock.ns(),
                                           captureRate: Int64(rate.rounded()))
            remoteSource.begin(ring: ring, inputRate: rate, upstreamDelayNs: 0, echo: echo)
            ringReplaced(.remote)
        } catch { noteFault(.listen, VoiceReason.captureUnavailable.rawValue); Log.shared.event("voice_ring_failed", ["kind": "remote", "error": "\(error)"]) }
    }
    private var ringCreations: Int64 = 0
    /// Monotonic across capture restarts within a call: the process epoch in the high bits, the rings made by this process below.
    private func nextCaptureEpoch() -> Int64 { ringCreations += 1; return Int64(capture.epoch) << 16 | ringCreations }

    /// The tap is running with direct playback still owning the destination. Once the original bridge holds its lead, the tap mutes
    /// the app's direct playback (read back) and the selector takes over; a failed mute leaves the app playing directly.
    func tapStarted(_ tap: TapSource) {
        self.tap = tap
        tapPerApp = tap.perApp
        guard tap.perApp, hub?.running == true else {
            tapOwnsOriginal = false
            // a recording with no call app takes all of the Mac's sound by design; with one, its own sound could not be taken
            if !tap.perApp, capture.session?.app != nil { noteFault(.listen, VoiceReason.tapFailed.rawValue) }
            return
        }
        let deadline = HostClock.ns() + UInt64(tunables.originalPrimeWaitMs) * 1_000_000
        let poll = Int(tunables.originalPrimePollMs)
        func attempt() {
            capture.wlock.lock()
            let primed = originalBridge.map { bridgeBuffered() >= $0.config.leadMs } ?? false
            capture.wlock.unlock()
            if !primed && HostClock.ns() < deadline { capture.ctl.asyncAfter(deadline: .now() + .milliseconds(poll)) { attempt() }; return }
            handoff(tap)
        }
        capture.ctl.async { attempt() }
    }
    private func bridgeBuffered() -> Double {
        guard let bridge = originalBridge else { return 0 }
        var status = mc_voice_pcm_status_t()
        mc_voice_pcm_status(bridge.queue, &status)
        return Double(status.buffered_frames) / bridge.config.outputRate * 1000
    }
    private func handoff(_ tap: TapSource) {
        guard self.tap === tap, !privacyStopped, !callEnded else { return }
        let muteStart = HostClock.ns()
        let status = tap.setHubMuted(true)
        tapOwnsOriginal = status == noErr
        capture.wlock.lock()
        hub?.setListenProgram(tapOwnsOriginal ? listenSelector.program : .silent)
        capture.wlock.unlock()
        if tapOwnsOriginal {
            Log.shared.event("voice_original_handoff", ["mute_window_ns": HostClock.ns() - muteStart])
        } else {
            noteFault(.listen, VoiceReason.tapFailed.rawValue)
            Log.shared.event("voice_original_handoff_failed", ["osstatus": Int(status)])
        }
        changed()
    }
    var ownsOriginal: Bool { tapOwnsOriginal }
    /// Mimeet's own playback of the call keeps losing sound: the call app plays it again. Never while Listen is on or being switched
    /// on, because the app would then sound over the translation; Listen takes the original back when it is next switched on.
    private func returnOriginalToApp() {
        defer { originalReturning = false }
        capture.wlock.lock(); defer { capture.wlock.unlock() }
        guard let tap, tapOwnsOriginal, listenSelector.state == .original, lanes.listen.change == nil, lanes.listen.desired.mode != .translate else { return }
        guard tap.setHubMuted(false) == noErr else { noteFault(.listen, VoiceReason.unmuteFailed.rawValue); return }
        tapOwnsOriginal = false
        hub?.setListenProgram(.silent)
        Log.shared.event("voice_original_returned", ["reason": VoiceReason.bridgeUnderflow.rawValue])
    }
    /// The tap is about to be destroyed (a rebuild): the app's direct playback returns, so the hub plays nothing until the next tap
    /// is muted again. Worker lock held.
    func tapStopping() {
        tap = nil; tapOwnsOriginal = false
        hub?.setListenProgram(.silent)
    }

    /// Teardown order: translation output stops and every parent is fenced; the tap unmutes (direct playback returns) before the
    /// bridge retires; a failed unmute keeps the graph at full original gain until the tap itself is destroyed. Returns whether
    /// the unmute succeeded. Worker lock held.
    func beginTeardown(fence: FenceKind) -> Bool {
        lanes.speak.change = nil; lanes.listen.change = nil
        listenSelector.off()
        if fence == .privacyStop || fence == .captureExit { arbiter.stopped() } else { arbiter.own() }
        hub?.setSpeakProgram(arbiter.program)
        hub?.setListenProgram(.original)
        var unmuted = true
        if let tap, tapOwnsOriginal {
            unmuted = tap.setHubMuted(false) == noErr
            if !unmuted { noteFault(.listen, VoiceReason.unmuteFailed.rawValue) }
        }
        tapOwnsOriginal = false
        if unmuted { finishTeardown(fence: fence) }
        return unmuted
    }
    /// Stops the units, then fences what they held (frames a stopped device accepted are uncertain, never played). Worker lock held.
    func finishTeardown(fence: FenceKind) {
        let stopped = hub?.stop() ?? true
        let receipts = playback?.fenceAll(fence, complete: stopped) ?? []
        capture.ctl.async { [weak self] in for receipt in receipts { self?.sendTerminal(receipt) } }
        originalBridge = nil; ownBridge = nil
        hub?.attach(original: nil, own: nil, listenSchedule: nil, speakSchedule: nil)
        route = nil
    }
    /// Ends the processed sources: drain publishes their real tails; cancel drops and counts them. Worker lock held.
    func endSources(drain: Bool) {
        micSource.endStream(drain: drain); remoteSource.endStream(drain: drain)
        micSource.stop(state: drain ? .idle : .off); remoteSource.stop(state: drain ? .idle : .off)
    }

    // MARK: worker thread (worker lock held)

    /// One block of the call's own sound for the headphones, `waitedMs` after it was heard; false when the bridge is full.
    static func feed(_ bridge: ClockBridge, _ pcm: UnsafePointer<Float>, count: Int, waitedMs: Double, catchUp: inout LiveCatchUp) -> Bool {
        if catchUp.leavesOut(pcm, count: count, rate: bridge.config.inputRate, behindMs: waitedMs + bridge.aheadMs) { bridge.leftOut(count); return true }
        return bridge.write(pcm, count: count)
    }
    /// Moves audio between the callbacks' queues, the sources, the bridges and the return-echo reference, and pumps playback.
    func pumpWorker() {
        let now = HostClock.ns()
        var chunk = mc_chunk_t()
        if let hub {
            while micScratch.withUnsafeMutableBufferPointer({ mc_spsc_pop(hub.processedMic, $0.baseAddress, $0.count, &chunk) }) == 1 {
                let frames = Int(chunk.frames), origin = chunk.host_time, mask = hub.appliedMaskGeneration
                micScratch.withUnsafeBufferPointer { micSource.accept($0.baseAddress!, count: frames, originNs: origin, maskGeneration: mask) }
            }
            if let own = ownBridge {
                ownHeld = own.holdsRemainder
                while !ownHeld, ownScratch.withUnsafeMutableBufferPointer({ mc_spsc_pop(hub.ownInput, $0.baseAddress, $0.count, &chunk) }) == 1 {
                    let frames = Int(chunk.frames)
                    ownHeld = !ownScratch.withUnsafeBufferPointer { own.write($0.baseAddress!, count: frames) }
                }
                own.coverPull(hub.speakPullFrames)
                own.pump(now: now)
            } else {
                while ownScratch.withUnsafeMutableBufferPointer({ mc_spsc_pop(hub.ownInput, $0.baseAddress, $0.count, &chunk) }) == 1 {}
            }
            let latency = hub.blackHoleLatencyNs
            while referenceScratch.withUnsafeMutableBufferPointer({ mc_spsc_pop(hub.returnReference, $0.baseAddress, $0.count, &chunk) }) == 1 {
                let frames = Int(chunk.frames), emitted = chunk.host_time + latency, rate = hub.blackHoleRate
                if let echo = remoteSource.echo {
                    referenceScratch.withUnsafeBufferPointer { echo.reference.feed($0.baseAddress!, count: frames, inputRate: rate, emissionNs: emitted) }
                }
            }
            if case .failed(let reason) = hub.health(now: now) {
                capture.ctl.async { [weak self] in self?.graphFailed(reason) }
            }
        }
        if let original = originalBridge, let queue = originalSPSC {
            originalHeld = original.holdsRemainder
            while !originalHeld, originalScratch.withUnsafeMutableBufferPointer({ mc_spsc_pop(queue, $0.baseAddress, $0.count, &chunk) }) == 1 {
                let frames = Int(chunk.frames), waitedNs = HostClock.since(HostClock.ticksToNs(chunk.host_time))
                originalHeld = !originalScratch.withUnsafeBufferPointer {
                    Self.feed(original, $0.baseAddress!, count: frames, waitedMs: Double(waitedNs) / 1e6, catchUp: &liveCatchUp)
                }
            }
            if liveCatchUp.leftOutMs > leftOutToldMs, !liveCatchUp.catching {
                let ms = Int(liveCatchUp.leftOutMs - leftOutToldMs)
                leftOutToldMs = liveCatchUp.leftOutMs
                capture.ctl.async { Log.shared.event("voice_live_caught_up", ["silence_left_out_ms": ms]) }
            }
            original.coverPull(hub?.listenPullFrames ?? 0)
            original.pump(now: now)
            if tapOwnsOriginal && !originalReturning && original.failing {
                originalReturning = true
                capture.ctl.async { [weak self] in self?.returnOriginalToApp() }
            }
        }
        let overflows = (originalBridge?.snapshot().overflowEpisodes ?? 0, ownBridge?.snapshot().overflowEpisodes ?? 0)
        if overflows.0 > lastOverflows.0 || overflows.1 > lastOverflows.1 {
            let listen = overflows.0 > lastOverflows.0, speak = overflows.1 > lastOverflows.1
            capture.ctl.async { [weak self] in
                guard let self else { return }
                if listen { self.bridgeOverflow(.listen) }
                if speak { self.bridgeOverflow(.speak) }
            }
        }
        lastOverflows = overflows
        let events = playback?.pump() ?? []
        let discontinuities = micSource.takeDiscontinuities() + remoteSource.takeDiscontinuities()
        refreshHeartbeat(now: now)
        if !events.isEmpty || !discontinuities.isEmpty {
            capture.ctl.async { [weak self] in
                guard let self else { return }
                self.handle(events)
                if !discontinuities.isEmpty { self.sendViewsChanged(discontinuities) }
            }
        }
    }
    /// A full bridge FIFO stopped admission: a route fault on the lane it feeds, kept visible.
    private func bridgeOverflow(_ lane: VoiceLane) {
        noteFault(lane, VoiceReason.bridgeOverflow.rawValue)
        link?.send("capture_fault", CaptureFault(scope: lane == .speak ? .speak : .listen, reason: VoiceReason.bridgeOverflow.rawValue))
        changed()
    }
    /// Whether a processed source feeds this local view now (worker lock held). While none feeds a view, capture's own channel pipe
    /// writes it, so the transcript never waits for the voice graph.
    func feedsLocalView(_ kind: SourceKind) -> Bool {
        switch kind {
        case .mic: return micSource.ring != nil && (hubFeedsMic || micFromPipe)
        case .remote: return remoteSource.ring != nil
        }
    }
    private var hubFeedsMic: Bool { hub?.running == true && hub?.microphoneReady == true }
    static let micPipeRate: Int64 = 16_000
    /// Capture's own echo-cancelled 16 kHz mic samples, with the host time of the first (worker thread, worker lock held). While the
    /// voice graph's processed input does not feed the microphone's source (no graph, a failed graph, test sources), these feed it,
    /// so the person's words reach the worker; the voice graph takes the source back as soon as its microphone runs.
    func acceptMicPipe(_ pcm: UnsafePointer<Int16>, count: Int, hostNs: UInt64) {
        guard !hubFeedsMic, !callEnded, !privacyStopped else { return }
        guard micFromPipe, micSource.ring != nil else {
            if !micPipeStarting { micPipeStarting = true; capture.ctl.async { [weak self] in self?.startMicFromPipe() } }
            return
        }
        var offset = 0
        while offset < count {
            let n = min(count - offset, micPipeScratch.count)
            let originNs = hostNs + UInt64(Double(offset) * 1e9 / Double(Self.micPipeRate))
            let mask = micPipeScratch.withUnsafeMutableBufferPointer { out -> UInt64 in
                var i = 0
                while i < n { out[i] = Float(pcm[offset + i]) / 32_768; i += 1 }
                return mc_voice_gate_apply(pipeGate, out.baseAddress, UInt32(n), UInt32(Self.micPipeRate), originNs)
            }
            pipeMaskApplied = max(pipeMaskApplied, mask)
            micPipeScratch.withUnsafeBufferPointer { micSource.accept($0.baseAddress!, count: n, originNs: originNs, maskGeneration: pipeMaskApplied) }
            offset += n
        }
    }
    /// A 16 kHz master for the microphone fed by capture's mic pipe (control queue).
    private func startMicFromPipe() {
        capture.wlock.lock(); defer { capture.wlock.unlock() }
        micPipeStarting = false
        guard !hubFeedsMic, !callEnded, !privacyStopped, !micFromPipe else { return }
        do {
            let ring = try VoiceRingWriter(path: VoicePaths.master(mc, .mic), kind: .mic, sampleRate: Self.micPipeRate, ringSeconds: tunables.ringSeconds,
                                           captureEpoch: nextCaptureEpoch(), sourceGeneration: sourceGenerations.mic, startNs: HostClock.ns(),
                                           captureRate: Self.micPipeRate)
            micSource.begin(ring: ring, inputRate: Double(Self.micPipeRate), upstreamDelayNs: 0, echo: nil)
            micFromPipe = true
            ringReplaced(.mic)
            Log.shared.event("voice_mic_from_capture_pipe", ["call_id": callId])
        } catch { Log.shared.event("voice_ring_failed", ["kind": "mic", "error": "\(error)"]) }
    }
    /// Remote input from the call tap's pipe, at the tap rate, with the host time of its first sample.
    func acceptRemote(_ pcm: UnsafePointer<Float>, count: Int, hostNs: UInt64) {
        remoteSource.accept(pcm, count: count, originNs: hostNs)
    }
    private func refreshHeartbeat(now: UInt64) {
        let raw = PerSource(mic: capture.rawMap(.mic), remote: capture.rawMap(.remote))
        heartbeatLock.lock(); heartbeat = Heartbeat(rawMaps: raw, viewsRevision: viewsRevision, hostNs: HostNs(now)); heartbeatLock.unlock()
    }
    private func currentHeartbeat() -> Heartbeat {
        heartbeatLock.lock(); defer { heartbeatLock.unlock() }
        var beat = heartbeat
        beat.hostNs = HostNs(HostClock.ns())
        return beat
    }

    // MARK: worker messages (control queue)

    private func helloBody() -> CaptureHello? {
        capture.wlock.lock()
        let views = currentViews()
        var sources = PerSource<SourceStart>()
        for (kind, source) in [(SourceKind.mic, micSource), (.remote, remoteSource)] {
            guard let view = views.first(where: { $0.sourceKind == kind && $0.parentViewId == nil }) else { continue }
            let start = Int64(source.ring?.writeIndex ?? 0)
            let startNs = UInt64(max(0, Double(view.anchor.hostNs.value) + Double(start - view.anchor.sample) * 1e9 / Double(view.sampleRate)))
            sources[kind] = SourceStart(sourceGeneration: sourceGenerations[kind], captureEpoch: view.captureEpoch,
                                        processingGeneration: view.processingGeneration, view: view, startSample: start, startHostNs: HostNs(startNs))
        }
        let inventory = Inventory(parents: playback?.inventory() ?? [])
        capture.wlock.unlock()
        return CaptureHello(requestId: UUID().uuidString.lowercased(), sources: sources, views: views,
                            lanes: PerLane(speak: lanes.speak.desired, listen: lanes.listen.desired), inventory: inventory,
                            receipts: outbox.pending, commandIntervals: commandIntervals, privacyStopped: privacyStopped, callEnded: callEnded)
    }
    /// Caller holds the worker lock.
    private func currentViews() -> [SourceRef] {
        var views: [SourceRef] = []
        for (kind, source) in [(SourceKind.mic, micSource), (.remote, remoteSource)] {
            if let master = source.masterRef(callId: callId, captureInstance: captureInstance, sourceGeneration: sourceGenerations[kind],
                                             rawMap: capture.rawMap(kind)) { views.append(master) }
            if let local = source.localRef(callId: callId, captureInstance: captureInstance, sourceGeneration: sourceGenerations[kind]) { views.append(local) }
        }
        return views
    }
    private func helloReplied(_ reply: CaptureHelloReply) {
        targets = reply.targets
        workerInstance = reply.workerInstance
        for receipt in outbox.pending { link?.send("receipt", ReceiptMessage(requestId: UUID().uuidString.lowercased(), receipt: receipt)) }
        for lane in VoiceLane.allCases where lanes[lane].desired.mode == .translate && lanes[lane].change == nil {
            reprepare(lane)
        }
        if let held = talkKey.held { sendCommandInterval(held) }
        if !tunables.issues.isEmpty && !configFaultSent {
            configFaultSent = true
            link?.send("capture_fault", CaptureFault(scope: .capture, reason: VoiceReason.configValueInvalid.rawValue))
        }
        sendDeviceRoutes()
        changed()
    }
    private func workerPhaseChanged(_ phase: VoiceWorkerLink.Phase, instance: String?, reason: String?) {
        workerPhase = phase; workerReason = reason
        if let instance { workerInstance = instance }
        if phase == .restarting || phase == .stopped {
            let lost = reason ?? VoiceReason.workerLost.rawValue
            capture.wlock.lock()
            playback?.endOpenParents(.listen, reason: lost)
            listenSelector.failed(queued: playback?.lanes.listen.hasParents ?? false)
            hub?.setListenProgram(tapOwnsOriginal ? listenSelector.program : .silent)
            capture.wlock.unlock()
            for lane in VoiceLane.allCases { failSwitch(lane, reason: lost) }
            // no worker will come back in this call: the other side hears the person's own voice, not silence
            if phase == .stopped, !callEnded, !privacyStopped {
                for lane in VoiceLane.allCases where lanes[lane].desired.mode == .translate { stopLane(lane, mode: lane == .speak ? .own : .off, reason: lost) }
            }
            releasePins()
            // what the lost worker had not made yet is told anew by the next one, or never comes
            for lane in VoiceLane.allCases { lanes[lane].faults.workerReports([]); lanes[lane].backlog = LaneBacklog() }
            if let reason { noteFault(.listen, reason); noteFault(.speak, reason) }
        }
        if phase == .stopped && (callEnded || privacyStopped) { finished() }
        changed()
    }
    private func workerMessage(_ type: String, _ object: [String: Any]) {
        do {
            switch type {
            case "pcm_block":
                let message = try VoiceWire.decode(PCMBlockMessage.self, fromObject: object)
                pcmBlock(message.block, speed: message.speed)
            case "parent_end":
                let end = try VoiceWire.decode(ParentEnd.self, fromObject: object)
                capture.wlock.lock(); playback?.parentEnd(end); capture.wlock.unlock()
            case "cancel_status":
                let request = try VoiceWire.decode(CancelStatus.self, fromObject: object)
                capture.wlock.lock(); let result = playback?.cancelStatus(request.parentKey); capture.wlock.unlock()
                if let result { link?.send("cancel_status_reply", CancelStatusReply(requestId: request.requestId, parentKey: request.parentKey, result: result)) }
            case "cancel_lane": cancelLane(try VoiceWire.decode(CancelLane.self, fromObject: object))
            case "hold_voice":
                let hold = try VoiceWire.decode(HoldVoice.self, fromObject: object)
                hub?.givesWay(hold.lane).hold(forMs: hold.holdMs)
            case "lower_voice":
                let low = try VoiceWire.decode(LowerVoice.self, fromObject: object)
                hub?.givesWay(low.lane).lower(forMs: low.lowerMs)
            case "lane_status":
                let status = try VoiceWire.decode(LaneStatus.self, fromObject: object)
                lanes[status.lane].backlog = status.backlog; lanes[status.lane].health = status.sourceHealth
                lanes[status.lane].counts = status.counts; lanes[status.lane].timing = status.timing
                lanes[status.lane].faults.workerReports(status.faults)
                changed()
            case "lane_fault":
                let fault = try VoiceWire.decode(LaneFaultMessage.self, fromObject: object)
                lanes[fault.lane].faults.noteWorker(fault.reason, sinceNs: HostClock.ns()); changed()
            case "pcm_checkpoint_ack":
                let ack = try VoiceWire.decode(PCMCheckpointAck.self, fromObject: object)
                capture.wlock.lock(); playback?.checkpointAck(ack); capture.wlock.unlock()
            case "receipt_ack":
                let ack = try VoiceWire.decode(ReceiptAck.self, fromObject: object)
                do { try outbox.acknowledge(ack.receiptId) }
                catch { Log.shared.event("voice_receipt_ack_write_failed", ["error": "\(error)"]) }
                if privacyStopped && outbox.isEmpty { link?.shutdown(reason: "privacy_stop") }
            case "lane_ready": laneReady(try VoiceWire.decode(LaneReady.self, fromObject: object))
            case "lane_prepare_failed":
                let failed = try VoiceWire.decode(LanePrepareFailed.self, fromObject: object)
                guard lanes[failed.lane].change?.controlId == failed.controlId else { return }
                failSwitch(failed.lane, reason: failed.reason)
            case "source_pin": pinSource(try VoiceWire.decode(SourcePin.self, fromObject: object))
            case "source_unpin":
                let unpin = try VoiceWire.decode(SourceUnpin.self, fromObject: object)
                capture.wlock.lock(); pins.unpin(unpin.pinId); refreshPinFloors(); capture.wlock.unlock()
            case "call_end_complete":
                let complete = try VoiceWire.decode(CallEndComplete.self, fromObject: object)
                Log.shared.event("voice_call_end_complete", ["sources": complete.sources.map { "\($0.sourceKind.rawValue):\($0.drained.rawValue)" }])
            default:
                Log.shared.event("voice_worker_unknown", ["type": type])
            }
        } catch {
            Log.shared.event("voice_worker_decode_failed", ["type": type, "error": "\(error)"])
        }
    }
    private func pcmBlock(_ block: PCMBlock, speed: Double?) {
        let lane = block.lane
        guard !privacyStopped, !callEnded, lanes[lane].allowed.contains(block.targetGeneration) else {
            Log.shared.event("voice_pcm_refused", ["lane": lane.rawValue, "generation": block.targetGeneration]); return
        }
        let key = try? block.parentKey()
        var resumed = false
        capture.wlock.lock()
        let result = playback?.accept(block, speed: speed) ?? .rejected(VoiceReason.captureUnavailable.rawValue)
        let accepted = key.flatMap { playback?.acceptedFrames($0) } ?? 0
        if case .accepted = result, lane == .listen, block.firstFrame == 0, lanes[lane].desired.mode == .translate,
           listenSelector.state == .original || listenSelector.state == .recovering {
            listenSelector.resumed(); resumed = true
            hub?.setListenProgram(tapOwnsOriginal ? listenSelector.program : .silent)
        }
        capture.wlock.unlock()
        if case .rejected(let reason) = result {
            noteFault(lane, reason)
            link?.send("capture_fault", CaptureFault(scope: lane == .speak ? .speak : .listen, reason: reason, parentKey: key, acceptedFrames: accepted))
        }
        if case .rejected = result { changed() } else if resumed { changed() }
    }
    /// A recovery span the worker reads back: held against the master ring of its kind, or refused with the reason.
    private func pinSource(_ request: SourcePin) {
        capture.wlock.lock()
        let source = request.kind == .mic ? micSource : remoteSource
        let extent = source.ring.map { SourcePinTable.RingExtent(captureEpoch: $0.captureEpoch, writeIndex: Int64($0.writeIndex), capacity: Int64($0.capacity)) }
        let result = pins.pin(request, ring: extent)
        refreshPinFloors()
        capture.wlock.unlock()
        if !result.ok { Log.shared.event("voice_pin_refused", ["kind": request.kind.rawValue, "reason": result.reason ?? ""]) }
        link?.send("source_pin_result", result)
    }
    /// The write head is about to reach pinned samples: those pins are revoked, and the worker told, before the overwrite; the live
    /// source never waits. Worker thread, worker lock held.
    private func pinsOverwritten(_ kind: SourceKind, oldestKept: Int64) {
        guard let epoch = (kind == .mic ? micSource : remoteSource).ring?.captureEpoch else { return }
        let revoked = pins.revokeOverwritten(kind: kind, captureEpoch: epoch, oldestKept: oldestKept), generation = pins.generation
        refreshPinFloors()
        capture.ctl.async { [weak self] in self?.sendRevocations(revoked, kind: kind, generation: generation) }
    }
    /// A source's ring was recreated (new epoch): pins of the old ring are no longer held. Worker lock held.
    private func ringReplaced(_ kind: SourceKind) {
        guard let epoch = (kind == .mic ? micSource : remoteSource).ring?.captureEpoch else { return }
        let revoked = pins.revokeEpoch(kind: kind, keeping: epoch), generation = pins.generation
        refreshPinFloors()
        capture.ctl.async { [weak self] in self?.sendRevocations(revoked, kind: kind, generation: generation) }
    }
    /// Worker lock held.
    private func refreshPinFloors() {
        for source in [micSource, remoteSource] {
            source.pinFloor = source.ring.flatMap { pins.floor(kind: source.kind, captureEpoch: $0.captureEpoch) }
        }
    }
    /// Tells the worker that held the pins; revocations from a table generation that ended with an earlier worker are dropped, so a
    /// restarted worker never hears of ids it did not pin.
    private func sendRevocations(_ revoked: [SourcePinTable.Revocation], kind: SourceKind, generation: Int64) {
        capture.wlock.lock(); let current = pins.generation; capture.wlock.unlock()
        guard !revoked.isEmpty, generation == current else { return }
        for revocation in revoked {
            link?.send("source_pin_result", SourcePinResult(pinId: revocation.pinId, ok: false, reason: revocation.reason))
        }
        Log.shared.event("voice_pins_revoked", ["kind": kind.rawValue, "count": revoked.count, "reason": revoked[0].reason])
        noteFault(kind.lane, revoked[0].reason)
        changed()
    }
    /// Pins belong to the worker that took them; they end with it and at teardown.
    private func releasePins() {
        capture.wlock.lock(); pins.releaseAll(); refreshPinFloors(); capture.wlock.unlock()
    }

    /// The worker ends output of a lane. A Listen failure cancels nothing: what is queued finishes, then the original plays until the
    /// next translated phrase arrives. The same when the other side speaks the person's own language, which is no failure.
    private func cancelLane(_ message: CancelLane) {
        guard message.targetGeneration >= lanes[message.lane].desired.targetGeneration else { return }
        let failure = message.reason != "cancelled_by_person" && message.reason != VoiceReason.prepareSuperseded.rawValue
        capture.wlock.lock()
        if message.lane == .listen && failure {
            listenSelector.failed(queued: playback?.lanes.listen.hasParents ?? false)
            hub?.setListenProgram(tapOwnsOriginal ? listenSelector.program : .silent)
        } else {
            _ = playback?.cancelLane(message.lane, only: message.cancelledParents.isEmpty ? nil : Set(message.cancelledParents))
        }
        capture.wlock.unlock()
        if failure && message.reason != VoiceReason.alreadyInTarget.rawValue { noteFault(message.lane, message.reason) }
        changed()
    }
    private func handle(_ events: [PlaybackEvent]) {
        for event in events {
            switch event {
            case .progress(let receipt):
                link?.send("progress", ProgressMessage(receipt: receipt), droppable: true)
            case .terminal(let receipt):
                sendTerminal(receipt)
            case .firstAudio(let lane, let generation):
                lanes[lane].audibleTarget = lanes[lane].targets[generation] ?? lanes[lane].audibleTarget
                if lane == .listen {
                    capture.wlock.lock(); listenSelector.firstBlockRendered()
                    hub?.setListenProgram(tapOwnsOriginal ? listenSelector.program : .silent); capture.wlock.unlock()
                }
                changed()
            case .drained(let lane):
                if lane == .listen && listenSelector.state == .recovering {
                    capture.wlock.lock(); listenSelector.drained()
                    hub?.setListenProgram(tapOwnsOriginal ? listenSelector.program : .silent); capture.wlock.unlock()
                    changed()
                }
            case .fault(let lane, let reason):
                noteFault(lane, reason)
                link?.send("capture_fault", CaptureFault(scope: lane == .speak ? .speak : .listen, reason: reason))
                changed()
            }
        }
    }
    /// A terminal receipt is persisted before it is sent; a full outbox fences new admission on that lane.
    private func sendTerminal(_ receipt: PlaybackReceipt) {
        do {
            let stored = try outbox.insert(receipt)
            link?.send("receipt", ReceiptMessage(requestId: UUID().uuidString.lowercased(), receipt: stored))
        } catch VoiceReceiptOutbox.Failure.full {
            capture.wlock.lock(); playback?.lanes[receipt.lane].admissionFence = VoiceReason.receiptOutboxFull.rawValue; capture.wlock.unlock()
            noteFault(receipt.lane, VoiceReason.receiptOutboxFull.rawValue); changed()
        } catch {
            Log.shared.event("voice_receipt_write_failed", ["error": "\(error)"])
            noteFault(receipt.lane, VoiceReason.receiptOutboxFull.rawValue); changed()
        }
    }
    private func sendViewsChanged(_ discontinuities: [Discontinuity]) {
        viewsRevision += 1
        capture.wlock.lock(); let views = currentViews(); capture.wlock.unlock()
        link?.send("views_changed", ViewsChanged(requestId: UUID().uuidString.lowercased(), views: views, discontinuity: discontinuities)) { _ in }
    }
    private func sendDeviceRoutes() {
        guard let hub, let route else { return }
        let listenState: DeviceRouteState = route.outputPresent ? .ready : .lost
        let listenFormat = PCMFormat(sampleRate: Int64(hub.clientRate.rounded()), channels: 1, encoding: .f32le)
        link?.send("device_route", DeviceRoute(requestId: UUID().uuidString.lowercased(), lane: .listen, outputEpoch: outputEpochs.listen,
            state: listenState, uid: route.outputUID, format: listenFormat,
            latencyFrames: Int64(Double(hub.outputLatencyNs) * hub.clientRate / 1e9))) { _ in }
        let speakState: DeviceRouteState = hub.blackHoleRunning ? .ready : .lost
        let speakFormat = PCMFormat(sampleRate: Int64(max(1, hub.blackHoleRate).rounded()), channels: 1, encoding: .f32le)
        link?.send("device_route", DeviceRoute(requestId: UUID().uuidString.lowercased(), lane: .speak, outputEpoch: outputEpochs.speak,
            state: speakState, uid: route.blackHoleUID, format: speakFormat,
            latencyFrames: Int64(Double(hub.blackHoleLatencyNs) * hub.blackHoleRate / 1e9))) { _ in }
    }

    // MARK: lane switches (control queue)

    /// Prepare → cut → commit. The target becomes audible only after the worker acknowledged the cut; a failure before the cut leaves
    /// the lane as it was (original or Own stays audible).
    private func requestTarget(_ lane: VoiceLane, target: String, waiter: Waiter) {
        if lane == .listen, !tapPerApp, capture.session?.app == nil { _ = capture.call.adoptHeldApp() }
        if lane == .listen, !tapOwnsOriginal, tapPerApp, hub?.running == true, let tap { handoff(tap) }
        if let refusal = laneRefusal(lane) { acknowledge(waiter, ok: false, err: refusal); return }
        guard Self.isLanguageTag(target) else { acknowledge(waiter, ok: false, err: VoiceReason.targetUnsupported.rawValue); return }
        if var change = lanes[lane].change {
            if change.stage == .committing {
                if let previous = lanes[lane].next?.waiter { acknowledge(previous, ok: false, err: VoiceReason.prepareSuperseded.rawValue) }
                lanes[lane].next = (target, waiter); return
            }
            link?.send("lane_abort", LaneAbort(requestId: UUID().uuidString.lowercased(), controlId: change.controlId, lane: lane,
                                               reason: VoiceReason.prepareSuperseded.rawValue)) { _ in }
            for w in change.waiters { acknowledge(w, ok: false, err: VoiceReason.prepareSuperseded.rawValue) }
            change.waiters = []
            lanes[lane].change = nil
        }
        let generation = max(lanes[lane].desired.targetGeneration, lanes[lane].targets.keys.max() ?? 0) + 1
        let expires = HostClock.ns() + UInt64(tunables.controlTimeoutMs) * 1_000_000
        lanes[lane].change = LaneSwitch(controlId: waiter.controlId, target: target, generation: generation, stage: .preparing, plan: nil,
                                        cut: nil, waiters: [waiter], expiresNs: expires)
        lanes[lane].targets[generation] = target
        trimTargets(lane)
        let controlId = waiter.controlId
        link?.send("lane_prepare", LanePrepare(requestId: UUID().uuidString.lowercased(), controlId: controlId, lane: lane, target: target,
                                               targetGeneration: generation, voicePlan: nil),
                   timeoutMs: tunables.prepareAckMs, timeoutReason: VoiceReason.prepareTimeout.rawValue) { [weak self] result in
            self?.prepared(lane, controlId: controlId, result)
        }
        capture.ctl.asyncAfter(deadline: .now() + .milliseconds(Int(tunables.controlTimeoutMs))) { [weak self] in
            guard let self, let change = self.lanes[lane].change, change.controlId == controlId, change.stage != .committing else { return }
            self.failSwitch(lane, reason: VoiceReason.controlExpired.rawValue)
        }
        changed()
    }
    private func prepared(_ lane: VoiceLane, controlId: String, _ result: Result<Any?, VoiceWireError>) {
        guard var change = lanes[lane].change, change.controlId == controlId, change.stage == .preparing else { return }
        switch result {
        case .failure(let error): failSwitch(lane, reason: error.reason)
        case .success(let value):
            guard let value, let reply = try? VoiceWire.decode(LanePrepareReply.self, fromObject: value), reply.prepared else {
                failSwitch(lane, reason: VoiceReason.decodeError.rawValue); return
            }
            change.plan = reply.route
            if reply.pending == true { lanes[lane].change = change; return }
            change.stage = .ready; lanes[lane].change = change
            commit(lane)
        }
    }
    private func laneReady(_ ready: LaneReady) {
        guard var change = lanes[ready.lane].change, change.controlId == ready.controlId, change.stage == .preparing else { return }
        change.stage = .ready; lanes[ready.lane].change = change
        commit(ready.lane)
    }
    /// The cut: the processed sample of the lane's source whose sound arrives now, persisted with the new generation before the
    /// commit is sent.
    private func commit(_ lane: VoiceLane) {
        guard var change = lanes[lane].change else { return }
        let kind = lane.sourceKind, source = kind == .mic ? micSource : remoteSource
        let now = HostClock.ns()
        capture.wlock.lock()
        let sample = source.sample(atOriginNs: now), epoch = source.ring?.captureEpoch ?? 0, generation = source.processingGeneration
        capture.wlock.unlock()
        let cut = SourceCut(lane: lane, targetGeneration: change.generation, sourceKind: kind, captureEpoch: epoch, processingGeneration: generation,
                            cutSample: sample, hostNs: HostNs(now), requestedTarget: change.target, controlId: change.controlId)
        change.cut = cut; change.stage = .committing
        lanes[lane].change = change
        lanes[lane].desired = LaneDesired(mode: .translate, target: change.target, targetGeneration: change.generation, cut: cut,
                                          voicePlanId: change.plan?.voicePlanId)
        if let plan = change.plan {
            lanes[lane].plan = plan
            voicePlans.removeAll { $0.lane == lane }
            voicePlans.append(plan)
        }
        lanes[lane].allowed.insert(change.generation)
        persist()
        let controlId = change.controlId
        link?.send("lane_commit", LaneCommit(requestId: UUID().uuidString.lowercased(), controlId: controlId, cut: cut)) { [weak self] result in
            self?.committed(lane, controlId: controlId, result)
        }
    }
    private func committed(_ lane: VoiceLane, controlId: String, _ result: Result<Any?, VoiceWireError>) {
        guard let change = lanes[lane].change, change.controlId == controlId else { return }
        if case .failure(let error) = result {
            lanes[lane].change = nil
            stopLane(lane, mode: lane == .speak ? .own : .off, reason: error.reason)
            for w in change.waiters { acknowledge(w, ok: false, err: error.reason) }
            noteFault(lane, error.reason); changed(); return
        }
        capture.wlock.lock()
        if lane == .listen {
            listenSelector.committed()
            hub?.setListenProgram(tapOwnsOriginal ? listenSelector.program : .silent)
        } else {
            arbiter.translated()
            hub?.setSpeakProgram(arbiter.program)
        }
        capture.wlock.unlock()
        Log.shared.event("voice_lane_committed", ["lane": lane.rawValue, "generation": change.generation,
                                                   "mute_window_ns": HostClock.ns() - (change.cut?.hostNs.value ?? 0)])
        lanes[lane].change = nil
        for w in change.waiters { acknowledge(w, ok: true, err: nil) }
        if let next = lanes[lane].next { lanes[lane].next = nil; requestTarget(lane, target: next.target, waiter: next.waiter) }
        changed()
    }
    private func failSwitch(_ lane: VoiceLane, reason: String) {
        guard let change = lanes[lane].change else { return }
        if change.stage != .committing {
            link?.send("lane_abort", LaneAbort(requestId: UUID().uuidString.lowercased(), controlId: change.controlId, lane: lane, reason: reason)) { _ in }
            lanes[lane].targets.removeValue(forKey: change.generation)
        }
        lanes[lane].change = nil
        for w in change.waiters { acknowledge(w, ok: false, err: reason) }
        if let next = lanes[lane].next { lanes[lane].next = nil; acknowledge(next.waiter, ok: false, err: reason) }
        noteFault(lane, reason)
        changed()
    }
    /// After a worker restart a translating lane is prepared again with its persisted plan, generation and cut. Each reply acts only
    /// while that is still the lane's desired state and no change of the person's is under way: Own, Off or a new target pressed
    /// while it waited win. A refused preparation is tried again a few times; after the last one the lane goes back to the person's
    /// own voice or the original, so neither side is left with silence.
    private func reprepare(_ lane: VoiceLane, attempt: Int = 0) {
        let desired = lanes[lane].desired
        guard let target = desired.target, let cut = desired.cut else { return }
        let controlId = UUID().uuidString.lowercased(), worker = workerInstance
        let current = { [weak self] () -> Bool in
            self.map { $0.lanes[lane].desired == desired && $0.lanes[lane].change == nil && $0.workerInstance == worker && $0.workerPhase != .stopped } ?? false
        }
        let refused = { [weak self] (reason: String) in
            guard let self, current() else { return }
            self.noteFault(lane, reason)
            if attempt < Self.reprepareDelaysMs.count {
                self.capture.ctl.asyncAfter(deadline: .now() + .milliseconds(Self.reprepareDelaysMs[attempt])) { [weak self] in
                    if current() { self?.reprepare(lane, attempt: attempt + 1) }
                }
            } else {
                self.stopLane(lane, mode: lane == .speak ? .own : .off, reason: reason)
            }
            self.changed()
        }
        link?.send("lane_prepare", LanePrepare(requestId: UUID().uuidString.lowercased(), controlId: controlId, lane: lane, target: target,
                                               targetGeneration: desired.targetGeneration, voicePlan: lanes[lane].plan),
                   timeoutReason: VoiceReason.prepareTimeout.rawValue) { [weak self] result in
            guard let self else { return }
            if case .failure(let error) = result { refused(error.reason); return }
            guard current() else {
                self.link?.send("lane_abort", LaneAbort(requestId: UUID().uuidString.lowercased(), controlId: controlId, lane: lane,
                                                        reason: VoiceReason.prepareSuperseded.rawValue)) { _ in }
                return
            }
            self.lanes[lane].allowed.insert(desired.targetGeneration)
            self.lanes[lane].targets[desired.targetGeneration] = target
            self.link?.send("lane_commit", LaneCommit(requestId: UUID().uuidString.lowercased(), controlId: controlId, cut: cut)) { [weak self] result in
                guard let self else { return }
                guard current() else { return }
                if case .failure(let error) = result { refused(error.reason); return }
                self.capture.wlock.lock()
                if lane == .listen {
                    self.listenSelector.committed()
                    self.hub?.setListenProgram(self.tapOwnsOriginal ? self.listenSelector.program : .silent)
                } else {
                    self.arbiter.translated(); self.hub?.setSpeakProgram(self.arbiter.program)
                }
                self.capture.wlock.unlock()
                self.changed()
            }
        }
    }
    /// Own or Off at the next block, natively; the worker revokes output permission when it hears of it.
    /// A change still waiting for its commit reply is dropped too: the reply then finds no change and leaves the programs as the
    /// stop set them, and the worker hears `lane_stop` after the commit it already received.
    private func stopLane(_ lane: VoiceLane, mode: StopMode, reason: String) {
        if let change = lanes[lane].change {
            if change.stage != .committing {
                link?.send("lane_abort", LaneAbort(requestId: UUID().uuidString.lowercased(), controlId: change.controlId, lane: lane, reason: reason)) { _ in }
            }
            for w in change.waiters { acknowledge(w, ok: false, err: VoiceReason.prepareSuperseded.rawValue) }
            lanes[lane].change = nil
        }
        if let next = lanes[lane].next { lanes[lane].next = nil; acknowledge(next.waiter, ok: false, err: VoiceReason.prepareSuperseded.rawValue) }
        capture.wlock.lock()
        if lane == .listen { listenSelector.off(); hub?.setListenProgram(tapOwnsOriginal ? listenSelector.program : .silent) }
        else { if mode == .own { arbiter.own() } else { arbiter.stopped() }; hub?.setSpeakProgram(arbiter.program) }
        hub?.givesWay(lane).stop()
        let cancelled = playback?.cancelLane(lane) ?? []
        var page = mc_lane_progress_snapshot_t()
        let block: Int64 = playback.map { mc_lane_progress_read($0.lanes[lane].progress, &page) == 1 ? Int64(page.callbacks) : 0 } ?? 0
        capture.wlock.unlock()
        lanes[lane].desired = LaneDesired(mode: mode == .own ? .own : .off, target: nil, targetGeneration: lanes[lane].desired.targetGeneration,
                                          cut: nil, voicePlanId: nil)
        lanes[lane].allowed.removeAll(); lanes[lane].audibleTarget = nil
        persist()
        Log.shared.event("voice_lane_stopped", ["lane": lane.rawValue, "mode": mode.rawValue, "cancelled": cancelled.count])
        link?.send("lane_stop", LaneStop(requestId: UUID().uuidString.lowercased(), controlId: UUID().uuidString.lowercased(), lane: lane,
                                         mode: mode, atBlock: block)) { _ in }
        changed()
    }
    private func laneRefusal(_ lane: VoiceLane) -> String? {
        guard recording == .on, !privacyStopped, !callEnded else { return VoiceReason.captureUnavailable.rawValue }
        guard link != nil, workerPhase != .stopped else { return workerReason ?? VoiceReason.workerLost.rawValue }
        guard let hub, hub.running, let route else { return VoiceReason.deviceLost.rawValue }
        switch lane {
        case .speak:
            guard hub.blackHoleRunning, hub.microphoneReady else { return VoiceReason.uplinkUnavailable.rawValue }
        case .listen:
            guard route.outputPresent else { return VoiceReason.deviceLost.rawValue }
            guard echoFree else { return VoiceReason.headphonesNeeded.rawValue }
            guard tapPerApp else { return (capture.session?.app == nil ? VoiceReason.callAppUnknown : .tapFailed).rawValue }
            guard tapOwnsOriginal else { return VoiceReason.tapFailed.rawValue }
        }
        return nil
    }
    private func trimTargets(_ lane: VoiceLane) {
        let keep = lanes[lane].targets.keys.sorted().suffix(8)
        lanes[lane].targets = lanes[lane].targets.filter { keep.contains($0.key) }
    }
    /// A full BCP-47 tag in its basic shape (language, optional subtags); the resolver decides support.
    static func isLanguageTag(_ tag: String) -> Bool {
        let parts = tag.split(separator: "-", omittingEmptySubsequences: false)
        guard let language = parts.first, (2...3).contains(language.count), language.allSatisfy({ $0.isASCII && $0.isLetter }) else { return false }
        return parts.dropFirst().allSatisfy { (1...8).contains($0.count) && $0.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber) } }
    }

    // MARK: command interval (control queue)

    /// What a talk-key control is acknowledged with: the acknowledged start on a press, the closed interval on a release.
    private enum TalkKeyReply {
        case pressed(PttPress)
        case released(CommandInterval)
        func object() throws -> [String: Any] {
            switch self {
            case .pressed(let press): return try VoiceWire.object(press)
            case .released(let interval): return try VoiceWire.object(interval)
            }
        }
    }
    /// Press: the interval opens at the press host time, mapped into processed microphone samples through the processing delay; the
    /// reply carries the acknowledged start before the worker is involved. Release (or the hold timeout, whichever is first) closes
    /// the same interval once, and the release reply carries it closed; a release after the timeout gets the interval the timeout
    /// closed. A release with nothing held has no value.
    private func commandInterval(on: Bool) -> TalkKeyReply? {
        let now = HostClock.ns()
        if on {
            if let held = talkKey.press() {
                return .pressed(PttPress(commandGeneration: held.commandGeneration, firstSample: held.first, startHostNs: held.startHostNs))
            }
            commandGeneration += 1
            let generation = commandGeneration
            capture.wlock.lock()
            if let hub { _ = mc_voice_gate_begin(hub.commandGate, UInt64(generation), now) }
            _ = mc_voice_gate_begin(pipeGate, UInt64(generation), now)
            let first = micSource.sample(atOriginNs: now), epoch = micSource.ring?.captureEpoch ?? 0
            capture.wlock.unlock()
            let interval = CommandInterval(commandGeneration: generation, callId: callId, captureEpoch: epoch, first: first, endExclusive: nil,
                                           startHostNs: HostNs(now), endHostNs: nil)
            talkKey.opened(interval)
            record(interval)
            capture.ctl.asyncAfter(deadline: .now() + .milliseconds(Int(tunables.commandHoldTimeoutMs))) { [weak self] in
                guard let self, self.talkKey.held?.commandGeneration == generation else { return }
                Log.shared.event("voice_command_hold_timeout", ["generation": generation])
                if case .released(let closed) = self.commandInterval(on: false) { self.talkKey.recordTimeout(closed) }
            }
            changed()
            return .pressed(PttPress(commandGeneration: generation, firstSample: first, startHostNs: HostNs(now)))
        }
        guard let held = talkKey.held else { return talkKey.lateRelease().map { .released($0) } }
        capture.wlock.lock()
        if let hub { _ = mc_voice_gate_end(hub.commandGate, UInt64(held.commandGeneration), now) }
        _ = mc_voice_gate_end(pipeGate, UInt64(held.commandGeneration), now)
        let end = micSource.sample(atOriginNs: now)
        capture.wlock.unlock()
        guard let interval = talkKey.close(end: end, endHostNs: HostNs(now)) else { return nil }
        record(interval)
        changed()
        return .released(interval)
    }
    private func record(_ interval: CommandInterval) {
        commandIntervals.removeAll { $0.commandGeneration == interval.commandGeneration }
        commandIntervals.append(interval)
        if commandIntervals.count > tunables.commandIntervalHistory { commandIntervals.removeFirst(commandIntervals.count - tunables.commandIntervalHistory) }
        persist()
        sendCommandInterval(interval)
    }
    private func sendCommandInterval(_ interval: CommandInterval) {
        link?.send("command_interval", CommandIntervalMessage(requestId: UUID().uuidString.lowercased(), interval: interval)) { _ in }
    }

    // MARK: attach controls (control queue)

    /// One control from the attach child: applied once per control id, refused for another call, acknowledged with the revision.
    func control(_ connection: Connection, _ command: VoiceControlCmd) {
        let peer = connection.peerPID
        if let cached = replies[peer]?.first(where: { $0.id == command.id }) { connection.send("ack", cached.fields, src: "capture"); return }
        let waiter = Waiter(connection: connection, controlId: command.id)
        if waiting[command.id] != nil { waiting[command.id]?.append(waiter); return }
        if let expected = command.expectedCallId, expected != callId { send(waiter, ok: false, err: VoiceReason.staleCall.rawValue, cache: true); return }
        if let expected = command.expectedCaptureInstance, expected != captureInstance {
            send(waiter, ok: false, err: VoiceReason.staleCall.rawValue, cache: true); return
        }
        lastControlSeq = max(lastControlSeq, command.controlSeq)
        waiting[command.id] = [waiter]
        switch command.cmd {
        case .voiceStatus:
            acknowledge(waiter, ok: true, err: nil)
            send(snapshotEnvelope(), to: connection)
        case .voiceSpeak, .voiceListen:
            guard let target = command.args.target else { acknowledge(waiter, ok: false, err: VoiceReason.decodeError.rawValue); return }
            requestTarget(command.cmd == .voiceSpeak ? .speak : .listen, target: target, waiter: waiter)
        case .voiceOwn:
            stopLane(.speak, mode: .own, reason: "cancelled_by_person"); acknowledge(waiter, ok: true, err: nil)
        case .voiceOff:
            guard let lane = command.args.lane else { acknowledge(waiter, ok: false, err: VoiceReason.decodeError.rawValue); return }
            stopLane(lane, mode: .off, reason: "cancelled_by_person"); acknowledge(waiter, ok: true, err: nil)
        case .voicePtt:
            guard let on = command.args.on else { acknowledge(waiter, ok: false, err: VoiceReason.decodeError.rawValue); return }
            let reply = commandInterval(on: on)
            do { acknowledge(waiter, ok: true, err: nil, value: try reply?.object()) }
            catch {
                Log.shared.event("voice_ptt_encode_failed", ["error": "\(error)"])
                acknowledge(waiter, ok: false, err: VoiceReason.decodeError.rawValue)
            }
        case .voiceLiveVolume:
            guard let lane = command.args.lane, let volume = command.args.volume, (0...1).contains(volume) else {
                acknowledge(waiter, ok: false, err: VoiceReason.decodeError.rawValue); return
            }
            capture.wlock.lock()
            if lane == .speak { ownVolume = volume } else { originalVolume = volume }
            hub?.setLiveVolume(lane, volume)
            capture.wlock.unlock()
            Log.shared.event("voice_live_volume", ["lane": lane.rawValue, "volume": volume]); acknowledge(waiter, ok: true, err: nil)
        case .voiceReplay:
            let availability = ReplayForward.Availability(callLive: recording == .on && !privacyStopped && !callEnded,
                                                          workerPresent: link != nil && workerPhase != .stopped, workerReason: workerReason)
            switch ReplayForward.request(command.args, commandGeneration: commandGeneration, availability: availability) {
            case .success(let request):
                link?.send("replay_request", request)
                acknowledge(waiter, ok: true, err: nil)
            case .failure(let refusal):
                acknowledge(waiter, ok: false, err: refusal.reason)
            }
        case .recordingStop:
            acknowledge(waiter, ok: true, err: nil)
            capture.setEnabled(false, by: "voice", callID: callId)
        }
    }
    private func acknowledge(_ waiter: Waiter, ok: Bool, err: String?, value: [String: Any]? = nil) {
        stateRevision += 1
        var fields = (try? VoiceWire.object(VoiceControlAck(id: waiter.controlId, ok: ok, err: err, stateRevision: stateRevision))) ?? [:]
        if let value { fields["value"] = value }
        let peers = waiting.removeValue(forKey: waiter.controlId) ?? [waiter]
        for peer in peers {
            peer.connection.send("ack", fields, src: "capture")
            cacheReply(peer.connection.peerPID, id: waiter.controlId, fields: fields)
        }
        changed()
    }
    private func send(_ waiter: Waiter, ok: Bool, err: String?, cache: Bool) {
        let fields = (try? VoiceWire.object(VoiceControlAck(id: waiter.controlId, ok: ok, err: err, stateRevision: stateRevision))) ?? [:]
        waiter.connection.send("ack", fields, src: "capture")
        if cache { cacheReply(waiter.connection.peerPID, id: waiter.controlId, fields: fields) }
    }
    private func cacheReply(_ peer: Int32, id: String, fields: [String: Any]) {
        var list = replies[peer] ?? []
        list.append((id, fields))
        if list.count > tunables.controlReplyCache { list.removeFirst(list.count - tunables.controlReplyCache) }
        replies[peer] = list
    }

    // MARK: snapshot (control queue)

    private func noteFault(_ lane: VoiceLane, _ reason: String) {
        lanes[lane].faults.note(reason, sinceNs: HostClock.ns())
    }
    private func passFaults() {
        let now = HostClock.ns()
        let passed = VoiceLane.allCases.filter { lanes[$0].faults.pass(nowNs: now) }
        if !passed.isEmpty { changed() }
    }
    private func updateUplink() {
        uplinkStatus = Self.uplink(microphoneReady: hub?.microphoneReady ?? false, blackHoleRunning: hub?.blackHoleRunning ?? false,
                                   observation: uplinkObservation)
        conferenceInputSilent = Self.othersHearNothing(uplink: uplinkStatus.status, observation: uplinkObservation, stopped: privacyStopped)
    }
    /// The call app listens to the virtual microphone and nothing plays into it, in the person's own voice either: Recording Off, or a
    /// microphone that could not be prepared. Whether a translation is on makes no difference to the others.
    static func othersHearNothing(uplink: UplinkStatus, observation: UplinkObservation, stopped: Bool) -> Bool {
        observation == .blackHole && (stopped || uplink != .processed)
    }
    /// What the other side hears of the person's translated voice: processed only while the virtual microphone runs and the call
    /// listens to it (or may), never when the call app picked a physical microphone, and unavailable without a ready microphone.
    static func uplink(microphoneReady: Bool, blackHoleRunning: Bool, observation: UplinkObservation) -> Uplink {
        let unavailable = Uplink(status: .unavailable, reason: VoiceReason.uplinkUnavailable.rawValue)
        guard microphoneReady else { return unavailable }
        switch observation {
        case .blackHole where blackHoleRunning: return Uplink(status: .processed, reason: nil)
        case .blackHole: return unavailable
        case .physical: return Uplink(status: .notBlackhole, reason: nil)
        case .unknown: return blackHoleRunning ? Uplink(status: .processed, reason: nil) : unavailable
        }
    }
    private func laneSnapshot(_ lane: VoiceLane) -> LaneSnapshot {
        let control = lanes[lane]
        let state: LaneState
        if lane == .listen && (listenSelector.suspended || listenSelector.wouldEcho) && control.desired.mode == .translate { state = .suspended }
        else if control.change != nil { state = .preparing }
        else {
            switch control.desired.mode {
            case .own: state = lane == .speak ? .own : .off
            case .off: state = .off
            case .translate:
                if lane == .listen {
                    switch listenSelector.state {
                    case .preparing: state = .preparing
                    case .recovering: state = .recovering
                    case .original: state = .recovering
                    case .interpreted: state = .translating
                    }
                } else { state = .translating }
            }
        }
        let pending = control.change.map { LanePending(controlId: $0.controlId, target: $0.target, expiresHostNs: HostNs($0.expiresNs)) }
        let plan = control.plan
        let voice = LaneVoice(voiceId: plan?.synthesis.voiceId ?? "", preset: plan?.synthesis.preset ?? .auto, model: plan?.synthesis.model ?? "")
        let source = LaneSource(provider: plan?.sourcePlan.provider ?? "", ownerId: lane.rawValue,
                                captureEpoch: (lane == .speak ? micSource : remoteSource).ring?.captureEpoch ?? 0, health: control.health)
        var backlog = control.backlog
        capture.wlock.lock()
        backlog.unrenderedMs = playback?.unrenderedMs(lane) ?? backlog.unrenderedMs
        capture.wlock.unlock()
        return LaneSnapshot(lane: lane, requestedTarget: control.change?.target ?? control.desired.target, audibleTarget: control.audibleTarget,
                            targetGeneration: control.desired.targetGeneration, state: state,
                            selector: lane == .listen ? listenSelector.state : nil, arbiter: lane == .speak ? arbiter.state : nil,
                            pending: pending, cut: control.desired.cut, backlog: backlog, voice: voice,
                            translatorModel: plan?.translatorModel, source: source, faults: control.faults.shown, counts: control.counts, timing: control.timing)
    }
    func snapshot() -> VoiceSnapshot {
        let worker = WorkerStatus(state: WorkerState(rawValue: workerPhase.rawValue) ?? .absent, workerInstance: workerInstance, reason: workerReason)
        let confidence: RouteConfidence = route?.outputPresent == true ? (hub?.running == true ? .observed : .declared) : .unknown
        return VoiceSnapshot(callId: callId, captureInstance: captureInstance, stateRevision: stateRevision, lastControlSeq: lastControlSeq,
                             recording: recording, worker: worker, speak: laneSnapshot(.speak), listen: laneSnapshot(.listen),
                             uplink: uplinkStatus, headphones: Headphones(state: headphonesState, uid: outputUID, routeConfidence: confidence),
                             command: CommandState(held: talkKey.held != nil, commandGeneration: commandGeneration), targets: targets,
                             conferenceInputSilent: conferenceInputSilent)
    }
    private func snapshotEnvelope() -> [String: Any] {
        (try? VoiceWire.object(VoiceControlEnvelope(payload: snapshot()))) ?? [:]
    }
    private func send(_ envelope: [String: Any], to connection: Connection) { connection.send("voice_control", envelope, src: "capture") }
    /// Every change raises the revision and reaches the attach children at most `snapshot_rate_hz` times a second.
    private func changed() {
        stateRevision += 1
        guard !broadcastScheduled else { return }
        let interval = UInt64(1_000_000_000 / max(1, tunables.snapshotRateHz))
        let now = HostClock.ns()
        let wait = lastBroadcastNs + interval > now ? lastBroadcastNs + interval - now : 0
        broadcastScheduled = true
        capture.ctl.asyncAfter(deadline: .now() + .nanoseconds(Int(wait))) { [weak self] in
            guard let self else { return }
            self.broadcastScheduled = false; self.lastBroadcastNs = HostClock.ns()
            let envelope = self.snapshotEnvelope()
            for connection in self.capture.server.snapshot() where connection.role == "voice_control" { self.send(envelope, to: connection) }
        }
    }

    // MARK: route watch, graph failure (control queue)

    /// Device presence and formats are read off callbacks every second, so a route change is caught even without a notification. Changes
    /// that keep coming are followed further and further apart (RebuildPace): each one interrupts the microphone.
    private func pollRoute() {
        guard !privacyStopped, !callEnded, capture.session?.source == .real, !capture.devicesSettling else { return }
        let app = capture.activeAppDevices
        guard let next = currentRoute(appMicUID: app?.mic, appOutputUID: app?.out) else { return }
        let now = HostClock.ns(), working = hub?.running == true && (next.mic == nil || hub?.microphoneReady == true)
        if next != route {
            let due = routeChangeDueNs ?? now + routePace.wait(now: now) - RebuildPace.atOnceNs
            routeChangeDueNs = due
            guard now >= due else { return }
            routeChangeDueNs = nil
            Log.shared.event("voice_route_change", ["from": route?.record ?? "-", "to": next.record])
            routeChanged(to: next)
        } else if graphRetry.due(working: working, now: now) {
            Log.shared.event("voice_graph_retry", ["route": next.record])
            routeChanged(to: next)
        } else if let hub, let output = next.output, headphonePace.opensAgain(took: hub.listenTook, rate: hub.clientRate, device: HAL.speed(output), now: now) {
            Log.shared.event("voice_headphones_wrong_speed", ["speed": headphonePace.speed, "route": next.record])
            routeChanged(to: next)
        } else if next.mic != nil, silentMicrophone.opensAgain(silentSinceNs: capture.microphoneSilentSinceNs,
                                                                       openedNs: capture.microphoneOpenedNs, now: now) {
            Log.shared.event("microphone_silent", ["route": next.record])
            opensGraphAgain = true
            capture.rebuild(cause: "microphone_silent")
            opensGraphAgain = false
        }
        checkListenEcho(now: now)
    }
    /// A route change: admission fenced while the graph is rebuilt on read-back devices; known PCM resumes on the new route; Speak and
    /// Own continue when only the output went away.
    private func routeChanged(to next: VoiceRoute) {
        capture.wlock.lock()
        rebuildGraph(next)
        capture.wlock.unlock()
        if !next.outputPresent { noteFault(.listen, VoiceReason.deviceLost.rawValue) }
        changed()
    }
    /// VoiceProcessingIO failed: Listen moves to the ordinary output graph at a fenced cut and the processed uplink reports its
    /// interruption. While the devices are changing it waits for the rebuild that follows them.
    private func graphFailed(_ reason: String) {
        guard !capture.devicesSettling, let hub, hub.mode == .voiceProcessing, let route, let output = route.output else { return }
        Log.shared.event("voice_graph_failed", ["reason": reason])
        capture.wlock.lock()
        hub.stop()
        var events: [PlaybackEvent] = []
        let status = hub.prepareListenOnly(output: output)
        listenSelector.wouldEcho = !echoFree
        hub.setListenProgram(tapOwnsOriginal ? listenSelector.program : .silent)
        if status == noErr, let playback {
            outputEpochs.listen += 1
            events = (try? playback.prepareOutput(lane: .listen, rate: hub.clientRate, latencyNs: hub.outputLatencyNs, epoch: outputEpochs.listen)) ?? []
            if let bridge = originalBridge, bridge.config.outputRate != hub.clientRate {
                originalBridge = try? ClockBridge(name: "original", config: .init(inputRate: bridge.config.inputRate, outputRate: hub.clientRate,
                    leadMs: max(tunables.bridgeLeadMinMs, Double(hub.outputLatencyNs) / 1e6), fifoMs: tunables.bridgeFifoMs, reserveMs: tunables.bridgeReserveMs))
            }
            ownBridge = nil
            hub.attach(original: originalBridge?.queue, own: nil, listenSchedule: playback.lanes.listen.schedule, speakSchedule: nil)
            _ = hub.start()
        }
        micSource.stop(state: .off)
        capture.wlock.unlock()
        handle(events)
        noteFault(.speak, VoiceReason.vpioFailed.rawValue); noteFault(.listen, reason)
        updateUplink()
        link?.send("capture_fault", CaptureFault(scope: .sourceMic, reason: VoiceReason.vpioFailed.rawValue))
        sendDeviceRoutes()
        changed()
    }

    // MARK: Recording Off and call end (control queue)

    /// Recording Off: called before the sources stop. Source forwarding and output stop natively; the worker drops vendor traffic and
    /// output permission and is shut down once capture's receipts are acknowledged.
    func privacyStop() {
        privacyStopped = true; recording = .off
        updateUplink()
        lanes.speak.desired.mode = .off; lanes.listen.desired.mode = .off
        persist()
        releasePins()
        link?.privacyStop { [weak self] in
            guard let self else { return }
            if self.outbox.isEmpty { self.link?.shutdown(reason: "privacy_stop") }
        }
        changed()
    }
    /// The call ended: output already stopped; recognition of the audio already captured drains in the worker, bounded.
    func callEnd() {
        callEnded = true
        capture.wlock.lock()
        let last = PerSource(mic: micSource.ring == nil ? nil : micSource.lastSample, remote: remoteSource.ring == nil ? nil : remoteSource.lastSample)
        capture.wlock.unlock()
        link?.callEnd(lastSamples: last)
        routeTimer?.cancel(); routeTimer = nil
        changed()
    }
    /// The worker is gone for good after a call end or Recording Off: the call's processed rings are zeroed and removed.
    private func finished() {
        routeTimer?.cancel(); routeTimer = nil
        capture.wlock.lock()
        pins.releaseAll(); refreshPinFloors()
        for source in [micSource, remoteSource] { if let ring = source.detach() { ring.zeroBody(); ring.unlinkFile() } }
        capture.wlock.unlock()
        link = nil
        capture.removeEndedVoiceCalls()
    }

    private func persist() {
        let state = CaptureVoiceState(callId: callId, sourceGenerations: sourceGenerations,
                                      lanes: PerLane(speak: lanes.speak.desired, listen: lanes.listen.desired), voicePlans: voicePlans,
                                      commandIntervals: commandIntervals, outputEpochs: outputEpochs)
        do {
            let data = try VoiceWire.encode(state)
            try FileManager.default.createDirectory(atPath: (statePath as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
            try VoiceFiles.atomicWrite(data, to: statePath)
        } catch {
            Log.shared.event("voice_state_write_failed", ["error": "\(error)"])
        }
    }

    /// The snapshot outside any call.
    static func idleSnapshot(captureInstance: String, recording: RecordingState, revision: Int64) -> VoiceSnapshot {
        func lane(_ lane: VoiceLane) -> LaneSnapshot {
            LaneSnapshot(lane: lane, requestedTarget: nil, audibleTarget: nil, targetGeneration: 0, state: lane == .speak ? .own : .off,
                         selector: lane == .listen ? .original : nil, arbiter: lane == .speak ? .own : nil, pending: nil, cut: nil,
                         backlog: LaneBacklog(), voice: LaneVoice(voiceId: "", preset: .auto, model: ""), translatorModel: nil,
                         source: LaneSource(provider: "", ownerId: lane.rawValue, captureEpoch: 0, health: .ok), faults: [], counts: LaneCounts(),
                         timing: LaneTiming())
        }
        return VoiceSnapshot(callId: nil, captureInstance: captureInstance, stateRevision: revision, lastControlSeq: 0, recording: recording,
                             worker: WorkerStatus(state: .absent, workerInstance: nil, reason: nil), speak: lane(.speak), listen: lane(.listen),
                             uplink: Uplink(status: .unavailable, reason: nil), headphones: Headphones(state: .unknown, uid: nil, routeConfidence: .unknown),
                             command: CommandState(held: false, commandGeneration: 0), targets: [], conferenceInputSilent: false)
    }
    /// Diagnostics for `status`: bridges, return echo and graph.
    func diagnostics() -> [String: Any] {
        capture.wlock.lock(); defer { capture.wlock.unlock() }
        func bridge(_ b: ClockBridge?) -> Any {
            guard let d = b?.snapshot() else { return NSNull() }
            let values: [String: Any] = ["rate": d.rate, "clock_ratio": d.clockRatio, "fifo_ms": d.fifoMs, "lead_ms": d.leadMs, "underrun_frames": d.underrunFrames,
                    "overflow_episodes": d.overflowEpisodes, "source_shortfall_frames": d.sourceShortfallFrames, "anomalies": d.anomalies,
                    "offset_frames": d.offsetFrames]
            return values
        }
        return ["route": route?.record ?? NSNull(), "graph": hub.map { $0.mode == .voiceProcessing ? "voice_processing" : "listen_only" } ?? "none",
                "client_rate": hub?.clientRate ?? 0, "original_bridge": bridge(originalBridge), "own_bridge": bridge(ownBridge),
                "return_echo": remoteSource.echo?.diagnostics() ?? NSNull(), "tap_owns_original": tapOwnsOriginal, "own_volume": ownVolume, "original_volume": originalVolume,
                "mic_tail_drained": micSource.tailFramesDrained, "remote_tail_drained": remoteSource.tailFramesDrained]
    }
}

/// A person's replay is the worker's to grant or refuse (`replay_unavailable`): capture forwards it while the call has a worker (one
/// still starting receives it after its hello, like any queued control) and keeps no replay state.
enum ReplayForward {
    struct Availability {
        /// Recording is on and neither Recording Off nor the call end has happened.
        let callLive: Bool
        /// A worker link exists and has not stopped for good.
        let workerPresent: Bool
        let workerReason: String?
    }
    static func request(_ args: VoiceControlArgs, commandGeneration: Int64, availability: Availability) -> Result<ReplayRequest, VoiceWireError> {
        guard let lane = args.lane, let intervalId = args.intervalId, !intervalId.isEmpty else {
            return .failure(VoiceWireError(VoiceReason.decodeError.rawValue, "voice_replay needs lane and interval_id"))
        }
        guard availability.callLive else { return .failure(VoiceWireError(VoiceReason.captureUnavailable.rawValue)) }
        guard availability.workerPresent else { return .failure(VoiceWireError(availability.workerReason ?? VoiceReason.workerLost.rawValue)) }
        return .success(ReplayRequest(lane: lane, intervalId: intervalId, commandGeneration: commandGeneration))
    }
}

enum VoiceFiles {
    /// Temp file, fsync, rename, directory fsync: a reader sees the old or the new file, never a part.
    static func atomicWrite(_ data: Data, to path: String) throws {
        let temporary = path + "." + UUID().uuidString.lowercased()
        let fd = Darwin.open(temporary, O_WRONLY | O_CREAT | O_EXCL, 0o600)
        guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
        let written = data.withUnsafeBytes { Darwin.write(fd, $0.baseAddress, $0.count) }
        let synced = fsync(fd) == 0
        Darwin.close(fd)
        guard written == data.count, synced, rename(temporary, path) == 0 else { unlink(temporary); throw POSIXError(.EIO) }
        let dir = Darwin.open((path as NSString).deletingLastPathComponent, O_RDONLY)
        guard dir >= 0 else { throw POSIXError(.EIO) }
        defer { Darwin.close(dir) }
        guard fsync(dir) == 0 else { throw POSIXError(.EIO) }
    }
}
