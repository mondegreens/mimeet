// The player's buffer, which smooths audio arriving in batches. One writer (the stdin thread), one reader (the device's
// real-time callback), lock-free: indices go through CAtomics with acquire/release ordering.
// A phrase starts playing only when 120 ms are in hand, or when its end is already in the buffer (a short phrase is never held
// back); a gap inside a phrase is filled with silence and counted as an underrun; the end of a phrase is not an underrun.
import CAtomics
import Foundation

final class JitterBuffer {
    let capacity: Int
    let prebuffer: Int
    private let buf: UnsafeMutablePointer<Float>
    private let w = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    private let r = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    private let endAt = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    private let clearReq = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    private let underrunCount = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    private let playedCount = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    private let dropped = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    private let generation = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    private let stopFlag = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    /// Publication fence: `muted` silences the reader at once on Clear; `clearTo` is the write index after every write that
    /// started before the Clear has published (posted from the serial writer), so stale samples are skipped, never played
    private let muted = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    private let clearTo = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    private var playing = false

    init(capacity: Int, prebuffer: Int) {
        self.capacity = capacity; self.prebuffer = prebuffer
        buf = .allocate(capacity: capacity); buf.initialize(repeating: 0, count: capacity)
        for p in [w, r, endAt, clearReq, underrunCount, playedCount, dropped, stopFlag, generation, muted, clearTo] { p.initialize(to: 0) }
    }
    deinit { buf.deallocate(); for p in [w, r, endAt, clearReq, underrunCount, playedCount, dropped, stopFlag, generation, muted, clearTo] { p.deallocate() } }

    // MARK: writer (stdin thread — blocks by polling when buffer is full)

    @discardableResult func write(_ src: UnsafePointer<Float>, _ n: Int, expectedGeneration: UInt64? = nil) -> Int {
        var offset = 0
        while offset < n {
            if mc_load_acquire_u64(stopFlag) != 0 || (expectedGeneration != nil && expectedGeneration != mc_load_acquire_u64(generation)) { return offset }
            let wi = mc_load_relaxed_u64(w), ri = mc_load_acquire_u64(r)
            let room = capacity - Int(wi - ri)
            if room <= 0 {
                usleep(1000)
                continue
            }
            let k = min(n - offset, room)
            for i in 0..<k { buf[Int((wi + UInt64(i)) % UInt64(capacity))] = src.advanced(by: offset)[i] }
            mc_store_release_u64(w, wi + UInt64(k))
            offset += k
        }
        return offset
    }
    func write(_ a: [Float], expectedGeneration: UInt64? = nil) { a.withUnsafeBufferPointer { if let b = $0.baseAddress { write(b, a.count, expectedGeneration: expectedGeneration) } } }
    func markEnd() { mc_store_release_u64(endAt, mc_load_relaxed_u64(w)) }
    var currentGeneration: UInt64 { mc_load_acquire_u64(generation) }
    /// Clear, step 1 (any thread): writers of the old generation stop at their next chunk and the reader goes silent now.
    func clear() { mc_store_release_u64(generation, mc_load_relaxed_u64(generation) + 1); mc_store_release_u64(muted, 1) }
    /// Clear, step 2 (on the serial writer, after every write that began before the Clear returned): everything published so far
    /// is stale; the reader skips to here and unmutes. A writer racing the Clear may have published one more chunk — it lies before
    /// this fence. Tone/record modes, which never clear, are unaffected.
    func fenceAfterWrites() { mc_store_release_u64(clearTo, mc_load_acquire_u64(w)); mc_store_release_u64(clearReq, 1) }

    func signalStop() { mc_store_release_u64(stopFlag, 1) }

    // MARK: reader (real time: no allocation, no locks, no kernel calls)
    func read(into out: UnsafeMutablePointer<Float>, _ n: Int) {
        if mc_load_acquire_u64(clearReq) != 0 {
            let to = mc_load_acquire_u64(clearTo), now = mc_load_relaxed_u64(r)
            if to > now { mc_store_relaxed_u64(dropped, mc_load_relaxed_u64(dropped) + (to - now)); mc_store_release_u64(r, to) }
            mc_store_release_u64(clearReq, 0); mc_store_release_u64(muted, 0); playing = false
        }
        if mc_load_acquire_u64(muted) != 0 { for i in 0..<n { out[i] = 0 }; return }
        var ri = mc_load_relaxed_u64(r)
        let wi = mc_load_acquire_u64(w), end = mc_load_acquire_u64(endAt)
        let avail = Int(wi - ri)
        if !playing {
            let phraseEndInHand = end > ri && end <= wi
            if avail > 0 && (avail >= prebuffer || phraseEndInHand) { playing = true }
        }
        var k = 0
        if playing {
            k = min(n, avail)
            for i in 0..<k { out[i] = buf[Int((ri + UInt64(i)) % UInt64(capacity))] }
            ri += UInt64(k)
            mc_store_release_u64(r, ri)
            mc_store_relaxed_u64(playedCount, mc_load_relaxed_u64(playedCount) + UInt64(k))
            if k < n {
                playing = false
                if ri != end { mc_store_relaxed_u64(underrunCount, mc_load_relaxed_u64(underrunCount) + 1) }
            }
        }
        for i in k..<n { out[i] = 0 }
    }

    // MARK: stats (any thread)
    var buffered: Int { Int(mc_load_acquire_u64(w) - mc_load_acquire_u64(r)) }
    var underruns: UInt64 { mc_load_relaxed_u64(underrunCount) }
    var played: UInt64 { mc_load_relaxed_u64(playedCount) }
    var droppedSamples: UInt64 { mc_load_relaxed_u64(dropped) }
    var stopped: Bool { mc_load_acquire_u64(stopFlag) != 0 }
}

/// Linear-interpolation resampler for 16-bit mono speech (24 kHz voice, 16 kHz mic) to the device rate. Keeps its phase across
/// calls so batch edges make no click; reset at a phrase end.
struct Resampler {
    let from: Double, to: Double
    private var pos = 0.0
    private var last: Float = 0
    private var primed = false
    init(from: Double, to: Double) { self.from = from; self.to = to }
    mutating func reset() { pos = 0; last = 0; primed = false }
    mutating func process(_ input: [Int16]) -> [Float] {
        guard !input.isEmpty else { return [] }
        let x = input.map { Float($0) / 32768 }
        if from == to { return x }
        if !primed { last = x[0]; primed = true; pos = 0 }
        let step = from / to
        var out: [Float] = []; out.reserveCapacity(Int(Double(x.count) / step) + 2)
        while pos <= Double(x.count - 1) {
            let i = Int(floor(pos)), f = Float(pos - floor(pos))
            let a = i < 0 ? last : x[i], b = i + 1 < 0 ? last : x[min(i + 1, x.count - 1)]
            out.append(a + (b - a) * f)
            pos += step
        }
        pos -= Double(x.count); last = x[x.count - 1]
        return out
    }
}
