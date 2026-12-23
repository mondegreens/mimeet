// Memory-mapped 16 kHz int16 ring files with a versioned header and seqlock.
import CAtomics
import Darwin
import Foundation

public enum RingLayout {
    public static let headerSize = 4096
    public static let capacity: UInt64 = 14_400_000   // 15 min at 16 kHz
    public static let rate: UInt32 = 16_000
    public static var fileSize: Int { headerSize + Int(capacity) * 2 }
    // Offsets (little-endian).
    public static let magic = 0, version = 4, channel = 6, rateOff = 8, format = 12, capacityOff = 16, epoch = 24,
        epochStartNs = 32, seq = 48, writeIndex = 56, anchorSample = 64, anchorNs = 72, state = 80, enabled = 84,
        overruns = 88, ioCycles = 96, lastIoNs = 104, processingDelayNs = 112, converterLeading = 120, processingGeneration = 128,
        // The input rate the ring's samples were converted from (u32; 0 = not reported). A ring whose `rate`
        // differs from it holds an explicitly converted view, never original native-rate evidence.
        sourceRate = 136
}

public enum RingState: UInt32 { case idle = 0, capturing = 1, rebuilding = 2, off = 3 }
public enum Channel: Int, CaseIterable { case remote = 0, mic = 1, micRaw = 2
    public var name: String { ["remote", "mic", "mic_raw"][rawValue] }
}

public enum RingError: Error { case open(Int32), allocate(Int32), map(Int32), badHeader(String) }

/// Single writer per file (capture's worker thread). Not thread-safe for writes; header counters may be set from the worker only.
public final class RingWriter {
    public let rate: UInt32
    public let capacity: UInt64
    private let fileSize: Int
    public let channel: Channel
    public let path: String
    let fd: Int32
    let base: UnsafeMutableRawPointer
    var samples: UnsafeMutablePointer<Int16> { (base + RingLayout.headerSize).assumingMemoryBound(to: Int16.self) }
    public private(set) var writeIndex: UInt64 = 0

    public init(channel: Channel, dir: String = Paths.ring, rate: UInt32 = 16000) throws {
        self.rate = rate; self.capacity = UInt64(rate) * 900
        self.fileSize = RingLayout.headerSize + Int(UInt64(rate) * 900) * 2
        self.channel = channel
        path = dir + "/\(channel.name).ring"
        let exists = FileManager.default.fileExists(atPath: path)
        let fd = Darwin.open(path, O_RDWR | O_CREAT, 0o600)
        guard fd >= 0 else { throw RingError.open(errno) }
        var st = stat(); fstat(fd, &st)
        if !exists || Int(st.st_size) != fileSize {
            // Preallocate all blocks and zero-fill before mapping; refuse to start if the disk is full.
            var fs = fstore_t(fst_flags: UInt32(F_ALLOCATEALL), fst_posmode: F_PEOFPOSMODE, fst_offset: 0,
                              fst_length: off_t(fileSize), fst_bytesalloc: 0)
            if fcntl(fd, F_PREALLOCATE, &fs) == -1 { let e = errno; Darwin.close(fd); throw RingError.allocate(e) }
            guard ftruncate(fd, off_t(fileSize)) == 0 else { let e = errno; Darwin.close(fd); throw RingError.allocate(e) }
            let zero = [UInt8](repeating: 0, count: 1 << 20)
            var off = 0
            while off < fileSize {
                let n = min(zero.count, fileSize - off)
                let w = zero.withUnsafeBytes { pwrite(fd, $0.baseAddress, n, off_t(off)) }
                guard w == n else { let e = errno; Darwin.close(fd); throw RingError.allocate(e) }
                off += n
            }
            fsync(fd)
        }
        guard let m = mmap(nil, fileSize, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0), m != MAP_FAILED else {
            let e = errno; Darwin.close(fd); throw RingError.map(e)
        }
        base = m
        self.fd = fd
        _ = mlock(base, fileSize)  // best effort; failure is logged by the caller via `locked`
    }
    deinit { munmap(base, fileSize); Darwin.close(fd) }

    func p64(_ off: Int) -> UnsafeMutablePointer<UInt64> { (base + off).assumingMemoryBound(to: UInt64.self) }
    func p32(_ off: Int) -> UnsafeMutablePointer<UInt32> { (base + off).assumingMemoryBound(to: UInt32.self) }
    func p16(_ off: Int) -> UnsafeMutablePointer<UInt16> { (base + off).assumingMemoryBound(to: UInt16.self) }

