// A clock bridge between two audio devices: a fixed nominal rate conversion, then AVAudioUnitVarispeed in its own manually rendered
// AVAudioEngine graph (no hardware node), filling a preallocated queue that the destination device's render callback consumes. The
// destination is the clock master; a slow controller follows the measured ratio of the two clocks and the FIFO level. Nothing is
// deleted, overwritten or reset to hide drift. Used for the call original (tap → headphones) and for Own (microphone → BlackHole),
// each with its own state. Worker thread only.
import AVFoundation
import CAtomics
import CopilotKit
import Foundation

final class ClockBridge {
    struct Config {
        /// Rate of the input as it arrives; changed with `setInputRate` when the source restarts at another rate.
        var inputRate: Double
        var outputRate: Double
        /// The smallest lead the controller holds; it rises to what the destination takes and what the source hands over at once.
        var leadMs: Double
        var fifoMs: Double
        var reserveMs: Double
        var anomalyLow = 0.995
        var anomalyHigh = 1.005
        var maxCorrection = 0.001
        var maxSlew = 0.0001
        var updateNs: UInt64 = 250_000_000
        /// The longest stretch the two clocks are compared over: the edges are seen a few milliseconds late, which over 20 s is less
        /// than the difference between two real clocks.
        var windowNs: UInt64 = 20_000_000_000
        /// Seconds over which the FIFO error is corrected.
        var correctionSeconds = 10.0
    }
    struct Diagnostics {
        var rate: Double, clockRatio: Double, fifoMs: Double, leadMs: Double
        var underrunFrames: UInt64, overflowEpisodes: UInt64, sourceShortfallFrames: UInt64, anomalies: UInt64
        var offsetFrames: Int64
    }
    /// Manual rendering block: the varispeed unit's render quantum, framing rather than a tunable.
    static let renderChunk: AVAudioFrameCount = 512
    /// Lead kept beyond one device pull: the input arrives in blocks and the worker runs between the pulls.
    static let pullMarginMs = 25.0
    /// How many arrivals the size of the source's blocks is read from: the middle one, so a late worker run, which sees several blocks
    /// as one, does not count.
    static let arrivalsMeasured = 9
    /// Seconds in a row the destination may go short while the input arrives in full before the bridge counts as failing.
    static let failingSeconds = 3

    let name: String
    private(set) var config: Config
    /// The destination queue: room for the largest pull a device may make, so the lead can grow while the device runs.
    let queue: OpaquePointer
    private let engine = AVAudioEngine()
    private let varispeed = AVAudioUnitVarispeed()
    private var source: AVAudioSourceNode?
    private let format: AVAudioFormat
    private var converter: AVAudioConverter?
    private var fifo: [Float]
    private var fifoRead = 0, fifoCount = 0
    private var renderBuffer: AVAudioPCMBuffer
    private var queueWritten: UInt64 = 0
    private var carry: [Float] = []
    private var rate = 1.0, clockRatio = 1.0
    private var lastUpdateNs: UInt64 = 0
    private typealias Edge = (ns: UInt64, frames: UInt64)
    private var history: [(input: Edge, output: Edge)] = []
    /// When each side last moved, and its total then.
    private var inputEdge: Edge = (0, 0), outputEdge: Edge = (0, 0)
    private var peakLevel = 0.0
    private var inputFrames: UInt64 = 0
    private var lastUnderrun: UInt64 = 0
    private var pullFrames: UInt64 = 0
    /// What arrived since the last pump, the latest arrivals, and the largest block the source was measured to hand over, at the output rate.
    private var arriving = 0, arrivals: [Int] = [], blockFrames = 0
    private var health = (startNs: UInt64(0), input: UInt64(0), underrun: UInt64(0), shortSeconds: 0)
    private(set) var overflowing = false
    private var diagnostics: Diagnostics

