// The frozen voice-translation interfaces on the Swift side: shared records, the capture ↔ voice worker messages, the capture ↔
// attach control messages, the local speech messages, capture's files, reasons and bounds. Field names match the TypeScript twin
// (engine/src/voice/interfaces.ts): Swift properties are the wire names in lowerCamelCase, converted by `VoiceWire`.
import Foundation

// MARK: - Conventions

public let voiceProtocolVersion = 1

public struct VoiceWireError: Error, CustomStringConvertible {
    public let reason: String
    public let detail: String
    public init(_ reason: String, _ detail: String = "") { self.reason = reason; self.detail = detail }
    public var description: String { detail.isEmpty ? reason : "\(reason): \(detail)" }
}

/// Nanoseconds of the host clock (`mach_absolute_time` scaled, the same clock as CLOCK_UPTIME_RAW), carried as a decimal string
/// because uptime nanoseconds pass 2^53 after 104 days.
public struct HostNs: Codable, Hashable, Comparable, Sendable {
    public let value: UInt64
    public init(_ value: UInt64) { self.value = value }
    public init(from decoder: Decoder) throws {
        let text = try decoder.singleValueContainer().decode(String.self)
        guard let value = UInt64(text), text == String(value) else {
            throw VoiceWireError("decode_error", "host_ns \(text)")
        }
        self.value = value
    }
    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(String(value))
    }
    public static func < (a: HostNs, b: HostNs) -> Bool { a.value < b.value }
}

/// JSON coding for every voice message and file: snake_case on the wire, every integral number a safe non-negative integer.
/// Identifiers used as JSON object keys (receipt ids) are lowercase UUIDs, which the key conversion leaves unchanged.
public enum VoiceWire {
    public static let maxSafeInteger: Int64 = 9_007_199_254_740_991

    public static func encoder() -> JSONEncoder {
        let e = JSONEncoder()
        e.keyEncodingStrategy = .convertToSnakeCase
        e.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return e
    }
    public static func decoder() -> JSONDecoder {
        let d = JSONDecoder()
        d.keyDecodingStrategy = .convertFromSnakeCase
        return d
    }

    /// Decodes one object after checking the numeric rule of the conventions: a negative or unsafe integer is a decode error,
    /// never clamped.
    public static func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        let object: Any
        do { object = try JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]) }
        catch { throw VoiceWireError("decode_error", "json") }
        try checkNumbers(object, path: "")
        do { return try decoder().decode(type, from: data) }
        catch let error as VoiceWireError { throw error }
        catch { throw VoiceWireError("decode_error", "\(T.self): \(error)") }
    }
    /// Decodes a value already parsed by JSONSerialization (for example the `value` of a reply).
    public static func decode<T: Decodable>(_ type: T.Type, fromObject object: Any) throws -> T {
        let data: Data
        do { data = try JSONSerialization.data(withJSONObject: object, options: [.fragmentsAllowed]) }
        catch { throw VoiceWireError("decode_error", "value") }
        return try decode(type, from: data)
    }
    public static func encode<T: Encodable>(_ value: T) throws -> Data {
        do { return try encoder().encode(value) }
        catch { throw VoiceWireError("decode_error", "encode \(T.self): \(error)") }
    }
    /// The JSON object of an encodable value, so message fields can be merged with an envelope.
    public static func object<T: Encodable>(_ value: T) throws -> [String: Any] {
        let data = try encode(value)
        guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw VoiceWireError("decode_error", "not an object: \(T.self)")
        }
        return object
    }

    private static func checkNumbers(_ value: Any, path: String) throws {
        switch value {
        case let dict as [String: Any]:
            for (key, item) in dict { try checkNumbers(item, path: path + "." + key) }
        case let array as [Any]:
            for (index, item) in array.enumerated() { try checkNumbers(item, path: path + "[\(index)]") }
        case let number as NSNumber where CFGetTypeID(number) != CFBooleanGetTypeID():
            let double = number.doubleValue
            guard double.isFinite else { throw VoiceWireError("decode_error", "number at \(path)") }
            if double.rounded() == double && (double < 0 || double > Double(maxSafeInteger)) {
                throw VoiceWireError("decode_error", "integer out of range at \(path)")
            }
        default:
            break
        }
    }
}

/// A field the wire carries as `null` when it has no value (never omitted), as the TypeScript twin reads it.
@propertyWrapper
public struct Nullable<T: Codable & Hashable & Sendable>: Codable, Hashable, Sendable {
    public var wrappedValue: T?
    public init(wrappedValue: T?) { self.wrappedValue = wrappedValue }
    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        wrappedValue = container.decodeNil() ? nil : try container.decode(T.self)
    }
    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        if let value = wrappedValue { try container.encode(value) } else { try container.encodeNil() }
    }
}
extension KeyedDecodingContainer {
    /// A missing nullable field decodes as nil, like an explicit null.
    public func decode<T>(_ type: Nullable<T>.Type, forKey key: Key) throws -> Nullable<T> {
        try decodeIfPresent(type, forKey: key) ?? Nullable(wrappedValue: nil)
    }
}

// MARK: - Formats and source

public enum VoiceLane: String, Codable, CaseIterable, Sendable {
    case speak, listen
    public var sourceKind: SourceKind { self == .speak ? .mic : .remote }
}
public enum SourceKind: String, Codable, CaseIterable, Sendable {
    case mic, remote
    public var lane: VoiceLane { self == .mic ? .speak : .listen }
}

/// Half-open interval of samples, frames, bytes or text units.
public struct SampleRange: Codable, Hashable, Sendable {
    public var first: Int64
    public var endExclusive: Int64
    public init(first: Int64, endExclusive: Int64) { self.first = first; self.endExclusive = endExclusive }
    public var count: Int64 { endExclusive - first }
    public var isEmpty: Bool { endExclusive <= first }
    /// The one conversion to an inclusive interval, for a peer that needs one; an empty range has none.
    public var closed: ClosedRange<Int64>? { isEmpty ? nil : first...(endExclusive - 1) }
}

public enum PCMEncoding: String, Codable, Sendable {
    case s16le, f32le
    public var bytesPerSample: Int { self == .s16le ? 2 : 4 }
    /// The ring header code of this encoding.
    public var ringCode: UInt32 { self == .s16le ? 1 : 2 }
    public init?(ringCode: UInt32) {
        switch ringCode { case 1: self = .s16le; case 2: self = .f32le; default: return nil }
    }
}

public struct PCMFormat: Codable, Hashable, Sendable {
    public var sampleRate: Int64
    public var channels: Int64
    public var encoding: PCMEncoding
    public init(sampleRate: Int64, channels: Int64, encoding: PCMEncoding) {
        self.sampleRate = sampleRate; self.channels = channels; self.encoding = encoding
    }
    public var isValid: Bool { sampleRate > 0 && channels > 0 && channels <= 32 }
    public var bytesPerFrame: Int64 { channels * Int64(encoding.bytesPerSample) }
}

public struct RawMap: Codable, Hashable, Sendable {
    public var viewId: String
    public var sampleRate: Int64
    public var anchorSample: Int64
    public var anchorNs: HostNs
    public init(viewId: String, sampleRate: Int64, anchorSample: Int64, anchorNs: HostNs) {
        self.viewId = viewId; self.sampleRate = sampleRate; self.anchorSample = anchorSample; self.anchorNs = anchorNs
    }
}

public struct SourceAnchor: Codable, Hashable, Sendable {
    public var sample: Int64
    public var hostNs: HostNs
    public init(sample: Int64, hostNs: HostNs) { self.sample = sample; self.hostNs = hostNs }
}

public enum SourceViewRole: String, Sendable { case processed, converted, raw }

