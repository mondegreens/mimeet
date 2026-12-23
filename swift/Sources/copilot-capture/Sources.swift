// Audio sources feeding the pipes: the remote process tap, the mic device, and the COPILOT_TEST sources.
import AVFoundation
import AudioToolbox
import CAtomics
import CoreAudio
import CopilotKit
import Foundation

protocol AudioSource: AnyObject {
    var rate: Double { get }
    func start() -> OSStatus
    func stop()
}

/// Shared flags the real-time callbacks read without locks (test_zero_tap; Listen as: replay and duck).
final class RTFlags {
    let zeroUntilNs = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    /// Listen as: the call app's sound is muted at the tap and played by the remote IOProc instead, lower while a translation
    /// piece plays. Kept here so a rebuilt tap keeps it; cleared when the sources stop (call end, recording off).
    let replayOn = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    let duckUntilNs = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    let duckLevelBits = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    init() { zeroUntilNs.initialize(to: 0); replayOn.initialize(to: 0); duckUntilNs.initialize(to: 0); duckLevelBits.initialize(to: UInt64(Float(1).bitPattern)) }
    var zeroing: Bool { let z = mc_load_relaxed_u64(zeroUntilNs); return z != 0 && HostClock.ns() < z }
    func zero(ms: Int) { mc_store_relaxed_u64(zeroUntilNs, HostClock.ns() + UInt64(ms) * 1_000_000) }
    var replaying: Bool { mc_load_relaxed_u64(replayOn) != 0 }
    func setReplay(_ on: Bool) { mc_store_relaxed_u64(replayOn, on ? 1 : 0); if !on { mc_store_relaxed_u64(duckUntilNs, 0) } }
    /// The original at `level` for the next `ms` (the engine renews it while pieces play; it ends by itself if the engine stops).
    func duck(ms: Int, level: Float) {
        mc_store_relaxed_u64(duckLevelBits, UInt64(level.bitPattern))
        mc_store_relaxed_u64(duckUntilNs, ms > 0 ? HostClock.ns() + UInt64(ms) * 1_000_000 : 0)
    }
    /// The replay's gain now: the duck level until its deadline, else full. Real-time safe.
    var replayGain: Float {
        let u = mc_load_relaxed_u64(duckUntilNs)
        return u != 0 && HostClock.ns() < u ? Float(bitPattern: UInt32(truncatingIfNeeded: mc_load_relaxed_u64(duckLevelBits))) : 1
    }
    var duckActive: Bool { let u = mc_load_relaxed_u64(duckUntilNs); return u != 0 && HostClock.ns() < u }
}

/// The replay's last gain, owned by the remote IOProc (a ramp across each buffer, so a duck never clicks).
final class ReplayRamp { var gain: Float = 1 }

/// Remote channel: process tap (per app bundle IDs, per PIDs, or global) + private aggregate + IOProc.
final class TapSource: AudioSource {
    enum Mode { case bundles([String]), processes([AudioObjectID]), global(exclude: [AudioObjectID]) }
    let mode: Mode
    let muted: Bool
    let pipe: ChannelPipe
    let flags: RTFlags
    let outputUID: String?
    private(set) var tapID = AudioObjectID(kAudioObjectUnknown)
    private(set) var aggID = AudioObjectID(kAudioObjectUnknown)
    private var procID: AudioDeviceIOProcID?
    private(set) var desc: CATapDescription?
    private(set) var rate: Double = 48_000
    private let q = DispatchQueue(label: "mc.io.remote", qos: .userInteractive)
    var mainDeviceUID: String = ""

    private let ramp = ReplayRamp()
    /// The call original for the voice graph's clock bridge: set before start, pushed from the real-time IOProc.
    var originalQueue: OpaquePointer?
    init(mode: Mode, muted: Bool, pipe: ChannelPipe, flags: RTFlags, outputUID: String?) {
        self.mode = mode; self.muted = muted; self.pipe = pipe; self.flags = flags; self.outputUID = outputUID
    }
    /// A tap of the call app's own processes. Only such a tap is muted for Listen as: a global one would mute every app on the Mac.
    var perApp: Bool { if case .global = mode { return false }; return true }
    private var replayMute: CATapMuteBehavior { muted ? .muted : (perApp && flags.replaying ? .mutedWhenTapped : .unmuted) }

