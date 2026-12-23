// The processed master ring of one source (version 2 layout): mono s16le at the source's client rate, sized from the actual rate,
// written by capture's worker thread only. A new ring file (new inode, new capture epoch) is made for every call and every rate
// change; readers reopen it when either changes.
import CAtomics
import CopilotKit
import Darwin
import Foundation

final class VoiceRingWriter {
    let path: String
    let kind: SourceKind
    let sampleRate: Int64
    let capacity: UInt64
    let captureEpoch: Int64
    private let fileSize: Int
    private let fd: Int32
    private let base: UnsafeMutableRawPointer
    private(set) var writeIndex: UInt64 = 0
    private var samples: UnsafeMutablePointer<Int16> { (base + VoiceRingLayout.headerBytes).assumingMemoryBound(to: Int16.self) }

    /// Replaces any ring at `path` with a new file reserved for `ringSeconds` of audio; throws when the disk cannot hold it.
    init(path: String, kind: SourceKind, sampleRate: Int64, ringSeconds: Int64, captureEpoch: Int64, sourceGeneration: Int64,
         startNs: UInt64, captureRate: Int64?) throws {
        self.path = path; self.kind = kind; self.sampleRate = sampleRate; self.captureEpoch = captureEpoch
        capacity = UInt64(sampleRate * ringSeconds)
        fileSize = VoiceRingLayout.headerBytes + Int(capacity) * 2
        try FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
        let temporary = path + ".\(getpid()).tmp"
        unlink(temporary)
        let fd = Darwin.open(temporary, O_RDWR | O_CREAT | O_EXCL, 0o600)
        guard fd >= 0 else { throw RingError.open(errno) }
        var reserve = fstore_t(fst_flags: UInt32(F_ALLOCATEALL), fst_posmode: F_PEOFPOSMODE, fst_offset: 0,
                               fst_length: off_t(fileSize), fst_bytesalloc: 0)
        guard fcntl(fd, F_PREALLOCATE, &reserve) != -1, ftruncate(fd, off_t(fileSize)) == 0 else {
            let e = errno; Darwin.close(fd); unlink(temporary); throw RingError.allocate(e)
        }
        guard let mapped = mmap(nil, fileSize, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0), mapped != MAP_FAILED else {
            let e = errno; Darwin.close(fd); unlink(temporary); throw RingError.map(e)
        }
        base = mapped; self.fd = fd
        writeHeader(sourceGeneration: sourceGeneration, startNs: startNs, captureRate: captureRate)
        guard rename(temporary, path) == 0 else {
            let e = errno; unlink(temporary); throw RingError.open(e)
        }
    }
    /// Also runs when the initializer throws after the mapping exists.
    deinit { munmap(base, fileSize); Darwin.close(fd) }

    private func p64(_ offset: Int) -> UnsafeMutablePointer<UInt64> { (base + offset).assumingMemoryBound(to: UInt64.self) }
    private func p32(_ offset: Int) -> UnsafeMutablePointer<UInt32> { (base + offset).assumingMemoryBound(to: UInt32.self) }
    private func p16(_ offset: Int) -> UnsafeMutablePointer<UInt16> { (base + offset).assumingMemoryBound(to: UInt16.self) }

