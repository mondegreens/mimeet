// Per-channel local speech: Silero VAD → an utterance (VAD start − 0.5 s … VAD end, closed 600 ms later),
// LS-EEND diarization on the remote channel. The utterance's final comes from TDT v3, which reads 25 European languages with
// no language chosen; the English streaming Nemotron gives the partials and the final only when TDT is missing or fails
// (otherwise a call in one language is written as words of another). Channel work runs on this channel's AsyncPump,
// in sample order; TDT runs on the shared `tdtPump`; positions are absolute ring samples (epoch, sample).
import AVFoundation
import CopilotKit
import FluidAudio
import Foundation

final class ChannelSpeech: ChannelProcessor, @unchecked Sendable {
    let channel: Channel
    unowned let models: Models
    let emit: (String, [String: Any]) -> Void
    let pump = AsyncPump()
    // VAD
    private var vad: VadManager?
    private var vadState: VadStreamState?
    private var vadBuf: [Float] = []
    private var vadBase: UInt64 = 0             // ring sample of the VAD stream's sample 0
    private var vadFed: UInt64 = 0
    private var speaking = false
    // ASR
    private var asr: StreamingNemotronAsrManager?
    private var preroll: [Float] = []           // last 0.5 s, so an utterance starts before the VAD fires
    private var prerollEnd: UInt64 = 0
    private var uttStart: UInt64?               // ring sample of the utterance's first fed sample
    private var uttFed: UInt64 = 0
    private var pendingEnd: UInt64?             // VAD end sample waiting for 600 ms of silence
    private var lastPartial = ""
    private var uttAudio: [Float] = []          // the open utterance's audio from uttStart, for its TDT final (at most maxUtterance)
    // Diarization
    private var diar: LSEENDDiarizer?
    private var diarBase: UInt64 = 0
    private var diarFed: UInt64 = 0
    private var diarEmitted = Set<String>()
    private var lastSilenceRun: UInt64 = 0
    private var epoch: UInt64 = 0
    var finals = 0, partials = 0, vadEvents = 0, diarSegments = 0, asrErrors = 0, tdtFinals = 0, tdtErrors = 0, tdtSkipped = 0
    /// utterances of this channel waiting for TDT; beyond `maxTdtPending` (TDT slower than speech) a final is the streaming
    /// model's, so the audio waiting is bounded (4 × 60 s at most)
    private var tdtPending = 0
    static let maxTdtPending = 4
    var predictWall: Double = 0                 // Σ model wall time (neural-engine duty estimate)

    static let onThreshold = 0.6, offThreshold = 0.45     // default 0.6; off = 0.6 − 0.15 (FluidAudio's offset)
    /// An utterance with no 300 ms pause is closed at 60 s (3.8 MB of audio) and the next one starts where it ended, so the
    /// audio kept for TDT is bounded however long someone talks without a pause (or a noise keeps the VAD on).
    static let maxUtterance = 60 * 16_000
    private var silenceRunStart: UInt64?
    private var recent: [Float] = []              // the last 3 VAD chunks, for refining the end inside a chunk
    private var recentStart: UInt64 = 0
    /// Silero decides in 256 ms chunks; the end it implies is a chunk boundary. Walk back from that boundary in 20 ms frames
    /// while a frame is below −45 dBFS (the energy floor), at most one chunk, so the end is the first non-speech sample.
    private func refineEnd(_ boundary: UInt64) -> UInt64 {
        guard boundary > recentStart else { return boundary }
        var end = boundary
        let limit = boundary > UInt64(VadManager.chunkSize) ? boundary - UInt64(VadManager.chunkSize) : 0
        while end >= limit + 320, end - 320 >= recentStart {
            let a = Int(end - 320 - recentStart)
            guard a + 320 <= recent.count else { break }
            var sq: Float = 0
            for i in a..<(a + 320) { sq += recent[i] * recent[i] }
            if 10 * log10(sq / 320 + 1e-12) >= -45 { break }
            end -= 320
        }
        return end
    }
    static let trace = ProcessInfo.processInfo.environment["LS_VAD_TRACE"] == "1"
    /// Set for the sound a translated voice may have to give way to. Used on the follower's queue only.
    private var onset: SoundOnset?
    init(channel: Channel, models: Models, tellsSounds: Bool = false, emit: @escaping (String, [String: Any]) -> Void) {
        self.channel = channel; self.models = models; self.emit = emit
        onset = tellsSounds ? SoundOnset() : nil
        let vm = models.vadModel, nd = models.nemotronDir, lu = models.lseendURL, ch = channel
        _ = pump.wait { [self] in
            if let vm { let v = VadManager(config: VadConfig(defaultThreshold: 0.6), vadModel: vm); vad = v; vadState = await v.makeStreamState() }
            if let nd {
                let m = StreamingNemotronAsrManager(requestedChunkSize: .ms1120)
                do { try await m.loadModels(from: nd); asr = m } catch { models.loadErrors["nemotron_\(ch.name)"] = "\(error)" }
            }
            if ch == .remote, let lu {
                // only each update's own frames and segments are read (below): the timeline keeps the last minute, not the whole call
                // (a whole-call timeline grows memory without bound)
                var tc = DiarizerTimelineConfig.default(numSpeakers: 7, frameDurationSeconds: 0.1); tc.maxStoredFrames = 600; tc.storeSegments = false
                do { diar = try LSEENDDiarizer(model: LSEENDModel(modelURL: lu), timelineConfig: tc) }
                catch { models.loadErrors["lseend"] = "\(error)" }
            }
            return 0
        }
    }
    var hasVAD: Bool { vad != nil }