    /// New epoch: header rewritten, write_index 0 (old data is outside the valid range).
    public func startEpoch(_ epoch: UInt64, startNs: UInt64) {
        mc_seq_begin(base)
        memcpy(base, "MCRB", 4)
        p16(RingLayout.version).pointee = 1
        p16(RingLayout.channel).pointee = UInt16(channel.rawValue)
        p32(RingLayout.rateOff).pointee = rate
        p16(RingLayout.format).pointee = 1
        p64(RingLayout.capacityOff).pointee = capacity
        p64(RingLayout.epoch).pointee = epoch
        p64(RingLayout.epochStartNs).pointee = startNs
        p64(RingLayout.processingDelayNs).pointee = 0
        p64(RingLayout.converterLeading).pointee = 0
        p64(RingLayout.processingGeneration).pointee = 0
        p64(RingLayout.anchorSample).pointee = 0
        p64(RingLayout.anchorNs).pointee = startNs
        p32(RingLayout.state).pointee = RingState.idle.rawValue
        p32(RingLayout.enabled).pointee = 1
        p64(RingLayout.overruns).pointee = 0
        mc_store_relaxed_u64(p64(RingLayout.ioCycles), 0)
        mc_store_relaxed_u64(p64(RingLayout.lastIoNs), 0)
        writeIndex = 0
        mc_seq_end(base, 0)
    }

    /// Appends samples under the seqlock: seq odd → samples → write_index (release) → seq even.
    public func append(_ src: UnsafePointer<Int16>, _ n: Int) {
        guard n > 0 else { return }
        mc_seq_begin(base)
        var done = 0
        let cap = Int(capacity)
        while done < n {
            let pos = Int((writeIndex + UInt64(done)) % capacity)
            let k = min(n - done, cap - pos)
            memcpy(samples + pos, src + done, k * 2)
            done += k
        }
        writeIndex += UInt64(n)
        mc_seq_end(base, writeIndex)
    }
    public func appendZeros(_ n: Int) {
        guard n > 0 else { return }
        let z = [Int16](repeating: 0, count: min(n, 16_000))
        var left = n
        while left > 0 { let k = min(left, z.count); z.withUnsafeBufferPointer { append($0.baseAddress!, k) }; left -= k }
    }
    /// Privacy: overwrites the whole sample body with zeros and flushes it to the file, so no call audio stays on disk. The header
    /// (write_index, epoch) is kept; a reader that asks for old samples gets silence. Call only while no source writes this ring.
    public func zeroBody() {
        mc_seq_begin(base)
        memset(base + RingLayout.headerSize, 0, Int(capacity) * 2)
        mc_seq_end(base, writeIndex)
        msync(base, fileSize, MS_ASYNC)
    }
    public func setAnchor(sample: UInt64, ns: UInt64) {
        mc_seq_begin(base)
        p64(RingLayout.anchorSample).pointee = sample
        p64(RingLayout.anchorNs).pointee = ns
        mc_seq_end(base, writeIndex)
    }
    public func setState(_ s: RingState, enabled: Bool) {
        mc_seq_begin(base)
        p32(RingLayout.state).pointee = s.rawValue
        p32(RingLayout.enabled).pointee = enabled ? 1 : 0
        mc_seq_end(base, writeIndex)
    }
    public func setOverruns(_ v: UInt64) { mc_store_relaxed_u64(p64(RingLayout.overruns), v) }
    public func setIO(cycles: UInt64, lastNs: UInt64) {
        mc_store_relaxed_u64(p64(RingLayout.ioCycles), cycles)
        mc_store_release_u64(p64(RingLayout.lastIoNs), lastNs)
    }
    /// Host-to-sample mapping in this ring's own domain; use only on the writer queue.
    /// `sourceRate` is the rate of the input these samples were converted from (the device/tap/VPIO client rate, or the master's
    /// rate for a derived view); readers label the ring as converted whenever it differs from `rate`.
    public func setProcessing(delayNs: UInt64, leadingInputFrames: UInt64, generation: UInt64, sourceRate: UInt32) {
        mc_seq_begin(base)
        p64(RingLayout.processingDelayNs).pointee = delayNs
        p64(RingLayout.converterLeading).pointee = leadingInputFrames
        p64(RingLayout.processingGeneration).pointee = generation
        p32(RingLayout.sourceRate).pointee = sourceRate
        mc_seq_end(base, writeIndex)
    }
    public var sourceMapping: [String: Any] {
        ["anchor_sample": p64(RingLayout.anchorSample).pointee, "anchor_ns": p64(RingLayout.anchorNs).pointee,
         "processing_delay_ns": p64(RingLayout.processingDelayNs).pointee, "processing_generation": p64(RingLayout.processingGeneration).pointee,
         "sample_rate": rate, "source_rate": p32(RingLayout.sourceRate).pointee, "epoch": p64(RingLayout.epoch).pointee, "position": writeIndex]
    }
    public func sample(atHostNs ns: UInt64) -> UInt64 {
        let anchor = p64(RingLayout.anchorSample).pointee, time = p64(RingLayout.anchorNs).pointee
        let delta = (Double(ns) - Double(time)) * Double(rate) / 1e9
        return UInt64(max(0, Double(anchor) + delta).rounded(.down))
    }
    public var overrunsCount: UInt64 { mc_load_relaxed_u64(p64(RingLayout.overruns)) }
    public var state: RingState { RingState(rawValue: p32(RingLayout.state).pointee) ?? .idle }
}