    func start() -> OSStatus {
        let d: CATapDescription
        switch mode {
        case .bundles(let ids):
            if #available(macOS 26.0, *) {
                d = CATapDescription(monoMixdownOfProcesses: [])
                d.bundleIDs = ids
                d.isProcessRestoreEnabled = true
            } else {
                d = CATapDescription(monoMixdownOfProcesses: HAL.processes().filter { ids.contains($0.bundleID) }.map(\.obj))
            }
        case .processes(let objs):
            d = CATapDescription(monoMixdownOfProcesses: objs)
        case .global(let ex):
            d = CATapDescription(monoGlobalTapButExcludeProcesses: ex)
        }
        d.name = "Mimeet call audio"
        d.isPrivate = true
        d.muteBehavior = replayMute
        desc = d
        var st = AudioHardwareCreateProcessTap(d, &tapID)
        guard st == noErr else { return st }
        var fa = HAL.addr(kAudioTapPropertyFormat)
        var asbd = AudioStreamBasicDescription(); var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        st = AudioObjectGetPropertyData(tapID, &fa, 0, nil, &size, &asbd)
        guard st == noErr else { stop(); return st }
        rate = asbd.mSampleRate
        guard let out = outputUID ?? HAL.uid(HAL.defaultDevice(input: false)) else { stop(); return -1 }
        mainDeviceUID = out
        let dict: [String: Any] = [
            kAudioAggregateDeviceNameKey: "Mimeet call audio",
            kAudioAggregateDeviceUIDKey: "io.meetingcopilot.mc.remote.\(UUID().uuidString)",
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceTapAutoStartKey: true,
            kAudioAggregateDeviceSubDeviceListKey: [],
            kAudioAggregateDeviceTapListKey: [[kAudioSubTapDriftCompensationKey: true, kAudioSubTapUIDKey: d.uuid.uuidString]],
        ]
        st = AudioHardwareCreateAggregateDevice(dict as CFDictionary, &aggID)
        guard st == noErr else { stop(); return st }
        // only a tap that can mute its app replays it (a global fallback tap during Listen as must not play the call twice)
        let pipe = self.pipe, flags = self.flags, ramp = self.ramp, mayReplay = perApp && !muted

