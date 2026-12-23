// copilot-voiceout: plays the English voice into the virtual microphone the call app listens to.
//   copilot-voiceout play --device <uid> [--played <file>]   frames on stdin (A, E, C, Q: see runProtocol), JSON lines on stdout;
//                                            with --played (the Listen-as player) what it plays goes to <file> for capture's echo canceller
//   copilot-voiceout tone --device <uid> [--seconds 2]   a quiet 440 Hz tone: the free check that the device path works
//   copilot-voiceout devices                  output devices as JSON (uid, name, transport, rate, channels)
//   copilot-voiceout loopcheck --device <uid>  write a tone into the device, read it back from its input (free device proof)
//   copilot-voiceout record --device <uid> --out F.wav [--seconds 30]   what the call app hears from the device, as a WAV
//   copilot-voiceout selftest                 the buffer and resampler checks, no device
// Output only: it never opens a microphone, so it needs no microphone permission. `play` exits on Q, on stdin EOF (its writer is
// gone) or when the device disappears.
import AVFoundation
import CAtomics
import CopilotKit
import CoreAudio
import Foundation

setvbuf(stdout, nil, _IOLBF, 0)
signal(SIGPIPE, SIG_IGN)
func say(_ o: [String: Any]) {
    if let d = try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]), let s = String(data: d, encoding: .utf8) { print(s) }
}
func arg(_ name: String) -> String? { let a = CommandLine.arguments; if let i = a.firstIndex(of: name), i + 1 < a.count { return a[i + 1] }; return nil }

// MARK: Core Audio helpers
func addr(_ s: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: s, mScope: scope, mElement: kAudioObjectPropertyElementMain)
}
func cfString(_ obj: AudioObjectID, _ sel: AudioObjectPropertySelector) -> String? {
    var a = addr(sel); var v: Unmanaged<CFString>?; var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    guard AudioObjectGetPropertyData(obj, &a, 0, nil, &size, &v) == noErr, let s = v?.takeRetainedValue() else { return nil }
    return s as String
}
func devices() -> [AudioObjectID] {
    var a = addr(kAudioHardwarePropertyDevices); var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &size) == noErr, size > 0 else { return [] }
    var out = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &size, &out) == noErr else { return [] }
    return out
}
func outputFormat(_ d: AudioObjectID) -> AudioStreamBasicDescription? {
    var a = addr(kAudioDevicePropertyStreams, kAudioObjectPropertyScopeOutput); var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(d, &a, 0, nil, &size) == noErr, size > 0 else { return nil }
    var streams = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(d, &a, 0, nil, &size, &streams) == noErr, let s = streams.first else { return nil }
    var fa = addr(kAudioStreamPropertyVirtualFormat); var f = AudioStreamBasicDescription(); var fs = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
    return AudioObjectGetPropertyData(s, &fa, 0, nil, &fs, &f) == noErr ? f : nil
}
func transport(_ d: AudioObjectID) -> String {
    var a = addr(kAudioDevicePropertyTransportType); var v: UInt32 = 0; var size = UInt32(MemoryLayout<UInt32>.size)
    _ = AudioObjectGetPropertyData(d, &a, 0, nil, &size, &v)
    switch v { case kAudioDeviceTransportTypeVirtual: return "virtual"; case kAudioDeviceTransportTypeBuiltIn: return "builtin"
    case kAudioDeviceTransportTypeAggregate: return "aggregate"; case kAudioDeviceTransportTypeBluetooth, kAudioDeviceTransportTypeBluetoothLE: return "bluetooth"
    case kAudioDeviceTransportTypeUSB: return "usb"; default: return "other" }
}
func device(uid: String) -> AudioObjectID? { devices().first { cfString($0, kAudioDevicePropertyDeviceUID) == uid } }