public struct SourceRef: Codable, Hashable, Sendable {
    public var callId: String
    public var captureInstance: String
    public var sourceKind: SourceKind
    public var sourceGeneration: Int64
    public var captureEpoch: Int64
    public var processingGeneration: Int64
    public var viewId: String
    public var sampleRate: Int64
    public var format: PCMFormat
    @Nullable public var captureRate: Int64?
    public var hostAnchorId: String
    public var anchor: SourceAnchor
    public var processingDelayFrames: Int64
    public var resamplerDelayFrames: Int64
    @Nullable public var parentViewId: String?
    @Nullable public var rawMap: RawMap?
    public init(callId: String, captureInstance: String, sourceKind: SourceKind, sourceGeneration: Int64, captureEpoch: Int64,
                processingGeneration: Int64, viewId: String, sampleRate: Int64, format: PCMFormat, captureRate: Int64?,
                hostAnchorId: String, anchor: SourceAnchor, processingDelayFrames: Int64, resamplerDelayFrames: Int64,
                parentViewId: String?, rawMap: RawMap?) {
        self.callId = callId; self.captureInstance = captureInstance; self.sourceKind = sourceKind
        self.sourceGeneration = sourceGeneration; self.captureEpoch = captureEpoch; self.processingGeneration = processingGeneration
        self.viewId = viewId; self.sampleRate = sampleRate; self.format = format; self.captureRate = captureRate
        self.hostAnchorId = hostAnchorId; self.anchor = anchor; self.processingDelayFrames = processingDelayFrames
        self.resamplerDelayFrames = resamplerDelayFrames; self.parentViewId = parentViewId; self.rawMap = rawMap
    }
    public static func viewId(kind: SourceKind, role: SourceViewRole, encoding: PCMEncoding, rate: Int64) -> String {
        "\(kind.rawValue):\(role.rawValue):\(encoding.rawValue):\(rate)"
    }
    public static func hostAnchorId(captureInstance: String, captureEpoch: Int64, kind: SourceKind) -> String {
        "\(captureInstance):\(captureEpoch):\(kind.rawValue)"
    }
}

// MARK: - Parents and PCM

/// JSON array `[call_id, lane, parent_id, attempt, output_epoch]`, carried as a string.
public struct ParentKey: Codable, Hashable, Sendable, CustomStringConvertible {
    public let callId: String
    public let lane: VoiceLane
    public let parentId: String
    public let attempt: Int64
    public let outputEpoch: Int64
    public let text: String
    public init(callId: String, lane: VoiceLane, parentId: String, attempt: Int64, outputEpoch: Int64) throws {
        guard !callId.isEmpty, !parentId.isEmpty, attempt >= 0, outputEpoch >= 0 else {
            throw VoiceWireError("decode_error", "parent key identity")
        }
        self.callId = callId; self.lane = lane; self.parentId = parentId; self.attempt = attempt; self.outputEpoch = outputEpoch
        let data = try JSONSerialization.data(withJSONObject: [callId, lane.rawValue, parentId, attempt, outputEpoch] as [Any],
                                              options: [.withoutEscapingSlashes])
        text = String(decoding: data, as: UTF8.self)
    }
    public init(parsing text: String) throws {
        guard let parts = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [Any], parts.count == 5,
              let call = parts[0] as? String, let laneName = parts[1] as? String, let lane = VoiceLane(rawValue: laneName),
              let parent = parts[2] as? String, let attempt = (parts[3] as? NSNumber)?.int64Value,
              let epoch = (parts[4] as? NSNumber)?.int64Value else {
            throw VoiceWireError("decode_error", "parent_key")
        }
        try self.init(callId: call, lane: lane, parentId: parent, attempt: attempt, outputEpoch: epoch)
        guard self.text == text else { throw VoiceWireError("decode_error", "parent_key not canonical") }
    }
    public init(from decoder: Decoder) throws {
        try self.init(parsing: try decoder.singleValueContainer().decode(String.self))
    }
    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(text)
    }
    public var description: String { text }
    public static func == (a: ParentKey, b: ParentKey) -> Bool { a.text == b.text }
    public func hash(into hasher: inout Hasher) { hasher.combine(text) }
}

public struct PCMBlock: Codable, Hashable, Sendable {
    public var callId: String
    public var lane: VoiceLane
    public var parentId: String
    public var attempt: Int64
    public var outputEpoch: Int64
    public var targetGeneration: Int64
    public var firstFrame: Int64
    public var frameCount: Int64
    public var pageId: String
    public var file: String
    public var byteOffset: Int64
    public var byteCount: Int64
    public var format: PCMFormat
    @Nullable public var predecessorFirstFrame: Int64?
    public var written: Bool
    public init(callId: String, lane: VoiceLane, parentId: String, attempt: Int64, outputEpoch: Int64, targetGeneration: Int64,
                firstFrame: Int64, frameCount: Int64, pageId: String, file: String, byteOffset: Int64, byteCount: Int64,
                format: PCMFormat, predecessorFirstFrame: Int64?, written: Bool) {
        self.callId = callId; self.lane = lane; self.parentId = parentId; self.attempt = attempt; self.outputEpoch = outputEpoch
        self.targetGeneration = targetGeneration; self.firstFrame = firstFrame; self.frameCount = frameCount; self.pageId = pageId
        self.file = file; self.byteOffset = byteOffset; self.byteCount = byteCount; self.format = format
        self.predecessorFirstFrame = predecessorFirstFrame; self.written = written
    }
    public func parentKey() throws -> ParentKey {
        try ParentKey(callId: callId, lane: lane, parentId: parentId, attempt: attempt, outputEpoch: outputEpoch)
    }
    public var frames: SampleRange { SampleRange(first: firstFrame, endExclusive: firstFrame + frameCount) }
}

// MARK: - Playback evidence

public struct ProgressCounters: Codable, Hashable, Sendable {
    public var writtenThrough: Int64
    public var durableThrough: Int64
    public var queuedThrough: Int64
    public var deviceAcceptedThrough: Int64
    public var renderedThrough: Int64
    public init(writtenThrough: Int64 = 0, durableThrough: Int64 = 0, queuedThrough: Int64 = 0,
                deviceAcceptedThrough: Int64 = 0, renderedThrough: Int64 = 0) {
        self.writtenThrough = writtenThrough; self.durableThrough = durableThrough; self.queuedThrough = queuedThrough
        self.deviceAcceptedThrough = deviceAcceptedThrough; self.renderedThrough = renderedThrough
    }
}

public enum FenceKind: String, Codable, Sendable {
    case none, cancel, graphRebuild = "graph_rebuild", privacyStop = "privacy_stop", callEnd = "call_end",
         deviceRetired = "device_retired", captureExit = "capture_exit", previousCaptureExited = "previous_capture_exited"
}
public struct Fence: Codable, Hashable, Sendable {
    public var kind: FenceKind
    public var complete: Bool
    public init(kind: FenceKind, complete: Bool) { self.kind = kind; self.complete = complete }
}
public enum ReceiptKind: String, Codable, Sendable { case progress, terminal }

public struct PlaybackReceipt: Codable, Hashable, Sendable {
    public var receiptId: String
    public var callId: String
    public var captureInstance: String
    public var lane: VoiceLane
    public var parentKey: ParentKey
    public var parentId: String
    public var attempt: Int64
    public var outputEpoch: Int64
    public var kind: ReceiptKind
    public var counters: ProgressCounters
    @Nullable public var discarded: SampleRange?
    @Nullable public var uncertain: SampleRange?
    public var fence: Fence
    public var originCaptureInstance: String
    @Nullable public var postEffectFramesRendered: Int64?
    @Nullable public var failure: String?
    public var hostNs: HostNs
    public init(receiptId: String, callId: String, captureInstance: String, parentKey: ParentKey, kind: ReceiptKind,
                counters: ProgressCounters, discarded: SampleRange?, uncertain: SampleRange?, fence: Fence,
                originCaptureInstance: String, postEffectFramesRendered: Int64?, failure: String?, hostNs: HostNs) {
        self.receiptId = receiptId; self.callId = callId; self.captureInstance = captureInstance; self.lane = parentKey.lane
        self.parentKey = parentKey; self.parentId = parentKey.parentId; self.attempt = parentKey.attempt
        self.outputEpoch = parentKey.outputEpoch; self.kind = kind; self.counters = counters; self.discarded = discarded
        self.uncertain = uncertain; self.fence = fence; self.originCaptureInstance = originCaptureInstance
        self.postEffectFramesRendered = postEffectFramesRendered; self.failure = failure; self.hostNs = hostNs
    }
    /// The parent identity fields agree with the parent key.
    public var isCoherent: Bool {
        lane == parentKey.lane && parentId == parentKey.parentId && attempt == parentKey.attempt && outputEpoch == parentKey.outputEpoch
    }
}

// MARK: - Controls, cuts, command intervals

