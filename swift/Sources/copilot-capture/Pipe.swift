// One channel's path from the real-time callback to its ring, with hole padding and liveness.
// The I/O callback only copies into a lock-free SPSC buffer; the worker resamples to 16 kHz int16 and writes the ring.
import AVFoundation
import CAtomics
import CopilotKit
import Foundation

final class ChannelPipe {
    let channel: Channel
    let ring: RingWriter
    let mirror: RingWriter?            // mic_raw: the raw mic; mic gets it cleaned when echo cancellation runs
    let spsc: OpaquePointer
    /// The worker waits while the sound is opened again under way: up to 3 s for a Bluetooth headset (`HeadsetRest`) and over 2 s for
    /// macOS's voice processing. What the call says meanwhile is kept here; a full queue drops it.
    static let queueSeconds = 8
    let marks: Marks
    var inRate: Double = 48_000
    private var converter: AVAudioConverter?
    private var convRate: Double = 0
    var upstreamProcessingDelayNs: UInt64 = 0
    private var conversionInputFrames: UInt64 = 0, conversionOutputFrames: UInt64 = 0
    private var conversionStartNs: UInt64 = 0, processingGeneration: UInt64 = 0
    private var scratch = [Float](repeating: 0, count: 48_000)

    // Timebase and padding: sample index tracks host time while capturing.
    var nextNs: UInt64?                // host time expected for the next input frame
    var pendingGapCause = "rebuild"
    var lastAnchorNs: UInt64 = 0
    var lastSampleNs: UInt64 = 0       // host time of ring sample `ring.writeIndex`
    // Liveness: 100 ms frames on the 16 kHz output.
    private var frameAcc = 0, frameZero = true, frameSq = 0.0
    var zeroRunStart: UInt64?          // first sample of the current all-zero run
    var zeroRunStartNs: UInt64 = 0
    var zeroWithEnergyMs = 0
    var suspectAfterAlarm = false
    var lastFrameDb = -200.0
    var lastSpeechNs: UInt64 = 0       // own detector: 100 ms RMS > −45 dBFS
    // Counters.
    var ioCycles: UInt64 = 0           // chunks taken from the callback
    var lastIoNs: UInt64 = 0
    var zeroRunMs: UInt64 = 0
    var gaps = 0, gapSamples: UInt64 = 0
    var dropUntilNs: UInt64 = 0        // test_drop_io
    var dropUntilRebuild = false       // test_drop_io until_rebuild: this channel's I/O is dead until a rebuild restarts its source
    var firstChunkAfterStart: (() -> Void)?
    var selfTestTap: ((UnsafePointer<Int16>, Int) -> Void)?

    weak var controller: Capture?
    /// Echo cancellation: the remote pipe feeds the far end, the mic pipe writes its rings in cleaned 10 ms frames.
    var aecFar: AecStage?
    var aec: AecStage?
    var aecListen: ListenEcho?
    /// The call tap's raw chunks, as taken from the callback, also go to the call's processed remote source (worker thread).
    var forward: ((UnsafePointer<Float>, Int, UInt64) -> Void)?
    /// The 16 kHz local view this channel writes too while nothing processed feeds it (no voice graph, no call): main transcribes
    /// from that view, so its words never depend on the voice graph running. Asked at every write (worker thread).
    var fallbackView: (() -> RingWriter?)?
    /// The channel's published samples (echo-cancelled when the channel cancels echo, at the ring rate), with the host time of the
    /// first: the microphone's processed source takes them while the voice graph does not feed it (worker thread).
    var published: ((UnsafePointer<Int16>, Int, UInt64) -> Void)?
    private var viewAnchorNs: UInt64 = 0
    private weak var viewWritten: RingWriter?
    private var held = [Int16](repeating: 0, count: 480), heldN = 0, heldNs: UInt64 = 0
    private var rawFrame = [Int16](repeating: 0, count: AecStage.frame)

    init(channel: Channel, ring: RingWriter, mirror: RingWriter?, marks: Marks) {
        self.channel = channel; self.ring = ring; self.mirror = mirror; self.marks = marks
        spsc = mc_spsc_create(48_000 * Self.queueSeconds, 4096)!
    }

