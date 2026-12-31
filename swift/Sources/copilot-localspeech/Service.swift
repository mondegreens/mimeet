// copilot-localspeech service: socket, followers, command routing.
// Model work (Silero, Nemotron, TDT v3, LS-EEND, CAM++) plugs in through `Models`; until a model is loaded its commands
// answer `model_unavailable` and the energy detector carries VAD (the fallback).
import CopilotKit
import Foundation

final class LocalSpeech {
    let server = IPCServer(name: "localspeech", src: "localspeech")
    let ctl = DispatchQueue(label: "mc.ls.ctl", qos: .userInitiated)
    let work = DispatchQueue(label: "mc.ls.work", qos: .utility)        // transcribe_span / embed, one at a time
    var followers: [Channel: RingFollower] = [:]
    var voiceFollowers: [Channel: RingFollower] = [:]
    var rawProcessors: [Channel: [ChannelProcessor]] = [:]
    var voiceProcessors: [Channel: [ChannelProcessor]] = [:]
    var voiceClients = Set<Int>()
    var voiceBound = false
    /// Voice worker connections by connection id, with the views each gave and its activity state.
    var voicePeers: [Int: VoiceWorkerPeer] = [:]
    struct VoiceWorkerPeer {
        let connection: Connection
        var views = VoiceWorkerViews()
        var events = VoiceWorkerEvents()
    }
    /// The call of the views a voice worker gave most recently; a worker of an earlier call no longer receives local events.
    var voiceCallId: String?
    /// the capture epoch of the views that named `voiceCallId`; a later call's views carry a later one
    private var voiceCallEpoch: Int64 = 0
    /// Configuration keys local speech read with an invalid value (the default applies); the voice worker shows them on both lanes.
    var configIssues: [String] = []
    /// The languages announced in local speech's hello; empty once the local model failed to load. Read on the accept thread.
    private let announcedLock = NSLock()
    private var announced = LocalModel.languages
    private var queueBound = LocalQueueBound.defaultValue
    var vads: [Channel: EnergyVAD] = [:]
    var models = Models()
    /// transcribe_span requests wait their turn on `work` (one runs at a time); each holds its own copy of the audio, so a
    /// span waiting behind another is not evicted from the ring. Beyond `source.local_queue` waiting or 10 M samples (about 11 min)
    /// the answer is "busy".
    var transcribeQueued = 0
    var transcribeQueuedSamples = 0
    var embedQueue = 0
    /// The engine tells at most eight voices apart in a call.
    static let keptVoicesMax = 8
    /// The live call's voice prints, held for an engine that is started again in the middle of it. In memory only, for that call only.
    private var keptVoices: (callId: String, voices: [[String: Any]])?
    var counters: [String: Int] = ["transcribe_ok": 0, "transcribe_err": 0, "embed_ok": 0, "embed_err": 0]

    /// Events for the engine, the bar and the CLI; the voice worker gets only its own channel's messages.
    func emit(_ type: String, _ f: [String: Any]) {
        if type == "vad", let channel = f["channel"] as? String {
            talkingLock.lock()
            talking[channel] = f["kind"] as? String == "start" ? ["epoch": f["epoch"] ?? 0, "sample": f["sample"] ?? 0] : nil
            talkingLock.unlock()
        }
        server.broadcast(type, f, roles: ["engine", "bar", "cli"])
    }
    /// Who is speaking now, and since which sample. Every heartbeat says it: an engine that connects, or a call that starts, while
    /// somebody speaks without a pause would otherwise not know it until they stop.
    private var talking: [String: [String: Any]] = [:]
    private let talkingLock = NSLock()
    private func talkingNow() -> [String: [String: Any]] { talkingLock.lock(); defer { talkingLock.unlock() }; return talking }

