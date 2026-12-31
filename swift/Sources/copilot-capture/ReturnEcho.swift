// The return-echo stage: our BlackHole output, played by the far end and picked up by their microphone, comes back in the call tap.
// It is removed from the remote channel by a dedicated AEC3 instance whose reference is the waveform we actually emitted into
// BlackHole (Own or translated speech, and silence), never what we meant to play. It runs only when the conference uplink is known
// to be our BlackHole output; on any other route the remote channel passes through unchanged with the reason. On that route the
// channel is still left as it came until the canceller has shown that our voice does come back: where it does not, the canceller
// removes nothing of ours and silences the other person whenever both speak. Worker thread only.
import AVFoundation
import CopilotKit
import Foundation
import MCAEC3

/// What capture knows about the conference's microphone.
enum UplinkObservation: Equatable {
    case blackHole          // the call app's input device was read back and is our BlackHole device
    case physical           // the call app's input device was read back and is a physical microphone
    case unknown            // the call app's input device could not be read
}

/// The emitted BlackHole waveform on its own clock, converted to the stage's rate and cut into 10 ms frames, each stamped with the
/// host time at which it was emitted. Independent anchors, FIFO and converter state; a discontinuity starts a new epoch.
final class ReturnReferenceClock {
    struct Frame { let emissionNs: UInt64; let epoch: Int64; let samples: [Int16] }
    let rate: Int
    /// An input whose emission time deviates from the expected one by more than this restarts the converter as a new epoch.
    let discontinuityNs: UInt64
    let frameSize: Int
    private let capacityFrames: Int
    private var converter: AVAudioConverter?
    private var inputRate: Double = 0
    private var expectedInputNs: UInt64 = 0
    private var anchorNs: UInt64 = 0
    private var producedSamples: Int64 = 0
    private var partial: [Int16] = []
    private(set) var frames: [Frame] = []
    private(set) var epoch: Int64 = 0
    private(set) var dropped: UInt64 = 0

    init(rate: Int, ringSeconds: Double, discontinuityNs: UInt64) {
        self.rate = rate; frameSize = rate / 100; self.discontinuityNs = discontinuityNs
        capacityFrames = max(100, Int(ringSeconds * 100))
    }

    /// `emissionNs`: host time at which the first sample reaches BlackHole (callback time plus output latency).
    func feed(_ pcm: UnsafePointer<Float>, count: Int, inputRate rate: Double, emissionNs: UInt64) {
        guard count > 0, rate > 0 else { return }
        let gap = expectedInputNs == 0 ? 0 : (emissionNs > expectedInputNs ? emissionNs - expectedInputNs : expectedInputNs - emissionNs)
        if converter == nil || inputRate != rate || gap > discontinuityNs { restart(inputRate: rate, anchorNs: emissionNs) }
        expectedInputNs = emissionNs + UInt64(Double(count) / rate * 1e9)
        guard let converter, let input = AVAudioPCMBuffer(pcmFormat: converter.inputFormat, frameCapacity: AVAudioFrameCount(count)),
              let output = AVAudioPCMBuffer(pcmFormat: converter.outputFormat,
                                            frameCapacity: AVAudioFrameCount(Double(count) * Double(self.rate) / rate + 64)) else { return }
        input.frameLength = AVAudioFrameCount(count)
        input.floatChannelData?[0].update(from: pcm, count: count)
        var supplied = false
        var error: NSError?
        _ = converter.convert(to: output, error: &error) { _, status in
            if supplied { status.pointee = .noDataNow; return nil }
            supplied = true; status.pointee = .haveData; return input
        }
        guard error == nil, let converted = output.int16ChannelData else { restart(inputRate: rate, anchorNs: expectedInputNs); return }
        partial.append(contentsOf: UnsafeBufferPointer(start: converted[0], count: Int(output.frameLength)))
        while partial.count >= frameSize {
            let ns = anchorNs + UInt64(Double(producedSamples) / Double(self.rate) * 1e9)
            frames.append(Frame(emissionNs: ns, epoch: epoch, samples: Array(partial.prefix(frameSize))))
            partial.removeFirst(frameSize); producedSamples += Int64(frameSize)
        }
        if frames.count > capacityFrames {
            dropped += UInt64(frames.count - capacityFrames)
            frames.removeFirst(frames.count - capacityFrames)
            restart(inputRate: rate, anchorNs: expectedInputNs)
        }
    }
    private func restart(inputRate rate: Double, anchorNs ns: UInt64) {
        epoch += 1; frames.removeAll(); partial.removeAll(); producedSamples = 0; anchorNs = ns; inputRate = rate
        let input = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: rate, channels: 1, interleaved: false)
        let output = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Double(self.rate), channels: 1, interleaved: false)
        converter = input.flatMap { i in output.flatMap { AVAudioConverter(from: i, to: $0) } }
        converter?.sampleRateConverterQuality = AVAudioQuality.max.rawValue
    }
    /// Removes and returns the frames emitted no later than `captureNs`, oldest first.
    func take(emittedBy captureNs: UInt64, limit: Int) -> [Frame] {
        var out: [Frame] = []
        while out.count < limit, let first = frames.first, first.emissionNs <= captureNs { out.append(first); frames.removeFirst() }
        return out
    }
    /// Discards frames emitted before `ns` (stale after a stall); the count is returned.
    func discard(emittedBefore ns: UInt64) -> Int {
        let stale = frames.prefix { $0.emissionNs < ns }.count
        if stale > 0 { frames.removeFirst(stale); dropped += UInt64(stale) }
        return stale
    }
}