// MARK: the player
final class Player {
    let dev: AudioObjectID; let rate: Double; let channels: Int
    let jb: JitterBuffer
    private var proc: AudioDeviceIOProcID?
    private let q = DispatchQueue(label: "mc.voiceout.io", qos: .userInteractive)
    private let scratch: UnsafeMutablePointer<Float>
    /// Listen as: every output cycle's samples and the host time they go out, for capture's echo canceller (nil: not kept)
    let playedQ: OpaquePointer?
    init?(uid: String, keepPlayed: Bool = false) {
        guard let d = device(uid: uid), let f = outputFormat(d) else { return nil }
        guard f.mFormatID == kAudioFormatLinearPCM, f.mFormatFlags & kAudioFormatFlagIsFloat != 0, f.mBitsPerChannel == 32 else { return nil }
        dev = d; rate = f.mSampleRate; channels = Int(max(1, f.mChannelsPerFrame))
        jb = JitterBuffer(capacity: Int(rate * 30), prebuffer: Int(rate * 0.12))
        scratch = .allocate(capacity: 16384)
        playedQ = keepPlayed ? mc_spsc_create(Int(rate * 2), 2048) : nil
    }
    func start() -> OSStatus {
        let jb = self.jb, scratch = self.scratch, playedQ = self.playedQ
        var st = AudioDeviceCreateIOProcIDWithBlock(&proc, dev, q) { _, _, _, outOutput, inOutputTime in
            let abl = UnsafeMutableAudioBufferListPointer(outOutput)
            guard let first = abl.first else { return }
            let ch = Int(max(1, first.mNumberChannels))
            let frames = min(16384, Int(first.mDataByteSize) / (4 * ch))
            jb.read(into: scratch, frames)
            for b in abl {
                guard let data = b.mData else { continue }
                let p = data.assumingMemoryBound(to: Float.self); let bc = Int(max(1, b.mNumberChannels))
                let n = min(frames, Int(b.mDataByteSize) / (4 * bc))
                for i in 0..<n { let v = scratch[i]; for c in 0..<bc { p[i * bc + c] = v } }
            }
            if let pq = playedQ { _ = mc_spsc_push(pq, scratch, UInt32(frames), 1, inOutputTime.pointee.mHostTime, 0) }
        }
        guard st == noErr else { return st }
        st = AudioDeviceStart(dev, proc)
        return st
    }
    func stop() { if let p = proc { AudioDeviceStop(dev, p); AudioDeviceDestroyIOProcID(dev, p); proc = nil } }
}

func readExactly(_ n: Int) -> Data? {
    var out = Data(); out.reserveCapacity(n)
    while out.count < n {
        let d = FileHandle.standardInput.readData(ofLength: n - out.count)
        if d.isEmpty { return nil }
        out.append(d)
    }
    return out
}

/// The system output device's UID (where the Mac plays sound now: the headphones when they are worn).
func defaultOutputUID() -> String? {
    var a = addr(kAudioHardwarePropertyDefaultOutputDevice); var d = AudioObjectID(0); var size = UInt32(MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &size, &d) == noErr, d != 0 else { return nil }
    return cfString(d, kAudioDevicePropertyDeviceUID)
}

/// Listen as: moves what the player played from its real-time queue to the shared file at 16 kHz, every 10 ms, on its own
/// thread. The same converter capture uses for the mic, so the canceller compares like with like.
func keepPlayed(_ player: Player, path: String) {
    guard let q = player.playedQ, let out = PlayedBuffer(path: path, writer: true) else { say(["event": "error", "why": "played_file"]); return }
    Thread.detachNewThread {
        let inF = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: player.rate, channels: 1, interleaved: false)!
        let outF = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: false)!
        guard let conv = AVAudioConverter(from: inF, to: outF) else { return }
        let cap = Int(player.rate * 2)
        let buf = UnsafeMutablePointer<Float>.allocate(capacity: cap)
        var c = mc_chunk_t()
        while true {
            while mc_spsc_pop(q, buf, cap, &c) == 1 {
                let n = Int(c.frames)
                guard n > 0, let inBuf = AVAudioPCMBuffer(pcmFormat: inF, frameCapacity: AVAudioFrameCount(n)),
                      let outBuf = AVAudioPCMBuffer(pcmFormat: outF, frameCapacity: AVAudioFrameCount(Double(n) * 16_000 / player.rate + 64)) else { continue }
                inBuf.frameLength = AVAudioFrameCount(n); memcpy(inBuf.floatChannelData![0], buf, n * 4)
                var given = false, err: NSError?
                _ = conv.convert(to: outBuf, error: &err) { _, st in if given { st.pointee = .noDataNow; return nil }; given = true; st.pointee = .haveData; return inBuf }
                if outBuf.frameLength > 0, let d = outBuf.int16ChannelData { out.append(d[0], Int(outBuf.frameLength), firstNs: HostClock.ticksToNs(c.host_time)) }
            }
            usleep(10_000)
        }
    }
}