    func status() -> [String: Any] {
        ["vad": vad != nil, "asr": asr != nil, "diar": diar != nil, "finals": finals, "tdt_finals": tdtFinals, "tdt_errors": tdtErrors, "tdt_skipped": tdtSkipped,
         "partials": partials, "vad_events": vadEvents, "diar_segments": diarSegments, "asr_errors": asrErrors, "model_wall_s": (predictWall * 100).rounded() / 100]
    }

    func process(_ x: UnsafeBufferPointer<Int16>, first: UInt64, epoch e: UInt64) {
        for edge in onset?.hear(x) ?? [] {
            switch edge {
            case .began(let at): emit("sound", ["channel": channel.name, "epoch": e, "kind": "start", "sample": first + UInt64(at)])
            case .ended(let at): emit("sound", ["channel": channel.name, "epoch": e, "kind": "end", "sample": first + UInt64(at)])
            }
        }
        let f = x.map { Float($0) / 32768 }
        pump.run { [self] in await handle(f, first: first, epoch: e) }
    }
    func reset(epoch e: UInt64, reason: String) {
        onset?.reset()
        pump.run { [self] in
            if uttStart != nil { await finishUtterance(end: uttStart! + uttFed, reason: reason) }
            if let v = vad { vadState = await v.makeStreamState() }
            // whoever was told that somebody speaks is told that this view of the sound hears them no more
            if speaking { emit("vad", ["channel": channel.name, "epoch": epoch, "kind": "end", "sample": vadBase + vadFed, "model": "silero", "reason": reason]) }
            vadBuf = []; vadFed = 0; speaking = false; silenceRunStart = nil; recent = []; preroll = []; uttStart = nil; pendingEnd = nil
            if diar != nil { diar?.reset(); diarFed = 0; diarEmitted = []; emit("diar_reset", ["channel": channel.name, "epoch": epoch, "reason": reason]) }
            epoch = e
        }
    }