final class ReturnEcho {
    /// The stage's timing thresholds, from configuration.
    struct Timing {
        /// Reference gap that restarts the reference converter.
        let discontinuityNs: UInt64
        /// Reference older than this at a capture frame is not current: the frame passes through raw.
        let freshnessNs: UInt64
        init(_ tunables: CaptureVoiceTunables) {
            discontinuityNs = UInt64(tunables.returnDiscontinuityMs) * 1_000_000
            freshnessNs = UInt64(tunables.returnReferenceFreshnessMs) * 1_000_000
        }
    }
    /// Render frames given to the canceller per capture frame: AEC3 framing (render and capture interleaved one to one, one spare
    /// for clock drift), never a burst into its 100-frame render queue.
    static let renderFramesPerCapture = 2
    /// Echo return loss enhancement from which our voice is taken to be coming back. Calls with no return stay at 0.2 to 0.4 dB;
    /// a returned voice, even 25 dB down, passes 4 dB after some seconds of our speech and settles near 20.
    static let returnHeardDb = 3.0

    let rate: Int
    let frameSize: Int
    let filters: Int
    let reference: ReturnReferenceClock
    private let freshnessNs: UInt64
    private var stage: OpaquePointer?
    private var stageEpoch: Int64 = -1
    private var lastReferenceNs: UInt64 = 0
    private var lastReferenceEpoch: Int64 = -1
    private let eligible: Bool
    private let routeReason: String
    let routeGeneration: Int64
    private(set) var processedFrames: UInt64 = 0, bypassFrames: UInt64 = 0, renderFrames: UInt64 = 0, discontinuities: UInt64 = 0
    private var lastBypassReason = ""
    private var arrived: [Int16]
    private let lock = NSLock()
    private var published: [String: Any] = [:]

    /// `rate` must be 16, 32 or 48 kHz. `eligible` is the route decision; an ineligible stage is permanent raw pass-through.
    init?(rate: Int, filters: Int, ringSeconds: Double, timing: Timing = Timing(CaptureVoiceTunables()), eligible: Bool, reason: String,
          routeGeneration: Int64) {
        guard rate == 16_000 || rate == 32_000 || rate == 48_000 else { return nil }
        self.rate = rate; frameSize = rate / 100; self.filters = filters
        self.eligible = eligible; routeReason = reason; self.routeGeneration = routeGeneration
        freshnessNs = timing.freshnessNs
        arrived = [Int16](repeating: 0, count: rate / 100)
        reference = ReturnReferenceClock(rate: rate, ringSeconds: ringSeconds, discontinuityNs: timing.discontinuityNs)
    }
    deinit { if let stage { mc_return_aec_destroy(stage) } }

    /// The route rule: active only on a controlled uplink, our BlackHole output read back as the call app's microphone.
    static func eligibility(uplink: UplinkObservation, blackHoleRunning: Bool) -> (enabled: Bool, reason: String) {
        switch uplink {
        case .unknown: return (false, VoiceReason.returnEchoBypassed("uplink_unknown"))
        case .physical: return (false, VoiceReason.returnEchoBypassed("physical_mic"))
        case .blackHole:
            return blackHoleRunning ? (true, "") : (false, VoiceReason.returnEchoBypassed("blackhole_not_running"))
        }
    }

