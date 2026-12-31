// Capture's side of synthesized playback: PCM block descriptors from the worker are validated and made idempotent, their bytes read
// from the spool (handles kept open until the parent is retired), converted from the parent's format to the device rate (and through
// the speed effect when one is set), and queued per lane in arrival order behind a short prebuffer. Capture alone advances the render
// indices; it reports written, durable, queued, device-accepted and rendered frames separately, never claims frames a stopped device
// may not have played, and settles cancel requests in one transaction. Runs on capture's worker thread and the control queue, always
// under the capture worker lock; never on an audio callback.
import AVFoundation
import CAtomics
import CopilotKit
import Darwin
import Foundation

enum PlaybackEvent {
    case progress(PlaybackReceipt)
    case terminal(PlaybackReceipt)
    case firstAudio(VoiceLane, targetGeneration: Int64)
    case drained(VoiceLane)
    case fault(VoiceLane, String)
}

enum BlockResult: Equatable { case accepted, duplicate, rejected(String) }

private struct BlockRecord: Equatable {
    let first: Int64, count: Int64, pageId: String, file: String, offset: Int64, byteCount: Int64
    var end: Int64 { first + count }
}

private final class PlaybackParent {
    let key: ParentKey
    let targetGeneration: Int64
    let format: PCMFormat
    let speed: Double
    var ticket: UInt64?
    var blocks: [BlockRecord] = []
    var pages: [String: Int32] = [:]
    var written: Int64 = 0, durable: Int64 = 0, loaded: Int64 = 0, deviceAccepted: Int64 = 0, rendered: Int64 = 0
    var finalFrames: Int64?
    var generationFailure: String?
    var converter: AVAudioConverter?
    var convertedIn: Int64 = 0, convertedOut: Int64 = 0
    var effect: SpeedEffect?
    var pending: [Float] = []
    var pushedDevice: UInt64 = 0
    /// (device frames pushed into the current slot, parent frames they certainly contain), cumulative.
    var mapping: [(device: UInt64, parent: Int64)] = []
    var renderedDevice: UInt64 = 0
    var started = false, inputDone = false, ended = false
    var evidence: [(parent: Int64, device: UInt64, dueNs: UInt64, callbacks: UInt64)] = []
    var cancelled = false
    var cancelNs: UInt64 = 0, cancelCallbacks: UInt64 = 0
    var fenceKind: FenceKind = .none
    var failure: String?
    /// Frames a retired device accepted without proof of playing them; they stay uncertain in the terminal receipt.
    var carriedUncertain: SampleRange?
    var firstAudioReported = false
    var lastProgressNs: UInt64 = 0
    var lastProgressCounters = ProgressCounters()
    init(key: ParentKey, targetGeneration: Int64, format: PCMFormat, speed: Double) {
        self.key = key; self.targetGeneration = targetGeneration; self.format = format; self.speed = speed
    }
    func counters(queued: Int64) -> ProgressCounters {
        ProgressCounters(writtenThrough: written, durableThrough: durable, queuedThrough: queued, deviceAcceptedThrough: deviceAccepted,
                         renderedThrough: rendered)
    }
    var queuedParentFrames: Int64 { mapping.last?.parent ?? deviceAccepted }
    func closePages() { for fd in pages.values { Darwin.close(fd) }; pages.removeAll() }
}

final class PlaybackLane {
    let lane: VoiceLane
    let progress: OpaquePointer
    private(set) var schedule: OpaquePointer?
    private(set) var outputRate: Double = 0
    private(set) var latencyNs: UInt64 = 0
    private(set) var outputEpoch: Int64 = 0
    fileprivate var parents: [PlaybackParent] = []
    fileprivate var retired: [(key: ParentKey, counters: ProgressCounters)] = []
    /// Slots whose parent is gone but which the callback has not passed yet; retried every pump until free.
    fileprivate var slotsToRetire: [UInt64] = []
    var admissionFence: String?
    init(lane: VoiceLane) throws {
        guard let progress = mc_lane_progress_create() else { throw VoiceWireError("queue_full", "progress page") }
        self.lane = lane; self.progress = progress
    }
    deinit { if let schedule { mc_voice_schedule_destroy(schedule) }; mc_lane_progress_destroy(progress) }
    fileprivate func replaceSchedule(rate: Double, latencyNs: UInt64, epoch: Int64, queueMs: Int64) throws {
        if let schedule { mc_voice_schedule_destroy(schedule) }
        schedule = nil; slotsToRetire.removeAll()
        guard let created = mc_voice_schedule_create(VoicePlayback.slotsPerLane, UInt32(rate * Double(queueMs) / 1000)) else {
            throw VoiceWireError("queue_full", "schedule")
        }
        schedule = created; outputRate = rate; self.latencyNs = latencyNs; outputEpoch = epoch
        mc_lane_progress_set_epoch(progress, UInt64(epoch))
    }
    var hasParents: Bool { !parents.isEmpty }
    var activeKeys: [ParentKey] { parents.filter { !$0.cancelled }.map(\.key) }
}