    private func handle(_ f: [Float], first: UInt64, epoch e: UInt64) async {
        if e != epoch { epoch = e }
        if vadFed == 0 { vadBase = first }
        if diarFed == 0 { diarBase = first }
        let t0 = Date()
        // 1. VAD in 4096-sample (256 ms) chunks
        if let v = vad, var st = vadState {
            vadBuf.append(contentsOf: f)
            while vadBuf.count >= VadManager.chunkSize {
                let chunk = Array(vadBuf.prefix(VadManager.chunkSize)); vadBuf.removeFirst(VadManager.chunkSize)
                recent.append(contentsOf: chunk); recentStart = vadBase + vadFed + UInt64(chunk.count) - UInt64(recent.count)
                if recent.count > 3 * VadManager.chunkSize { let d = recent.count - 3 * VadManager.chunkSize; recent.removeFirst(d); recentStart += UInt64(d) }
                var seg = VadSegmentationConfig.default; seg.minSilenceDuration = 0.3; seg.speechPadding = 0
                if let r = try? await v.processStreamingChunk(chunk, state: st, config: seg) {
                    st = r.state
                    let p = Double(r.probability), c0 = vadBase + vadFed
                    if ChannelSpeech.trace { Log.shared.event("vad_prob", ["channel": channel.name, "sample": c0, "p": (p * 100).rounded() / 100]) }
                    // Our own hysteresis on Silero's probability: speech at p >= 0.6, non-speech below 0.45; the end is
                    // the first sample of a non-speech run >= 300 ms (FluidAudio's own event starts counting silence only at
                    // the end of the first quiet chunk, ~0.75 s with 256 ms chunks).
                    if p >= ChannelSpeech.onThreshold {
                        silenceRunStart = nil
                        if !speaking {
                            speaking = true; vadEvents += 1
                            emit("vad", ["channel": channel.name, "epoch": epoch, "kind": "start", "sample": c0, "model": "silero"])
                            await beginOrContinueUtterance(at: c0)
                        }
                    } else if p < ChannelSpeech.offThreshold && speaking {
                        if silenceRunStart == nil { silenceRunStart = c0 }
                        if let sr = silenceRunStart, c0 + UInt64(VadManager.chunkSize) - sr >= 4_800 {
                            speaking = false; vadEvents += 1; silenceRunStart = nil
                            let s0 = refineEnd(sr)
                            emit("vad", ["channel": channel.name, "epoch": epoch, "kind": "end", "sample": s0, "model": "silero"])
                            pendingEnd = s0
                        }
                    } else if speaking && p >= ChannelSpeech.offThreshold {
                        silenceRunStart = nil
                    }
                }
                vadFed += UInt64(VadManager.chunkSize)
            }
            vadState = st
        }
        // 2. The open utterance: keep its audio, feed the streaming model; close it 600 ms after the VAD end, or at 60 s
        if let us = uttStart {
            let from = max(first, us + uttFed)
            let skip = Int(from - first)
            if skip < f.count {
                let piece = Array(f[skip...])
                if let a = asr { await feed(a, piece) }
                uttAudio.append(contentsOf: piece)
                uttFed += UInt64(piece.count)
            }
            if let pe = pendingEnd, !speaking, us + uttFed >= pe + 9_600 { await finishUtterance(end: pe, reason: nil) }
            else if uttAudio.count >= ChannelSpeech.maxUtterance {
                let cut = us + uttFed
                await finishUtterance(end: cut, reason: "max_length")
                if speaking { await beginOrContinueUtterance(at: cut, preroll: false) }   // waiting for its end: the cut is the end
            }
        }
        // preroll
        preroll.append(contentsOf: f); if preroll.count > 8_000 { preroll.removeFirst(preroll.count - 8_000) }
        prerollEnd = first + UInt64(f.count)
        // 3. Diarization on the remote channel (reset at the first ≥ 1 s VAD silence after 50 min, hard at 58 min)
        if let d = diar {
            do {
                if let u = try d.process(samples: f, sourceSampleRate: 16_000) {
                    // who is talking, frame by frame: each finalized 100 ms frame's slot, or −1 when
                    // no slot reaches 0.5. The model looks 0.9 s ahead (conv_delay 9), so a frame arrives about a second after its audio.
                    let cr = u.chunkResult, nf = cr.finalizedFrameCount
                    if nf > 0, cr.finalizedPredictions.count >= nf, cr.finalizedPredictions.count % nf == 0 {
                        let k = cr.finalizedPredictions.count / nf
                        let slots: [Int] = (0..<nf).map { i in
                            let row = cr.finalizedPredictions[(i * k)..<((i + 1) * k)]
                            guard let mx = row.max(), mx >= 0.5, let j = row.firstIndex(of: mx) else { return -1 }
                            return j - i * k
                        }
                        emit("diar_frames", ["channel": channel.name, "epoch": epoch, "first_sample": diarBase + UInt64(cr.startFrame) * 1_600,
                                             "frame_samples": 1_600, "slots": slots])
                    }
                    for s in u.finalizedSegments {
                        let a = diarBase + UInt64(Double(s.startTime) * 16_000), b = diarBase + UInt64(Double(s.endTime) * 16_000)
                        let key = "\(s.speakerIndex):\(a)"
                        if diarEmitted.insert(key).inserted {
                            diarSegments += 1
                            emit("diar_segment", ["channel": channel.name, "epoch": epoch, "slot": s.speakerIndex, "first_sample": a,
                                                  "last_sample": b, "p_mean": (Double(s.activity) * 1000).rounded() / 1000])
                        }
                    }
                }
            } catch { asrErrors += 1 }
            diarFed += UInt64(f.count)
            let mins = Double(diarFed) / 16_000 / 60
            if (mins >= 50 && !speaking && pendingEnd != nil) || mins >= 58 {
                d.reset(); diarFed = 0; diarEmitted = []
                emit("diar_reset", ["channel": channel.name, "epoch": epoch, "reason": mins >= 58 ? "hard_58m" : "silence_after_50m"])
            }
        }
        predictWall += Date().timeIntervalSince(t0)
    }

