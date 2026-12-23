import Foundation
import XCTest
import CopilotKit

/// Builds a JSON object from literal pairs of mixed value types.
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

func removing(_ object: [String: Any], key: String) -> [String: Any] {
    var copy = object
    copy.removeValue(forKey: key)
    return copy
}

func assertRefused<T: Decodable>(_ type: T.Type, _ object: [String: Any], file: StaticString = #filePath, line: UInt = #line) throws {
    let data = try serialize(object)
    XCTAssertThrowsError(try VoiceWire.decode(type, from: data), "\(type) accepted \(object)", file: file, line: line) { error in
        XCTAssertEqual((error as? VoiceWireError)?.reason, "decode_error", file: file, line: line)
    }
}

/// The wire object of `value`, after checking that its keys are exactly `expected`.
@discardableResult
func assertWireKeys<T: Encodable>(_ value: T, _ expected: [String], file: StaticString = #filePath, line: UInt = #line) throws -> [String: Any] {
    let object = try VoiceWire.object(value)
    XCTAssertEqual(object.keys.sorted(), expected.sorted(), file: file, line: line)
    return object
}

/// Encoding, decoding the result and encoding again gives the same object.
func assertRoundTrip<T: Codable>(_ value: T, file: StaticString = #filePath, line: UInt = #line) throws {
    let first = try VoiceWire.object(value)
    let decoded = try VoiceWire.decode(T.self, from: try serialize(first))
    let second = try VoiceWire.object(decoded)
    XCTAssertEqual(NSDictionary(dictionary: first), NSDictionary(dictionary: second), file: file, line: line)
}

enum Fixture {
    static let callId = "call-1"
    static let captureInstance = "capture-1"
    static let receiptA = "3f2a9c1e-0b4d-4e7a-9a53-1c2d3e4f5a6b"
    static let receiptB = "7c8d9e0f-1a2b-4c3d-8e4f-5a6b7c8d9e0f"

    static func parentKey(lane: VoiceLane = .speak, parent: String = "parent-1", attempt: Int64 = 0, epoch: Int64 = 3) throws -> ParentKey {
        try ParentKey(callId: callId, lane: lane, parentId: parent, attempt: attempt, outputEpoch: epoch)
    }

    static func sourceRef(kind: SourceKind = .mic, captureRate: Int64? = nil) -> SourceRef {
        SourceRef(callId: callId, captureInstance: captureInstance, sourceKind: kind, sourceGeneration: 1, captureEpoch: 2,
                  processingGeneration: 3,
                  viewId: SourceRef.viewId(kind: kind, role: .processed, encoding: .s16le, rate: 48_000), sampleRate: 48_000,
                  format: PCMFormat(sampleRate: 48_000, channels: 1, encoding: .s16le), captureRate: captureRate,
                  hostAnchorId: SourceRef.hostAnchorId(captureInstance: captureInstance, captureEpoch: 2, kind: kind),
                  anchor: SourceAnchor(sample: 480, hostNs: HostNs(1_000_000_000)), processingDelayFrames: 960,
                  resamplerDelayFrames: 0, parentViewId: nil, rawMap: nil)
    }

    static func cut(lane: VoiceLane = .listen, generation: Int64 = 2) -> SourceCut {
        SourceCut(lane: lane, targetGeneration: generation, sourceKind: lane.sourceKind, captureEpoch: 2, processingGeneration: 3,
                  cutSample: 96_000, hostNs: HostNs(2_000_000_000), requestedTarget: "en", controlId: "control-1")
    }

    static func interval(generation: Int64 = 4, released: Bool) -> CommandInterval {
        CommandInterval(commandGeneration: generation, callId: callId, captureEpoch: 2, first: 4_800,
                        endExclusive: released ? 9_600 : nil, startHostNs: HostNs(3_000_000_000),
                        endHostNs: released ? HostNs(3_100_000_000) : nil)
    }