final class VoicePlayback {
    static let slotsPerLane: UInt32 = 16
    static let retiredKept = 64
    static let maxBlockFrames: Int64 = 1 << 20

    let callId: String
    let captureInstance: String
    let spoolRoot: String
    let tunables: CaptureVoiceTunables
    let lanes: PerLaneLanes
    private let now: () -> UInt64

    struct PerLaneLanes { let speak: PlaybackLane; let listen: PlaybackLane
        subscript(lane: VoiceLane) -> PlaybackLane { lane == .speak ? speak : listen }
        var all: [PlaybackLane] { [speak, listen] }
    }

    init(callId: String, captureInstance: String, mc: String, tunables: CaptureVoiceTunables, now: @escaping () -> UInt64 = { HostClock.ns() }) throws {
        self.callId = callId; self.captureInstance = captureInstance; self.tunables = tunables; self.now = now
        spoolRoot = VoicePaths.callDir(mc, callId) + "/live/voice-pcm"
        lanes = PerLaneLanes(speak: try PlaybackLane(lane: .speak), listen: try PlaybackLane(lane: .listen))
    }
    deinit { for lane in lanes.all { for p in lane.parents { p.closePages() } } }

    /// Prepares a lane for a new output route: a fresh queue at the device rate, while the lane's callback is stopped. Parents
    /// already queued keep their identity and resume from their first frame the old device had not accepted (no resynthesis).
    func prepareOutput(lane name: VoiceLane, rate: Double, latencyNs: UInt64, epoch: Int64) throws -> [PlaybackEvent] {
        let lane = lanes[name]
        var events: [PlaybackEvent] = []
        if lane.schedule != nil { events = retireDevice(lane) }
        try lane.replaceSchedule(rate: rate, latencyNs: latencyNs, epoch: epoch, queueMs: tunables.deviceQueueMs)
        for parent in lane.parents where !parent.cancelled { resume(parent, in: lane) }
        return events
    }

    // MARK: blocks from the worker

