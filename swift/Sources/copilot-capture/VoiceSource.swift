// One processed source of a call (the processed microphone, or the call tap after the return-echo stage): converted once to its
// master rate, written to the version 2 master ring with origin-time anchors, and mirrored into the 16 kHz local view. Worker thread
// only (callers hold the capture worker lock).
import AVFoundation
import CopilotKit
import Darwin
import Foundation

enum HostTicks {
    private static let timebase: mach_timebase_info_data_t = { var t = mach_timebase_info_data_t(); mach_timebase_info(&t); return t }()
    static func fromNs(_ ns: UInt64) -> UInt64 { ns &* UInt64(timebase.denom) / UInt64(timebase.numer) }
}

final class ProcessedSource {
    let kind: SourceKind
    /// An arrival deviating from the expected time by more than this is a discontinuity: a hole is padded with zeros at its true
    /// time, an early arrival re-anchors, and either gets a new processing generation, never a join.
    let gapNs: UInt64
    /// How often the ring's origin-time anchor is refreshed.
    let anchorIntervalNs: UInt64
    let localView: ChannelPipe
    private(set) var ring: VoiceRingWriter?
    private(set) var echo: ReturnEcho?
    private(set) var inputRate: Double = 0
    private(set) var masterRate: Int64 = 0
    private(set) var processingGeneration: Int64 = 0
    private(set) var upstreamDelayNs: UInt64 = 0
    private(set) var ioCycles: UInt64 = 0, lastIoNs: UInt64 = 0
    private(set) var anchor = SourceAnchor(sample: 0, hostNs: HostNs(0))
    private(set) var paddingFrames: UInt64 = 0
    private(set) var tailFramesDrained = 0, tailFramesCancelled = 0
    private var converter: AVAudioConverter?
    private var convertedIn: UInt64 = 0, convertedOut: UInt64 = 0
    private var nextOriginNs: UInt64?
    private var lastAnchorNs: UInt64 = 0
    private var held: [Int16] = []
    private var heldCount = 0, heldNs: UInt64 = 0
    private var direct: [Int16] = []
    private var floats: [Float] = []
    private var pendingDiscontinuities: [Discontinuity] = []
    private var maskGeneration: UInt64 = 0
    /// The lowest sample of this ring the voice worker holds pinned; nil when nothing is pinned.
    var pinFloor: Int64?
    /// Called before a write would overwrite samples at or above `pinFloor`, with the oldest sample the ring keeps after that write.
    var beforeOverwritingPinned: ((Int64) -> Void)?

    init(kind: SourceKind, localView: ChannelPipe, tunables: CaptureVoiceTunables = CaptureVoiceTunables()) {
        self.kind = kind; self.localView = localView
        gapNs = UInt64(tunables.sourceGapMs) * 1_000_000
        anchorIntervalNs = UInt64(tunables.sourceAnchorIntervalMs) * 1_000_000
    }

    /// Starts writing into `ring` from input at `inputRate`; `upstreamDelayNs` is the processing delay before this stage (VPIO).
    /// The master rate is the ring's rate; an input at another rate is converted explicitly.
    func begin(ring: VoiceRingWriter, inputRate: Double, upstreamDelayNs: UInt64, echo: ReturnEcho?) {
        endStream(drain: true)
        self.ring = ring; self.inputRate = inputRate; masterRate = ring.sampleRate; self.upstreamDelayNs = upstreamDelayNs
        self.echo = echo
        held = [Int16](repeating: 0, count: Int(masterRate / 100)); heldCount = 0
        nextOriginNs = nil
        bumpGeneration()
        localView.nextNs = nil
        ring.setState(.capturing, enabled: true)
    }
    /// The route changed under the same ring (new input rate, new echo decision): tails drained, new processing generation.
    func reconfigure(inputRate: Double, upstreamDelayNs: UInt64, echo: ReturnEcho?) {
        guard let ring else { return }
        endStream(drain: true)
        self.inputRate = inputRate; self.upstreamDelayNs = upstreamDelayNs; self.echo = echo
        held = [Int16](repeating: 0, count: Int(masterRate / 100)); heldCount = 0
        bumpGeneration()
        ring.setState(.capturing, enabled: true)
    }
    func stop(state: VoiceRingState) { ring?.setState(state, enabled: state != .off) }
    func detach() -> VoiceRingWriter? { let r = ring; ring = nil; echo = nil; return r }