        st = AudioDeviceCreateIOProcIDWithBlock(&procID, aggID, q) { _, inInput, inTime, outOutput, _ in
            let abl = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inInput))
            guard let last = abl.last, let data = last.mData else { return }
            let ch = UInt32(max(1, last.mNumberChannels))
            let frames = last.mDataByteSize / (4 * ch)
            let zero = flags.zeroing
            let src = data.assumingMemoryBound(to: Float.self)
            pipe.push(zero ? nil : src, frames: frames, stride: ch, hostTime: inTime.pointee.mHostTime, injectedZero: zero)
            // the call original for the voice graph's clock bridge (mono mix, preallocated queue)
            if let queue = self.originalQueue { mc_spsc_push(queue, zero ? nil : src, frames, ch, inTime.pointee.mHostTime, zero ? 2 : 0) }
            // Listen as: the tap mutes the call app, so its sound is played here, on the device the call plays to, at the duck
            // gain (ramped across the buffer). The same callback, so no buffer and no drift between the two.
            guard mayReplay, flags.replaying else { ramp.gain = 1; return }
            let target = flags.replayGain, g0 = ramp.gain
            for b in UnsafeMutableAudioBufferListPointer(outOutput) {
                guard let od = b.mData else { continue }
                let och = Int(max(1, b.mNumberChannels)), n = min(Int(b.mDataByteSize) / (4 * och), Int(frames))
                guard n > 0 else { continue }
                let o = od.assumingMemoryBound(to: Float.self), step = (target - g0) / Float(n)
                var g = g0
                for i in 0..<n {
                    g += step
                    let s = src[i * Int(ch)] * g
                    for c in 0..<och { o[i * och + c] = s }
                }
            }
            ramp.gain = target
        }
        guard st == noErr else { stop(); return st }
        st = AudioDeviceStart(aggID, procID)
        if st != noErr { stop() }
        return st
    }

    /// Exclusive VPIO handoff. This never enables the legacy replay mixer.
    func setHubMuted(_ on: Bool) -> OSStatus {
        guard perApp, tapID != kAudioObjectUnknown, let d = desc else { return -1 }
        flags.setReplay(false)
        d.muteBehavior = on ? .mutedWhenTapped : .unmuted
        var address = HAL.addr(kAudioTapPropertyDescription), ref: CATapDescription = d
        let status = withUnsafeMutablePointer(to: &ref) { AudioObjectSetPropertyData(tapID, &address, 0, nil, UInt32(MemoryLayout<CATapDescription>.size), $0) }
        if status != noErr { d.muteBehavior = .unmuted; return status }
        var readback: Unmanaged<CATapDescription>?, size = UInt32(MemoryLayout<Unmanaged<CATapDescription>?>.size)
        let readStatus = AudioObjectGetPropertyData(tapID, &address, 0, nil, &size, &readback)
        guard readStatus == noErr, let actual = readback?.takeRetainedValue(), actual.muteBehavior == d.muteBehavior else { return -1 }
        return noErr
    }

    /// Listen as on or off: mute the call app at the tap and play it from the IOProc, or back to the app playing itself.
    /// On: the replay starts before the mute, off: the unmute comes before the replay stops, so a switch never leaves a gap
    /// (at worst a few milliseconds twice). If capture dies, macOS unmutes the app by itself (the tap is no longer read).
    func setListenReplay(_ on: Bool) -> OSStatus {
        guard perApp, !muted, tapID != kAudioObjectUnknown, let d = desc else { return -1 }
        if on { flags.setReplay(true) }
        d.muteBehavior = on ? .mutedWhenTapped : .unmuted
        var a = HAL.addr(kAudioTapPropertyDescription)
        var ref: CATapDescription = d
        let st = withUnsafeMutablePointer(to: &ref) { AudioObjectSetPropertyData(tapID, &a, 0, nil, UInt32(MemoryLayout<CATapDescription>.size), $0) }
        if !on || st != noErr { flags.setReplay(false) }
        if st != noErr { d.muteBehavior = .unmuted }
        return st
    }

    /// Permission probe: rewrite the tap description; a non-zero status counts as denied/error.
    func probe() -> OSStatus {
        guard tapID != kAudioObjectUnknown, let d = desc else { return -1 }
        var a = HAL.addr(kAudioTapPropertyDescription)
        var ref: CATapDescription = d
        return withUnsafeMutablePointer(to: &ref) {
            AudioObjectSetPropertyData(tapID, &a, 0, nil, UInt32(MemoryLayout<CATapDescription>.size), $0)
        }
    }

    func stop() {
        if let p = procID { AudioDeviceStop(aggID, p); AudioDeviceDestroyIOProcID(aggID, p); procID = nil }
        if aggID != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(aggID); aggID = AudioObjectID(kAudioObjectUnknown) }
        if tapID != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tapID); tapID = AudioObjectID(kAudioObjectUnknown) }
    }
}