    /// `speed` of a parent's first block is the parent's for good; without one the configured speed holds.
    func accept(_ block: PCMBlock, speed: Double? = nil) -> BlockResult {
        let lane = lanes[block.lane]
        guard block.callId == callId else { return .rejected(VoiceReason.staleIdentity.rawValue) }
        guard block.written, block.format.isValid, block.frameCount > 0, block.frameCount <= Self.maxBlockFrames, block.firstFrame >= 0,
              block.byteCount == block.frameCount * block.format.bytesPerFrame, block.byteOffset >= 0,
              block.byteOffset % block.format.bytesPerFrame == 0 else { return .rejected(VoiceReason.formatUnsupported.rawValue) }
        guard let key = try? block.parentKey() else { return .rejected(VoiceReason.decodeError.rawValue) }
        if let done = lane.retired.first(where: { $0.key == key }) {
            return block.firstFrame + block.frameCount <= done.counters.writtenThrough ? .duplicate : .rejected(VoiceReason.pcmConflict.rawValue)
        }
        let record = BlockRecord(first: block.firstFrame, count: block.frameCount, pageId: block.pageId, file: block.file,
                                 offset: block.byteOffset, byteCount: block.byteCount)
        if let parent = lane.parents.first(where: { $0.key == key }) {
            guard parent.format == block.format else { return .rejected(VoiceReason.pcmConflict.rawValue) }
            if let existing = parent.blocks.first(where: { $0.first == record.first }) {
                return existing == record ? .duplicate : .rejected(VoiceReason.pcmConflict.rawValue)
            }
            if parent.blocks.contains(where: { $0.first < record.end && record.first < $0.end }) { return .rejected(VoiceReason.pcmConflict.rawValue) }
            guard !parent.cancelled else { return .rejected(VoiceReason.staleGeneration.rawValue) }
            guard record.first == parent.written, block.predecessorFirstFrame == parent.blocks.last?.first else {
                return .rejected(VoiceReason.pcmConflict.rawValue)
            }
            if let failure = open(record, for: parent, lane: lane) { return .rejected(failure) }
            parent.blocks.append(record); parent.written = record.end
            return .accepted
        }
        if let fence = lane.admissionFence { return .rejected(fence) }
        guard record.first == 0, block.predecessorFirstFrame == nil else { return .rejected(VoiceReason.pcmConflict.rawValue) }
        guard let schedule = lane.schedule else { return .rejected(VoiceReason.deviceLost.rawValue) }
        let parent = PlaybackParent(key: key, targetGeneration: block.targetGeneration, format: block.format, speed: speed ?? tunables.speed)
        parent.mapping = [(0, 0)]
        // a parent opened before the output device changed plays on the current one, like the parents already queued
        if parent.speed != 1.0 {
            do { parent.effect = try SpeedEffect(speed: parent.speed, rate: lane.outputRate) }
            catch { return .rejected(VoiceReason.formatUnsupported.rawValue) }
        }
        if let failure = open(record, for: parent, lane: lane) { parent.closePages(); return .rejected(failure) }
        let ticket = mc_voice_schedule_prepare(schedule)
        guard ticket >= 0 else { parent.closePages(); return .rejected(VoiceReason.queueFull.rawValue) }
        parent.ticket = UInt64(ticket)
        parent.blocks.append(record); parent.written = record.end
        lane.parents.append(parent)
        return .accepted
    }
    /// Opens a described page: inside the lane's spool directory, no symbolic link, a regular file holding the described bytes.
    private func open(_ record: BlockRecord, for parent: PlaybackParent, lane: PlaybackLane) -> String? {
        if parent.pages[record.pageId] != nil { return nil }
        let directory = spoolRoot + "/" + lane.lane.rawValue
        guard let resolvedDirectory = realpath(directory, nil) else { return VoiceReason.pcmFileUnavailable.rawValue }
        let base = String(cString: resolvedDirectory); free(resolvedDirectory)
        let fd = Darwin.open(record.file, O_RDONLY | O_NOFOLLOW)
        guard fd >= 0 else { return VoiceReason.pcmFileUnavailable.rawValue }
        var info = stat()
        guard let resolved = realpath(record.file, nil) else { Darwin.close(fd); return VoiceReason.pcmFileUnavailable.rawValue }
        let path = String(cString: resolved); free(resolved)
        guard (path as NSString).deletingLastPathComponent == base, fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG else {
            Darwin.close(fd); return VoiceReason.pcmFileUnavailable.rawValue
        }
        guard Int64(info.st_size) >= record.offset + record.byteCount else { Darwin.close(fd); return VoiceReason.pcmFileShortRead.rawValue }
        parent.pages[record.pageId] = fd
        return nil
    }
    func parentEnd(_ end: ParentEnd) {
        guard let parent = lanes[end.parentKey.lane].parents.first(where: { $0.key == end.parentKey }) else { return }
        parent.finalFrames = end.finalFrameCount
        if end.generation == .failed { parent.generationFailure = end.reason ?? VoiceReason.synthesisProtocolError.rawValue }
    }
    /// The worker is gone: no more blocks of a parent still being generated will come, so what it has is all it plays.
    func endOpenParents(_ name: VoiceLane, reason: String) {
        for parent in lanes[name].parents where parent.finalFrames == nil {
            parent.finalFrames = parent.written; parent.generationFailure = reason
        }
    }
    /// How many frames of a parent were accepted from the worker.
    func acceptedFrames(_ key: ParentKey) -> Int64 { lanes[key.lane].parents.first { $0.key == key }?.written ?? 0 }
    func checkpointAck(_ ack: PCMCheckpointAck) {
        guard let parent = lanes[ack.parentKey.lane].parents.first(where: { $0.key == ack.parentKey }) else { return }
        parent.durable = max(parent.durable, min(ack.durableThrough, parent.written))
    }

    // MARK: the pump (capture's worker thread)

    func pump() -> [PlaybackEvent] {
        var events: [PlaybackEvent] = []
        let time = now()
        for lane in lanes.all {
            guard let schedule = lane.schedule else { continue }
            lane.slotsToRetire.removeAll { mc_voice_schedule_retire(schedule, $0) == 1 }
            var page = mc_lane_progress_snapshot_t()
            let coherent = mc_lane_progress_read(lane.progress, &page) == 1
            var budget = tunables.memoryBytesPerLane / MemoryLayout<Float>.size - lane.parents.reduce(0) { $0 + $1.pending.count }
            for parent in lane.parents {
                if !parent.cancelled && parent.failure == nil {
                    load(parent, lane: lane, budget: &budget, events: &events)
                    push(parent, lane: lane, schedule: schedule)
                }
                observe(parent, lane: lane, schedule: schedule, page: coherent ? page : nil, now: time, events: &events)
            }
            let before = lane.parents.count
            lane.parents.removeAll { parent in
                guard let receipt = settle(parent, lane: lane, schedule: schedule, page: coherent ? page : nil, now: time) else { return false }
                events.append(.terminal(receipt)); retire(parent, lane: lane)
                return true
            }
            if before > 0 && lane.parents.isEmpty { events.append(.drained(lane.lane)) }
        }
        return events
    }