public struct SourceCut: Codable, Hashable, Sendable {
    public var lane: VoiceLane
    public var targetGeneration: Int64
    public var sourceKind: SourceKind
    public var captureEpoch: Int64
    public var processingGeneration: Int64
    public var cutSample: Int64
    public var hostNs: HostNs
    public var requestedTarget: String
    public var controlId: String
    public init(lane: VoiceLane, targetGeneration: Int64, sourceKind: SourceKind, captureEpoch: Int64, processingGeneration: Int64,
                cutSample: Int64, hostNs: HostNs, requestedTarget: String, controlId: String) {
        self.lane = lane; self.targetGeneration = targetGeneration; self.sourceKind = sourceKind; self.captureEpoch = captureEpoch
        self.processingGeneration = processingGeneration; self.cutSample = cutSample; self.hostNs = hostNs
        self.requestedTarget = requestedTarget; self.controlId = controlId
    }
}

public struct CommandInterval: Codable, Hashable, Sendable {
    public var commandGeneration: Int64
    public var callId: String
    public var sourceKind: SourceKind
    public var captureEpoch: Int64
    public var first: Int64
    @Nullable public var endExclusive: Int64?
    public var startHostNs: HostNs
    @Nullable public var endHostNs: HostNs?
    public init(commandGeneration: Int64, callId: String, captureEpoch: Int64, first: Int64, endExclusive: Int64?,
                startHostNs: HostNs, endHostNs: HostNs?) {
        self.commandGeneration = commandGeneration; self.callId = callId; self.sourceKind = .mic; self.captureEpoch = captureEpoch
        self.first = first; self.endExclusive = endExclusive; self.startHostNs = startHostNs; self.endHostNs = endHostNs
    }
}

public enum ListenSelectorState: String, Codable, Sendable {
    case original = "ORIGINAL", preparing = "PREPARING", interpreted = "INTERPRETED", recovering = "RECOVERING"
}
public enum ArbiterState: String, Codable, Sendable { case own = "OWN", translated = "TRANSLATED", stopped = "STOPPED" }

// MARK: - Voice snapshot

public enum RouteStatus: String, Codable, Sendable {
    case documented, metadataEligible = "metadata_eligible", accessConfirmed = "access_confirmed",
         qualityObserved = "quality_observed", catalogConflict = "catalog_conflict", unavailable,
         notEstablished = "not_established", priceUnknown = "price_unknown"
}
public struct TargetOption: Codable, Hashable, Sendable {
    public var bcp47: String
    public var label: String
    public var lanes: [VoiceLane]
    public var status: RouteStatus
    @Nullable public var reason: String?
    public var manifestDate: String
}
public enum SourceHealth: String, Codable, Sendable { case ok, degraded, gap, down }
public enum VoicePreset: String, Codable, Sendable { case higher, lower, auto, ownClone = "own_clone" }

public struct LaneBacklog: Codable, Hashable, Sendable {
    public var unsynthesizedMs: Int64
    public var unsynthesizedChars: Int64
    public var unrenderedMs: Int64
    public var delayed: Bool
    public init(unsynthesizedMs: Int64 = 0, unsynthesizedChars: Int64 = 0, unrenderedMs: Int64 = 0, delayed: Bool = false) {
        self.unsynthesizedMs = unsynthesizedMs; self.unsynthesizedChars = unsynthesizedChars
        self.unrenderedMs = unrenderedMs; self.delayed = delayed
    }
}
public struct LaneCounts: Codable, Hashable, Sendable {
    public var said: Int64 = 0
    public var unsaid: Int64 = 0
    public var uncertain: Int64 = 0
    public var cancelledByPerson: Int64 = 0
    public init() {}
}
public struct LaneTiming: Codable, Hashable, Sendable {
    @Nullable public var firstPcmMs: Int64? = nil
    @Nullable public var completePcmMs: Int64? = nil
    @Nullable public var firstRenderMs: Int64? = nil
    public init() {}
}
public struct LaneFault: Codable, Hashable, Sendable {
    public var reason: String
    public var sinceHostNs: HostNs
    public init(reason: String, sinceHostNs: HostNs) { self.reason = reason; self.sinceHostNs = sinceHostNs }
}
public struct LaneVoice: Codable, Hashable, Sendable {
    public var voiceId: String
    public var preset: VoicePreset
    public var model: String
    public init(voiceId: String, preset: VoicePreset, model: String) { self.voiceId = voiceId; self.preset = preset; self.model = model }
}
public struct LaneSource: Codable, Hashable, Sendable {
    public var provider: String
    public var ownerId: String
    public var captureEpoch: Int64
    public var health: SourceHealth
    public init(provider: String, ownerId: String, captureEpoch: Int64, health: SourceHealth) {
        self.provider = provider; self.ownerId = ownerId; self.captureEpoch = captureEpoch; self.health = health
    }
}
public struct LanePending: Codable, Hashable, Sendable {
    public var controlId: String
    public var target: String
    public var expiresHostNs: HostNs
    public init(controlId: String, target: String, expiresHostNs: HostNs) {
        self.controlId = controlId; self.target = target; self.expiresHostNs = expiresHostNs
    }
}
public enum LaneState: String, Codable, Sendable { case own, off, preparing, translating, recovering, suspended, faulted }

public struct LaneSnapshot: Codable, Hashable, Sendable {
    public var lane: VoiceLane
    @Nullable public var requestedTarget: String?
    @Nullable public var audibleTarget: String?
    public var targetGeneration: Int64
    public var state: LaneState
    public var selector: ListenSelectorState?
    public var arbiter: ArbiterState?
    @Nullable public var pending: LanePending?
    @Nullable public var cut: SourceCut?
    public var backlog: LaneBacklog
    public var voice: LaneVoice
    @Nullable public var translatorModel: String?
    public var source: LaneSource
    public var faults: [LaneFault]
    public var counts: LaneCounts
    public var timing: LaneTiming
    public init(lane: VoiceLane, requestedTarget: String?, audibleTarget: String?, targetGeneration: Int64, state: LaneState,
                selector: ListenSelectorState?, arbiter: ArbiterState?, pending: LanePending?, cut: SourceCut?,
                backlog: LaneBacklog, voice: LaneVoice, translatorModel: String?, source: LaneSource, faults: [LaneFault],
                counts: LaneCounts, timing: LaneTiming) {
        self.lane = lane; self.requestedTarget = requestedTarget; self.audibleTarget = audibleTarget
        self.targetGeneration = targetGeneration; self.state = state; self.selector = selector; self.arbiter = arbiter
        self.pending = pending; self.cut = cut; self.backlog = backlog; self.voice = voice; self.translatorModel = translatorModel
        self.source = source; self.faults = faults; self.counts = counts; self.timing = timing
    }
}

public enum WorkerState: String, Codable, Sendable { case absent, starting, ready, restarting, draining, stopped }
public struct WorkerStatus: Codable, Hashable, Sendable {
    public var state: WorkerState
    @Nullable public var workerInstance: String?
    @Nullable public var reason: String?
    public init(state: WorkerState, workerInstance: String?, reason: String?) {
        self.state = state; self.workerInstance = workerInstance; self.reason = reason
    }
}
public enum UplinkStatus: String, Codable, Sendable { case processed, unavailable, notBlackhole = "not_blackhole" }
public struct Uplink: Codable, Hashable, Sendable {
    public var status: UplinkStatus
    @Nullable public var reason: String?
    public init(status: UplinkStatus, reason: String?) { self.status = status; self.reason = reason }
}
public enum HeadphonesState: String, Codable, Sendable { case present, lost, unknown }
public enum RouteConfidence: String, Codable, Sendable { case observed, declared, unknown }
public struct Headphones: Codable, Hashable, Sendable {
    public var state: HeadphonesState
    @Nullable public var uid: String?
    public var routeConfidence: RouteConfidence
    public init(state: HeadphonesState, uid: String?, routeConfidence: RouteConfidence) {
        self.state = state; self.uid = uid; self.routeConfidence = routeConfidence
    }
}
public struct CommandState: Codable, Hashable, Sendable {
    public var held: Bool
    public var commandGeneration: Int64
    public init(held: Bool, commandGeneration: Int64) { self.held = held; self.commandGeneration = commandGeneration }
}
public enum RecordingState: String, Codable, Sendable { case on, off }