    /// Origin-timed input: `originNs` is the host time at which the first sample's sound arrived. `maskGeneration` is the newest
    /// command interval applied to these samples.
    func accept(_ pcm: UnsafePointer<Float>, count: Int, originNs: UInt64, maskGeneration mask: UInt64 = 0) {
        guard let ring, count > 0, inputRate > 0 else { return }
        ioCycles += 1; lastIoNs = originNs
        if mask > maskGeneration { maskGeneration = mask; ring.setCommandMaskGeneration(mask) }
        if let expected = nextOriginNs {
            if originNs > expected, originNs - expected > gapNs {
                drainConverter(); flushHeld()
                let pad = Int((Double(originNs - expected) * Double(masterRate) / 1e9).rounded())
                writeZeros(pad, atNs: expected)
                bumpGeneration()
            } else if expected > originNs, expected - originNs > gapNs {
                drainConverter(); flushHeld()
                bumpGeneration()
                reanchor(originNs)
            }
        } else {
            reanchor(originNs)
        }
        nextOriginNs = originNs + UInt64(Double(count) / inputRate * 1e9)
        let firstOutNs = UInt64(max(0, Double(originNs) + (Double(convertedOut) / Double(masterRate) - Double(convertedIn) / inputRate) * 1e9))
        convert(pcm, count: count)
        if !direct.isEmpty { direct.withUnsafeBufferPointer { emit($0.baseAddress!, $0.count, firstNs: firstOutNs) } }
        ring.setProcessing(delayNs: processingDelayNs, leadingFrames: UInt64(converter?.primeInfo.leadingFrames ?? 0),
                           generation: processingGeneration)
        ring.setIO(cycles: ioCycles, lastNs: lastIoNs, overruns: 0)
    }
    /// End of the current input stream. Drain: the converter's retained frames are published at their true time and the echo
    /// stage's part frame is completed with internal padding, of which only the real samples are published. Cancel: both are
    /// dropped and counted.
    func endStream(drain: Bool) {
        if drain { drainConverter(); flushHeld() }
        else {
            let buffered = converter == nil ? 0 : max(0, Int((Double(convertedIn) * Double(masterRate) / inputRate).rounded()) - Int(convertedOut))
            tailFramesCancelled += heldCount + buffered
            heldCount = 0; converter = nil; convertedIn = 0; convertedOut = 0
        }
        nextOriginNs = nil
        localView.drain()
        localView.endStream(drain ? .drain : .cancel)
    }

    /// Processing delay of the master view: upstream processing, plus frames retained in the converter, plus the echo framing.
    var processingDelayNs: UInt64 {
        let buffered = inputRate > 0 ? max(0, Double(convertedIn) / inputRate - Double(convertedOut) / Double(max(1, masterRate))) : 0
        let framing = echo == nil ? 0 : 10_000_000
        return upstreamDelayNs + UInt64(buffered * 1e9) + UInt64(framing)
    }
    var lastSample: Int64 { Int64(ring?.writeIndex ?? 0) }

    /// The processed sample whose sound arrived at `originNs` (may lie ahead of the write index). With no stream running, before its first
    /// sound or after a device change, the next sound follows the last written sample whenever it comes, and the anchor says nothing of it.
    func sample(atOriginNs ns: UInt64) -> Int64 {
        guard masterRate > 0, nextOriginNs != nil else { return lastSample }
        let delta = (Double(ns) - Double(anchor.hostNs.value)) * Double(masterRate) / 1e9
        return max(0, anchor.sample + Int64(delta.rounded(.down)))
    }
    /// New processing generations since the last call, for `views_changed`.
    func takeDiscontinuities() -> [Discontinuity] { defer { pendingDiscontinuities.removeAll() }; return pendingDiscontinuities }