    /// Called when the channel's source (re)starts. `continuing` = padding applies (rebuild); else a reanchor.
    func sourceStarted(rate: Double, continuing: Bool) {
        drainConverter()                   // the previous stream's retained frames, at the old rate and their own time
        inRate = rate
        processingGeneration += 1
        if !continuing { nextNs = nil }
    }

    /// Worker: drains the SPSC buffer.
    func drain() {
        var c = mc_chunk_t()
        while scratch.withUnsafeMutableBufferPointer({ mc_spsc_pop(spsc, $0.baseAddress, $0.count, &c) }) == 1 {
            let tNs = HostClock.ticksToNs(c.host_time)
            if dropUntilRebuild { continue }
            if dropUntilNs > 0 { if tNs < dropUntilNs { continue } else { dropUntilNs = 0 } }
            ioCycles += 1; lastIoNs = tNs
            if let forward { scratch.withUnsafeBufferPointer { forward($0.baseAddress!, Int(c.frames), tNs) } }
            process(frames: Int(c.frames), startNs: tNs)
            if let f = firstChunkAfterStart { firstChunkAfterStart = nil; f() }
        }
        ring.setOverruns(mc_spsc_overruns(spsc))
        ring.setIO(cycles: ioCycles, lastNs: lastIoNs)
    }

    private func process(frames: Int, startNs: UInt64) {
        if let n = nextNs {
            if startNs > n, startNs - n > 20_000_000 {           // > 20 ms hole
                let pad = Int((Double(startNs - n) * Double(ring.rate) / 1e9).rounded())
                drainConverter()
                writePadding(pad, cause: pendingGapCause, atNs: n)
                processingGeneration += 1
            }
        } else {
            // capture (re)start without padding: reanchor (what the canceller holds belongs to the run before it)
            flushHeld()
            lastSampleNs = startNs
            marks.add(channel: channel, type: "reanchor", first: ring.writeIndex, last: ring.writeIndex, cause: nil, tNs: startNs)
            ring.setAnchor(sample: ring.writeIndex, ns: startNs); lastAnchorNs = startNs
        }
        pendingGapCause = "rebuild"
        nextNs = startNs + UInt64(Double(frames) / inRate * 1e9)
        // Associate converted output with the exact input frame origin, including
        // frames retained inside the streaming converter, never callback wall time.
        let delta = (Double(conversionOutputFrames) / Double(ring.rate) - Double(conversionInputFrames) / inRate) * 1e9
        conversionStartNs = UInt64(max(0, Double(startNs) + delta))
        let out = resample(frames: frames)
        conversionInputFrames += UInt64(frames); conversionOutputFrames += UInt64(out.count)
        let bufferedNs = max(0, Double(conversionInputFrames) / inRate - Double(conversionOutputFrames) / Double(ring.rate)) * 1e9
        ring.setProcessing(delayNs: upstreamProcessingDelayNs + UInt64(bufferedNs), leadingInputFrames: UInt64(converter?.primeInfo.leadingFrames ?? 0), generation: processingGeneration,
                            sourceRate: UInt32(inRate.rounded()))
        if !out.isEmpty { out.withUnsafeBufferPointer { emit($0.baseAddress!, $0.count, sampleNs: conversionStartNs) } }
    }
    /// Converted samples into the framer/AEC stages and the rings, at the host time of their first sample.
    private func emit(_ p: UnsafePointer<Int16>, _ n: Int, sampleNs: UInt64) {
        selfTestTap?(p, n)
        aecFar?.far(p, n)
        if aec != nil { writeFrames(p, n, sampleNs: sampleNs) } else { write(p, n, sampleNs: sampleNs) }
    }

