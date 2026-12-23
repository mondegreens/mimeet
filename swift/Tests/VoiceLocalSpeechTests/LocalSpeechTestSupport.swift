import Foundation
import XCTest
import CopilotKit
@testable import copilot_localspeech

/// A JSON object from literal pairs of mixed value types.
func obj(_ pairs: KeyValuePairs<String, Any>) -> [String: Any] {
    var result: [String: Any] = [:]
    for pair in pairs { result[pair.key] = pair.value }
    return result
}

func serialize(_ object: [String: Any]) throws -> Data {
    try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes])
}

/// A copy of `object` with the value at `path` replaced.
func replacing(_ object: [String: Any], at path: [String], with value: Any) -> [String: Any] {
    var copy = object
    if path.count == 1 {
        copy[path[0]] = value
        return copy
    }
    let child = copy[path[0]] as? [String: Any] ?? [:]
    copy[path[0]] = replacing(child, at: Array(path.dropFirst()), with: value)
    return copy
}

/// The views the voice worker can hand to local speech, written the way the worker writes them.
enum TestRefs {
    static let callId = "call-1"
    static let captureInstance = "capture-1"

    private static func make(_ kind: SourceKind, convertedAt16k: Bool, withParent: Bool) -> SourceRef {
        let parent = SourceRef.viewId(kind: kind, role: .processed, encoding: .s16le, rate: 48_000)
        let viewId = convertedAt16k
            ? SourceRef.viewId(kind: kind, role: .converted, encoding: .s16le, rate: 16_000)
            : SourceRef.viewId(kind: kind, role: .converted, encoding: .s16le, rate: 48_000)
        return SourceRef(callId: callId, captureInstance: captureInstance, sourceKind: kind, sourceGeneration: 1, captureEpoch: 2,
                         processingGeneration: 3, viewId: viewId, sampleRate: convertedAt16k ? 16_000 : 48_000,
                         format: PCMFormat(sampleRate: convertedAt16k ? 16_000 : 48_000, channels: 1, encoding: .s16le),
                         captureRate: nil,
                         hostAnchorId: SourceRef.hostAnchorId(captureInstance: captureInstance, captureEpoch: 2, kind: kind),
                         anchor: SourceAnchor(sample: 480, hostNs: HostNs(1_000_000_000)), processingDelayFrames: 0,
                         resamplerDelayFrames: 0, parentViewId: withParent ? parent : nil, rawMap: nil)
    }

    /// The 16 kHz converted view with its parent: the only kind of view local speech reads.
    static func local(_ kind: SourceKind) -> SourceRef { make(kind, convertedAt16k: true, withParent: true) }
    /// A converted view at another rate.
    static func convertedAt48k(_ kind: SourceKind) -> SourceRef { make(kind, convertedAt16k: false, withParent: true) }
    /// A 16 kHz view that names no parent.
    static func orphan(_ kind: SourceKind) -> SourceRef { make(kind, convertedAt16k: true, withParent: false) }
    /// The master view: processed, at the capture rate, and with no parent.
    static func master(_ kind: SourceKind) -> SourceRef {
        SourceRef(callId: callId, captureInstance: captureInstance, sourceKind: kind, sourceGeneration: 1, captureEpoch: 2,
                  processingGeneration: 3, viewId: SourceRef.viewId(kind: kind, role: .processed, encoding: .s16le, rate: 48_000),
                  sampleRate: 48_000, format: PCMFormat(sampleRate: 48_000, channels: 1, encoding: .s16le), captureRate: nil,
                  hostAnchorId: SourceRef.hostAnchorId(captureInstance: captureInstance, captureEpoch: 2, kind: kind),
                  anchor: SourceAnchor(sample: 480, hostNs: HostNs(1_000_000_000)), processingDelayFrames: 0,
                  resamplerDelayFrames: 0, parentViewId: nil, rawMap: nil)
    }

    static func localViewId(_ kind: SourceKind) -> String {
        SourceRef.viewId(kind: kind, role: .converted, encoding: .s16le, rate: 16_000)
    }
}

/// Views bound the way the service binds them: the microphone ring is open at epoch 7654, the remote ring at epoch 8765.
func boundViews(_ refs: [SourceRef]) -> VoiceWorkerViews {
    var views = VoiceWorkerViews()
    views.replace(refs, ringEpoch: { kind in kind == .mic ? 7_654 : 8_765 })
    return views
}

/// The text of a value that may be an optional, an enum case or a plain string, lower-cased with no underscores.
func reasonText(_ value: Any?) -> String? {
    guard var current = value else { return nil }
    while Mirror(reflecting: current).displayStyle == .optional {
        guard let child = Mirror(reflecting: current).children.first else { return nil }
        current = child.value
    }
    return String(describing: current).lowercased().replacingOccurrences(of: "_", with: "")
}

func reasonName(_ reason: String) -> String {
    reason.lowercased().replacingOccurrences(of: "_", with: "")
}

/// Whether a whole number equal to `number` is stored anywhere inside `value`.
func holds(_ value: Any, integer number: Int, depth: Int = 5) -> Bool {
    if let found = value as? Int, found == number { return true }
    if let found = value as? Int64, Int(found) == number { return true }
    if let found = value as? UInt64, found == UInt64(number) { return true }
    guard depth > 0 else { return false }
    return Mirror(reflecting: value).children.contains { holds($0.value, integer: number, depth: depth - 1) }
}

/// Whether a string equal to `text` is stored anywhere inside `value`.
func holds(_ value: Any, string text: String, depth: Int = 5) -> Bool {
    if let found = value as? String, found == text { return true }
    guard depth > 0 else { return false }
    return Mirror(reflecting: value).children.contains { holds($0.value, string: text, depth: depth - 1) }
}

/// The payload of the enum case called `label` inside a result that may or may not be wrapped in an optional.
func payload(_ result: Any, _ label: String) -> Any? {
    var current = result
    while Mirror(reflecting: current).displayStyle == .optional {
        guard let child = Mirror(reflecting: current).children.first else { return nil }
        current = child.value
    }
    let mirror = Mirror(reflecting: current)
    guard mirror.displayStyle == .enum, let child = mirror.children.first, child.label == label else { return nil }
    return child.value
}