    func masterRef(callId: String, captureInstance: String, sourceGeneration: Int64, rawMap: RawMap?) -> SourceRef? {
        guard let ring else { return nil }
        let format = PCMFormat(sampleRate: masterRate, channels: 1, encoding: .s16le)
        return SourceRef(callId: callId, captureInstance: captureInstance, sourceKind: kind, sourceGeneration: sourceGeneration,
                         captureEpoch: ring.captureEpoch, processingGeneration: processingGeneration,
                         viewId: SourceRef.viewId(kind: kind, role: .processed, encoding: .s16le, rate: masterRate),
                         sampleRate: masterRate, format: format, captureRate: Int64(inputRate.rounded()),
                         hostAnchorId: SourceRef.hostAnchorId(captureInstance: captureInstance, captureEpoch: ring.captureEpoch, kind: kind),
                         anchor: anchor, processingDelayFrames: Int64(Double(processingDelayNs) * Double(masterRate) / 1e9),
                         resamplerDelayFrames: 0, parentViewId: nil, rawMap: rawMap)
    }
    /// The 16 kHz local view, converted from the master.
    func localRef(callId: String, captureInstance: String, sourceGeneration: Int64) -> SourceRef? {
        guard let master = masterRef(callId: callId, captureInstance: captureInstance, sourceGeneration: sourceGeneration, rawMap: nil) else { return nil }
        let rate = Int64(localView.ring.rate)
        let mapping = localView.ring.sourceMapping
        let anchorSample = Int64(mapping["anchor_sample"] as? UInt64 ?? 0), anchorNs = mapping["anchor_ns"] as? UInt64 ?? 0
        let resampler = Int64(Double(localView.upstreamProcessingDelayNs) * Double(rate) / 1e9)
        return SourceRef(callId: callId, captureInstance: captureInstance, sourceKind: kind, sourceGeneration: sourceGeneration,
                         captureEpoch: master.captureEpoch, processingGeneration: processingGeneration,
                         viewId: SourceRef.viewId(kind: kind, role: .converted, encoding: .s16le, rate: rate), sampleRate: rate,
                         format: PCMFormat(sampleRate: rate, channels: 1, encoding: .s16le), captureRate: master.captureRate,
                         hostAnchorId: master.hostAnchorId, anchor: SourceAnchor(sample: anchorSample, hostNs: HostNs(anchorNs)),
                         processingDelayFrames: Int64(Double(processingDelayNs) * Double(rate) / 1e9), resamplerDelayFrames: resampler,
                         parentViewId: master.viewId, rawMap: nil)
    }

    // MARK: private