func runPlay(uid requested: String) -> Never {
    // `--device default` (the reverse translation): the system output, followed: when it
    // changes the player says so and exits, and the engine starts it again on the new output. Never a virtual device: that would
    // put the translation for the person's ears into a call app's microphone.
    let follow = requested == "default"
    let uid = follow ? (defaultOutputUID() ?? "") : requested
    if follow, let d = device(uid: uid), transport(d) == "virtual" { say(["event": "error", "why": "default_is_virtual", "device": uid]); exit(3) }
    let played = arg("--played")
    guard let player = Player(uid: uid, keepPlayed: played != nil) else { say(["event": "error", "why": "no_device", "device": uid]); exit(3) }
    if follow {
        var da = addr(kAudioHardwarePropertyDefaultOutputDevice)
        AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &da, DispatchQueue.main) { _, _ in
            if defaultOutputUID() != uid { player.jb.signalStop(); say(["event": "device_gone", "why": "default_changed"]); exit(5) }
        }
    }
    let st = player.start()
    guard st == noErr else { say(["event": "error", "why": "start_failed", "osstatus": Int(st)]); exit(4) }
    if let played { keepPlayed(player, path: played) }
    // the device going away (BlackHole removed, Core Audio restarted): say so and stop; the engine shows it
    var alive = addr(kAudioDevicePropertyDeviceIsAlive)
    AudioObjectAddPropertyListenerBlock(player.dev, &alive, DispatchQueue.main) { _, _ in
        var a = addr(kAudioDevicePropertyDeviceIsAlive); var v: UInt32 = 1; var size = UInt32(MemoryLayout<UInt32>.size)
        if AudioObjectGetPropertyData(player.dev, &a, 0, nil, &size, &v) != noErr || v == 0 { player.jb.signalStop(); say(["event": "device_gone"]); exit(5) }
    }
    say(["event": "ready", "device": uid, "rate": player.rate, "channels": player.channels, "transport": transport(player.dev)])
    let sigSrc = DispatchSource.makeSignalSource(signal: SIGTERM, queue: DispatchQueue.main)
    signal(SIGTERM, SIG_IGN)
    sigSrc.setEventHandler { player.jb.signalStop(); player.stop(); exit(0) }
    sigSrc.resume()
    let stats = DispatchSource.makeTimerSource(queue: DispatchQueue.main)
    stats.schedule(deadline: .now() + 0.25, repeating: 0.25)
    stats.setEventHandler {
        say(["event": "stats", "buffered_ms": Int(Double(player.jb.buffered) / player.rate * 1000), "underruns": player.jb.underruns,
             "played_ms": Int(Double(player.jb.played) / player.rate * 1000), "dropped_ms": Int(Double(player.jb.droppedSamples) / player.rate * 1000)])
    }
    stats.resume()
    // Protocol reader is independent of the backpressured audio writer: C/Q/EOF cannot sit behind a full jitter ring.
    let writer = DispatchQueue(label: "mc.voiceout.writer")
    Thread.detachNewThread {
        runProtocol(read: readExactly, jb: player.jb, rate: player.rate, writer: writer) { code in player.stop(); exit(code) }
    }
    dispatchMain()
}