    /// Throws when the graph cannot be prepared (the caller reports `vpio_failed` or `route_changed`).
    init(name: String, config: Config) throws {
        self.name = name; self.config = config
        guard let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: config.outputRate, channels: 1, interleaved: false),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: Self.renderChunk) else { throw VoiceWireError("format_unsupported") }
        self.format = format; renderBuffer = buffer
        fifo = [Float](repeating: 0, count: max(1024, Int(config.outputRate * config.fifoMs / 1000)))
        let largestPull = Double(VoiceAudioHub.maximumFrames) + config.outputRate * Self.pullMarginMs / 1000
        let capacity = UInt32(max(config.outputRate * config.leadMs / 1000, largestPull) + config.outputRate * config.reserveMs / 1000)
        guard let queue = mc_voice_pcm_create(capacity + Self.renderChunk * 4, 1) else { throw VoiceWireError("queue_full") }
        self.queue = queue
        diagnostics = Diagnostics(rate: 1, clockRatio: 1, fifoMs: 0, leadMs: config.leadMs, underrunFrames: 0, overflowEpisodes: 0,
                                  sourceShortfallFrames: 0, anomalies: 0, offsetFrames: 0)
        if config.inputRate != config.outputRate {
            guard let input = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: config.inputRate, channels: 1, interleaved: false)
            else { throw VoiceWireError("format_unsupported") }
            converter = AVAudioConverter(from: input, to: format)
            converter?.sampleRateConverterQuality = AVAudioQuality.high.rawValue
        }
        let node = AVAudioSourceNode(format: format) { [unowned self] silence, _, frames, list in
            self.supply(frames: Int(frames), list: list, silence: silence)
        }
        source = node
        engine.attach(node); engine.attach(varispeed)
        engine.connect(node, to: varispeed, format: format)
        engine.connect(varispeed, to: engine.mainMixerNode, format: format)
        do {
            try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: Self.renderChunk)
            try engine.start()
        } catch {
            throw VoiceWireError("route_changed", "\(name) bridge: \(error)")
        }
        varispeed.rate = 1
    }
    /// Destroy only after the destination callback is stopped. Also runs when the initializer throws after the queue exists.
    deinit { engine.stop(); mc_voice_pcm_destroy(queue) }

    /// The source restarted at another rate: a new fixed converter; the FIFO, the queue and the controller state are kept.
    func setInputRate(_ rate: Double) {
        guard rate > 0, rate != config.inputRate else { return }
        config.inputRate = rate
        history.removeAll(); inputFrames = 0; health.input = 0; inputEdge = (0, 0)
        guard rate != config.outputRate,
              let input = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: rate, channels: 1, interleaved: false) else { converter = nil; return }
        converter = AVAudioConverter(from: input, to: format)
        converter?.sampleRateConverterQuality = AVAudioQuality.high.rawValue
    }
    /// The destination took `frames` in one callback: the lead covers the largest pull seen. A device that takes more at once than the
    /// queue is allowed to hold would otherwise find it short in every callback, however much audio waits behind it.
    func coverPull(_ frames: UInt64) {
        guard frames > pullFrames else { return }
        pullFrames = min(frames, UInt64(VoiceAudioHub.maximumFrames))
        coverBlocks()
    }
    /// The source hands its sound over in blocks, and until the next one the destination plays only what is held: the lead covers a block.
    private func coverArrival() {
        guard arriving > 0 else { return }
        arrivals.append(arriving); arriving = 0
        if arrivals.count > Self.arrivalsMeasured { arrivals.removeFirst() }
        guard arrivals.count == Self.arrivalsMeasured else { return }
        let block = min(arrivals.sorted()[Self.arrivalsMeasured / 2], VoiceAudioHub.maximumFrames)
        guard block > blockFrames else { return }
        blockFrames = block
        coverBlocks()
    }
    private func coverBlocks() {
        let pullMs = Double(pullFrames) / config.outputRate * 1000, blockMs = Double(blockFrames) / config.outputRate * 1000
        let needed = pullMs + max(Self.pullMarginMs, blockMs)
        guard needed > config.leadMs else { return }
        config.leadMs = needed; diagnostics.leadMs = needed
        Log.shared.event("voice_bridge_lead", ["bridge": name, "pull_frames": pullFrames, "block_frames": blockFrames, "lead_ms": needed])
    }
    /// The destination keeps going short although the input arrives in full: the bridge itself is losing sound. A quiet or stopped
    /// source is not counted.
    var failing: Bool { health.shortSeconds >= Self.failingSeconds }

    /// Input frames not yet in the FIFO are held here and retried first; the producer pops no more while any are held.
    var holdsRemainder: Bool { !carry.isEmpty }

    /// Admits input; whatever the FIFO cannot take yet stays held. Returns false when the FIFO is full (admission stopped).
    @discardableResult func write(_ pcm: UnsafePointer<Float>, count: Int) -> Bool {
        if !carry.isEmpty { retryCarry() }
        guard carry.isEmpty else { carry.append(contentsOf: UnsafeBufferPointer(start: pcm, count: count)); return false }
        let converted = nominal(pcm, count: count)
        inputFrames += UInt64(count); arriving += converted.count
        let accepted = push(converted)
        if accepted < converted.count { carry.append(contentsOf: converted[accepted...]); overflow(true); return false }
        return true
    }
    /// Keeps the destination queue filled to lead plus one render chunk; adjusts the rate every update interval.
    func pump(now: UInt64) {
        if !carry.isEmpty { retryCarry() }
        var status = mc_voice_pcm_status_t()
        mc_voice_pcm_status(queue, &status)
        if status.underrun_frames > lastUnderrun {
            diagnostics.underrunFrames += status.underrun_frames - lastUnderrun
            Log.shared.event("voice_bridge_underrun", ["bridge": name, "missing_frames": status.underrun_frames - lastUnderrun,
                                                        "offered_through": status.offered_frames])
            lastUnderrun = status.underrun_frames
        }
        observeHealth(now: now)
        coverArrival()
        // a pull that found too little took its time all the same: left out, every hole would make the device's clock look slow, the bridge
        // would hurry after it, drain what it holds and make the next hole
        control(now: now, consumed: status.offered_frames + status.underrun_frames, buffered: status.buffered_frames)
        let target = UInt64(config.outputRate * config.leadMs / 1000) + UInt64(Self.renderChunk)
        var buffered = status.buffered_frames
        while buffered < target, Double(fifoCount) >= Double(Self.renderChunk) * rate + Double(Self.renderChunk) {
            renderBuffer.frameLength = 0
            guard (try? engine.renderOffline(Self.renderChunk, to: renderBuffer)) == .success,
                  let data = renderBuffer.floatChannelData?[0] else { break }
            let n = Int(renderBuffer.frameLength)
            let result = mc_voice_pcm_push(queue, queueWritten, data, UInt32(n))
            guard result == 1 else { break }
            queueWritten += UInt64(n); buffered += UInt64(n)
        }
    }
    /// `offsetFrames` is the controller's error: FIFO plus destination queue against the level it holds.
    func snapshot() -> Diagnostics {
        var d = diagnostics
        d.rate = rate; d.clockRatio = clockRatio
        d.fifoMs = Double(fifoCount) / config.outputRate * 1000
        var status = mc_voice_pcm_status_t()
        mc_voice_pcm_status(queue, &status)
        d.offsetFrames = Int64((Double(fifoCount) + Double(status.buffered_frames) - heldFrames).rounded())
        return d
    }

    // MARK: private

    /// The level held across FIFO and destination queue: the lead in the queue plus the input the next render needs (one chunk, one
    /// chunk of margin).
    private var heldFrames: Double { config.outputRate * config.leadMs / 1000 + Double(2 * Self.renderChunk) }

    /// Called by the source node during `renderOffline` on this thread.
    private func supply(frames: Int, list: UnsafeMutablePointer<AudioBufferList>, silence: UnsafeMutablePointer<ObjCBool>) -> OSStatus {
        let buffers = UnsafeMutableAudioBufferListPointer(list)
        guard let out = buffers.first?.mData?.assumingMemoryBound(to: Float.self) else { return kAudioUnitErr_InvalidParameter }
        let available = min(frames, fifoCount)
        for i in 0..<available { out[i] = fifo[(fifoRead + i) % fifo.count] }
        fifoRead = (fifoRead + available) % fifo.count; fifoCount -= available
        if available < frames {
            for i in available..<frames { out[i] = 0 }
            diagnostics.sourceShortfallFrames += UInt64(frames - available)
        }
        silence.pointee = false
        return noErr
    }
    private func nominal(_ pcm: UnsafePointer<Float>, count: Int) -> [Float] {
        guard let converter else { return Array(UnsafeBufferPointer(start: pcm, count: count)) }
        guard let input = AVAudioPCMBuffer(pcmFormat: converter.inputFormat, frameCapacity: AVAudioFrameCount(count)),
              let output = AVAudioPCMBuffer(pcmFormat: format,
                                            frameCapacity: AVAudioFrameCount(Double(count) * config.outputRate / config.inputRate + 64)) else { return [] }
        input.frameLength = AVAudioFrameCount(count)
        input.floatChannelData?[0].update(from: pcm, count: count)
        var given = false
        var error: NSError?
        _ = converter.convert(to: output, error: &error) { _, status in
            if given { status.pointee = .noDataNow; return nil }
            given = true; status.pointee = .haveData; return input
        }
        guard error == nil, let data = output.floatChannelData else { return [] }
        return Array(UnsafeBufferPointer(start: data[0], count: Int(output.frameLength)))
    }
    private func push(_ samples: [Float]) -> Int {
        let room = fifo.count - fifoCount
        let n = min(room, samples.count)
        for i in 0..<n { fifo[(fifoRead + fifoCount + i) % fifo.count] = samples[i] }
        fifoCount += n
        return n
    }
    private func retryCarry() {
        let accepted = push(carry)
        carry.removeFirst(accepted)
        if carry.isEmpty { overflow(false) }
    }
    private func overflow(_ on: Bool) {
        if on && !overflowing { diagnostics.overflowEpisodes += 1; Log.shared.event("voice_bridge_overflow", ["bridge": name]) }
        overflowing = on
    }
    private func observeHealth(now: UInt64) {
        guard now >= health.startNs + 1_000_000_000 else { return }
        let arrived = Double(inputFrames - min(inputFrames, health.input)) >= config.inputRate * 0.9
        let short = health.startNs > 0 && arrived && lastUnderrun > health.underrun
        health = (now, inputFrames, lastUnderrun, short ? health.shortSeconds + 1 : 0)
    }
    /// target = clock ratio × (1 + clamp((level − lead) / correction time, ±max correction)), slewed. Both sides move in blocks (a
    /// device may take most of a tenth of a second at once), so each clock is timed from block to block, and the level is the highest
    /// of the interval; read at any other moment the blocks themselves look like a clock that runs fast and slow.
    private func control(now: UInt64, consumed: UInt64, buffered: UInt64) {
        if inputFrames != inputEdge.frames { inputEdge = (now, inputFrames) }
        if consumed != outputEdge.frames { outputEdge = (now, consumed) }
        peakLevel = max(peakLevel, Double(fifoCount) + Double(buffered))
        guard now >= lastUpdateNs + config.updateNs else { return }
        lastUpdateNs = now
        measureClocks()
        let levelError = (peakLevel - heldFrames) / config.outputRate
        peakLevel = 0
        let correction = max(-config.maxCorrection, min(config.maxCorrection, levelError / config.correctionSeconds))
        rate += max(-config.maxSlew, min(config.maxSlew, clockRatio * (1 + correction) - rate))
        varispeed.rate = Float(rate)
    }
    /// The ratio of the two clocks over the window. A ratio no pair of clocks can have means one side paused: the last good ratio
    /// stays and the measurement starts again.
    private func measureClocks() {
        guard inputEdge.ns > 0, outputEdge.ns > 0 else { return }
        history.append((inputEdge, outputEdge))
        while history.count > 1, inputEdge.ns - history[1].input.ns >= config.windowNs { history.removeFirst() }
        guard let first = history.first, inputEdge.ns - first.input.ns >= config.windowNs / 4, outputEdge.ns > first.output.ns else { return }
        let inRate = Double(inputEdge.frames - first.input.frames) / Double(inputEdge.ns - first.input.ns) / config.inputRate
        let outRate = Double(outputEdge.frames - first.output.frames) / Double(outputEdge.ns - first.output.ns) / config.outputRate
        let ratio = inRate / outRate
        guard ratio >= config.anomalyLow, ratio <= config.anomalyHigh else {
            diagnostics.anomalies += 1
            Log.shared.event("voice_bridge_clock_anomaly", ["bridge": name, "ratio": ratio])
            history.removeAll(); return
        }
        clockRatio = ratio
    }
}