    /// Reads, decodes and converts the next frames of a parent (at most 100 ms of audio per pump, about twenty times real time),
    /// within the lane's memory budget, so the worker lock is never held for long.
    private func load(_ parent: PlaybackParent, lane: PlaybackLane, budget: inout Int, events: inout [PlaybackEvent]) {
        let chunk = max(1, parent.format.sampleRate / 10)
        if budget > 0, parent.loaded < parent.written {
            guard let block = parent.blocks.first(where: { $0.first <= parent.loaded && parent.loaded < $0.end }),
                  let fd = parent.pages[block.pageId] else { fail(parent, lane: lane, VoiceReason.pcmFileUnavailable.rawValue, events: &events); return }
            let frames = min(chunk, block.end - parent.loaded)
            let bytesPerFrame = parent.format.bytesPerFrame
            var bytes = [UInt8](repeating: 0, count: Int(frames * bytesPerFrame))
            let offset = block.offset + (parent.loaded - block.first) * bytesPerFrame
            let read = bytes.withUnsafeMutableBytes { pread(fd, $0.baseAddress, $0.count, off_t(offset)) }
            guard read == bytes.count else { fail(parent, lane: lane, VoiceReason.pcmFileShortRead.rawValue, events: &events); return }
            let mono = Self.decode(bytes, format: parent.format)
            parent.loaded += frames
            let converted = convert(parent, mono, rate: lane.outputRate, final: false)
            append(parent, converted)
            budget -= converted.count
        }
        if !parent.inputDone, let final = parent.finalFrames, parent.loaded >= min(final, parent.written), parent.written >= final {
            append(parent, convert(parent, [], rate: lane.outputRate, final: true))
            if let effect = parent.effect { appendEffect(parent, effect.drain()) }
            parent.inputDone = true
        }
    }
    private func append(_ parent: PlaybackParent, _ converted: [Float]) {
        guard !converted.isEmpty else { return }
        if let effect = parent.effect {
            appendEffect(parent, converted.withUnsafeBufferPointer { effect.process($0.baseAddress!, count: $0.count) })
        } else {
            parent.pending.append(contentsOf: converted)
        }
    }
    private func appendEffect(_ parent: PlaybackParent, _ output: [Float]) {
        parent.pending.append(contentsOf: output)
        if let effect = parent.effect, effect.underrunFrames > 0, parent.failure == nil {
            Log.shared.event("voice_effect_underrun", ["parent": parent.key.text, "frames": effect.underrunFrames])
        }
    }
    /// Prebuffer: a parent starts once the prebuffer is in hand or it is complete; then everything converted goes to its slot.
    private func push(_ parent: PlaybackParent, lane: PlaybackLane, schedule: OpaquePointer) {
        guard let ticket = parent.ticket, !parent.pending.isEmpty || (parent.inputDone && !parent.ended) else { return }
        let prebuffer = Int(lane.outputRate * Double(tunables.devicePrebufferMs) / 1000)
        if !parent.started && parent.pending.count < prebuffer && !parent.inputDone { return }
        parent.started = true
        var offset = 0
        while offset < parent.pending.count {
            let n = min(4096, parent.pending.count - offset)
            let result = parent.pending.withUnsafeBufferPointer {
                mc_voice_schedule_push(schedule, ticket, parent.pushedDevice, $0.baseAddress! + offset, UInt32(n))
            }
            if result != 1 { break }
            offset += n; parent.pushedDevice += UInt64(n)
            parent.mapping.append((parent.pushedDevice, mappedParentFrames(parent, rate: lane.outputRate)))
        }
        if offset > 0 { parent.pending.removeFirst(offset) }
        if parent.inputDone && parent.pending.isEmpty && !parent.ended {
            parent.ended = true
            // the last device frame stands for the end of the phrase: the count the conversion gives for it is rounded down, and left
            // beside this one it would report a phrase that played whole as cut short
            if let last = parent.mapping.indices.last, parent.mapping[last].device == parent.pushedDevice { parent.mapping[last].parent = parent.loaded }
            else { parent.mapping.append((parent.pushedDevice, parent.loaded)) }
            mc_voice_schedule_end(schedule, ticket)
        }
    }
    /// Parent frames certainly inside what has been pushed: by the fixed conversion ratio, or by what the speed effect has produced.
    private func mappedParentFrames(_ parent: PlaybackParent, rate: Double) -> Int64 {
        let ratio = Double(parent.format.sampleRate) / rate
        let base = parent.mapping.first?.parent ?? 0
        if let effect = parent.effect {
            return min(parent.loaded, base + Int64((Double(effect.producedParentFrames) * ratio).rounded(.down)))
        }
        return min(parent.loaded, base + Int64((Double(parent.pushedDevice) * ratio).rounded(.down)))
    }
    private func parentFrames(atDevice device: UInt64, _ parent: PlaybackParent) -> Int64 {
        var previous = parent.mapping.first ?? (0, 0)
        for entry in parent.mapping {
            if entry.device >= device {
                guard entry.device > previous.device else { return entry.parent }
                let fraction = Double(device - previous.device) / Double(entry.device - previous.device)
                return previous.parent + Int64((Double(entry.parent - previous.parent) * fraction).rounded(.down))
            }
            previous = entry
        }
        return previous.parent
    }
    /// Device acceptance and render evidence from the slot and the lane's progress page.
    private func observe(_ parent: PlaybackParent, lane: PlaybackLane, schedule: OpaquePointer, page: mc_lane_progress_snapshot_t?,
                         now: UInt64, events: inout [PlaybackEvent]) {
        guard let ticket = parent.ticket else { return }
        var status = mc_voice_pcm_status_t()
        guard mc_voice_schedule_status(schedule, ticket, &status) != 0 else { return }
        let accepted = max(parent.deviceAccepted, parentFrames(atDevice: status.offered_frames, parent))
        if accepted > parent.deviceAccepted, let page {
            parent.deviceAccepted = accepted
            parent.evidence.append((accepted, status.offered_frames, page.last_host_ns + lane.latencyNs, page.callbacks))
            if !parent.firstAudioReported { parent.firstAudioReported = true; events.append(.firstAudio(lane.lane, targetGeneration: parent.targetGeneration)) }
        }
        if let page {
            while let first = parent.evidence.first, now >= first.dueNs, page.callbacks > first.callbacks {
                parent.rendered = first.parent; parent.renderedDevice = first.device; parent.evidence.removeFirst()
            }
        }
        if parent.mapping.count > 2, let keep = parent.mapping.lastIndex(where: { $0.device <= status.offered_frames }), keep > 1 {
            parent.mapping.removeSubrange(1..<keep)
        }
        let counters = parent.counters(queued: parent.queuedParentFrames)
        if counters != parent.lastProgressCounters && now >= parent.lastProgressNs + UInt64(tunables.progressIntervalMs) * 1_000_000 {
            parent.lastProgressCounters = counters; parent.lastProgressNs = now
            events.append(.progress(receipt(parent, lane: lane, kind: .progress, fence: Fence(kind: .none, complete: false),
                                            uncertain: nil, discarded: nil)))
        }
    }
    /// A parent that has played out (or whose cancel has settled) gets its terminal receipt.
    private func settle(_ parent: PlaybackParent, lane: PlaybackLane, schedule: OpaquePointer, page: mc_lane_progress_snapshot_t?,
                        now: UInt64) -> PlaybackReceipt? {
        guard let ticket = parent.ticket else {
            guard parent.cancelled else { return nil }
            return terminal(parent, lane: lane, fence: Fence(kind: parent.fenceKind, complete: true))
        }
        var status = mc_voice_pcm_status_t()
        let state = mc_voice_schedule_status(schedule, ticket, &status)
        guard let page else { return nil }
        if parent.cancelled {
            guard status.fence_complete != 0, now >= parent.cancelNs + lane.latencyNs, page.callbacks > parent.cancelCallbacks else { return nil }
            while let first = parent.evidence.first, now >= first.dueNs, page.callbacks > first.callbacks {
                parent.rendered = first.parent; parent.renderedDevice = first.device; parent.evidence.removeFirst()
            }
            return terminal(parent, lane: lane, fence: Fence(kind: parent.fenceKind, complete: true))
        }
        guard state == 2, parent.ended, parent.evidence.isEmpty, parent.rendered == parent.deviceAccepted else { return nil }
        // the device may have taken the last frames since they were observed: they are observed first, on the next pump
        guard parentFrames(atDevice: status.offered_frames, parent) == parent.deviceAccepted else { return nil }
        return terminal(parent, lane: lane, fence: Fence(kind: .none, complete: true))
    }
    private func terminal(_ parent: PlaybackParent, lane: PlaybackLane, fence: Fence) -> PlaybackReceipt {
        var uncertain = parent.deviceAccepted > parent.rendered ? SampleRange(first: parent.rendered, endExclusive: parent.deviceAccepted) : nil
        if let carried = parent.carriedUncertain {
            uncertain = SampleRange(first: min(carried.first, uncertain?.first ?? carried.first),
                                    endExclusive: max(carried.endExclusive, uncertain?.endExclusive ?? carried.endExclusive))
        }
        let discarded = parent.written > parent.deviceAccepted ? SampleRange(first: parent.deviceAccepted, endExclusive: parent.written) : nil
        return receipt(parent, lane: lane, kind: .terminal, fence: fence, uncertain: uncertain, discarded: parent.cancelled || fence.kind != .none ? discarded : nil)
    }
    private func receipt(_ parent: PlaybackParent, lane: PlaybackLane, kind: ReceiptKind, fence: Fence, uncertain: SampleRange?,
                         discarded: SampleRange?) -> PlaybackReceipt {
        let postEffect = parent.effect.map { _ in Int64((Double(parent.renderedDevice) * Double(parent.format.sampleRate) / max(1, lane.outputRate)).rounded(.down)) }
        return PlaybackReceipt(receiptId: UUID().uuidString.lowercased(), callId: callId, captureInstance: captureInstance,
                               parentKey: parent.key, kind: kind, counters: parent.counters(queued: parent.queuedParentFrames),
                               discarded: discarded, uncertain: uncertain, fence: fence, originCaptureInstance: captureInstance,
                               postEffectFramesRendered: postEffect, failure: parent.failure ?? parent.generationFailure,
                               hostNs: HostNs(now()))
    }
    private func retire(_ parent: PlaybackParent, lane: PlaybackLane) {
        if let ticket = parent.ticket, let schedule = lane.schedule, mc_voice_schedule_retire(schedule, ticket) != 1 {
            lane.slotsToRetire.append(ticket)
        }
        parent.closePages()
        lane.retired.append((parent.key, parent.counters(queued: parent.queuedParentFrames)))
        if lane.retired.count > Self.retiredKept { lane.retired.removeFirst(lane.retired.count - Self.retiredKept) }
    }
    /// A page that cannot be read does not become readable by retrying: the parent is fenced with its failure, never zero-filled.
    private func fail(_ parent: PlaybackParent, lane: PlaybackLane, _ reason: String, events: inout [PlaybackEvent]) {
        guard parent.failure == nil else { return }
        parent.failure = reason
        events.append(.fault(lane.lane, reason))
        cancel(parent, lane: lane, fence: .cancel)
    }