    var modelsState = "loading"
    var modelsLoadS: Double = 0
    func start() throws {
        try Paths.ensureDirs()
        Log.shared.open(name: "copilot-localspeech")
        let config = (try? JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: Paths.mc + "/config.json")))) as? [String: Any] ?? [:]
        let bound = LocalQueueBound.read(config)
        queueBound = bound.value
        if bound.invalid {
            configIssues = ["source.local_queue"]
            Log.shared.event("localspeech_config_invalid", ["keys": configIssues])
        }
        // Socket and energy VAD first, so a restarted localspeech answers at once; models load in the background
        // (the first load of a new binary compiles every model for the neural engine and can take tens of seconds).
        server.helloFields = { [unowned self] in
            ["role": "localspeech", "epoch": 0, "model": LocalModel.name, "languages": self.announcedLanguages(), "issues": self.configIssues]
        }
        server.heartbeatFields = { [unowned self] in ["models": self.models.loadedNames, "models_state": self.modelsState, "talking": self.talkingNow()] }
        server.onMessage = { [unowned self] c, m in self.ctl.async { self.handle(c, m) } }
        server.onHello = { [weak self] connection in
            guard connection.role == "voice_worker" else { return }
            self?.ctl.async { [weak self] in
                guard let self else { return }
                self.voiceClients.insert(Int(connection.peerPID)); self.voicePeers[connection.id] = VoiceWorkerPeer(connection: connection)
                self.bindVoice(true)
            }
        }
        server.onDisconnect = { [weak self] connection in
            guard connection.role == "voice_worker" else { return }
            self?.ctl.async { [weak self] in
                guard let self else { return }
                self.voiceClients.remove(Int(connection.peerPID)); self.voicePeers.removeValue(forKey: connection.id)
                self.bindVoice(!self.voiceClients.isEmpty)
            }
        }
        try server.start()
        for ch in [Channel.remote, .mic] {
            let f = RingFollower(channel: ch)
            let v = EnergyVAD(channel: ch) { [weak self] t, fl in self?.emit(t, fl) }
            f.processors = [v]
            f.onBreak = { [weak self] why in self?.emit("diar_reset", ["channel": ch.name, "epoch": f.epoch, "reason": why]) }
            followers[ch] = f; vads[ch] = v; rawProcessors[ch] = [v]
            let vf = RingFollower(channel: ch, dir: Paths.mc + "/run/voice-source")
            voiceFollowers[ch] = vf; vf.start()
            f.start()
        }
        Log.shared.event("localspeech_started", ["models_state": modelsState, "mc": Paths.mc])
        let t0 = Date()
        DispatchQueue.global(qos: .userInitiated).async { [self] in
            if let folder = CompiledModelCache.folder {
                let removed = CompiledModelCache.removeUnfinished(in: folder)
                if removed > 0 { Log.shared.event("unfinished_models_removed", ["count": removed]) }
            }
            models.loadAll(emit: { [weak self] t, fl in self?.emit(t, fl) })
            for (ch, f) in followers {
                let speech = models.processors(for: ch, emit: { [weak self] t, fl in self?.emit(t, fl) })
                let silero = (speech.first as? ChannelSpeech)?.hasVAD ?? false
                let raw = (silero ? [] : [self.vads[ch]!]) + speech
                let processed = [ChannelSpeech(channel: ch, models: models, tellsSounds: true, emit: { [weak self] type, fields in
                    self?.ctl.async {
                        self?.publishToVoiceWorkers(type, fields, channel: ch)
                        // the engine hears when somebody speaks as before: the recording's end, the voice rows and the warnings go by it
                        if type == "vad" { self?.emit(type, fields) }
                    }
                })] as [ChannelProcessor]
                ctl.async { [self] in rawProcessors[ch] = raw; voiceProcessors[ch] = processed; bindVoice(voiceBound) }
            }
            ctl.async { [self] in
                modelsState = "ready"; modelsLoadS = Date().timeIntervalSince(t0)
                if !models.hasTDT { withdrawLanguages() }
                Log.shared.event("models_ready", ["models": models.loadedNames, "errors": models.loadErrors, "load_s": (modelsLoadS * 10).rounded() / 10])
                emit("models_ready", ["models": models.loadedNames, "load_s": (modelsLoadS * 10).rounded() / 10])
            }
        }
    }

    func bindVoice(_ on: Bool) {
        voiceBound = on
        for ch in [Channel.remote, .mic] {
            if let raw = followers[ch] {
                let processors = on ? [] : (rawProcessors[ch] ?? [])
                raw.queue.async { for p in raw.processors { p.reset(epoch: raw.epoch, reason: "source_view_switch") }; raw.processors = processors }
            }
            if let voice = voiceFollowers[ch] {
                let processors = on ? (voiceProcessors[ch] ?? []) : []
                voice.queue.async { for p in voice.processors { p.reset(epoch: voice.epoch, reason: "source_view_switch") }; voice.processors = processors }
            }
        }
    }

    func handle(_ c: Connection, _ m: [String: Any]) {
        if c.role == "voice_worker" { handleVoiceWorker(c, m); return }
        guard m["type"] as? String == "cmd", let id = m["id"] as? String, let name = m["name"] as? String else { return }
        let a = m["args"] as? [String: Any] ?? [:]
        func ack(_ ok: Bool, _ err: String? = nil, _ extra: [String: Any] = [:]) {
            var f = extra; f["id"] = id; f["ok"] = ok; f["err"] = err ?? NSNull(); c.send("ack", f, src: "localspeech")
        }
        func fail(_ err: String) { ack(false, err); c.send("err", ["id": id, "err": err], src: "localspeech") }
        func u64(_ k: String) -> UInt64? { (a[k] as? UInt64) ?? (a[k] as? Int).flatMap { UInt64(exactly: $0) } }
        switch name {
        case "status":
            var chans: [String: Any] = [:]
            for (ch, f) in followers { chans[ch.name] = ["epoch": f.epoch, "cursor": f.cursor, "state": "\(f.lastState)", "overruns": f.overruns, "blocks": f.blocks] }
            ack(true, nil, ["models_state": modelsState, "models_load_s": (modelsLoadS * 10).rounded() / 10, "models": models.status(), "channels": chans, "counters": counters])
        case "transcribe_span":
            guard let chName = a["channel"] as? String, let ch = channel(chName) else { fail("bad_args"); return }
            let ep: UInt64, requested0: UInt64, requested1: UInt64, inputRate: Double
            if a["view"] as? String == "raw_command" {
                // the talk key's interval comes in host time; this ring's own anchor turns it into its samples
                guard let startNs = (a["first_host_ns"] as? String).flatMap({ UInt64($0) }), let endNs = (a["end_host_ns"] as? String).flatMap({ UInt64($0) }) else { fail("bad_args"); return }
                guard let span = followers[ch]?.span(fromHostNs: startNs, toHostNs: endNs) else { fail("span_evicted"); return }
                ep = span.epoch; requested0 = span.first; requested1 = span.last; inputRate = span.rate
            } else {
                guard let e = u64("epoch"), let f = u64("first_sample"), let l = u64("last_sample"), f <= l else { fail("bad_args"); return }
                ep = e; requested0 = f; requested1 = l; inputRate = (a["sample_rate"] as? NSNumber)?.doubleValue ?? 16000
            }
            guard modelsState == "ready", models.hasTDT else { fail(modelsState == "loading" ? "loading" : "model_unavailable"); return }
            guard inputRate > 0, inputRate.isFinite else { fail("bad_sample_rate"); return }
            let s0 = UInt64((Double(requested0) * 16000 / inputRate).rounded(.down))
            let s1 = UInt64((Double(requested1 + 1) * 16000 / inputRate).rounded(.up)) - 1
            // words outside the span are dropped by the model layer
            guard let selected = a["view"] as? String == "processed" ? voiceFollowers[ch] : followers[ch] else { fail("span_evicted"); return }
            selected.heldWhenWritten(epoch: ep, first: s0, last: s1, context: LocalModel.spanContextSamples, on: ctl) { [self] held in
                guard case .samples(let audio, let first) = held else { fail("span_evicted"); return }
                guard transcribeQueued < queueBound, transcribeQueuedSamples + audio.count <= 10_000_000 else { fail("busy"); return }
                transcribeQueued += 1; transcribeQueuedSamples += audio.count; ack(true)
                work.async { [self] in
                    let r = models.transcribe(audio, firstSample: first, keep: s0...s1)
                    ctl.async { [self] in
                        transcribeQueued -= 1; transcribeQueuedSamples -= audio.count
                        switch r {
                        case .success(let (words, rtf)): counters["transcribe_ok"]! += 1; c.send("transcribe_result", ["id": id, "words": words, "rtf": rtf, "sample_rate": 16000], src: "localspeech")
                        case .failure(let e): counters["transcribe_err"]! += 1; c.send("err", ["id": id, "err": "\(e)"], src: "localspeech")
                        }
                    }
                }
            }
        case "embed":
            guard let chName = a["channel"] as? String, let ch = channel(chName), let ep = u64("epoch"), let spans = a["spans"] as? [[String: Any]] else { fail("bad_args"); return }
            guard modelsState == "ready", models.hasCAM else { fail(modelsState == "loading" ? "loading" : "model_unavailable"); return }
            guard embedQueue < 8 else { fail("busy"); return }
            var clips: [[Int16]] = []
            for sp in spans {
                guard let f0 = (sp["first_sample"] as? Int).flatMap(UInt64.init(exactly:)), let f1 = (sp["last_sample"] as? Int).flatMap(UInt64.init(exactly:)),
                      f0 <= f1, f1 - f0 + 1 >= 24_000 else { continue }   // a negative or reversed span is skipped, never a crash
                guard let x = (a["view"] as? String == "processed" ? voiceFollowers[ch] : followers[ch])?.copy(epoch: ep, first: f0, last: f1) else { fail("span_evicted"); return }
                clips.append(x)
            }
            embedQueue += 1; ack(true)
            work.async { [self] in
                let r = models.embed(clips)
                ctl.async { [self] in
                    embedQueue -= 1
                    switch r {
                    case .success(let (vec, model)):
                        counters["embed_ok"]! += 1
                        let b64 = vec.withUnsafeBufferPointer { Data(buffer: $0) }.base64EncodedString()
                        c.send("embed_result", ["id": id, "model": model, "dim": vec.count, "vec_b64": b64], src: "localspeech")
                    case .failure(let e): counters["embed_err"]! += 1; c.send("err", ["id": id, "err": "\(e)"], src: "localspeech")
                    }
                }
            }
        case "keep_voices":
            guard let call = a["call_id"] as? String, let voices = a["voices"] as? [[String: Any]], voices.count <= Self.keptVoicesMax else { fail("bad_args"); return }
            if !voices.isEmpty { keptVoices = (call, voices) } else if keptVoices?.callId == call { keptVoices = nil }
            ack(true)
        case "kept_voices":
            let kept = keptVoices.flatMap { $0.callId == a["call_id"] as? String ? $0.voices : nil }
            ack(true, nil, ["voices": kept ?? []])
        default:
            ack(false, "unknown_command")
        }
    }
    func channel(_ n: String) -> Channel? { n == "remote" ? .remote : n == "mic" ? .mic : nil }

    // MARK: voice worker (control queue)

    private func announcedLanguages() -> [String] { announcedLock.lock(); defer { announcedLock.unlock() }; return announced }
    /// The local model failed to load: it reads no language. Connected workers are dropped so they reconnect and read the new hello.
    private func withdrawLanguages() {
        announcedLock.lock(); announced = []; announcedLock.unlock()
        for peer in voicePeers.values { peer.connection.close(reason: "local_model_missing") }
    }
    private func voiceFollower(_ kind: SourceKind) -> RingFollower? { voiceFollowers[kind == .mic ? .mic : .remote] }
    /// The epoch of the local ring a follower reads now; nil before it has opened one.
    private func ringEpoch(_ kind: SourceKind) -> UInt64? {
        guard let follower = voiceFollower(kind) else { return nil }
        let epoch = follower.currentEpoch
        return epoch == 0 ? nil : epoch
    }
    private var modelState: VoiceSpanCheck.ModelState { modelsState != "ready" ? .loading : (models.hasTDT ? .ready : .missing) }

    func handleVoiceWorker(_ c: Connection, _ m: [String: Any]) {
        guard let peer = voicePeers[c.id] else { return }
        switch m["type"] as? String {
        case "views_changed":
            do {
                let message = try VoiceWire.decode(LocalViewsChanged.self, fromObject: m)
                var views = peer.views
                views.replace(message.views) { [self] kind in ringEpoch(kind) }
                voicePeers[c.id]?.views = views
                // local events go to the newest call's worker only: an older call's worker that reconnects (after a local speech
                // restart) names views of an earlier capture epoch and does not take them away
                let epoch = message.views.map(\.captureEpoch).max() ?? 0
                if let call = views.callId, epoch >= voiceCallEpoch { voiceCallId = call; voiceCallEpoch = epoch }
            } catch { Log.shared.event("voice_worker_decode_failed", ["type": "views_changed", "error": "\(error)"]) }
        case "transcribe_span":
            transcribeForWorker(c, m, peer: peer)
        case "heartbeat":
            break
        default:
            Log.shared.event("voice_worker_unknown", ["type": m["type"] as? String ?? ""])
        }
    }
    private func transcribeForWorker(_ c: Connection, _ m: [String: Any], peer: VoiceWorkerPeer) {
        func refuse(_ id: String, _ reason: String) { c.send("err", ["id": id, "err": reason], src: "localspeech") }
        let request: TranscribeSpan
        do { request = try VoiceWire.decode(TranscribeSpan.self, fromObject: m) }
        catch {
            if let id = m["id"] as? String { refuse(id, VoiceReason.decodeError.rawValue) }
            return
        }
        let kind = request.sourceRef.sourceKind
        let given = voicePeers[c.id]?.views.bound(kind) { [self] k in ringEpoch(k) }
        if let reason = VoiceSpanCheck.refusal(request, given: given, currentRingEpoch: ringEpoch(kind), model: modelState) {
            refuse(request.id, reason); return
        }
        guard let given, let follower = voiceFollower(kind) else { refuse(request.id, LocalRefusal.badView.rawValue); return }
        let s0 = UInt64(request.range.first), s1 = UInt64(request.range.endExclusive - 1)
        guard case .samples(let audio, let first) = follower.held(epoch: given.ringEpoch, first: s0, last: s1, context: LocalModel.spanContextSamples)
        else { refuse(request.id, LocalRefusal.spanEvicted.rawValue); return }
        guard transcribeQueued < queueBound, transcribeQueuedSamples + audio.count <= 10_000_000 else { refuse(request.id, LocalRefusal.busy.rawValue); return }
        transcribeQueued += 1; transcribeQueuedSamples += audio.count
        work.async { [self] in
            let result = models.transcribe(audio, firstSample: first, keep: s0...s1)
            ctl.async { [self] in
                transcribeQueued -= 1; transcribeQueuedSamples -= audio.count
                switch result {
                case .success(let (words, rtf)):
                    counters["transcribe_ok"]! += 1
                    let reply = TranscribeResult(id: request.id, sourceRef: given.ref, words: VoiceWorkerEvents.words(words), range: request.range, rtf: rtf)
                    if let fields = try? VoiceWire.object(reply) { c.send("transcribe_result", fields, src: "localspeech") }
                case .failure(let e):
                    counters["transcribe_err"]! += 1
                    Log.shared.event("voice_worker_span_failed", ["error": "\(e)"])
                    refuse(request.id, VoiceReason.recognizerDown.rawValue)
                }
            }
        }
    }
    /// A processed channel's final or speech activity, in the view each worker gave for that channel; nothing else is sent.
    private func publishToVoiceWorkers(_ type: String, _ fields: [String: Any], channel ch: Channel) {
        let kind: SourceKind = ch == .mic ? .mic : .remote
        for (id, var peer) in voicePeers {
            // the local rings outlive a call, so only the worker of the newest call hears them
            guard let view = peer.views.bound(kind, ringEpoch: { [self] k in ringEpoch(k) }), view.ref.callId == voiceCallId,
                  let message = peer.events.translate(type, fields, kind: kind, view: view) else { voicePeers[id] = peer; continue }
            voicePeers[id] = peer
            switch message {
            case .final(let final): if let object = try? VoiceWire.object(final) { peer.connection.send("asr_final", object, src: "localspeech") }
            case .vad(let vad): if let object = try? VoiceWire.object(vad) { peer.connection.send("vad", object, src: "localspeech") }
            }
        }
    }
}