func runTone(uid: String, seconds: Double) -> Never {
    guard let player = Player(uid: uid) else { say(["event": "error", "why": "no_device", "device": uid]); exit(3) }
    let n = Int(player.rate * seconds)
    var tone = [Float](repeating: 0, count: n)
    for i in 0..<n { tone[i] = 0.1 * sin(2 * .pi * 440 * Double(i) / player.rate).f }
    player.jb.write(tone); player.jb.markEnd()
    let st = player.start()
    guard st == noErr else { say(["event": "error", "why": "start_failed", "osstatus": Int(st)]); exit(4) }
    let t0 = Date()
    while player.jb.buffered > 0 && Date().timeIntervalSince(t0) < seconds + 3 { usleep(20_000) }
    usleep(100_000); player.stop()
    say(["event": "tone_done", "device": uid, "played_ms": Int(Double(player.jb.played) / player.rate * 1000), "underruns": player.jb.underruns])
    exit(0)
}
extension Double { var f: Float { Float(self) } }

/// `record`: what the call app would hear from the device's input, kept as a 16-bit mono WAV (used by the end-to-end check
/// it). Stops after --seconds. Needs the microphone permission of the app that runs it.
func runRecord(uid: String, out: String, seconds: Double) -> Never {
    guard let dev = device(uid: uid), let f = outputFormat(dev) else { say(["event": "error", "why": "no_device", "device": uid]); exit(3) }
    let rate = f.mSampleRate, total = Int(rate * seconds)
    let buf = UnsafeMutablePointer<Int16>.allocate(capacity: total); buf.initialize(repeating: 0, count: total)
    final class Pos { var n = 0 }
    let pos = Pos()
    var proc: AudioDeviceIOProcID?
    let st = AudioDeviceCreateIOProcIDWithBlock(&proc, dev, DispatchQueue(label: "mc.voiceout.rec", qos: .userInteractive)) { _, inInput, _, _, _ in
        let ins = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inInput))
        guard let b = ins.first, let data = b.mData else { return }
        let p = data.assumingMemoryBound(to: Float.self); let ch = Int(max(1, b.mNumberChannels)); let n = Int(b.mDataByteSize) / (4 * ch)
        for i in 0..<n where pos.n < total { buf[pos.n] = Int16(max(-1, min(1, p[i * ch])) * 32767); pos.n += 1 }
    }
    guard st == noErr, AudioDeviceStart(dev, proc) == noErr else { say(["event": "error", "why": "start_failed", "osstatus": Int(st)]); exit(4) }
    say(["event": "recording", "device": uid, "rate": rate])
    let t0 = Date()
    while pos.n < total && Date().timeIntervalSince(t0) < seconds + 5 { usleep(50_000) }
    AudioDeviceStop(dev, proc); AudioDeviceDestroyIOProcID(dev, proc!)
    var d = Data()
    func u32(_ v: UInt32) { var x = v.littleEndian; d.append(Data(bytes: &x, count: 4)) }
    func u16(_ v: UInt16) { var x = v.littleEndian; d.append(Data(bytes: &x, count: 2)) }
    let bytes = UInt32(pos.n * 2)
    d.append("RIFF".data(using: .ascii)!); u32(36 + bytes); d.append("WAVEfmt ".data(using: .ascii)!); u32(16); u16(1); u16(1)
    u32(UInt32(rate)); u32(UInt32(rate) * 2); u16(2); u16(16); d.append("data".data(using: .ascii)!); u32(bytes)
    d.append(Data(bytes: buf, count: pos.n * 2))
    do { try d.write(to: URL(fileURLWithPath: out)) } catch { say(["event": "error", "why": "write_failed"]); exit(5) }
    say(["event": "recorded", "file": out, "seconds": Double(pos.n) / rate])
    exit(0)
}


