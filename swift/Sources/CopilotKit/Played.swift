// What the Listen-as player has played, for capture's echo canceller: the translation reaches the mic through the
// person's headphones or speakers like the other side's voice does, and is cancelled the same way, with what was played as the
// reference. 16 kHz int16 mono, 10 s, in `$MC/run/listen-played.buf`: one writer (the player's worker), one reader (capture's worker).
// Header 64 bytes: 0 magic "MCLP", 8 seq (odd while a write is in progress), 16 write_index, 24 anchor_sample, 32 anchor_ns (host
// time at which anchor_sample was handed to the output device); the body follows.
import CAtomics
import Darwin
import Foundation

public enum PlayedLayout {
    public static let header = 64
    public static let capacity = 160_000                  // 10 s at 16 kHz: capture reads within the last 100 ms
    public static let size = header + capacity * 2
    /// How far from the last write a moment can still have a sample in the file: its whole length, and one more for a write in progress.
    static let reachNs: Int64 = 2 * Int64(capacity) * 1_000_000_000 / 16_000
    public static let name = "listen-played.buf"
    public static var path: String { Paths.mc + "/run/" + name }
}

public final class PlayedBuffer {
    private let base: UnsafeMutableRawPointer
    private let fd: Int32
    private var body: UnsafeMutablePointer<Int16> { (base + PlayedLayout.header).assumingMemoryBound(to: Int16.self) }
    private func p64(_ off: Int) -> UnsafeMutablePointer<UInt64> { (base + off).assumingMemoryBound(to: UInt64.self) }

    /// The file's inode: a new player makes a new file, and the reader opens it again when this changes.
    public let inode: UInt64

    /// The writer makes a new zeroed file under a temporary name and renames it into place, so a reader that still maps the old one
    /// never sees it shrink (reading past the end of a mapped file is a SIGBUS); the reader opens it and gets nil until it exists.
    public init?(path: String = PlayedLayout.path, writer: Bool) {
        let open = writer ? path + ".\(getpid()).tmp" : path
        let fd = Darwin.open(open, writer ? (O_RDWR | O_CREAT | O_TRUNC) : O_RDONLY, 0o600)
        guard fd >= 0 else { return nil }
        if writer { guard ftruncate(fd, off_t(PlayedLayout.size)) == 0 else { Darwin.close(fd); unlink(open); return nil } }
        var st = stat(); fstat(fd, &st)
        guard Int(st.st_size) == PlayedLayout.size else { Darwin.close(fd); return nil }
        guard let m = mmap(nil, PlayedLayout.size, writer ? (PROT_READ | PROT_WRITE) : PROT_READ, MAP_SHARED, fd, 0), m != MAP_FAILED else {
            Darwin.close(fd); if writer { unlink(open) }; return nil
        }
        if writer {
            memcpy(m, "MCLP", 4)
            guard rename(open, path) == 0 else { munmap(m, PlayedLayout.size); Darwin.close(fd); unlink(open); return nil }
        }
        base = m; self.fd = fd; inode = UInt64(st.st_ino)
    }
    /// The inode at `path` now (0: no file): the reader compares it with its own.
    public static func inode(at path: String = PlayedLayout.path) -> UInt64 { var st = stat(); return stat(path, &st) == 0 ? UInt64(st.st_ino) : 0 }
    deinit { munmap(base, PlayedLayout.size); Darwin.close(fd) }

    /// Writer: `n` samples whose first one reached the output at `firstNs`.
    public func append(_ x: UnsafePointer<Int16>, _ n: Int, firstNs: UInt64) {
        guard n > 0 else { return }
        let seq = mc_load_relaxed_u64(p64(8)), wi = mc_load_relaxed_u64(p64(16))
        mc_store_release_u64(p64(8), seq + 1); mc_fence_release()
        for i in 0..<n { body[Int((wi + UInt64(i)) % UInt64(PlayedLayout.capacity))] = x[i] }
        mc_store_relaxed_u64(p64(24), wi); mc_store_relaxed_u64(p64(32), firstNs)
        mc_store_release_u64(p64(16), wi + UInt64(n))
        mc_store_release_u64(p64(8), seq + 2)
    }

    /// Reader: the samples that played from `ns` on (zeros where nothing played, or not yet written); returns how many were in
    /// the file. 0 also when the file is an old one, or the writer kept writing during every try (a frame without the reference, never a
    /// wrong one).
    @discardableResult public func read(atNs ns: UInt64, into out: UnsafeMutablePointer<Int16>, _ n: Int) -> Int {
        for _ in 0..<4 {
            let s1 = mc_load_acquire_u64(p64(8))
            if s1 & 1 == 1 { continue }
            let wi = Int64(mc_load_acquire_u64(p64(16))), aS = Int64(mc_load_relaxed_u64(p64(24))), aN = Int64(mc_load_relaxed_u64(p64(32)))
            // a file left by a player that is gone holds nothing for this moment, and days in nanoseconds times the rate overflow
            guard abs(Int64(ns) - aN) <= PlayedLayout.reachNs else { break }
            let start = aS + (Int64(ns) - aN) * 16_000 / 1_000_000_000
            let lo = max(0, wi - Int64(PlayedLayout.capacity))
            var have = 0
            for i in 0..<n {
                let j = start + Int64(i)
                if j >= lo && j < wi { out[i] = body[Int(j % Int64(PlayedLayout.capacity))]; have += 1 } else { out[i] = 0 }
            }
            mc_fence_acquire()
            if mc_load_acquire_u64(p64(8)) == s1 { return have }
        }
        for i in 0..<n { out[i] = 0 }
        return 0
    }
    public var writeIndex: UInt64 { mc_load_acquire_u64(p64(16)) }
}