    static func receipt(id: String = receiptA, key: ParentKey, kind: ReceiptKind = .terminal,
                        fence: Fence = Fence(kind: .none, complete: true), discarded: SampleRange? = nil,
                        uncertain: SampleRange? = nil) -> PlaybackReceipt {
        PlaybackReceipt(receiptId: id, callId: key.callId, captureInstance: captureInstance, parentKey: key, kind: kind,
                        counters: ProgressCounters(writtenThrough: 4_800, durableThrough: 2_400, queuedThrough: 4_800,
                                                   deviceAcceptedThrough: 3_000, renderedThrough: 2_000),
                        discarded: discarded, uncertain: uncertain, fence: fence, originCaptureInstance: captureInstance,
                        postEffectFramesRendered: nil, failure: nil, hostNs: HostNs(5_000_000_000))
    }

    static func pcmBlock(predecessor: Int64? = nil) -> PCMBlock {
        PCMBlock(callId: callId, lane: .speak, parentId: "parent-1", attempt: 0, outputEpoch: 3, targetGeneration: 2, firstFrame: 0,
                 frameCount: 4_800, pageId: "page-1", file: "/run/voice/speak/page-1.pcm", byteOffset: 0, byteCount: 19_200,
                 format: PCMFormat(sampleRate: 48_000, channels: 1, encoding: .f32le), predecessorFirstFrame: predecessor,
                 written: true)
    }

    static func laneSnapshot(_ lane: VoiceLane) -> LaneSnapshot {
        LaneSnapshot(lane: lane, requestedTarget: nil, audibleTarget: nil, targetGeneration: 0,
                     state: lane == .speak ? .own : .off,
                     selector: lane == .listen ? .original : nil, arbiter: lane == .speak ? .own : nil,
                     pending: nil, cut: nil, backlog: LaneBacklog(),
                     voice: LaneVoice(voiceId: "voice-1", preset: .auto, model: "model-1"), translatorModel: nil,
                     source: LaneSource(provider: "elevenlabs", ownerId: "lane", captureEpoch: 2, health: .ok),
                     faults: [], counts: LaneCounts(), timing: LaneTiming())
    }

    static func snapshot(callId: String? = Fixture.callId, revision: Int64 = 7) -> VoiceSnapshot {
        VoiceSnapshot(callId: callId, captureInstance: captureInstance, stateRevision: revision, lastControlSeq: 3,
                      recording: .on, worker: WorkerStatus(state: .ready, workerInstance: "worker-1", reason: nil),
                      speak: laneSnapshot(.speak), listen: laneSnapshot(.listen),
                      uplink: Uplink(status: .processed, reason: nil),
                      headphones: Headphones(state: .present, uid: "headphones-uid", routeConfidence: .observed),
                      command: CommandState(held: false, commandGeneration: 0), targets: [], conferenceInputSilent: false)
    }

    static func targetObject() -> [String: Any] {
        obj(["bcp47": "en", "label": "English", "lanes": ["speak", "listen"], "status": "documented", "reason": NSNull(),
             "manifest_date": "2026-12-20"])
    }

    static func voicePlanObject() -> [String: Any] {
        obj(["voice_plan_id": "plan-1", "lane": "listen",
             "source_plan": obj(["provider": "elevenlabs", "model": "scribe_v3_live", "view_id": "remote:processed:s16le:48000",
                                 "commit": obj(["strategy": "turn_prediction", "end_of_turn_threshold": 0.9,
                                                "vad_silence_threshold_secs": 1.5, "safeguard_after_ms": 20_000,
                                                "safeguard_reply_timeout_ms": 5_000])]),
             "translation_mode": "translate", "translator_model": "claude-sonnet-5-5", "translator_profile_id": "profile-1",
             "synthesis": obj(["endpoint": "dialogue_ws", "model": "eleven_v4_turbo", "voice_id": "voice-1", "preset": "auto",
                               "output_format": "pcm_48000"]),
             "target": obj(["bcp47": "en", "script": NSNull(), "region": NSNull()]),
             "cost_policy": obj(["mode": "observe", "limit_usd_per_call_hour": NSNull(), "allowed_optional_changes": [String]()]),
             "evidence": obj(["route_status": "documented", "manifest_date": "2026-12-20"])])
    }
}