/// Mic channel: a HAL IOProc straight on the input device (two I/O procs, so a mic change never stops the remote one).
final class MicSource: AudioSource {
    let device: AudioObjectID
    let pipe: ChannelPipe
    private var procID: AudioDeviceIOProcID?
    private(set) var rate: Double = 48_000
    private let q = DispatchQueue(label: "mc.io.mic", qos: .userInteractive)
    init(device: AudioObjectID, pipe: ChannelPipe) { self.device = device; self.pipe = pipe }
    func start() -> OSStatus {
        if let f = HAL.inputStreamFormat(device) { rate = f.mSampleRate } else { rate = HAL.nominalRate(device) }
        let pipe = self.pipe
        var st = AudioDeviceCreateIOProcIDWithBlock(&procID, device, q) { _, inInput, inTime, _, _ in
            let abl = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inInput))
            guard let first = abl.first, let data = first.mData else { return }
            let ch = UInt32(max(1, first.mNumberChannels))
            pipe.push(data.assumingMemoryBound(to: Float.self), frames: first.mDataByteSize / (4 * ch), stride: ch,
                      hostTime: inTime.pointee.mHostTime, injectedZero: false)
        }
        guard st == noErr else { return st }
        st = AudioDeviceStart(device, procID)
        if st != noErr { stop() }
        return st
    }
    func stop() {
        if let p = procID { AudioDeviceStop(device, p); AudioDeviceDestroyIOProcID(device, p); procID = nil }
    }
}

/// COPILOT_TEST source: float chunks paced by the host clock, pushed into the same SPSC buffer as a real I/O callback (so
/// SPSC → worker → resampler → ring is the product path). Real devices differ, so the stand can set: the device rate (48 kHz
/// default; 44.1 kHz, 24 kHz and 16 kHz Bluetooth HFP exist), the callback size in frames, a burst (every `burstEveryS` the source
/// stalls 30 ms and then delivers the held chunks at once, as after a sleep or a busy moment) and a clock offset in ppm (the
/// device's clock runs that much faster than the host's, as a Bluetooth headset's does).
final class SyntheticSource: AudioSource {
    struct Shape { var rate = 48_000.0; var frames = 480; var burstEveryS = 0.0; var clockPpm = 0.0 }
    let pipe: ChannelPipe
    let hz: Double, dbfs: Double
    let flags: RTFlags?
    let shape: Shape
    var rate: Double { shape.rate }
    private var running = false
    private var thread: Thread?
    init(pipe: ChannelPipe, hz: Double, dbfs: Double, flags: RTFlags?, shape: Shape = Shape()) { self.pipe = pipe; self.hz = hz; self.dbfs = dbfs; self.flags = flags; self.shape = shape }
    func start() -> OSStatus {
        running = true
        let t = Thread { [weak self] in self?.loop() }
        t.qualityOfService = .userInteractive; t.start(); thread = t
        return noErr
    }
    func stop() { running = false; thread = nil; usleep(15_000) }
    private func loop() {
        let n = max(16, shape.frames), amp = pow(10, dbfs / 20) * 2.0.squareRoot()
        var buf = [Float](repeating: 0, count: n)
        var phase = 0.0
        var tb = mach_timebase_info_data_t(); mach_timebase_info(&tb)
        // host ticks per chunk: the chunk's duration on the device clock, shortened by the clock offset (a fast clock delivers sooner)
        let chunkNs = Double(n) / shape.rate * 1e9 / (1 + shape.clockPpm * 1e-6)
        let ticksPerChunk = UInt64(chunkNs * Double(tb.denom) / Double(tb.numer))
        let burstTicks = shape.burstEveryS > 0 ? UInt64(shape.burstEveryS * 1e9 * Double(tb.denom) / Double(tb.numer)) : 0
        let stallTicks = UInt64(30_000_000 * Double(tb.denom) / Double(tb.numer))
        var next = mach_absolute_time(), nextBurst = next + burstTicks
        while running {
            var due = next
            if burstTicks > 0, next >= nextBurst { due = next + stallTicks; nextBurst += burstTicks }
            for i in 0..<n { buf[i] = Float(amp * sin(phase)); phase += 2 * .pi * hz / shape.rate }
            phase = phase.truncatingRemainder(dividingBy: 2 * .pi)
            let zero = flags?.zeroing ?? false
            if due > next { mach_wait_until(due) }
            buf.withUnsafeBufferPointer { pipe.push(zero ? nil : $0.baseAddress, frames: UInt32(n), stride: 1, hostTime: next, injectedZero: zero) }
            next += ticksPerChunk
            if mach_absolute_time() < next { mach_wait_until(next) }
        }
    }
}