/// `loopcheck`: the free device proof. One I/O cycle writes a tone into the device's output and reads its input (BlackHole loops
/// one into the other, which is what the call app hears as its microphone). Reports the level heard during the tone and in the
/// silence before it, and the delay from writing the tone to hearing it. Reading an input device needs the microphone permission of
/// the app that runs this.
func runLoopCheck(uid: String) -> Never {
    guard let dev = device(uid: uid), let f = outputFormat(dev) else { say(["event": "error", "why": "no_device", "device": uid]); exit(3) }
    let rate = f.mSampleRate
    let toneStart = Int(rate * 0.4), toneLen = Int(rate * 0.6), total = Int(rate * 1.6)
    final class State { var outPos = 0; var inPos = 0; var firstHeard = -1; var toneSum = 0.0; var toneN = 0; var quietSum = 0.0; var quietN = 0; var peak: Float = 0 }
    let st = State()
    var proc: AudioDeviceIOProcID?
    let q = DispatchQueue(label: "mc.voiceout.loop", qos: .userInteractive)
    let status = AudioDeviceCreateIOProcIDWithBlock(&proc, dev, q) { _, inInput, _, outOutput, _ in
        let outs = UnsafeMutableAudioBufferListPointer(outOutput)
        var frames = 0
        for b in outs {
            guard let data = b.mData else { continue }
            let p = data.assumingMemoryBound(to: Float.self); let ch = Int(max(1, b.mNumberChannels)); let n = Int(b.mDataByteSize) / (4 * ch); frames = n
            for i in 0..<n {
                let k = st.outPos + i
                let v: Float = k >= toneStart && k < toneStart + toneLen ? Float(0.1 * sin(2 * .pi * 440 * Double(k) / rate)) : 0
                for c in 0..<ch { p[i * ch + c] = v }
            }
        }
        st.outPos += frames
        let ins = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inInput))
        if let b = ins.first, let data = b.mData {
            let p = data.assumingMemoryBound(to: Float.self); let ch = Int(max(1, b.mNumberChannels)); let n = Int(b.mDataByteSize) / (4 * ch)
            for i in 0..<n {
                let v = p[i * ch], k = st.inPos + i
                if abs(v) > st.peak { st.peak = abs(v) }
                if st.firstHeard < 0 && abs(v) > 0.02 { st.firstHeard = k }
                if k < toneStart { st.quietSum += Double(v * v); st.quietN += 1 }
                else if k >= toneStart + Int(rate * 0.1) && k < toneStart + toneLen { st.toneSum += Double(v * v); st.toneN += 1 }
            }
            st.inPos += n
        }
    }
    guard status == noErr, AudioDeviceStart(dev, proc) == noErr else { say(["event": "error", "why": "start_failed", "osstatus": Int(status)]); exit(4) }
    let t0 = Date()
    while st.outPos < total && Date().timeIntervalSince(t0) < 5 { usleep(20_000) }
    AudioDeviceStop(dev, proc); AudioDeviceDestroyIOProcID(dev, proc!)
    let toneRms = st.toneN > 0 ? (st.toneSum / Double(st.toneN)).squareRoot() : 0, quietRms = st.quietN > 0 ? (st.quietSum / Double(st.quietN)).squareRoot() : 0
    let heard = st.firstHeard >= 0 && toneRms > 0.03
    say(["event": "loopcheck", "device": uid, "rate": rate, "tone_rms_written": 0.0707, "tone_rms_heard": toneRms, "silence_rms_heard": quietRms, "peak": Double(st.peak),
         "delay_ms": st.firstHeard >= 0 ? Double(st.firstHeard - toneStart) / rate * 1000 : -1, "input_frames": st.inPos, "ok": heard && quietRms < 0.005])
    exit(heard ? 0 : 1)
}