    // MARK: stream ends
    enum TailPolicy { case drain, cancel }
    private(set) var tailFramesDrained = 0, tailFramesCancelled = 0
    /// End of the current input stream. `.drain` (ordinary end, route change): the converter's retained frames are emitted at their
    /// true time, then the framer/AEC part frame is cleaned through internal padding and only its real samples are published.
    /// `.cancel` (privacy stop): both are dropped and counted, nothing more is published. Idempotent.
    func endStream(_ policy: TailPolicy) {
        if policy == .cancel {
            let buffered = Int(max(0, (Double(conversionInputFrames) * Double(ring.rate) / inRate).rounded() - Double(conversionOutputFrames)))
            tailFramesCancelled += heldN + (converter == nil ? 0 : buffered)
            heldN = 0; converter = nil; conversionInputFrames = 0; conversionOutputFrames = 0
        } else {
            drainConverter()
            flushHeld()
        }
    }
    /// The streaming converter's retained frames: flushed by end of stream, timed from the input frame they came from (the same rule
    /// as `conversionStartNs`), and trimmed to the real input it still held — the converter's own flush padding is never source.
    private func drainConverter() {
        defer { converter = nil; conversionInputFrames = 0; conversionOutputFrames = 0 }
        guard let conv = converter, conversionInputFrames > 0 else { return }
        let real = Int((Double(conversionInputFrames) * Double(ring.rate) / inRate).rounded()) - Int(conversionOutputFrames)
        guard real > 0 else { return }
        let delta = (Double(conversionOutputFrames) / Double(ring.rate) - Double(conversionInputFrames) / inRate) * 1e9
        let tailNs = UInt64(max(0, Double(nextNs ?? lastSampleNs) + delta))
        let outBuf = AVAudioPCMBuffer(pcmFormat: conv.outputFormat, frameCapacity: AVAudioFrameCount(real + 1024))!
        var err: NSError?
        _ = conv.convert(to: outBuf, error: &err) { _, status in status.pointee = .endOfStream; return nil }
        let n = min(Int(outBuf.frameLength), real)
        guard n > 0, let d = outBuf.int16ChannelData else { return }
        conversionOutputFrames += UInt64(n)
        tailFramesDrained += n
        emit(d[0], n, sampleNs: tailNs)
    }

    private func write(_ p: UnsafePointer<Int16>, _ n: Int, sampleNs: UInt64, cleaned: UnsafePointer<Int16>? = nil) {
        let first = ring.writeIndex
        ring.append(cleaned ?? p, n)
        mirror?.append(p, n)
        if let view = fallbackView?() { mirrorToView(view, cleaned ?? p, n, sampleNs: sampleNs) } else { viewWritten = nil }
        published?(cleaned ?? p, n, sampleNs)
        lastSampleNs = sampleNs
        if sampleNs >= lastAnchorNs + 1_000_000_000 {             // anchors every 1 s
            marks.add(channel: channel, type: "anchor", first: first, last: first, cause: nil, tNs: sampleNs)
            ring.setAnchor(sample: first, ns: sampleNs); lastAnchorNs = sampleNs
        }
        analyse(p, n, firstSample: first, firstNs: sampleNs)
    }

    /// The mic with echo cancellation: whole 10 ms frames, the raw one to mic_raw and the cleaned one to mic, at the time of each
    /// frame's first sample. Under a frame of samples waits for the next chunk (at most 10 ms).
    private func writeFrames(_ p: UnsafePointer<Int16>, _ n: Int, sampleNs: UInt64) {
        guard let aec else { return }
        var i = 0
        while i < n {
            if heldN == 0 { heldNs = sampleNs + UInt64(Double(i) / Double(ring.rate) * 1e9) }
            let k = min(AecStage.frame - heldN, n - i)
            held.withUnsafeMutableBufferPointer { h in for j in 0..<k { h[heldN + j] = p[i + j] } }
            heldN += k; i += k
            if heldN == AecStage.frame {
                rawFrame.withUnsafeMutableBufferPointer { r in held.withUnsafeBufferPointer { h in for j in 0..<AecStage.frame { r[j] = h[j] } } }
                held.withUnsafeMutableBufferPointer { aec.clean($0.baseAddress!); aecListen?.clean($0.baseAddress!, atNs: heldNs) }
                rawFrame.withUnsafeBufferPointer { r in held.withUnsafeBufferPointer { h in write(r.baseAddress!, AecStage.frame, sampleNs: heldNs, cleaned: h.baseAddress!) } }
                heldN = 0
            }
        }
    }
    /// The framer's part frame before a gap, a restart or the end: completed with internal zero padding, cleaned by the same
    /// canceller as every whole frame, and only its `n` real samples are published at their own time (raw to the mirror, cleaned to
    /// the ring). The padding is never source; the raw part frame is never written to the processed ring.
    func flushHeld() {
        guard heldN > 0 else { return }
        let n = heldN; heldN = 0
        if let aec {
            rawFrame.withUnsafeMutableBufferPointer { r in held.withUnsafeMutableBufferPointer { h in
                for j in 0..<AecStage.frame { r[j] = j < n ? h[j] : 0; if j >= n { h[j] = 0 } }
                aec.clean(h.baseAddress!); aecListen?.clean(h.baseAddress!, atNs: heldNs)
                write(r.baseAddress!, n, sampleNs: heldNs, cleaned: h.baseAddress!)
            } }
        } else {
            held.withUnsafeBufferPointer { write($0.baseAddress!, n, sampleNs: heldNs) }   // no framing stage holds it: already final
        }
    }

