// Follows one capture ring: polls the header every 20 ms; while state = capturing it hands every new
// block of samples to the channel's processors, in order, addressed as (epoch, sample).
import CopilotKit
import Foundation

protocol ChannelProcessor: AnyObject {
    /// New samples [first, first + count) of `epoch`. Called on the channel's worker queue only.
    func process(_ samples: UnsafeBufferPointer<Int16>, first: UInt64, epoch: UInt64)
    /// The stream broke (new epoch, overrun, capture stopped): drop any state tied to sample continuity.
    func reset(epoch: UInt64, reason: String)
}

final class RingFollower {
    let channel: Channel
    let path: String
    private var reader: RingReader?
    private(set) var epoch: UInt64 = 0
    private let epochLock = NSLock()
    private var publishedEpoch: UInt64 = 0
    /// The epoch of the ring this follower reads, readable from any queue without waiting for the follower's own work (0 before it
    /// has opened a ring).
    var currentEpoch: UInt64 { epochLock.lock(); defer { epochLock.unlock() }; return publishedEpoch }
    private(set) var cursor: UInt64 = 0
    private(set) var lastState: RingState = .idle
    var processors: [ChannelProcessor] = []
    let queue: DispatchQueue
    private var timer: DispatchSourceTimer?
    var overruns = 0, blocks = 0
    var onBreak: ((String) -> Void)?
    static let maxBlock = 16_000 * 2            // read at most 2 s per poll so a backlog is drained in bounded steps

    init(channel: Channel, dir: String = Paths.ring) {
        self.channel = channel
        path = dir + "/\(channel.name).ring"
        queue = DispatchQueue(label: "mc.ls.\(channel.name)", qos: .userInitiated)
    }

    func start() {
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now(), repeating: .milliseconds(20), leeway: .milliseconds(2))
        t.setEventHandler { [weak self] in self?.poll() }
        t.resume(); timer = t
    }

    private func poll() {
        if reader == nil {
            guard FileManager.default.fileExists(atPath: path), let r = try? RingReader(path: path) else { return }
            epochLock.lock(); reader = r; epochLock.unlock()
        }
        guard let r = reader else { return }
        guard let snap = r.snapshot() else { return }   // the writer died mid-write: try again at the next poll
        if snap.epoch != epoch {                                  // capture restarted: new sample numbering
            epoch = snap.epoch; cursor = snap.writeIndex
            epochLock.lock(); publishedEpoch = snap.epoch; epochLock.unlock()
            broke("epoch_change")
        }
        if snap.state != .capturing {
            if lastState == .capturing { broke("capture_\(snap.state)") }
            lastState = snap.state
            cursor = snap.writeIndex
            return
        }
        if lastState != .capturing { cursor = snap.writeIndex }   // start reading at the live edge, never replay old audio
        lastState = .capturing
        while cursor < snap.writeIndex {
            let n = Int(min(UInt64(RingFollower.maxBlock), snap.writeIndex - cursor))
            switch r.read(from: cursor, count: n) {
            case .ok(let s, _):
                blocks += 1
                s.withUnsafeBufferPointer { b in for p in processors { p.process(b, first: cursor, epoch: epoch) } }
                cursor += UInt64(n)
            case .overrun(let validFrom):
                overruns += 1; cursor = validFrom; broke("overrun")
            case .notYet:
                return
            }
        }
    }
    private func broke(_ why: String) {
        for p in processors { p.reset(epoch: epoch, reason: why) }
        onBreak?(why)
    }

    /// Copies an arbitrary earlier span (transcribe_span, embed). nil = evicted or not yet written.
    /// Called from the control queue while this follower's queue may open the ring or move to a new epoch, so both are read under
    /// the lock that publishes them.
    func copy(epoch e: UInt64, first: UInt64, last: UInt64) -> [Int16]? {
        epochLock.lock(); let opened = reader, current = publishedEpoch; epochLock.unlock()
        // a span longer than the ring can never be held whole; refusing it here also keeps the count below Int's range
        guard let r = opened, e == current, last >= first, last - first < r.capacity else { return nil }
        if case .ok(let s, _) = r.read(from: first, count: Int(last - first + 1)) { return s }
        return nil
    }
    enum Held: Equatable { case samples([Int16], first: UInt64); case notYet; case gone }
    /// A span with up to `context` samples on either side, as much of the context as the ring holds. `notYet`: the end of the span is
    /// still on its way from the devices, and a moment later it is here; `gone`: it never will be.
    func held(epoch e: UInt64, first: UInt64, last: UInt64, context: UInt64) -> Held {
        epochLock.lock(); let opened = reader, current = publishedEpoch; epochLock.unlock()
        guard let r = opened, e == current, last >= first, last - first < r.capacity else { return .gone }
        let before = first > context ? first - context : 0
        for (from, to) in [(before, last + context), (before, last), (first, last)] {
            switch r.read(from: from, count: Int(to - from + 1)) {
            case .ok(let samples, _): return .samples(samples, first: from)
            case .notYet where from == first && to == last: return .notYet
            case .notYet, .overrun: continue
            }
        }
        return .gone
    }
    /// The same for the talk key, let go this very moment: `done` gets the span as soon as its end is written, or after `limitMs` the
    /// part of it that is. Asked and answered on `queue`, which is never blocked.
    func heldWhenWritten(epoch e: UInt64, first: UInt64, last: UInt64, context: UInt64, limitMs: Int = 500, on queue: DispatchQueue,
                         done: @escaping (Held) -> Void) {
        let now = held(epoch: e, first: first, last: last, context: context)
        guard now == .notYet else { done(now); return }
        guard limitMs > 0 else {
            epochLock.lock(); let written = reader?.snapshot()?.writeIndex ?? 0; epochLock.unlock()
            done(written > first ? held(epoch: e, first: first, last: written - 1, context: context) : .gone)
            return
        }
        queue.asyncAfter(deadline: .now() + .milliseconds(Self.lookAgainMs)) { [self] in
            heldWhenWritten(epoch: e, first: first, last: last, context: context, limitMs: limitMs - Self.lookAgainMs, on: queue, done: done)
        }
    }
    private static let lookAgainMs = 20
    /// A span given by host times, in this ring's samples, through the anchor its header carries: capture measures the talk key in
    /// host time, and this ring's numbering is its own. nil before a ring is open or when the span starts before the anchor.
    func span(fromHostNs start: UInt64, toHostNs end: UInt64) -> (epoch: UInt64, first: UInt64, last: UInt64, rate: Double)? {
        epochLock.lock(); let opened = reader, current = publishedEpoch; epochLock.unlock()
        guard let r = opened, end > start, let snap = r.snapshot(), snap.epoch == current, snap.sampleRate > 0 else { return nil }
        // capture re-anchors every second, so a released command lies before the latest anchor: counted back from it (whether its
        // samples are still held is the copy's check)
        let rate = Double(snap.sampleRate)
        let offset = { (ns: UInt64) -> Double in ns >= snap.anchorNs ? Double(ns - snap.anchorNs) : -Double(snap.anchorNs - ns) }
        let first = Double(snap.anchorSample) + offset(start) * rate / 1e9
        let endExclusive = Double(snap.anchorSample) + offset(end) * rate / 1e9
        guard first >= 0, endExclusive > first else { return nil }
        let firstSample = UInt64(first.rounded(.down)), lastSample = UInt64(endExclusive.rounded(.up))
        guard lastSample > firstSample else { return nil }
        return (current, firstSample, lastSample - 1, rate)
    }
}