let cmd = CommandLine.arguments.dropFirst().first ?? ""
switch cmd {
case "play": guard let uid = arg("--device") else { say(["event": "error", "why": "usage"]); exit(2) }; runPlay(uid: uid)
case "tone": guard let uid = arg("--device") else { say(["event": "error", "why": "usage"]); exit(2) }; runTone(uid: uid, seconds: Double(arg("--seconds") ?? "2") ?? 2)
case "loopcheck": guard let uid = arg("--device") else { say(["event": "error", "why": "usage"]); exit(2) }; runLoopCheck(uid: uid)
case "record": guard let uid = arg("--device"), let out = arg("--out") else { say(["event": "error", "why": "usage"]); exit(2) }; runRecord(uid: uid, out: out, seconds: Double(arg("--seconds") ?? "30") ?? 30)
case "devices":
    for d in devices() {
        guard let f = outputFormat(d) else { continue }
        say(["uid": cfString(d, kAudioDevicePropertyDeviceUID) ?? "", "name": cfString(d, kAudioObjectPropertyName) ?? "", "transport": transport(d),
             "rate": f.mSampleRate, "channels": Int(f.mChannelsPerFrame)])
    }
    exit(0)
case "selftest": exit(selfTest() ? 0 : 1)
case "--version": print("copilot-voiceout"); exit(0)
default: say(["event": "error", "why": "usage", "usage": "play|tone --device <uid> | devices | selftest"]); exit(2)
}

/// The voiceout control protocol, independent of any device: frames A (audio), E (end), C (clear), Q (quit) and EOF.
/// Audio is decoded and written on the serial `writer`; C/Q/EOF are handled on this thread at once, so they never wait behind a writer
/// blocked on a full ring. `quit` is called exactly once (code 0, or 4 when the input mailbox overflows).
func runProtocol(read: @escaping (Int) -> Data?, jb: JitterBuffer, rate: Double, writer: DispatchQueue, quit: @escaping (Int32) -> Void) {
    let mailboxLock = NSLock()
    var queuedBytes = 0
    var resamplers: [UInt32: Resampler] = [:] // writer queue only
    while true {
        guard let h = read(5) else { break }
        let type = h[h.startIndex]
        let len = Int(h[h.startIndex + 1]) | Int(h[h.startIndex + 2]) << 8 | Int(h[h.startIndex + 3]) << 16 | Int(h[h.startIndex + 4]) << 24
        guard len >= 0, len < 8 << 20, let body = len > 0 ? read(len) : Data() else { break }
        let generation = jb.currentGeneration
        switch type {
        case UInt8(ascii: "A"):
            guard body.count >= 4 else { continue }
            mailboxLock.lock(); queuedBytes += body.count; let overflow = queuedBytes > 8 << 20; mailboxLock.unlock()
            if overflow { jb.signalStop(); say(["event": "error", "why": "voice_input_mailbox_full"]); quit(4); return }
            writer.async {
                defer { mailboxLock.lock(); queuedBytes -= body.count; mailboxLock.unlock() }
                guard generation == jb.currentGeneration, !jb.stopped else { return }
                let b = [UInt8](body)
                let srcRate = UInt32(b[0]) | UInt32(b[1]) << 8 | UInt32(b[2]) << 16 | UInt32(b[3]) << 24
                guard srcRate > 0 else { return }
                var samples = [Int16](repeating: 0, count: (b.count - 4) / 2)
                for i in 0..<samples.count { samples[i] = Int16(bitPattern: UInt16(b[4 + 2 * i]) | UInt16(b[5 + 2 * i]) << 8) }
                var rs = resamplers[srcRate] ?? Resampler(from: Double(srcRate), to: rate)
                jb.write(rs.process(samples), expectedGeneration: generation); resamplers[srcRate] = rs
            }
        case UInt8(ascii: "E"):
            writer.async { if generation == jb.currentGeneration { jb.markEnd(); resamplers.removeAll() } }
        case UInt8(ascii: "C"):
            jb.clear()                                   // silent now; old-generation writers stop at their next chunk
            writer.async { resamplers.removeAll(); jb.fenceAfterWrites() }   // stale samples skipped, never played
        case UInt8(ascii: "Q"):
            jb.signalStop(); quit(0); return
        default: continue
        }
    }
    jb.signalStop(); quit(0)
}