    /// Processes one 10 ms remote frame whose first sample originated at `originNs`, in place; returns false when it passed through
    /// raw (with the reason kept for the diagnostics). The canceller learns from every frame, also from those passed through raw.
    @discardableResult func process(_ frame: UnsafeMutablePointer<Int16>, originNs: UInt64) -> Bool {
        guard eligible else { return bypass(routeReason) }
        let stale = reference.discard(emittedBefore: originNs > freshnessNs ? originNs - freshnessNs : 0)
        if stale > 0 { resetStage() }
        if stage == nil || stageEpoch != reference.epoch { resetStage() }
        guard let stage else { return bypass(VoiceReason.returnEchoBypassed("stage_unavailable")) }
        for item in reference.take(emittedBy: originNs, limit: Self.renderFramesPerCapture) where item.epoch == stageEpoch {
            _ = item.samples.withUnsafeBufferPointer { mc_return_aec_render(stage, $0.baseAddress, Int32(frameSize)) }
            renderFrames += 1; lastReferenceNs = item.emissionNs; lastReferenceEpoch = item.epoch
        }
        guard lastReferenceEpoch == stageEpoch, lastReferenceNs > 0, originNs >= lastReferenceNs,
              originNs - lastReferenceNs <= freshnessNs else { return bypass(VoiceReason.returnEchoBypassed("reference_not_current")) }
        arrived.withUnsafeMutableBufferPointer { $0.baseAddress!.update(from: frame, count: frameSize) }
        guard mc_return_aec_capture(stage, frame, Int32(frameSize)) == 1 else { return bypass(VoiceReason.returnEchoBypassed("frame_size")) }
        guard measures(of: stage).erle >= Self.returnHeardDb else {
            arrived.withUnsafeBufferPointer { frame.update(from: $0.baseAddress!, count: frameSize) }
            return bypass(VoiceReason.returnEchoBypassed("no_return_heard"))
        }
        // the first processed frame, and the first after a bypass, change the mode the diagnostics show
        let modeChanged = processedFrames == 0 || !lastBypassReason.isEmpty
        processedFrames += 1; lastBypassReason = ""
        if modeChanged || processedFrames % 100 == 0 { publish() }
        return true
    }
    /// A real discontinuity (route, reference epoch, stale reference): a fresh canceller, raw pass-through until reference is current.
    private func resetStage() {
        if let stage { mc_return_aec_destroy(stage); discontinuities += 1 }
        stage = mc_return_aec_create(Int32(rate), Int32(filters))
        stageEpoch = reference.epoch; lastReferenceNs = 0; lastReferenceEpoch = -1
    }
    private func bypass(_ reason: String) -> Bool {
        bypassFrames += 1
        if reason != lastBypassReason || bypassFrames % 100 == 0 { lastBypassReason = reason; publish() }
        return false
    }
    private func measures(of stage: OpaquePointer) -> (erl: Double, erle: Double, delay: Int32) {
        var erl = 0.0, erle = 0.0
        var delay: Int32 = 0
        mc_return_aec_metrics(stage, &erl, &erle, &delay)
        return (erl, erle, delay)
    }
    private func publish() {
        let (erl, erle, delay) = stage.map(measures) ?? (0, 0, 0)
        let finite = { (x: Double) in x.isFinite ? (x * 10).rounded() / 10 : 0 }
        let values: [String: Any] = [
            "mode": lastBypassReason.isEmpty && eligible ? "normal_aec3" : "raw_passthrough",
            "bypass_reason": lastBypassReason, "reference_epoch": reference.epoch, "processing_rate": rate,
            "estimated_delay_ms": Int(delay), "erl_db": finite(erl), "erle_db": finite(erle),
            "processing_delay_frames": frameSize, "discontinuities": discontinuities, "route_generation": routeGeneration,
            "processed_frames": processedFrames, "bypass_frames": bypassFrames, "render_frames": renderFrames,
            "reference_dropped_frames": reference.dropped, "filters": filters, "label": "diagnostic, not a quality measure"]
        lock.lock(); published = values; lock.unlock()
    }
    /// The latest diagnostics, readable from any thread.
    func diagnostics() -> [String: Any] {
        lock.lock(); defer { lock.unlock() }
        if published.isEmpty {
            return ["mode": eligible ? "starting" : "raw_passthrough", "bypass_reason": eligible ? "" : routeReason,
                    "processing_rate": rate, "route_generation": routeGeneration, "label": "diagnostic, not a quality measure"]
        }
        return published
    }
}