    private func bumpGeneration() {
        processingGeneration += 1
        pendingDiscontinuities.append(Discontinuity(sourceKind: kind, processingGeneration: processingGeneration, atSample: lastSample))
        localView.sourceStarted(rate: Double(max(1, masterRate)), continuing: true)
    }
    private func reanchor(_ ns: UInt64) {
        guard let ring else { return }
        anchor = SourceAnchor(sample: Int64(ring.writeIndex), hostNs: HostNs(ns))
        ring.setAnchor(sample: ring.writeIndex, hostNs: ns); lastAnchorNs = ns
    }
    /// Input to master-rate int16 in `direct`; the converter keeps its phase across chunks.
    private func convert(_ pcm: UnsafePointer<Float>, count: Int) {
        direct.removeAll(keepingCapacity: true)
        if Int64(inputRate.rounded()) == masterRate {
            for i in 0..<count { direct.append(Int16(max(-32768, min(32767, (pcm[i] * 32768).rounded())))) }
            return
        }
        if converter == nil {
            guard let input = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: inputRate, channels: 1, interleaved: false),
                  let output = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Double(masterRate), channels: 1, interleaved: false)
            else { return }
            converter = AVAudioConverter(from: input, to: output)
            converter?.sampleRateConverterQuality = AVAudioQuality.high.rawValue
        }
        guard let converter, let inBuffer = AVAudioPCMBuffer(pcmFormat: converter.inputFormat, frameCapacity: AVAudioFrameCount(count)),
              let outBuffer = AVAudioPCMBuffer(pcmFormat: converter.outputFormat,
                                               frameCapacity: AVAudioFrameCount(Double(count) * Double(masterRate) / inputRate + 64)) else { return }
        inBuffer.frameLength = AVAudioFrameCount(count)
        inBuffer.floatChannelData?[0].update(from: pcm, count: count)
        var given = false
        var error: NSError?
        _ = converter.convert(to: outBuffer, error: &error) { _, status in
            if given { status.pointee = .noDataNow; return nil }
            given = true; status.pointee = .haveData; return inBuffer
        }
        convertedIn += UInt64(count)
        guard error == nil, let data = outBuffer.int16ChannelData else { return }
        let n = Int(outBuffer.frameLength)
        convertedOut += UInt64(n)
        direct.append(contentsOf: UnsafeBufferPointer(start: data[0], count: n))
    }
    /// The converter's retained frames, flushed at end of stream and trimmed to the real input it still held.
    private func drainConverter() {
        defer { converter = nil; convertedIn = 0; convertedOut = 0 }
        guard let converter, convertedIn > 0 else { return }
        let real = Int((Double(convertedIn) * Double(masterRate) / inputRate).rounded()) - Int(convertedOut)
        guard real > 0, let outBuffer = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: AVAudioFrameCount(real + 1024)) else { return }
        let tailNs = UInt64(max(0, Double(nextOriginNs ?? lastIoNs) - Double(real) / Double(masterRate) * 1e9))
        var error: NSError?
        _ = converter.convert(to: outBuffer, error: &error) { _, status in status.pointee = .endOfStream; return nil }
        let n = min(Int(outBuffer.frameLength), real)
        guard error == nil, n > 0, let data = outBuffer.int16ChannelData else { return }
        tailFramesDrained += n
        emit(data[0], n, firstNs: tailNs)
    }
    /// Master-rate samples into the echo stage (whole 10 ms frames) or straight to the ring.
    private func emit(_ pcm: UnsafePointer<Int16>, _ count: Int, firstNs: UInt64) {
        guard count > 0 else { return }
        guard let echo else { write(pcm, count, firstNs: firstNs); return }
        var i = 0
        while i < count {
            if heldCount == 0 { heldNs = firstNs + UInt64(Double(i) / Double(masterRate) * 1e9) }
            let take = min(echo.frameSize - heldCount, count - i)
            held.withUnsafeMutableBufferPointer { h in h.baseAddress!.advanced(by: heldCount).update(from: pcm + i, count: take) }
            heldCount += take; i += take
            if heldCount == echo.frameSize {
                held.withUnsafeMutableBufferPointer { h in
                    echo.process(h.baseAddress!, originNs: heldNs)
                    write(h.baseAddress!, heldCount, firstNs: heldNs)
                }
                heldCount = 0
            }
        }
    }
    /// The echo stage's part frame before a gap, a route change or the end: completed with internal zero padding and processed like
    /// every whole frame; only its real samples are published at their own time. The padding is never source.
    private func flushHeld() {
        guard heldCount > 0, let echo else { heldCount = 0; return }
        let real = heldCount
        heldCount = 0
        held.withUnsafeMutableBufferPointer { h in
            for j in real..<echo.frameSize { h[j] = 0 }
            echo.process(h.baseAddress!, originNs: heldNs)
            write(h.baseAddress!, real, firstNs: heldNs)
        }
        tailFramesDrained += real
    }
    private func write(_ pcm: UnsafePointer<Int16>, _ count: Int, firstNs: UInt64) {
        guard let ring else { return }
        let first = ring.writeIndex
        let oldestKept = Int64(first) + Int64(count) - Int64(ring.capacity)
        if let floor = pinFloor, oldestKept > floor { beforeOverwritingPinned?(oldestKept) }
        ring.append(pcm, count)
        if firstNs >= lastAnchorNs + anchorIntervalNs {
            anchor = SourceAnchor(sample: Int64(first), hostNs: HostNs(firstNs))
            ring.setAnchor(sample: first, hostNs: firstNs); lastAnchorNs = firstNs
        }
        if floats.count < count { floats = [Float](repeating: 0, count: count) }
        for i in 0..<count { floats[i] = Float(pcm[i]) / 32768 }
        floats.withUnsafeBufferPointer {
            localView.push($0.baseAddress, frames: UInt32(count), stride: 1, hostTime: HostTicks.fromNs(firstNs), injectedZero: false)
        }
        localView.drain()
    }
    private func writeZeros(_ count: Int, atNs: UInt64) {
        guard count > 0 else { return }
        let zeros = [Int16](repeating: 0, count: min(count, Int(masterRate)))
        var left = count, ns = atNs
        while left > 0 {
            let n = min(left, zeros.count)
            zeros.withUnsafeBufferPointer { write($0.baseAddress!, n, firstNs: ns) }
            left -= n; ns += UInt64(Double(n) / Double(masterRate) * 1e9)
        }
        paddingFrames += UInt64(count)
    }
}
