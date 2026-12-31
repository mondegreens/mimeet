// Local speech's side of the voice worker's channel. The worker gives the converted local views of its call; local speech speaks only
// in those views (finals and speech activity at positions of the view) and transcribes a retained span only of a view it was given,
// at the local ring epoch it was given under. Raw audio, events for other readers and other calls' views never reach the worker.
import CopilotKit
import Foundation

/// The local model and the languages it reads, from the official model card's "Supported Languages"
/// (https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3). Matched by primary subtag, as the card lists base languages.
enum LocalModel {
    static let name = "tdt_v3"
    static let languages = ["bg", "hr", "cs", "da", "nl", "en", "et", "fi", "fr", "de", "el", "hu", "it", "lv", "lt", "mt", "pl", "pt",
                            "ro", "sk", "sl", "es", "sv", "ru", "uk"]
    /// Audio read on each side of a requested span: the model's context window of 2 s at the local rate; words outside the span are
    /// dropped.
    static let spanContextSamples: UInt64 = 32_000
    /// A span is served when the call names no language (open-language) or the model reads at least one of those it names.
    static func readsAny(_ tags: [String]) -> Bool { tags.isEmpty || tags.contains(where: reads) }
    static func reads(_ tag: String) -> Bool {
        guard let primary = tag.split(separator: "-", omittingEmptySubsequences: false).first, !primary.isEmpty else { return false }
        return languages.contains(primary.lowercased())
    }
}

/// One voice worker's views, each bound to the epoch of the local ring it was given under: a capture restart recreates the ring,
/// and positions of the old ring then name no audio.
struct VoiceWorkerViews {
    struct Bound: Equatable {
        let ref: SourceRef
        let ringEpoch: UInt64
    }
    static let localRate: Int64 = 16_000
    private(set) var byKind: [SourceKind: Bound] = [:]
    /// Local views given before their ring was open: bound at first use, once the ring has an epoch.
    private(set) var pending: [SourceKind: SourceRef] = [:]

    /// Keeps, per source kind, the converted local view at the local rate; any other view is ignored.
    mutating func replace(_ views: [SourceRef], ringEpoch: (SourceKind) -> UInt64?) {
        var next: [SourceKind: Bound] = [:], waiting: [SourceKind: SourceRef] = [:]
        for view in views where Self.isLocalView(view) {
            if let epoch = ringEpoch(view.sourceKind) { next[view.sourceKind] = Bound(ref: view, ringEpoch: epoch) }
            else { waiting[view.sourceKind] = view }
        }
        byKind = next; pending = waiting
    }
    /// The kind's view, binding a pending one to the ring's epoch as soon as the ring is open.
    mutating func bound(_ kind: SourceKind, ringEpoch: (SourceKind) -> UInt64?) -> Bound? {
        if let bound = byKind[kind] { return bound }
        guard let view = pending[kind], let epoch = ringEpoch(kind) else { return nil }
        let bound = Bound(ref: view, ringEpoch: epoch)
        byKind[kind] = bound; pending.removeValue(forKey: kind)
        return bound
    }
    /// The call the views belong to (the worker gives only its own call's views).
    var callId: String? { byKind.values.first?.ref.callId ?? pending.values.first?.callId }
    static func isLocalView(_ view: SourceRef) -> Bool {
        view.parentViewId != nil && view.sampleRate == localRate
            && view.viewId == SourceRef.viewId(kind: view.sourceKind, role: .converted, encoding: .s16le, rate: localRate)
    }
}

/// The channel's refusals of a span request.
enum LocalRefusal: String {
    case badView = "bad_view", languageUnsupported = "language_unsupported", spanEvicted = "span_evicted", busy
}

/// Why a span request cannot be served, checked in the order the channel names its refusals.
enum VoiceSpanCheck {
    enum ModelState { case loading, ready, missing }

    static func refusal(_ request: TranscribeSpan, given: VoiceWorkerViews.Bound?, currentRingEpoch: UInt64?, model: ModelState) -> String? {
        guard !request.range.isEmpty, request.range.first >= 0 else { return VoiceReason.decodeError.rawValue }
        guard let given, sameView(request.sourceRef, given.ref) else { return LocalRefusal.badView.rawValue }
        guard model != .missing, request.model == LocalModel.name, LocalModel.readsAny(request.languages) else {
            return LocalRefusal.languageUnsupported.rawValue
        }
        guard currentRingEpoch == given.ringEpoch else { return LocalRefusal.spanEvicted.rawValue }
        guard model == .ready else { return LocalRefusal.busy.rawValue }
        return nil
    }
    /// The identity fields a span's reference must share with the view the worker gave.
    static func sameView(_ a: SourceRef, _ b: SourceRef) -> Bool {
        a.viewId == b.viewId && a.sourceKind == b.sourceKind && a.callId == b.callId && a.captureInstance == b.captureInstance
            && a.sourceGeneration == b.sourceGeneration && a.captureEpoch == b.captureEpoch
    }
}