public struct VoiceSnapshot: Codable, Hashable, Sendable {
    @Nullable public var callId: String?
    public var captureInstance: String
    public var stateRevision: Int64
    public var lastControlSeq: Int64
    public var recording: RecordingState
    public var worker: WorkerStatus
    public var speak: LaneSnapshot
    public var listen: LaneSnapshot
    public var uplink: Uplink
    public var headphones: Headphones
    public var command: CommandState
    public var targets: [TargetOption]
    public var conferenceInputSilent: Bool
    public init(callId: String?, captureInstance: String, stateRevision: Int64, lastControlSeq: Int64, recording: RecordingState,
                worker: WorkerStatus, speak: LaneSnapshot, listen: LaneSnapshot, uplink: Uplink, headphones: Headphones,
                command: CommandState, targets: [TargetOption], conferenceInputSilent: Bool) {
        self.callId = callId; self.captureInstance = captureInstance; self.stateRevision = stateRevision
        self.lastControlSeq = lastControlSeq; self.recording = recording; self.worker = worker; self.speak = speak
        self.listen = listen; self.uplink = uplink; self.headphones = headphones; self.command = command; self.targets = targets
        self.conferenceInputSilent = conferenceInputSilent
    }
}

// MARK: - Voice plan and recognizer profiles

public struct CommitProfile: Codable, Hashable, Sendable {
    public var strategy: String?
    public var endOfTurnThreshold: Double?
    public var vadSilenceThresholdSecs: Double?
    public var safeguardAfterMs: Int64?
    public var safeguardReplyTimeoutMs: Int64?
    public var maxEndpointDelayMs: Int64?
    public var idleTimeoutMs: Int64?
    public var eotThreshold: Double?
    public var eotTimeoutMs: Int64?
}
public struct CostPolicy: Codable, Hashable, Sendable {
    public var mode: String
    @Nullable public var limitUsdPerCallHour: Double?
    public var allowedOptionalChanges: [String]
}
public struct VoicePlanSource: Codable, Hashable, Sendable {
    public var provider: String
    public var model: String
    public var viewId: String
    public var commit: CommitProfile
}
public struct VoicePlanSynthesis: Codable, Hashable, Sendable {
    public var endpoint: String
    public var model: String
    public var voiceId: String
    public var preset: VoicePreset
    public var outputFormat: String
}
public struct VoicePlanTarget: Codable, Hashable, Sendable {
    public var bcp47: String
    @Nullable public var script: String?
    @Nullable public var region: String?
}
public struct VoicePlanEvidence: Codable, Hashable, Sendable {
    public var routeStatus: RouteStatus
    public var manifestDate: String
}
public struct VoicePlan: Codable, Hashable, Sendable {
    public var voicePlanId: String
    public var lane: VoiceLane
    public var sourcePlan: VoicePlanSource
    public var translationMode: String
    public var translatorModel: String
    public var translatorProfileId: String
    public var synthesis: VoicePlanSynthesis
    public var target: VoicePlanTarget
    public var costPolicy: CostPolicy
    public var evidence: VoicePlanEvidence
}

// MARK: - Capture ↔ voice worker

/// The fields every message between capture and the voice worker carries.
public struct ChannelEnvelope: Codable, Sendable {
    public var v: Int64
    public var type: String
    public var callId: String
    public var captureInstance: String
    @Nullable public var workerInstance: String?
    public var seq: Int64
    public init(type: String, callId: String, captureInstance: String, workerInstance: String?, seq: Int64) {
        self.v = Int64(voiceProtocolVersion); self.type = type; self.callId = callId; self.captureInstance = captureInstance
        self.workerInstance = workerInstance; self.seq = seq
    }
}

public struct SourceStart: Codable, Hashable, Sendable {
    public var sourceGeneration: Int64
    public var captureEpoch: Int64
    public var processingGeneration: Int64
    public var view: SourceRef
    public var startSample: Int64
    public var startHostNs: HostNs
    public init(sourceGeneration: Int64, captureEpoch: Int64, processingGeneration: Int64, view: SourceRef, startSample: Int64,
                startHostNs: HostNs) {
        self.sourceGeneration = sourceGeneration; self.captureEpoch = captureEpoch; self.processingGeneration = processingGeneration
        self.view = view; self.startSample = startSample; self.startHostNs = startHostNs
    }
}
public struct PerSource<T: Codable & Hashable & Sendable>: Codable, Hashable, Sendable {
    public var mic: T?
    public var remote: T?
    public init(mic: T? = nil, remote: T? = nil) { self.mic = mic; self.remote = remote }
    public subscript(kind: SourceKind) -> T? {
        get { kind == .mic ? mic : remote }
        set { if kind == .mic { mic = newValue } else { remote = newValue } }
    }
}
public struct PerLane<T: Codable & Hashable & Sendable>: Codable, Hashable, Sendable {
    public var speak: T
    public var listen: T
    public init(speak: T, listen: T) { self.speak = speak; self.listen = listen }
    public subscript(lane: VoiceLane) -> T {
        get { lane == .speak ? speak : listen }
        set { if lane == .speak { speak = newValue } else { listen = newValue } }
    }
}

public enum LaneMode: String, Codable, Sendable { case own, off, translate }
public struct LaneDesired: Codable, Hashable, Sendable {
    public var mode: LaneMode
    @Nullable public var target: String?
    public var targetGeneration: Int64
    @Nullable public var cut: SourceCut?
    @Nullable public var voicePlanId: String?
    public init(mode: LaneMode, target: String?, targetGeneration: Int64, cut: SourceCut?, voicePlanId: String?) {
        self.mode = mode; self.target = target; self.targetGeneration = targetGeneration; self.cut = cut; self.voicePlanId = voicePlanId
    }
}
public struct InventoryPage: Codable, Hashable, Sendable {
    public var pageId: String
    public var file: String
    public var firstFrame: Int64
    public var byteCount: Int64
    public init(pageId: String, file: String, firstFrame: Int64, byteCount: Int64) {
        self.pageId = pageId; self.file = file; self.firstFrame = firstFrame; self.byteCount = byteCount
    }
}
public enum ParentHoldState: String, Codable, Sendable { case queued, rendering, fenced, released }
public struct ParentInventory: Codable, Hashable, Sendable {
    public var parentKey: ParentKey
    public var counters: ProgressCounters
    public var pages: [InventoryPage]
    public var state: ParentHoldState
    public init(parentKey: ParentKey, counters: ProgressCounters, pages: [InventoryPage], state: ParentHoldState) {
        self.parentKey = parentKey; self.counters = counters; self.pages = pages; self.state = state
    }
}
public struct Inventory: Codable, Hashable, Sendable {
    public var complete: Bool
    public var parents: [ParentInventory]
    public init(parents: [ParentInventory]) { complete = true; self.parents = parents }
}