    /// The same samples into the local view, anchored on its own write index: at the first write after another writer fed it, and
    /// every second as the channel's own ring is.
    private func mirrorToView(_ view: RingWriter, _ p: UnsafePointer<Int16>, _ n: Int, sampleNs: UInt64) {
        let first = view.writeIndex
        view.append(p, n)
        if viewWritten !== view || sampleNs >= viewAnchorNs + 1_000_000_000 {
            view.setAnchor(sample: first, ns: sampleNs); viewAnchorNs = sampleNs; viewWritten = view
        }
    }

    func writePadding(_ n: Int, cause: String, atNs: UInt64) {
        guard n > 0 else { return }
        flushHeld()
        aecFar?.farSilence(n)
        closeZeroRun(endSample: ring.writeIndex)
        let first = ring.writeIndex
        ring.appendZeros(n); mirror?.appendZeros(n)
        if let view = fallbackView?(), viewWritten === view { view.appendZeros(n) }
        gaps += 1; gapSamples += UInt64(n)
        controller?.gapWritten(channel: channel, first: first, last: first + UInt64(n) - 1, cause: cause, suspect: false, tNs: atNs)
    }

    // MARK: liveness and speech detector on 100 ms frames
    private func analyse(_ p: UnsafePointer<Int16>, _ n: Int, firstSample: UInt64, firstNs: UInt64) {
        for i in 0..<n {
            let v = p[i]
            if v != 0 { frameZero = false }
            let f = Double(v) / 32768; frameSq += f * f
            frameAcc += 1
            if frameAcc == Int(ring.rate / 10) {
                let rms = (frameSq / Double(ring.rate / 10)).squareRoot()
                lastFrameDb = rms > 0 ? 20 * log10(rms) : -200
                let sampleEnd = firstSample + UInt64(i) + 1
                let nsEnd = firstNs + UInt64(Double(i + 1) / Double(ring.rate) * 1e9)
                frameDone(zero: frameZero, endSample: sampleEnd, endNs: nsEnd)
                frameAcc = 0; frameZero = true; frameSq = 0
            }
        }
    }
    private func frameDone(zero: Bool, endSample: UInt64, endNs: UInt64) {
        if lastFrameDb > -45 { lastSpeechNs = endNs }
        if zero {
            if zeroRunStart == nil { zeroRunStart = endSample >= UInt64(ring.rate / 10) ? endSample - UInt64(ring.rate / 10) : 0; zeroRunStartNs = endNs > 100_000_000 ? endNs - 100_000_000 : 0 }
            zeroRunMs += 100
            if channel == .remote, let ref = controller?.referenceDb(), ref > -60 { zeroWithEnergyMs += 100 } else { zeroWithEnergyMs = 0 }
            if channel == .remote, zeroWithEnergyMs >= 2000 {
                zeroWithEnergyMs = 0
                closeZeroRun(endSample: endSample, forceSuspect: true)
                suspectAfterAlarm = true
                controller?.livenessAlarm(zeroStartNs: zeroRunStartNs)
            }
        } else {
            closeZeroRun(endSample: endSample >= UInt64(ring.rate / 10) ? endSample - UInt64(ring.rate / 10) : 0)
            zeroWithEnergyMs = 0
            if suspectAfterAlarm && channel == .remote { controller?.remoteSoundBack() }
            suspectAfterAlarm = false
        }
    }
    /// Zero runs ≥ 2 s (or any run right after a liveness alarm) are written as suspect gaps, never as silence.
    func closeZeroRun(endSample: UInt64, forceSuspect: Bool = false) {
        guard let s = zeroRunStart else { return }
        zeroRunStart = nil
        let len = endSample > s ? endSample - s : 0
        if len >= UInt64(ring.rate) * 2 || forceSuspect || (suspectAfterAlarm && len > 0) {
            controller?.gapWritten(channel: channel, first: s, last: endSample - 1, cause: "suspect_zero", suspect: true, tNs: zeroRunStartNs)
        }
    }