/// Energy speech detector: the fallback (RMS > −45 dBFS per 100 ms frame) and the stand-in until
/// Silero is loaded. Emits start at the first speech frame and end at the first sample of a non-speech run ≥ 300 ms.
final class EnergyVAD: ChannelProcessor {
    let channel: Channel
    let emit: (String, [String: Any]) -> Void
    private var acc = 0, sq = 0.0, frameStart: UInt64 = 0
    private var speaking = false
    private var silenceStart: UInt64?
    private(set) var lastSpeechSample: UInt64 = 0
    private var curEpoch: UInt64 = 0
    var onEnd: ((UInt64, UInt64) -> Void)?     // (epoch, end sample)
    init(channel: Channel, emit: @escaping (String, [String: Any]) -> Void) { self.channel = channel; self.emit = emit }

    func process(_ x: UnsafeBufferPointer<Int16>, first: UInt64, epoch: UInt64) {
        curEpoch = epoch
        for i in 0..<x.count {
            if acc == 0 { frameStart = first + UInt64(i) }
            let f = Double(x[i]) / 32768; sq += f * f; acc += 1
            if acc == 1600 {
                let db = sq > 0 ? 10 * log10(sq / 1600) : -200
                frame(speech: db > -45, start: frameStart, epoch: epoch)
                acc = 0; sq = 0
            }
        }
    }
    private func frame(speech: Bool, start: UInt64, epoch: UInt64) {
        if speech {
            silenceStart = nil; lastSpeechSample = start + 1599
            if !speaking { speaking = true; emit("vad", ["channel": channel.name, "epoch": epoch, "kind": "start", "sample": start, "model": "energy"]) }
        } else if speaking {
            if silenceStart == nil { silenceStart = start }
            if let s = silenceStart, start + 1600 - s >= 4_800 {           // ≥ 300 ms of non-speech
                speaking = false
                emit("vad", ["channel": channel.name, "epoch": epoch, "kind": "end", "sample": s, "model": "energy"])
                onEnd?(epoch, s); silenceStart = nil
            }
        }
    }
    func reset(epoch: UInt64, reason: String) {
        if speaking, let s = silenceStart ?? Optional(lastSpeechSample + 1) {
            emit("vad", ["channel": channel.name, "epoch": curEpoch, "kind": "end", "sample": s, "model": "energy", "reason": reason])
        }
        curEpoch = epoch
        speaking = false; silenceStart = nil; acc = 0; sq = 0
    }
}