public struct CaptureHello: Codable, Sendable {
    public var requestId: String
    public var sources: PerSource<SourceStart>
    public var views: [SourceRef]
    public var lanes: PerLane<LaneDesired>
    public var inventory: Inventory
    public var receipts: [PlaybackReceipt]
    public var commandIntervals: [CommandInterval]
    public var privacyStopped: Bool
    public var callEnded: Bool
    public init(requestId: String, sources: PerSource<SourceStart>, views: [SourceRef], lanes: PerLane<LaneDesired>,
                inventory: Inventory, receipts: [PlaybackReceipt], commandIntervals: [CommandInterval], privacyStopped: Bool,
                callEnded: Bool) {
        self.requestId = requestId; self.sources = sources; self.views = views; self.lanes = lanes; self.inventory = inventory
        self.receipts = receipts; self.commandIntervals = commandIntervals; self.privacyStopped = privacyStopped
        self.callEnded = callEnded
    }
}
public struct LaneRestore: Codable, Hashable, Sendable {
    public var targetGeneration: Int64
    public var nextUnitOrdinal: Int64
    public var quarantinedParents: [ParentKey]
    public var retryEligible: [ParentKey]
}
public struct CaptureHelloReply: Codable, Sendable {
    public var workerInstance: String
    public var journalReady: Bool
    public var targets: [TargetOption]
    public var restored: PerLane<LaneRestore>
}
public struct Heartbeat: Codable, Sendable {
    public var rawMaps: PerSource<RawMap>
    public var viewsRevision: Int64
    public var hostNs: HostNs
    public init(rawMaps: PerSource<RawMap>, viewsRevision: Int64, hostNs: HostNs) {
        self.rawMaps = rawMaps; self.viewsRevision = viewsRevision; self.hostNs = hostNs
    }
}
public struct Discontinuity: Codable, Hashable, Sendable {
    public var sourceKind: SourceKind
    public var processingGeneration: Int64
    public var atSample: Int64
    public init(sourceKind: SourceKind, processingGeneration: Int64, atSample: Int64) {
        self.sourceKind = sourceKind; self.processingGeneration = processingGeneration; self.atSample = atSample
    }
}
public struct ViewsChanged: Codable, Sendable {
    public var requestId: String
    public var views: [SourceRef]
    public var discontinuity: [Discontinuity]
    public init(requestId: String, views: [SourceRef], discontinuity: [Discontinuity]) {
        self.requestId = requestId; self.views = views; self.discontinuity = discontinuity
    }
}
public struct LanePrepare: Codable, Sendable {
    public var requestId: String
    public var controlId: String
    public var lane: VoiceLane
    public var target: String
    public var targetGeneration: Int64
    @Nullable public var voicePlan: VoicePlan?
    public init(requestId: String, controlId: String, lane: VoiceLane, target: String, targetGeneration: Int64, voicePlan: VoicePlan?) {
        self.requestId = requestId; self.controlId = controlId; self.lane = lane; self.target = target
        self.targetGeneration = targetGeneration; self.voicePlan = voicePlan
    }
}
public struct LanePrepareReply: Codable, Sendable {
    public var prepared: Bool
    public var route: VoicePlan?
    public var pending: Bool?
}
public struct LaneCommit: Codable, Sendable {
    public var requestId: String
    public var controlId: String
    public var cut: SourceCut
    public init(requestId: String, controlId: String, cut: SourceCut) { self.requestId = requestId; self.controlId = controlId; self.cut = cut }
}
public struct LaneCommitReply: Codable, Sendable { public var committed: Bool }
public struct LaneAbort: Codable, Sendable {
    public var requestId: String
    public var controlId: String
    public var lane: VoiceLane
    public var reason: String
    public init(requestId: String, controlId: String, lane: VoiceLane, reason: String) {
        self.requestId = requestId; self.controlId = controlId; self.lane = lane; self.reason = reason
    }
}
public enum StopMode: String, Codable, Sendable { case own, off }
public struct LaneStop: Codable, Sendable {
    public var requestId: String
    public var controlId: String
    public var lane: VoiceLane
    public var mode: StopMode
    public var atBlock: Int64
    public init(requestId: String, controlId: String, lane: VoiceLane, mode: StopMode, atBlock: Int64) {
        self.requestId = requestId; self.controlId = controlId; self.lane = lane; self.mode = mode; self.atBlock = atBlock
    }
}
public struct LaneStopReply: Codable, Sendable { public var cancelledParents: [ParentKey] }
public struct CommandIntervalMessage: Codable, Sendable {
    public var requestId: String
    public var interval: CommandInterval
    public init(requestId: String, interval: CommandInterval) { self.requestId = requestId; self.interval = interval }
}
public struct ProgressMessage: Codable, Sendable {
    public var receipt: PlaybackReceipt
    public init(receipt: PlaybackReceipt) { self.receipt = receipt }
}
public struct ReceiptMessage: Codable, Sendable {
    public var requestId: String
    public var receipt: PlaybackReceipt
    public init(requestId: String, receipt: PlaybackReceipt) { self.requestId = requestId; self.receipt = receipt }
}
public enum CancelStatusResult: String, Codable, Sendable { case zeroOutput = "zero_output", partial, unknown }
public struct CancelResult: Codable, Hashable, Sendable {
    public var parentKey: ParentKey
    public var fencedAtFrame: Int64
    public var irrevocableFrames: Int64
    public var effectStateRevoked: Bool
    public var status: CancelStatusResult
    public init(parentKey: ParentKey, fencedAtFrame: Int64, irrevocableFrames: Int64, effectStateRevoked: Bool, status: CancelStatusResult) {
        self.parentKey = parentKey; self.fencedAtFrame = fencedAtFrame; self.irrevocableFrames = irrevocableFrames
        self.effectStateRevoked = effectStateRevoked; self.status = status
    }
}
public struct CancelStatusReply: Codable, Sendable {
    public var requestId: String
    public var parentKey: ParentKey
    public var result: CancelResult
    public init(requestId: String, parentKey: ParentKey, result: CancelResult) {
        self.requestId = requestId; self.parentKey = parentKey; self.result = result
    }
}
public enum DeviceRouteState: String, Codable, Sendable { case ready, lost, migrating }
public struct DeviceRoute: Codable, Sendable {
    public var requestId: String
    public var lane: VoiceLane
    public var outputEpoch: Int64
    public var state: DeviceRouteState
    public var uid: String
    public var format: PCMFormat
    public var latencyFrames: Int64
    public init(requestId: String, lane: VoiceLane, outputEpoch: Int64, state: DeviceRouteState, uid: String, format: PCMFormat,
                latencyFrames: Int64) {
        self.requestId = requestId; self.lane = lane; self.outputEpoch = outputEpoch; self.state = state; self.uid = uid
        self.format = format; self.latencyFrames = latencyFrames
    }
}
public enum CaptureFaultScope: String, Codable, Sendable {
    case speak, listen, sourceMic = "source_mic", sourceRemote = "source_remote", capture
}
public struct CaptureFault: Codable, Sendable {
    public var scope: CaptureFaultScope
    public var reason: String
    /// The parent whose block was refused, and how many of its frames were accepted before.
    public var parentKey: ParentKey?
    public var acceptedFrames: Int64?
    public init(scope: CaptureFaultScope, reason: String, parentKey: ParentKey? = nil, acceptedFrames: Int64? = nil) {
        self.scope = scope; self.reason = reason; self.parentKey = parentKey; self.acceptedFrames = acceptedFrames
    }
}
public struct PrivacyStop: Codable, Sendable {
    public var requestId: String
    public init(requestId: String) { self.requestId = requestId }
}
public struct CallEnd: Codable, Sendable {
    public var requestId: String
    public var lastSamples: PerSource<Int64>
    public init(requestId: String, lastSamples: PerSource<Int64>) { self.requestId = requestId; self.lastSamples = lastSamples }
}
public struct Shutdown: Codable, Sendable {
    public var requestId: String
    public var reason: String
    public init(requestId: String, reason: String) { self.requestId = requestId; self.reason = reason }
}

// Worker → capture.
public struct WorkerHello: Codable, Sendable {
    public var workerInstance: String
    public var pid: Int64
    public var `protocol`: Int64
    public var callId: String
}
public struct LaneReady: Codable, Sendable {
    public var controlId: String
    public var lane: VoiceLane
    public var targetGeneration: Int64
    public var firstUnitReady: Bool
}
public struct LanePrepareFailed: Codable, Sendable {
    public var controlId: String
    public var lane: VoiceLane
    public var reason: String
    public var detail: String?
}
public struct PCMBlockMessage: Codable, Sendable {
    public var block: PCMBlock
    /// How fast this parent is played; its first block decides for the whole parent. Absent, the configured speed holds.
    public var speed: Double?
}
public enum ParentGeneration: String, Codable, Sendable { case complete, failed }
public struct ParentEnd: Codable, Sendable {
    public var parentKey: ParentKey
    public var finalFrameCount: Int64
    public var generation: ParentGeneration
    public var reason: String?
}
public struct CancelStatus: Codable, Sendable {
    public var requestId: String
    public var parentKey: ParentKey
    public var reason: String
}
public struct CancelLane: Codable, Sendable {
    public var lane: VoiceLane
    public var targetGeneration: Int64
    public var reason: String
    public var cancelledParents: [ParentKey]
}
/// The lane's voice stops at the next gap between words and goes on by itself after `holdMs`, or later when it is held again; 0 lets it go on at once.
public struct HoldVoice: Codable, Sendable {
    public var lane: VoiceLane
    public var holdMs: Int64
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        lane = try c.decode(VoiceLane.self, forKey: .lane); holdMs = try c.decode(Int64.self, forKey: .holdMs)
        guard holdMs >= 0 else { throw DecodingError.dataCorruptedError(forKey: .holdMs, in: c, debugDescription: "hold_ms must not be negative") }
    }
}
/// The lane's voice sounds quieter for `lowerMs`, then as before; 0 brings it back at once.
public struct LowerVoice: Codable, Sendable {
    public var lane: VoiceLane
    public var lowerMs: Int64
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        lane = try c.decode(VoiceLane.self, forKey: .lane); lowerMs = try c.decode(Int64.self, forKey: .lowerMs)
        guard lowerMs >= 0 else { throw DecodingError.dataCorruptedError(forKey: .lowerMs, in: c, debugDescription: "lower_ms must not be negative") }
    }
}
public struct LaneStatus: Codable, Sendable {
    public var lane: VoiceLane
    public var backlog: LaneBacklog
    public var sourceHealth: SourceHealth
    public var counts: LaneCounts
    public var timing: LaneTiming
    public var faults: [LaneFault]
}
public struct LaneFaultMessage: Codable, Sendable {
    public var lane: VoiceLane
    public var reason: String
    public var unitIds: [String]?
    public var interval: SampleRange?
}
public struct PCMCheckpointAck: Codable, Sendable {
    public var parentKey: ParentKey
    public var durableThrough: Int64
}
public struct ReceiptAck: Codable, Sendable { public var receiptId: String }
public enum DrainResult: String, Codable, Sendable { case complete, timeout, failed }
public struct SourceDrainResult: Codable, Sendable {
    public var sourceKind: SourceKind
    public var drained: DrainResult
    public var lastFinal: String?
}
public struct CallEndComplete: Codable, Sendable { public var sources: [SourceDrainResult] }