/// COPILOT_TEST pattern source: int16 = (sample index mod 32749) straight into the rings at `mult` × real time (seqlock test at
/// 200×; engine timeline test at 1×, where a vendor mock decodes each sample's ring index from the audio). Optional silence:
/// `silenceS` seconds of zeros every `silenceEveryS` seconds (index keeps counting), for tests that need pauses.
final class PatternWriter {
    let rings: [RingWriter]
    let mult: Double
    var silenceEveryS = 0.0, silenceS = 0.0
    private var running = false
    init(rings: [RingWriter], mult: Double) { self.rings = rings; self.mult = mult }
    convenience init(ring: RingWriter, mult: Double) { self.init(rings: [ring], mult: mult) }
    func start() {
        running = true
        let t = Thread { [weak self] in self?.loop() }
        t.qualityOfService = .userInteractive; t.start()
    }
    func stop() { running = false; usleep(20_000) }
    private func loop() {
        let chunk = max(16, Int(16.0 * mult))          // samples per 1 ms tick
        var buf = [Int16](repeating: 0, count: chunk)
        var tb = mach_timebase_info_data_t(); mach_timebase_info(&tb)
        let tick = UInt64(1_000_000) * UInt64(tb.denom) / UInt64(tb.numer)
        var next = mach_absolute_time()
        let period = UInt64(silenceEveryS * 16_000), quiet = UInt64(silenceS * 16_000)
        while running {
            for r in rings {
                let base = r.writeIndex
                for i in 0..<chunk {
                    let idx = base + UInt64(i)
                    buf[i] = period > 0 && idx % period >= period - quiet ? 0 : Int16(idx % 32749)
                }
                buf.withUnsafeBufferPointer { r.append($0.baseAddress!, chunk) }
            }
            next += tick; mach_wait_until(next)
        }
    }
}

/// COPILOT_TEST source: plays an audio file (any format AVAudioFile reads) into the pipe in 10 ms chunks paced by the host
/// clock, like a real I/O callback; silence after the end. Used to feed known speech to localspeech and the engine.
final class FileSource: AudioSource {
    let pipe: ChannelPipe
    private(set) var rate: Double = 48_000
    private var samples: [Float] = []
    private var running = false
    /// a test stand's long call (the hour-long soak) plays its file again and again instead of silence after its end
    private let loops = ProcessInfo.processInfo.environment["MC_TEST_FILE_LOOP"] == "1"
    init?(pipe: ChannelPipe, path: String) {
        self.pipe = pipe
        guard let f = try? AVAudioFile(forReading: URL(fileURLWithPath: path)),
              let b = AVAudioPCMBuffer(pcmFormat: f.processingFormat, frameCapacity: AVAudioFrameCount(f.length)),
              (try? f.read(into: b)) != nil, let d = b.floatChannelData else { return nil }
        rate = f.processingFormat.sampleRate
        samples = Array(UnsafeBufferPointer(start: d[0], count: Int(b.frameLength)))
    }
    var seconds: Double { Double(samples.count) / rate }
    func start() -> OSStatus {
        running = true
        let t = Thread { [weak self] in self?.loop() }
        t.qualityOfService = .userInteractive; t.start()
        return noErr
    }
    func stop() { running = false; usleep(15_000) }
    private func loop() {
        let n = Int(rate / 100)
        let zeros = [Float](repeating: 0, count: n)
        var tb = mach_timebase_info_data_t(); mach_timebase_info(&tb)
        let tick = UInt64(10_000_000) * UInt64(tb.denom) / UInt64(tb.numer)
        var next = mach_absolute_time(), pos = 0
        while running {
            if pos + n <= samples.count {
                samples.withUnsafeBufferPointer { pipe.push($0.baseAddress! + pos, frames: UInt32(n), stride: 1, hostTime: next, injectedZero: false) }
                pos += n
                if loops && pos + n > samples.count { pos = 0 }
            } else {
                zeros.withUnsafeBufferPointer { pipe.push($0.baseAddress!, frames: UInt32(n), stride: 1, hostTime: next, injectedZero: false) }
            }
            next += tick; mach_wait_until(next)
        }
    }
}