    // MARK: conversion

    static func decode(_ bytes: [UInt8], format: PCMFormat) -> [Float] {
        let channels = Int(format.channels), sampleBytes = format.encoding.bytesPerSample
        let frames = bytes.count / (channels * sampleBytes)
        var out = [Float](repeating: 0, count: frames)
        bytes.withUnsafeBytes { raw in
            for f in 0..<frames {
                var sum: Float = 0
                for c in 0..<channels {
                    let at = (f * channels + c) * sampleBytes
                    if format.encoding == .s16le {
                        sum += Float(Int16(littleEndian: raw.loadUnaligned(fromByteOffset: at, as: Int16.self))) / 32768
                    } else {
                        sum += Float(bitPattern: UInt32(littleEndian: raw.loadUnaligned(fromByteOffset: at, as: UInt32.self)))
                    }
                }
                out[f] = sum / Float(channels)
            }
        }
        return out
    }
    /// Parent rate to device rate, phase kept across blocks; at the end the retained frames are flushed and trimmed to the length
    /// the input implies, so converter padding never becomes audio.
    private func convert(_ parent: PlaybackParent, _ mono: [Float], rate: Double, final: Bool) -> [Float] {
        let parentRate = Double(parent.format.sampleRate)
        if Int64(rate.rounded()) == parent.format.sampleRate { return mono }
        if parent.converter == nil {
            guard let input = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: parentRate, channels: 1, interleaved: false),
                  let output = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: rate, channels: 1, interleaved: false) else { return [] }
            parent.converter = AVAudioConverter(from: input, to: output)
            parent.converter?.sampleRateConverterQuality = AVAudioQuality.high.rawValue
        }
        guard let converter = parent.converter else { return [] }
        let expectedTotal = Int64((Double(parent.convertedIn + Int64(mono.count)) * rate / parentRate).rounded())
        let capacity = AVAudioFrameCount(Double(mono.count) * rate / parentRate + 1024)
        guard let output = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: capacity) else { return [] }
        var error: NSError?
        if final {
            _ = converter.convert(to: output, error: &error) { _, status in status.pointee = .endOfStream; return nil }
        } else {
            guard let input = AVAudioPCMBuffer(pcmFormat: converter.inputFormat, frameCapacity: AVAudioFrameCount(max(1, mono.count))) else { return [] }
            input.frameLength = AVAudioFrameCount(mono.count)
            mono.withUnsafeBufferPointer { input.floatChannelData?[0].update(from: $0.baseAddress!, count: mono.count) }
            var given = false
            _ = converter.convert(to: output, error: &error) { _, status in
                if given { status.pointee = .noDataNow; return nil }
                given = true; status.pointee = .haveData; return input
            }
            parent.convertedIn += Int64(mono.count)
        }
        guard error == nil, let data = output.floatChannelData else { return [] }
        var n = Int(output.frameLength)
        if final { n = max(0, min(n, Int(expectedTotal - parent.convertedOut))) }
        parent.convertedOut += Int64(n)
        return Array(UnsafeBufferPointer(start: data[0], count: n))
    }

    // MARK: cancels, fences, migration (control queue, under the worker lock)

    private func cancel(_ parent: PlaybackParent, lane: PlaybackLane, fence: FenceKind) {
        guard !parent.cancelled else { return }
        parent.cancelled = true; parent.fenceKind = fence
        parent.cancelNs = now()
        var page = mc_lane_progress_snapshot_t()
        if mc_lane_progress_read(lane.progress, &page) == 1 { parent.cancelCallbacks = page.callbacks }
        if let ticket = parent.ticket, let schedule = lane.schedule { mc_voice_schedule_cancel_parent(schedule, ticket) }
        parent.pending.removeAll(); parent.converter = nil; parent.effect = nil
    }
    /// Cancels every parent of a lane (Own, Off, a stopped lane); returns their keys. Their terminal receipts follow once settled.
    func cancelLane(_ name: VoiceLane, only keys: Set<ParentKey>? = nil) -> [ParentKey] {
        let lane = lanes[name]
        var cancelled: [ParentKey] = []
        for parent in lane.parents where !parent.cancelled && (keys.map { $0.contains(parent.key) } ?? true) {
            cancel(parent, lane: lane, fence: .cancel); cancelled.append(parent.key)
        }
        return cancelled
    }
    /// One transaction: fence the parent at the next block, wait for an in-flight callback, read the settled progress, revoke queued
    /// PCM and effect state. Only a parent that never reached the device is `zero_output`.
    func cancelStatus(_ key: ParentKey) -> CancelResult {
        let lane = lanes[key.lane]
        guard let parent = lane.parents.first(where: { $0.key == key }) else {
            let done = lane.retired.first { $0.key == key }?.counters
            let accepted = done?.deviceAcceptedThrough ?? 0
            return CancelResult(parentKey: key, fencedAtFrame: accepted, irrevocableFrames: accepted, effectStateRevoked: true,
                                status: done == nil ? .unknown : (accepted == 0 ? .zeroOutput : .partial))
        }
        cancel(parent, lane: lane, fence: .cancel)
        var settled = parent.ticket == nil
        var status = mc_voice_pcm_status_t()
        if let ticket = parent.ticket, let schedule = lane.schedule {
            let deadline = now() + UInt64(tunables.cancelQuiescenceMs) * 1_000_000
            repeat {
                _ = mc_voice_schedule_status(schedule, ticket, &status)
                if status.inflight_callbacks == 0 { settled = true; break }
                usleep(500)
            } while now() < deadline
            parent.deviceAccepted = max(parent.deviceAccepted, parentFrames(atDevice: status.offered_frames, parent))
        }
        let irrevocable = parent.deviceAccepted
        return CancelResult(parentKey: key, fencedAtFrame: irrevocable, irrevocableFrames: irrevocable, effectStateRevoked: true,
                            status: !settled ? .unknown : (irrevocable == 0 && status.offered_frames == 0 ? .zeroOutput : .partial))
    }
    /// After the output units stopped: every parent gets a complete fence of `kind`. Frames the device accepted but did not prove to
    /// have played are uncertain; frames it never accepted are discarded.
    func fenceAll(_ kind: FenceKind, complete: Bool) -> [PlaybackReceipt] {
        var out: [PlaybackReceipt] = []
        for lane in lanes.all {
            for parent in lane.parents {
                if let ticket = parent.ticket, let schedule = lane.schedule {
                    var status = mc_voice_pcm_status_t()
                    _ = mc_voice_schedule_status(schedule, ticket, &status)
                    parent.deviceAccepted = max(parent.deviceAccepted, parentFrames(atDevice: status.offered_frames, parent))
                    mc_voice_schedule_cancel_parent(schedule, ticket)
                }
                parent.cancelled = true
                let fenceKind = parent.fenceKind == .cancel ? FenceKind.cancel : kind
                out.append(terminal(parent, lane: lane, fence: Fence(kind: fenceKind, complete: complete)))
                retire(parent, lane: lane)
            }
            lane.parents.removeAll()
        }
        return out
    }
    /// The output device of a lane is retired (route change): its final progress is read and what it may have played is reported
    /// as uncertain; the remainder after the last accepted frame stays known and resumes on the next device.
    private func retireDevice(_ lane: PlaybackLane) -> [PlaybackEvent] {
        var events: [PlaybackEvent] = []
        for parent in lane.parents {
            if let ticket = parent.ticket, let schedule = lane.schedule {
                var status = mc_voice_pcm_status_t()
                _ = mc_voice_schedule_status(schedule, ticket, &status)
                parent.deviceAccepted = max(parent.deviceAccepted, parentFrames(atDevice: status.offered_frames, parent))
            }
            if parent.cancelled {
                events.append(.terminal(terminal(parent, lane: lane, fence: Fence(kind: parent.fenceKind, complete: true))))
                retire(parent, lane: lane)
                continue
            }
            if parent.deviceAccepted > parent.rendered {
                let window = SampleRange(first: parent.rendered, endExclusive: parent.deviceAccepted)
                parent.carriedUncertain = parent.carriedUncertain.map {
                    SampleRange(first: min($0.first, window.first), endExclusive: max($0.endExclusive, window.endExclusive))
                } ?? window
                events.append(.progress(receipt(parent, lane: lane, kind: .progress, fence: Fence(kind: .deviceRetired, complete: true),
                    uncertain: parent.carriedUncertain, discarded: nil)))
            }
            parent.ticket = nil
        }
        lane.parents.removeAll { $0.cancelled }
        return events
    }
    /// Re-queues a parent on the lane's new slot from its first unaccepted frame, with fresh conversion and effect state.
    private func resume(_ parent: PlaybackParent, in lane: PlaybackLane) {
        guard let schedule = lane.schedule else { return }
        let ticket = mc_voice_schedule_prepare(schedule)
        guard ticket >= 0 else { parent.failure = VoiceReason.queueFull.rawValue; cancel(parent, lane: lane, fence: .deviceRetired); return }
        parent.ticket = UInt64(ticket)
        parent.loaded = parent.deviceAccepted; parent.rendered = min(parent.rendered, parent.deviceAccepted)
        parent.converter = nil; parent.convertedIn = 0; parent.convertedOut = 0
        parent.effect = parent.speed != 1.0 ? try? SpeedEffect(speed: parent.speed, rate: lane.outputRate) : nil
        parent.pending.removeAll(); parent.pushedDevice = 0; parent.mapping = [(0, parent.deviceAccepted)]
        parent.renderedDevice = 0; parent.evidence.removeAll()
        parent.started = false; parent.inputDone = false; parent.ended = false
    }

    /// Parents capture holds, with counters and pages, for the worker's reconciliation after a restart.
    func inventory() -> [ParentInventory] {
        var out: [ParentInventory] = []
        for lane in lanes.all {
            for parent in lane.parents {
                var pages: [String: InventoryPage] = [:]
                for block in parent.blocks {
                    let first = block.first - block.offset / parent.format.bytesPerFrame
                    let bytes = block.offset + block.byteCount
                    if let page = pages[block.pageId] {
                        pages[block.pageId] = InventoryPage(pageId: page.pageId, file: page.file, firstFrame: page.firstFrame,
                                                            byteCount: max(page.byteCount, bytes))
                    } else {
                        pages[block.pageId] = InventoryPage(pageId: block.pageId, file: block.file, firstFrame: first, byteCount: bytes)
                    }
                }
                let state: ParentHoldState = parent.cancelled ? .fenced : (parent.deviceAccepted > 0 ? .rendering : .queued)
                out.append(ParentInventory(parentKey: parent.key, counters: parent.counters(queued: parent.queuedParentFrames),
                                           pages: pages.values.sorted { $0.firstFrame < $1.firstFrame }, state: state))
            }
            for done in lane.retired {
                out.append(ParentInventory(parentKey: done.key, counters: done.counters, pages: [], state: .released))
            }
        }
        return out
    }
    /// Unrendered audio of a lane in milliseconds, for the backlog shown with the lane. A cancelled parent is no backlog: its queued
    /// audio is revoked, and what the device already took is the device's latency.
    func unrenderedMs(_ name: VoiceLane) -> Int64 {
        let lane = lanes[name]
        return lane.parents.reduce(0) { total, parent in
            parent.cancelled ? total : total + max(0, parent.written - parent.rendered) * 1000 / max(1, parent.format.sampleRate)
        }
    }
}