/// A person's replay of an exposed interval, forwarded by capture; the worker answers through the ordinary output path or with
/// lane status `replay_unavailable`.
public struct ReplayRequest: Codable, Sendable {
    public var lane: VoiceLane
    public var intervalId: String
    public var commandGeneration: Int64
    public init(lane: VoiceLane, intervalId: String, commandGeneration: Int64) {
        self.lane = lane; self.intervalId = intervalId; self.commandGeneration = commandGeneration
    }
}
/// Worker → capture: keep processed frames [from_sample, to_sample) of a source until unpinned.
public struct SourcePin: Codable, Sendable {
    public var pinId: String
    public var kind: SourceKind
    public var fromSample: Int64
    public var toSample: Int64
    public init(pinId: String, kind: SourceKind, fromSample: Int64, toSample: Int64) {
        self.pinId = pinId; self.kind = kind; self.fromSample = fromSample; self.toSample = toSample
    }
}
public struct SourceUnpin: Codable, Sendable {
    public var pinId: String
    public init(pinId: String) { self.pinId = pinId }
}
/// Capture → worker: the pin is held, or refused with its reason (`retention_exhausted`).
public struct SourcePinResult: Codable, Sendable {
    public var pinId: String
    public var ok: Bool
    public var reason: String?
    public init(pinId: String, ok: Bool, reason: String?) { self.pinId = pinId; self.ok = ok; self.reason = reason }
}

// MARK: - Capture ↔ attach child (voice controls)

public enum VoiceControlCommand: String, Codable, Sendable {
    case voiceStatus = "voice_status", voiceSpeak = "voice_speak", voiceListen = "voice_listen", voiceOwn = "voice_own",
         voiceOff = "voice_off", voicePtt = "voice_ptt", voiceLiveVolume = "voice_live_volume",
         voiceReplay = "voice_replay", recordingStop = "recording_stop"
    /// Controls that act natively and are never dropped while the worker or the engine is away.
    public var isPriority: Bool { [.voiceOwn, .voiceOff, .voicePtt, .voiceLiveVolume, .recordingStop].contains(self) }
}
public struct VoiceControlArgs: Codable, Sendable {
    public var target: String?
    public var lane: VoiceLane?
    public var on: Bool?
    public var intervalId: String?
    public var volume: Double?
    public init(target: String? = nil, lane: VoiceLane? = nil, on: Bool? = nil, intervalId: String? = nil, volume: Double? = nil) {
        self.target = target; self.lane = lane; self.on = on; self.intervalId = intervalId; self.volume = volume
    }
}
public struct VoiceControlCmd: Codable, Sendable {
    public var v: Int64
    public var type: String
    public var id: String
    public var cmd: VoiceControlCommand
    public var args: VoiceControlArgs
    @Nullable public var expectedCallId: String?
    @Nullable public var expectedCaptureInstance: String?
    public var controlSeq: Int64
}
public struct VoiceControlAck: Codable, Sendable {
    public var v: Int64
    public var type: String
    public var id: String
    public var ok: Bool
    @Nullable public var err: String?
    public var stateRevision: Int64
    public init(id: String, ok: Bool, err: String?, stateRevision: Int64) {
        v = Int64(voiceProtocolVersion); type = "ack"; self.id = id; self.ok = ok; self.err = err; self.stateRevision = stateRevision
    }
}
/// The reply value of a press: the acknowledged start of the command interval.
public struct PttPress: Codable, Sendable {
    public var commandGeneration: Int64
    public var firstSample: Int64
    public var startHostNs: HostNs
    public init(commandGeneration: Int64, firstSample: Int64, startHostNs: HostNs) {
        self.commandGeneration = commandGeneration; self.firstSample = firstSample; self.startHostNs = startHostNs
    }
}
public struct VoiceControlEnvelope: Codable, Sendable {
    public var v: Int64
    public var type: String
    @Nullable public var callId: String?
    public var captureInstance: String
    public var stateRevision: Int64
    public var lastControlSeq: Int64
    public var payload: VoiceSnapshot
    public init(payload: VoiceSnapshot) {
        v = Int64(voiceProtocolVersion); type = "voice_control"; callId = payload.callId
        captureInstance = payload.captureInstance; stateRevision = payload.stateRevision
        lastControlSeq = payload.lastControlSeq; self.payload = payload
    }
}

// MARK: - Voice worker ↔ local speech

/// The worker's hello to local speech, with the converted local views of its call.
public struct LocalHello: Codable, Sendable {
    public var proto: Int64
    public var pid: Int64
    public var buildSha: String
    public var role: String
    public var epoch: Int64
    public var callId: String
    public var views: [SourceRef]
}
/// Worker → local speech: the call's converted local views changed (also sent right after the hello).
public struct LocalViewsChanged: Codable, Sendable {
    public var views: [SourceRef]
    public init(views: [SourceRef]) { self.views = views }
}
/// Local speech's hello fields for a voice worker: the local model and the languages it reads.
public struct LocalSpeechHello: Codable, Sendable {
    public var model: String
    public var languages: [String]
    /// configuration keys read with an invalid value (the default applies)
    public var issues: [String]
    public init(model: String, languages: [String], issues: [String] = []) { self.model = model; self.languages = languages; self.issues = issues }
    private enum CodingKeys: String, CodingKey { case model, languages, issues }
    /// `issues` is optional on the wire (older hellos omit it), so an answer without it decodes with none.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        model = try c.decode(String.self, forKey: .model)
        languages = try c.decode([String].self, forKey: .languages)
        issues = try c.decodeIfPresent([String].self, forKey: .issues) ?? []
    }
}
public struct LocalWord: Codable, Hashable, Sendable {
    public var text: String
    public var first: Int64
    public var endExclusive: Int64
    public init(text: String, first: Int64, endExclusive: Int64) { self.text = text; self.first = first; self.endExclusive = endExclusive }
}
public struct AsrFinal: Codable, Sendable {
    public var type: String
    public var sourceRef: SourceRef
    public var jobId: String
    public var words: [LocalWord]
    public var range: SampleRange
    public var model: String
    @Nullable public var language: String?
    public init(sourceRef: SourceRef, jobId: String, words: [LocalWord], range: SampleRange, model: String, language: String?) {
        type = "asr_final"; self.sourceRef = sourceRef; self.jobId = jobId; self.words = words; self.range = range; self.model = model
        self.language = language
    }
}
public struct LocalVad: Codable, Sendable {
    public var type: String
    public var sourceRef: SourceRef
    public var range: SampleRange
    public var speech: Bool
    public init(sourceRef: SourceRef, range: SampleRange, speech: Bool) {
        type = "vad"; self.sourceRef = sourceRef; self.range = range; self.speech = speech
    }
}
public struct TranscribeSpan: Codable, Sendable {
    public var type: String
    public var id: String
    public var sourceRef: SourceRef
    public var range: SampleRange
    public var model: String
    public var languages: [String]
}
public struct TranscribeResult: Codable, Sendable {
    public var type: String
    public var id: String
    public var sourceRef: SourceRef
    public var words: [LocalWord]
    public var range: SampleRange
    public var rtf: Double
    public init(id: String, sourceRef: SourceRef, words: [LocalWord], range: SampleRange, rtf: Double) {
        type = "transcribe_result"; self.id = id; self.sourceRef = sourceRef; self.words = words; self.range = range; self.rtf = rtf
    }
}

// MARK: - Files