    // MARK: resampling to 16 kHz int16 (AVAudioConverter on the worker, never on the I/O thread)
    private func resample(frames: Int) -> [Int16] {
        if converter == nil || convRate != inRate {
            let inF = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: inRate, channels: 1, interleaved: false)!
            let outF = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Double(ring.rate), channels: 1, interleaved: false)!
            converter = AVAudioConverter(from: inF, to: outF)
            converter?.sampleRateConverterQuality = AVAudioQuality.high.rawValue
            convRate = inRate
        }
        guard let conv = converter else { return [] }
        let inBuf = AVAudioPCMBuffer(pcmFormat: conv.inputFormat, frameCapacity: AVAudioFrameCount(frames))!
        inBuf.frameLength = AVAudioFrameCount(frames)
        scratch.withUnsafeBufferPointer { src in memcpy(inBuf.floatChannelData![0], src.baseAddress!, frames * 4) }
        let cap = AVAudioFrameCount(Double(frames) * Double(ring.rate) / inRate + 64)
        let outBuf = AVAudioPCMBuffer(pcmFormat: conv.outputFormat, frameCapacity: cap)!
        var given = false
        var err: NSError?
        _ = conv.convert(to: outBuf, error: &err) { _, status in
            if given { status.pointee = .noDataNow; return nil }
            given = true; status.pointee = .haveData; return inBuf
        }
        let n = Int(outBuf.frameLength)
        guard n > 0, let d = outBuf.int16ChannelData else { return [] }
        return Array(UnsafeBufferPointer(start: d[0], count: n))
    }

    func push(_ p: UnsafePointer<Float>?, frames: UInt32, stride: UInt32, hostTime: UInt64, injectedZero: Bool) {
        _ = mc_spsc_push(spsc, p, frames, stride, hostTime, injectedZero ? 2 : 0)
    }
    func resetQueue() { mc_spsc_reset(spsc) }
}

/// `$MC/ring/{channel}.events.jsonl` marks, with seq per file and the event's eseq when it has one.
final class Marks {
    private var handles: [Channel: FileHandle] = [:]
    private(set) var pipeWriteFailures = 0      // writes to a reader that went away, counted and dropped
    private var seq: [Channel: UInt64] = [:]
    var epoch: UInt64 = 0
    private let q = DispatchQueue(label: "mc.marks")
    init(dir: String = Paths.ring) {
        for ch in Channel.allCases {
            let p = dir + "/\(ch.name).events.jsonl"
            if !FileManager.default.fileExists(atPath: p) { FileManager.default.createFile(atPath: p, contents: nil) }
            handles[ch] = FileHandle(forWritingAtPath: p); handles[ch]?.seekToEndOfFile()
            seq[ch] = 0
        }
    }
    func add(channel: Channel, type: String, first: UInt64, last: UInt64, cause: String?, tNs: UInt64, eseq: UInt64? = nil) {
        let chans: [Channel] = channel == .mic ? [.mic, .micRaw] : [channel]
        let ep = epoch
        q.async { [self] in
            for ch in chans {
                seq[ch]! += 1
                var m: [String: Any] = ["seq": seq[ch]!, "epoch": ep, "type": type, "first_sample": first, "last_sample": last, "t_ns": tNs]
                if let cause { m["cause"] = cause }
                if let eseq { m["eseq"] = eseq }
                // a reader that went away (local speech restarting) must not stop capture: the write fails, is counted and dropped
                if let h = handles[ch], !h.writeSafely(Data((JSONLine.encode(m) + "\n").utf8)) { pipeWriteFailures += 1 }
            }
        }
    }
}