    /// Opens an utterance up to 0.5 s before the VAD start, from the preroll (none when it continues one closed at 60 s, whose
    /// audio ends exactly at `s`).
    private func beginOrContinueUtterance(at s: UInt64, preroll withPreroll: Bool = true) async {
        pendingEnd = nil
        guard asr != nil || models.tdt != nil, uttStart == nil else { return }
        let back = withPreroll ? min(UInt64(preroll.count), min(8_000, s > 0 ? s : 0) + (prerollEnd > s ? prerollEnd - s : 0)) : 0
        uttStart = withPreroll ? prerollEnd - back : s; uttFed = 0; lastPartial = ""
        uttAudio = back > 0 ? Array(preroll.suffix(Int(back))) : []
        if let a = asr {
            await a.setPartialCallback { [weak self] text in self?.partial(text) }
            if back > 0 { await feed(a, uttAudio) }
        }
        uttFed = back
    }
    private func feed(_ a: StreamingNemotronAsrManager, _ f: [Float]) async {
        guard let fmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false),
              let b = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(f.count)) else { return }
        b.frameLength = AVAudioFrameCount(f.count)
        _ = f.withUnsafeBufferPointer { memcpy(b.floatChannelData![0], $0.baseAddress!, f.count * 4) }
        do { try await a.appendAudio(b); try await a.processBufferedAudio() } catch { asrErrors += 1 }
    }
    private func partial(_ text: String) {
        pump.run { [self] in
            guard let us = uttStart, text != lastPartial, !text.isEmpty else { return }
            lastPartial = text; partials += 1
            emit("asr_partial", ["source": "shadow", "channel": channel.name, "epoch": epoch, "first_sample": us, "last_sample": us + uttFed,
                                 "model": "nemotron_1120", "lang": "en", "text": text, "words": []])
        }
    }
    /// Closes the utterance. Its final is TDT v3's reading of the whole utterance (any of its 25 languages), run on `tdtPump`
    /// so this channel's VAD keeps going meanwhile; the streaming model's English final is used only when TDT is not loaded
    /// or fails. One final per utterance either way, in order (both pumps are serial).
    private func finishUtterance(end: UInt64, reason: String?) async {
        guard let us = uttStart else { return }
        uttStart = nil; pendingEnd = nil
        let audio = uttAudio, ep = epoch; uttAudio = []
        var shadow: (text: String, words: [[String: Any]])?
        if let a = asr {
            do {
                let (text, toks) = try await a.finishWithTokenTimings()
                shadow = (text.trimmingCharacters(in: .whitespacesAndNewlines), wordsAt(us, toks))
            } catch { asrErrors += 1 }
            await a.reset()
        }
        let fallback = shadow
        guard let t = models.tdt, !audio.isEmpty, tdtPending < ChannelSpeech.maxTdtPending else {
            if models.tdt != nil, !audio.isEmpty { tdtSkipped += 1 }
            if let fallback { emitFinal(us, end, ep, reason, fallback.text, fallback.words, model: "nemotron_1120", lang: "en") }
            return
        }
        tdtPending += 1
        models.tdtPump.run { [self] in
            let t0 = Date()
            let read: (text: String, words: [[String: Any]])?
            do {
                let minimum = ASRConstants.minimumRequiredSamples(forSampleRate: 16_000)
                let x = audio.count >= minimum ? audio : audio + [Float](repeating: 0, count: minimum - audio.count)
                var st = try TdtDecoderState()
                let r = try await t.transcribe(x, decoderState: &st)
                read = (r.text.trimmingCharacters(in: .whitespacesAndNewlines), wordsAt(us, r.tokenTimings ?? []))
            } catch { read = nil }
            let wall = Date().timeIntervalSince(t0)
            pump.run { [self] in
                tdtPending -= 1; predictWall += wall
                if let read { tdtFinals += 1; emitFinal(us, end, ep, reason, read.text, read.words, model: "tdt_v3", lang: nil) }
                else {
                    tdtErrors += 1
                    if let fallback { emitFinal(us, end, ep, reason, fallback.text, fallback.words, model: "nemotron_1120", lang: "en") }
                }
            }
        }
    }
    private func wordsAt(_ us: UInt64, _ toks: [TokenTiming]) -> [[String: Any]] {
        wordsWithConfidence(toks).map { w in
            ["w": w.w, "s0": us + UInt64(max(0, w.s0) * 16_000), "s1": us + UInt64(max(0, w.s1) * 16_000), "conf": (w.conf * 1000).rounded() / 1000]
        }
    }
    /// `lang` only when the model reads one language (TDT v3 reads many and names none).
    private func emitFinal(_ us: UInt64, _ end: UInt64, _ ep: UInt64, _ reason: String?, _ text: String, _ words: [[String: Any]], model: String, lang: String?) {
        guard !text.isEmpty else { return }
        finals += 1
        var f: [String: Any] = ["source": "shadow", "channel": channel.name, "epoch": ep, "first_sample": us, "last_sample": end,
                                "model": model, "text": text, "words": words]
        if let lang { f["lang"] = lang }
        if let reason { f["cut"] = reason }
        emit("asr_final", f)
    }
}