/// Version 2 ring header (4096 bytes, little-endian, seqlock with `seq` odd while written); the body holds interleaved frames.
public enum VoiceRingLayout {
    public static let headerBytes = 4096
    public static let magic = "MCRG"
    public static let version: UInt16 = 2
    public static let magicOffset = 0, versionOffset = 4, sourceKind = 6, sampleRate = 8, encoding = 12, capacityFrames = 16,
        captureEpoch = 24, epochStartHostNs = 32, sourceGeneration = 40, seq = 48, writeIndex = 56, anchorSample = 64,
        anchorHostNs = 72, state = 80, enabled = 84, overruns = 88, ioCycles = 96, lastIoHostNs = 104, processingDelayNs = 112,
        converterLeadingFrames = 120, processingGeneration = 128, captureRate = 136, channels = 140, commandMaskGeneration = 144,
        discontinuityIndex = 152
    public static func sourceKindCode(_ kind: SourceKind) -> UInt16 { kind == .mic ? 0 : 1 }
}
public enum VoiceRingState: UInt32, Sendable { case idle = 0, capturing = 1, rebuilding = 2, off = 3 }

public enum VoicePaths {
    public static func master(_ mc: String, _ kind: SourceKind) -> String { "\(mc)/run/voice-master/\(kind.rawValue).ring" }
    /// The 16 kHz local view keeps the path main, local speech and the practice reader open.
    public static func localView(_ mc: String, _ kind: SourceKind) -> String { "\(mc)/run/voice-source/\(kind.rawValue).ring" }
    public static func converted(_ mc: String, _ kind: SourceKind, rate: Int64) -> String {
        "\(mc)/run/voice-source/\(kind.rawValue)-\(rate).ring"
    }
    /// A unix socket path holds at most 104 bytes and the data folder alone takes about 60, so the socket carries the last 12
    /// characters of the call id (the random tail of a UUIDv7), not the whole id.
    public static func callSocketKey(_ callId: String) -> String { String(callId.replacingOccurrences(of: "-", with: "").suffix(12)) }
    public static func workerSocket(_ mc: String, _ callId: String) -> String { "\(mc)/run/vw-\(callSocketKey(callId)).sock" }
    public static func callDir(_ mc: String, _ callId: String) -> String { "\(mc)/run/voice-\(callId)" }
    public static func spool(_ mc: String, _ callId: String, _ lane: VoiceLane) -> String {
        "\(mc)/run/voice-\(callId)/live/voice-pcm/\(lane.rawValue)"
    }
    public static func receipts(_ mc: String, _ callId: String) -> String { "\(mc)/run/voice-\(callId)/live/capture-receipts.json" }
    public static func voiceState(_ mc: String, _ callId: String) -> String { "\(mc)/run/voice-\(callId)/live/capture-voice-state.json" }
    public static func workerLog(_ mc: String, _ callId: String) -> String { "\(mc)/run/voice-worker-\(callId).log" }
}

public struct ReceiptOutboxFile: Codable, Sendable {
    public var callId: String
    public var captureInstance: String
    public var receipts: [String: PlaybackReceipt]
    public init(callId: String, captureInstance: String, receipts: [String: PlaybackReceipt]) {
        self.callId = callId; self.captureInstance = captureInstance; self.receipts = receipts
    }
}

public struct CaptureVoiceState: Codable, Sendable {
    public var callId: String
    public var sourceGenerations: PerLaneSource
    public var lanes: PerLane<LaneDesired>
    public var voicePlans: [VoicePlan]
    public var commandIntervals: [CommandInterval]
    public var outputEpochs: PerLane<Int64>
    public init(callId: String, sourceGenerations: PerLaneSource, lanes: PerLane<LaneDesired>, voicePlans: [VoicePlan],
                commandIntervals: [CommandInterval], outputEpochs: PerLane<Int64>) {
        self.callId = callId; self.sourceGenerations = sourceGenerations; self.lanes = lanes; self.voicePlans = voicePlans
        self.commandIntervals = commandIntervals; self.outputEpochs = outputEpochs
    }
}
/// Source generations by source kind.
public struct PerLaneSource: Codable, Hashable, Sendable {
    public var mic: Int64
    public var remote: Int64
    public init(mic: Int64, remote: Int64) { self.mic = mic; self.remote = remote }
    public subscript(kind: SourceKind) -> Int64 {
        get { kind == .mic ? mic : remote }
        set { if kind == .mic { mic = newValue } else { remote = newValue } }
    }
}

// MARK: - Reasons

public enum VoiceReason: String, Codable, CaseIterable, Sendable {
    case protocolVersion = "protocol_version", staleIdentity = "stale_identity", staleCall = "stale_call",
         staleGeneration = "stale_generation", decodeError = "decode_error", lineTooLong = "line_too_long", queueFull = "queue_full",
         mainIsReadOnly = "main_is_read_only"
    case workerStartTimeout = "worker_start_timeout", workerLost = "worker_lost", workerRestartLimit = "worker_restart_limit",
         captureAuthorityLost = "capture_authority_lost", journalUnavailable = "journal_unavailable",
         journalMailboxFull = "journal_mailbox_full", journalIdentityConflict = "journal_identity_conflict",
         journalRevisionConflict = "journal_revision_conflict", journalLaneFull = "journal_lane_full", journalTimeout = "journal_timeout"
    case keyMissing = "key_missing", keyReadTimeout = "key_read_timeout", apiRouteNotSelected = "api_route_not_selected",
         routeUnavailable = "route_unavailable", priceUnknown = "price_unknown"
    case sourceNotAcknowledged = "source_not_acknowledged", sourceEpochChanged = "source_epoch_changed", sourceGap = "source_gap",
         sourceViewMismatch = "source_view_mismatch", recognizerDown = "recognizer_down",
         commitSafeguardUnavailable = "commit_safeguard_unavailable", drainTimeout = "drain_timeout",
         callEndDrainTimeout = "call_end_drain_timeout", reconnectFailed = "reconnect_failed",
         retentionExhausted = "retention_exhausted", rotationDue = "rotation_due",
         localLanguageUnsupported = "local_language_unsupported", pendingBoundReached = "pending_bound_reached"
    case translationUnresolved = "translation_unresolved", translationTruncated = "translation_truncated",
         translationRefused = "translation_refused", translationInvalid = "translation_invalid",
         translationTimeout = "translation_timeout", literalCheckFailed = "literal_check_failed"
    case synthesisProtocolError = "synthesis_protocol_error", synthesisTimeout = "synthesis_timeout",
         formatUnsupported = "format_unsupported", pcmConflict = "pcm_conflict", pcmFileUnavailable = "pcm_file_unavailable",
         pcmFileShortRead = "pcm_file_short_read", spoolFull = "spool_full", spoolWriteFailed = "spool_write_failed",
         generationExceedsReservation = "generation_exceeds_reservation"
    case deviceLost = "device_lost", routeChanged = "route_changed", vpioFailed = "vpio_failed",
         bridgeUnderflow = "bridge_underflow", bridgeOverflow = "bridge_overflow", uplinkUnavailable = "uplink_unavailable",
         headphonesNeeded = "headphones_needed", callAppUnknown = "call_app_unknown",
         tapFailed = "tap_failed", unmuteFailed = "unmute_failed", receiptOutboxFull = "receipt_outbox_full",
         effectUnderrun = "effect_underrun", configValueInvalid = "config_value_invalid"
    case alreadyInTarget = "already_in_target", prepareSuperseded = "prepare_superseded", prepareTimeout = "prepare_timeout", targetUnsupported = "target_unsupported",
         controlExpired = "control_expired", captureUnavailable = "capture_unavailable", replayUnavailable = "replay_unavailable"

    public static func recognizerRefused(_ vendorErrorType: String) -> String { "recognizer_refused:\(vendorErrorType)" }
    public static func synthesisRefused(_ code: String) -> String { "synthesis_refused:\(code)" }
    public static func returnEchoBypassed(_ why: String) -> String { "return_echo_bypassed:\(why)" }
}

// MARK: - Configuration and bounds read by capture