/// Turns the processed channel's events (absolute local-ring samples) into the worker's messages in its view. Speech activity is
/// reported when it starts, as an empty range at its first sample, and again with the whole range when it ends. A sound that may be speech
/// is reported in the same way with `speech` false.
struct VoiceWorkerEvents {
    private var speechStart: [SourceKind: UInt64] = [:]
    private var soundStart: [SourceKind: UInt64] = [:]

    enum Message {
        case final(AsrFinal)
        case vad(LocalVad)
    }

    mutating func translate(_ type: String, _ fields: [String: Any], kind: SourceKind, view: VoiceWorkerViews.Bound) -> Message? {
        guard let epoch = Self.u64(fields["epoch"]), epoch == view.ringEpoch else { return nil }
        switch type {
        case "vad":
            guard let sample = Self.u64(fields["sample"]), let edge = fields["kind"] as? String else { return nil }
            if edge == "start" {
                speechStart[kind] = sample
                let at = Int64(sample)
                return .vad(LocalVad(sourceRef: view.ref, range: SampleRange(first: at, endExclusive: at), speech: true))
            }
            guard edge == "end", let start = speechStart.removeValue(forKey: kind), sample >= start else { return nil }
            return .vad(LocalVad(sourceRef: view.ref, range: SampleRange(first: Int64(start), endExclusive: Int64(sample)), speech: true))
        case "sound":
            guard let sample = Self.u64(fields["sample"]), let edge = fields["kind"] as? String else { return nil }
            if edge == "start" {
                soundStart[kind] = sample
                return .vad(LocalVad(sourceRef: view.ref, range: SampleRange(first: Int64(sample), endExclusive: Int64(sample)), speech: false))
            }
            guard edge == "end", let start = soundStart.removeValue(forKey: kind), sample > start else { return nil }
            return .vad(LocalVad(sourceRef: view.ref, range: SampleRange(first: Int64(start), endExclusive: Int64(sample)), speech: false))
        case "asr_final":
            guard let first = Self.u64(fields["first_sample"]), let end = Self.u64(fields["last_sample"]), end >= first,
                  let model = fields["model"] as? String else { return nil }
            let words = Self.words(fields["words"])
            return .final(AsrFinal(sourceRef: view.ref, jobId: UUID().uuidString.lowercased(), words: words,
                                   range: SampleRange(first: Int64(first), endExclusive: Int64(end)), model: model,
                                   language: fields["lang"] as? String))
        default:
            return nil
        }
    }
    /// Model words `{w, s0, s1}` (absolute samples) as half-open word ranges.
    static func words(_ raw: Any?) -> [LocalWord] {
        guard let list = raw as? [[String: Any]] else { return [] }
        return list.compactMap { word in
            guard let text = word["w"] as? String, let start = u64(word["s0"]), let end = u64(word["s1"]) else { return nil }
            return LocalWord(text: text, first: Int64(start), endExclusive: Int64(max(start, end)))
        }
    }
    static func u64(_ value: Any?) -> UInt64? {
        if let n = value as? UInt64 { return n }
        if let n = value as? Int { return UInt64(exactly: n) }
        if let n = value as? NSNumber, n.doubleValue >= 0, n.doubleValue.rounded() == n.doubleValue { return n.uint64Value }
        return nil
    }
}

/// `source.local_queue`: span requests waiting or running at once; beyond it a request is refused `busy`.
enum LocalQueueBound {
    static let defaultValue = 8
    static let range = 1...64
    /// The configured bound, or the default with the key named when the value is out of range or not an integer.
    static func read(_ config: [String: Any]) -> (value: Int, invalid: Bool) {
        guard let raw = (config["source"] as? [String: Any])?["local_queue"] else { return (defaultValue, false) }
        guard let number = raw as? NSNumber, CFGetTypeID(number as CFTypeRef) != CFBooleanGetTypeID(), number.doubleValue.rounded() == number.doubleValue,
              range.contains(number.intValue) else { return (defaultValue, true) }
        return (number.intValue, false)
    }
}