/// Reader for Swift processes (localspeech, the self-test). Copies [from, from+n) or reports an overrun.
public final class RingReader {
    let base: UnsafeRawPointer
    let fd: Int32
    private let mappedSize: Int
    /// Samples the ring holds; no read can be longer.
    public let capacity: UInt64
    public enum Result { case ok([Int16], retries: Int), overrun(validFrom: UInt64), notYet(writeIndex: UInt64) }
    public init(path: String) throws {
        fd = Darwin.open(path, O_RDONLY)
        guard fd >= 0 else { throw RingError.open(errno) }
        // a ring the writer has created but not yet sized: mapping it would SIGBUS on the first read;
        // refuse it, the caller retries
        var st = stat(); fstat(fd, &st)
        guard st.st_size >= RingLayout.headerSize + 2, (st.st_size - Int64(RingLayout.headerSize)) % 2 == 0 else { Darwin.close(fd); throw RingError.badHeader("ring not ready (size \(st.st_size))") }
        mappedSize = Int(st.st_size); capacity = UInt64((mappedSize - RingLayout.headerSize) / 2)
        guard let m = mmap(nil, mappedSize, PROT_READ, MAP_SHARED, fd, 0), m != MAP_FAILED else { Darwin.close(fd); throw RingError.map(errno) }
        base = UnsafeRawPointer(m)
    }
    deinit { munmap(UnsafeMutableRawPointer(mutating: base), mappedSize); Darwin.close(fd) }
    func u64(_ off: Int) -> UnsafePointer<UInt64> { (base + off).assumingMemoryBound(to: UInt64.self) }
    public var writeIndex: UInt64 { mc_load_acquire_u64(u64(RingLayout.writeIndex)) }
    public struct Snapshot { public let epoch: UInt64; public let state: RingState; public let enabled: Bool; public let writeIndex: UInt64
        public let anchorSample: UInt64; public let anchorNs: UInt64; public let sampleRate: UInt32
        public let sourceRate: UInt32; public let processingGeneration: UInt64 }
    /// A writer holds the sequence odd for microseconds; still odd after this many tries, it died mid-write, and the reader gives up
    /// for this poll instead of spinning on a core.
    public static let spinLimit = 10_000
    /// Seqlock-consistent header fields (localspeech polls this every 20 ms); nil when no consistent copy came within `spinLimit`
    /// tries (the next poll tries again).
    public func snapshot() -> Snapshot? {
        for _ in 0..<Self.spinLimit {
            let s1 = mc_load_acquire_u64(u64(RingLayout.seq))
            if s1 & 1 == 1 { continue }
            let p32 = { (o: Int) in (self.base + o).assumingMemoryBound(to: UInt32.self).pointee }
            let snap = Snapshot(epoch: u64(RingLayout.epoch).pointee, state: RingState(rawValue: p32(RingLayout.state)) ?? .idle,
                                enabled: p32(RingLayout.enabled) != 0, writeIndex: mc_load_acquire_u64(u64(RingLayout.writeIndex)),
                                anchorSample: u64(RingLayout.anchorSample).pointee, anchorNs: u64(RingLayout.anchorNs).pointee, sampleRate: p32(RingLayout.rateOff),
                                sourceRate: p32(RingLayout.sourceRate), processingGeneration: u64(RingLayout.processingGeneration).pointee)
            mc_fence_acquire()
            if mc_load_relaxed_u64(u64(RingLayout.seq)) == s1 { return snap }
        }
        return nil
    }
    public func read(from: UInt64, count: Int) -> Result {
        var retries = 0
        while retries < Self.spinLimit {
            let s1 = mc_load_acquire_u64(u64(RingLayout.seq))
            if s1 & 1 == 1 { retries += 1; continue }
            let wi = mc_load_acquire_u64(u64(RingLayout.writeIndex))
            // (wi - capacity) + 16_000 went below zero when capacity - 16_000 < wi < capacity: the reader would crash near each wrap
            let validFrom = wi > capacity - 16_000 ? wi - (capacity - 16_000) : 0
            if from < validFrom { return .overrun(validFrom: validFrom) }
            if from + UInt64(count) > wi { return .notYet(writeIndex: wi) }
            var out = [Int16](repeating: 0, count: count)
            let src = (base + RingLayout.headerSize).assumingMemoryBound(to: Int16.self)
            out.withUnsafeMutableBufferPointer { dst in
                var done = 0
                while done < count {
                    let pos = Int((from + UInt64(done)) % capacity)
                    let k = min(count - done, Int(capacity) - pos)
                    memcpy(dst.baseAddress! + done, src + pos, k * 2); done += k
                }
            }
            mc_fence_acquire()
            let s2 = mc_load_relaxed_u64(u64(RingLayout.seq))
            if s1 != s2 { retries += 1; continue }
            return .ok(out, retries: retries)
        }
        return .notYet(writeIndex: mc_load_acquire_u64(u64(RingLayout.writeIndex)))   // no consistent copy: the caller reads again later
    }
}