/// The bounds and tunables capture uses, over their defaults; a value outside its range keeps the default and is named in
/// `issues`, so a mistyped setting is visible.
public struct CaptureVoiceTunables: Sendable {
    public var maxLineBytes = 1 << 20
    public var peerOutputQueueBytes = 4 << 20
    public var workerConnectRetryMs: Int64 = 100
    public var workerStartTimeoutMs: Int64 = 5000
    public var workerReplyTimeoutMs: Int64 = 2000
    public var workerRestartBackoffMs: Int64 = 1000
    public var workerRestartBackoffMaxMs: Int64 = 8000
    public var workerRestartsPerCall = 20
    public var callEndDrainMs: Int64 = 5000
    public var journalShutdownMs: Int64 = 2000
    public var prepareAckMs: Int64 = 200
    public var controlTimeoutMs: Int64 = 6000
    public var controlReplyCache = 256
    public var snapshotRateHz = 20
    public var receiptsMax = 256
    public var commandIntervalHistory = 64
    public var ringSeconds: Int64 = 900
    public var devicePrebufferMs: Int64 = 120
    public var deviceQueueMs: Int64 = 2000
    public var memoryBytesPerLane = 2 << 20
    public var bridgeLeadMinMs: Double = 40
    public var bridgeFifoMs: Double = 500
    public var bridgeReserveMs: Double = 100
    public var aecReferenceRingSeconds: Double = 10
    public var aecFilters = 64
    public var speed: Double = 1.0
    public var blackHoleUID = "BlackHole2ch_UID"
    /// How loud the live voice is under its translation until the person chooses: a fifth of itself while the translation pauses.
    public static let liveVolume = 0.45
    /// The person's own voice under Speak as, and the other side's under Listen as: from 0, silence, to 1.
    public var ownVolume = liveVolume, originalVolume = liveVolume
    public var headphonesUID: String?
    public var micUID: String?
    public var callSource = "auto"
    public var captureAuthorityTimeoutMs: Int64 = 1500
    public var commandHoldTimeoutMs: Int64 = 30_000
    public var workerHeartbeatMs: Int64 = 100
    public var routePollMs: Int64 = 1000
    public var progressIntervalMs: Int64 = 100
    public var originalPrimeWaitMs: Int64 = 500
    public var originalPrimePollMs: Int64 = 10
    public var cancelQuiescenceMs: Int64 = 20
    public var deviceStallMs: Int64 = 500
    public var pumpIntervalMs: Int64 = 5
    public var sourceGapMs: Int64 = 20
    public var sourceAnchorIntervalMs: Int64 = 1000
    public var returnDiscontinuityMs: Int64 = 20
    public var returnReferenceFreshnessMs: Int64 = 250
    public var pinsMax = 64
    /// Keys whose value was out of range or of the wrong type; each kept its default.
    public private(set) var issues: [String] = []

    public init() {}

    /// Reads `capture.*`, `worker.*`, `spool.*`, `voice.prebuffer_ms`, `bridge.*`, `aec.*` and `voice_out.*` from config.json. The
    /// heartbeat must stay within a quarter of the worker's capture-authority timeout, so the worker never declares capture lost
    /// between two heartbeats; a larger value counts as invalid.
    public init(config: [String: Any]) {
        func child(_ path: String) -> Any? {
            var node: Any? = config
            for key in path.split(separator: ".") { node = (node as? [String: Any])?[String(key)] }
            return node
        }
        func number(_ path: String, _ current: Double, _ low: Double, _ high: Double) -> Double {
            guard let raw = child(path) else { return current }
            guard let value = (raw as? NSNumber)?.doubleValue, CFGetTypeID(raw as CFTypeRef) != CFBooleanGetTypeID(),
                  value.isFinite, value >= low, value <= high else { issues.append(path); return current }
            return value
        }
        func integer(_ path: String, _ current: Int64, _ low: Int64, _ high: Int64) -> Int64 {
            let value = number(path, Double(current), Double(low), Double(high))
            guard value.rounded() == value else { issues.append(path); return current }
            return Int64(value)
        }
        func text(_ path: String) -> String? {
            guard let raw = child(path), !(raw is NSNull) else { return nil }
            guard let value = (raw as? String)?.trimmingCharacters(in: .whitespaces), !value.isEmpty else { issues.append(path); return nil }
            return value
        }
        workerConnectRetryMs = integer("capture.worker_connect_retry_ms", workerConnectRetryMs, 10, 1000)
        workerStartTimeoutMs = integer("capture.worker_start_timeout_ms", workerStartTimeoutMs, 1000, 30_000)
        workerReplyTimeoutMs = integer("capture.worker_reply_timeout_ms", workerReplyTimeoutMs, 500, 10_000)
        workerRestartBackoffMs = integer("capture.worker_restart_backoff_ms", workerRestartBackoffMs, 100, 10_000)
        workerRestartsPerCall = Int(integer("capture.worker_restarts_per_call", Int64(workerRestartsPerCall), 0, 100))
        callEndDrainMs = integer("worker.call_end_drain_ms", callEndDrainMs, 1000, 30_000)
        journalShutdownMs = integer("worker.journal_shutdown_ms", journalShutdownMs, 500, 10_000)
        prepareAckMs = integer("capture.prepare_ack_ms", prepareAckMs, 50, 2000)
        controlTimeoutMs = integer("capture.control_timeout_ms", controlTimeoutMs, 1000, 30_000)
        snapshotRateHz = Int(integer("capture.snapshot_rate_hz", Int64(snapshotRateHz), 1, 60))
        receiptsMax = Int(integer("capture.receipts_max", Int64(receiptsMax), 16, 4096))
        commandIntervalHistory = Int(integer("capture.command_interval_history", Int64(commandIntervalHistory), 8, 1024))
        ringSeconds = integer("capture.ring_seconds", ringSeconds, 60, 3600)
        devicePrebufferMs = integer("voice.prebuffer_ms", devicePrebufferMs, 0, 1000)
        deviceQueueMs = integer("spool.device_queue_ms", deviceQueueMs, 500, 10_000)
        bridgeLeadMinMs = number("bridge.lead_min_ms", bridgeLeadMinMs, 10, 500)
        bridgeFifoMs = number("bridge.fifo_ms", bridgeFifoMs, 100, 5000)
        bridgeReserveMs = number("bridge.reserve_ms", bridgeReserveMs, 20, 2000)
        aecReferenceRingSeconds = number("aec.reference_ring_s", aecReferenceRingSeconds, 1, 60)
        aecFilters = Int(integer("aec.filters", Int64(aecFilters), 1, 5000))
        speed = number("voice_out.speed", speed, 0.7, 1.2)
        originalVolume = number("voice_out.original_volume", originalVolume, 0, 1)
        // a volume that cannot be read may be a "no", so it keeps the person's own voice back
        ownVolume = number("voice_out.own_volume", ownVolume, 0, 1)
        if issues.contains("voice_out.own_volume") { ownVolume = 0 }
        blackHoleUID = text("voice_out.device") ?? blackHoleUID
        headphonesUID = text("voice_out.headphones_uid")
        micUID = text("voice_out.mic_uid")
        callSource = text("voice_out.call_source") ?? callSource
        if let raw = child("worker.capture_authority_timeout_ms") {
            if let value = (raw as? NSNumber)?.doubleValue, CFGetTypeID(raw as CFTypeRef) != CFBooleanGetTypeID(), value.isFinite, value > 0,
               value.rounded() == value { captureAuthorityTimeoutMs = Int64(value) }
        }
        commandHoldTimeoutMs = integer("capture.command_hold_timeout_ms", commandHoldTimeoutMs, 5000, 120_000)
        workerHeartbeatMs = integer("capture.worker_heartbeat_ms", workerHeartbeatMs, 20, 500)
        if workerHeartbeatMs * 4 > captureAuthorityTimeoutMs {
            issues.append("capture.worker_heartbeat_ms"); workerHeartbeatMs = CaptureVoiceTunables().workerHeartbeatMs
        }
        routePollMs = integer("capture.route_poll_ms", routePollMs, 100, 5000)
        progressIntervalMs = integer("capture.progress_interval_ms", progressIntervalMs, 20, 1000)
        originalPrimeWaitMs = integer("capture.original_prime_wait_ms", originalPrimeWaitMs, 0, 2000)
        originalPrimePollMs = integer("capture.original_prime_poll_ms", originalPrimePollMs, 1, 100)
        cancelQuiescenceMs = integer("capture.cancel_quiescence_ms", cancelQuiescenceMs, 1, 100)
        deviceStallMs = integer("capture.device_stall_ms", deviceStallMs, 100, 5000)
        pumpIntervalMs = integer("capture.pump_interval_ms", pumpIntervalMs, 1, 20)
        sourceGapMs = integer("capture.source_gap_ms", sourceGapMs, 5, 100)
        sourceAnchorIntervalMs = integer("capture.source_anchor_interval_ms", sourceAnchorIntervalMs, 250, 5000)
        returnDiscontinuityMs = integer("capture.return_discontinuity_ms", returnDiscontinuityMs, 5, 100)
        returnReferenceFreshnessMs = integer("capture.return_reference_freshness_ms", returnReferenceFreshnessMs, 50, 1000)
        pinsMax = Int(integer("capture.pins_max", Int64(pinsMax), 1, 1024))
    }
}