    private func writeHeader(sourceGeneration: Int64, startNs: UInt64, captureRate: Int64?) {
        mc_seq_begin(base)
        memcpy(base, VoiceRingLayout.magic, 4)
        p16(VoiceRingLayout.versionOffset).pointee = VoiceRingLayout.version
        p16(VoiceRingLayout.sourceKind).pointee = VoiceRingLayout.sourceKindCode(kind)
        p32(VoiceRingLayout.sampleRate).pointee = UInt32(sampleRate)
        p32(VoiceRingLayout.encoding).pointee = PCMEncoding.s16le.ringCode
        p64(VoiceRingLayout.capacityFrames).pointee = capacity
        p64(VoiceRingLayout.captureEpoch).pointee = UInt64(captureEpoch)
        p64(VoiceRingLayout.epochStartHostNs).pointee = startNs
        p64(VoiceRingLayout.sourceGeneration).pointee = UInt64(sourceGeneration)
        p64(VoiceRingLayout.anchorSample).pointee = 0
        p64(VoiceRingLayout.anchorHostNs).pointee = startNs
        p32(VoiceRingLayout.state).pointee = VoiceRingState.idle.rawValue
        p32(VoiceRingLayout.enabled).pointee = 1
        p64(VoiceRingLayout.overruns).pointee = 0
        p64(VoiceRingLayout.processingDelayNs).pointee = 0
        p64(VoiceRingLayout.converterLeadingFrames).pointee = 0
        p64(VoiceRingLayout.processingGeneration).pointee = 0
        p32(VoiceRingLayout.captureRate).pointee = UInt32(captureRate ?? 0)
        p32(VoiceRingLayout.channels).pointee = 1
        p64(VoiceRingLayout.commandMaskGeneration).pointee = 0
        p64(VoiceRingLayout.discontinuityIndex).pointee = 0
        mc_store_relaxed_u64(p64(VoiceRingLayout.ioCycles), 0)
        mc_store_relaxed_u64(p64(VoiceRingLayout.lastIoHostNs), 0)
        writeIndex = 0
        mc_seq_end(base, 0)
    }

    /// Appends samples under the seqlock: seq odd, samples, write_index (release), seq even.
    func append(_ source: UnsafePointer<Int16>, _ count: Int) {
        guard count > 0 else { return }
        mc_seq_begin(base)
        var done = 0
        let cap = Int(capacity)
        while done < count {
            let position = Int((writeIndex + UInt64(done)) % capacity)
            let chunk = min(count - done, cap - position)
            memcpy(samples + position, source + done, chunk * 2)
            done += chunk
        }
        writeIndex += UInt64(count)
        mc_seq_end(base, writeIndex)
    }
    func setAnchor(sample: UInt64, hostNs: UInt64) {
        mc_seq_begin(base)
        p64(VoiceRingLayout.anchorSample).pointee = sample
        p64(VoiceRingLayout.anchorHostNs).pointee = hostNs
        mc_seq_end(base, writeIndex)
    }
    func setState(_ state: VoiceRingState, enabled: Bool) {
        mc_seq_begin(base)
        p32(VoiceRingLayout.state).pointee = state.rawValue
        p32(VoiceRingLayout.enabled).pointee = enabled ? 1 : 0
        mc_seq_end(base, writeIndex)
    }
    /// Processing delay, converter lead and generation; a new generation records the discontinuity at the current write index.
    func setProcessing(delayNs: UInt64, leadingFrames: UInt64, generation: Int64) {
        mc_seq_begin(base)
        if p64(VoiceRingLayout.processingGeneration).pointee != UInt64(generation) {
            p64(VoiceRingLayout.discontinuityIndex).pointee = writeIndex
        }
        p64(VoiceRingLayout.processingDelayNs).pointee = delayNs
        p64(VoiceRingLayout.converterLeadingFrames).pointee = leadingFrames
        p64(VoiceRingLayout.processingGeneration).pointee = UInt64(generation)
        mc_seq_end(base, writeIndex)
    }
    func setCommandMaskGeneration(_ generation: UInt64) {
        guard generation > p64(VoiceRingLayout.commandMaskGeneration).pointee else { return }
        mc_seq_begin(base)
        p64(VoiceRingLayout.commandMaskGeneration).pointee = generation
        mc_seq_end(base, writeIndex)
    }
    func setIO(cycles: UInt64, lastNs: UInt64, overruns: UInt64) {
        mc_store_relaxed_u64(p64(VoiceRingLayout.ioCycles), cycles)
        mc_store_relaxed_u64(p64(VoiceRingLayout.overruns), overruns)
        mc_store_release_u64(p64(VoiceRingLayout.lastIoHostNs), lastNs)
    }
    /// Overwrites the sample body with zeros and flushes it, so no call audio stays in the file; the header is kept.
    func zeroBody() {
        mc_seq_begin(base)
        memset(base + VoiceRingLayout.headerBytes, 0, Int(capacity) * 2)
        mc_seq_end(base, writeIndex)
        msync(base, fileSize, MS_SYNC)
    }
    func unlinkFile() { unlink(path) }
}
