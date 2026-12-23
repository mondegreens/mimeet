import XCTest
import CopilotKit

/// The capture timings and the pin limit come from configuration: a missing key takes its default, and a value that is out of range
/// or of the wrong kind keeps the default and is named, so a bad configuration is visible instead of silently changing a call.
final class CaptureTimingTunablesTests: XCTestCase {
    private struct Timing {
        let key: String
        let low: Double
        let high: Double
        let standard: Double
        let read: (CaptureVoiceTunables) -> Double
    }

    private let timings: [Timing] = [
        Timing(key: "command_hold_timeout_ms", low: 5_000, high: 120_000, standard: 30_000, read: { Double($0.commandHoldTimeoutMs) }),
        Timing(key: "worker_heartbeat_ms", low: 20, high: 500, standard: 100, read: { Double($0.workerHeartbeatMs) }),
        Timing(key: "route_poll_ms", low: 100, high: 5_000, standard: 1_000, read: { Double($0.routePollMs) }),
        Timing(key: "progress_interval_ms", low: 20, high: 1_000, standard: 100, read: { Double($0.progressIntervalMs) }),
        Timing(key: "original_prime_wait_ms", low: 0, high: 2_000, standard: 500, read: { Double($0.originalPrimeWaitMs) }),
        Timing(key: "original_prime_poll_ms", low: 1, high: 100, standard: 10, read: { Double($0.originalPrimePollMs) }),
        Timing(key: "cancel_quiescence_ms", low: 1, high: 100, standard: 20, read: { Double($0.cancelQuiescenceMs) }),
        Timing(key: "device_stall_ms", low: 100, high: 5_000, standard: 500, read: { Double($0.deviceStallMs) }),
        Timing(key: "pump_interval_ms", low: 1, high: 20, standard: 5, read: { Double($0.pumpIntervalMs) }),
        Timing(key: "source_gap_ms", low: 5, high: 100, standard: 20, read: { Double($0.sourceGapMs) }),
        Timing(key: "source_anchor_interval_ms", low: 250, high: 5_000, standard: 1_000, read: { Double($0.sourceAnchorIntervalMs) }),
        Timing(key: "return_discontinuity_ms", low: 5, high: 100, standard: 20, read: { Double($0.returnDiscontinuityMs) }),
        Timing(key: "return_reference_freshness_ms", low: 50, high: 1_000, standard: 250, read: { Double($0.returnReferenceFreshnessMs) }),
        Timing(key: "pins_max", low: 1, high: 1_024, standard: 64, read: { Double($0.pinsMax) })
    ]

    /// A configuration with `value` under `capture.<key>`, and a roomy authority timeout so the heartbeat range is the only limit.
    private func tunables(_ key: String, _ value: Any) -> CaptureVoiceTunables {
        CaptureVoiceTunables(config: ["capture": [key: value], "worker": ["capture_authority_timeout_ms": 10_000]])
    }

    // Mutant: a key is read under another name, so the configured value never reaches the timing
    func testEveryTimingHasItsDocumentedDefaultWhenTheConfigurationIsEmpty() {
        let tunables = CaptureVoiceTunables(config: [:])
        XCTAssertTrue(tunables.issues.isEmpty)
        for timing in timings {
            XCTAssertEqual(timing.read(tunables), timing.standard, "default of capture.\(timing.key)")
        }
        XCTAssertEqual(Double(tunables.captureAuthorityTimeoutMs), 1_500)
    }

    // Mutant: a timing is not read from the configuration, or the bounds are narrower than documented
    func testEveryTimingTakesAValueInsideItsRangeIncludingBothEnds() {
        for timing in timings {
            let middle = ((timing.low + timing.high) / 2).rounded(.down)
            for value in [timing.low, middle, timing.high] {
                let result = tunables(timing.key, Int(value))
                XCTAssertEqual(timing.read(result), value, "capture.\(timing.key) = \(Int(value))")
                XCTAssertTrue(result.issues.isEmpty, "capture.\(timing.key) = \(Int(value)) reported \(result.issues)")
            }
        }
    }

    // Mutant: a value below the range is clamped or taken instead of being named
    func testAValueBelowTheRangeKeepsTheDefaultAndNamesTheKey() {
        for timing in timings {
            let result = tunables(timing.key, Int(timing.low) - 1)
            XCTAssertEqual(timing.read(result), timing.standard, "capture.\(timing.key)")
            XCTAssertEqual(result.issues, ["capture.\(timing.key)"])
        }
    }

    // Mutant: a value above the range is clamped or taken instead of being named
    func testAValueAboveTheRangeKeepsTheDefaultAndNamesTheKey() {
        for timing in timings {
            let result = tunables(timing.key, Int(timing.high) + 1)
            XCTAssertEqual(timing.read(result), timing.standard, "capture.\(timing.key)")
            XCTAssertEqual(result.issues, ["capture.\(timing.key)"])
        }
    }

    // Mutant: a fractional number is rounded and accepted
    func testAFractionalValueKeepsTheDefaultAndNamesTheKey() {
        for timing in timings {
            let result = tunables(timing.key, timing.low + 0.5)
            XCTAssertEqual(timing.read(result), timing.standard, "capture.\(timing.key)")
            XCTAssertEqual(result.issues, ["capture.\(timing.key)"])
        }
    }

    // Mutant: a boolean passes as the number 1 (or 0)
    func testABooleanKeepsTheDefaultAndNamesTheKey() {
        for timing in timings {
            let result = tunables(timing.key, true)
            XCTAssertEqual(timing.read(result), timing.standard, "capture.\(timing.key)")
            XCTAssertEqual(result.issues, ["capture.\(timing.key)"])
        }
    }

    // Mutant: a number written as text is converted
    func testAStringKeepsTheDefaultAndNamesTheKey() {
        for timing in timings {
            let result = tunables(timing.key, "\(Int(timing.low))")
            XCTAssertEqual(timing.read(result), timing.standard, "capture.\(timing.key)")
            XCTAssertEqual(result.issues, ["capture.\(timing.key)"])
        }
    }

    // Mutant: one bad key spoils the others in the same configuration
    func testOneBadKeyDoesNotChangeTheOtherKeys() {
        let result = CaptureVoiceTunables(config: ["capture": ["route_poll_ms": 50, "pump_interval_ms": 10, "pins_max": 128],
                                                  "worker": ["capture_authority_timeout_ms": 10_000]])
        XCTAssertEqual(result.routePollMs, 1_000)
        XCTAssertEqual(result.pumpIntervalMs, 10)
        XCTAssertEqual(result.pinsMax, 128)
        XCTAssertEqual(result.issues, ["capture.route_poll_ms"])
    }

    // MARK: heartbeat against the worker's authority timeout

    // Mutant: the heartbeat limit is the authority timeout itself, not a quarter of it
    func testAHeartbeatOfExactlyAQuarterOfTheAuthorityTimeoutIsValid() {
        let result = CaptureVoiceTunables(config: ["capture": ["worker_heartbeat_ms": 200],
                                                  "worker": ["capture_authority_timeout_ms": 800]])
        XCTAssertEqual(result.workerHeartbeatMs, 200)
        XCTAssertEqual(result.captureAuthorityTimeoutMs, 800)
        XCTAssertTrue(result.issues.isEmpty)
    }

    // Mutant: the quarter is compared with a greater-or-equal, so the exact quarter is refused
    func testAHeartbeatAboveAQuarterOfTheAuthorityTimeoutKeepsTheDefaultAndNamesTheKey() {
        let result = CaptureVoiceTunables(config: ["capture": ["worker_heartbeat_ms": 201],
                                                  "worker": ["capture_authority_timeout_ms": 800]])
        XCTAssertEqual(result.workerHeartbeatMs, 100)
        XCTAssertEqual(result.issues, ["capture.worker_heartbeat_ms"])
    }

    // Mutant: the heartbeat is compared with a fixed authority timeout instead of the configured one
    func testTheQuarterFollowsTheDefaultAuthorityTimeoutWhenNoneIsConfigured() {
        let atQuarter = CaptureVoiceTunables(config: ["capture": ["worker_heartbeat_ms": 375]])
        XCTAssertEqual(atQuarter.workerHeartbeatMs, 375)
        XCTAssertTrue(atQuarter.issues.isEmpty)
        let above = CaptureVoiceTunables(config: ["capture": ["worker_heartbeat_ms": 376]])
        XCTAssertEqual(above.workerHeartbeatMs, 100)
        XCTAssertEqual(above.issues, ["capture.worker_heartbeat_ms"])
    }

    // Mutant: a longer authority timeout does not widen the heartbeat range
    func testALongerAuthorityTimeoutAllowsAHeartbeatUpToTheRangeLimit() {
        let result = CaptureVoiceTunables(config: ["capture": ["worker_heartbeat_ms": 500],
                                                  "worker": ["capture_authority_timeout_ms": 2_000]])
        XCTAssertEqual(result.workerHeartbeatMs, 500)
        XCTAssertTrue(result.issues.isEmpty)
    }

    // Mutant: the authority timeout is reported as a configuration error although it is the worker's key
    func testTheAuthorityTimeoutIsTakenWhenItIsAPositiveIntegerAndNeverReported() {
        let taken = CaptureVoiceTunables(config: ["worker": ["capture_authority_timeout_ms": 4_000]])
        XCTAssertEqual(taken.captureAuthorityTimeoutMs, 4_000)
        XCTAssertTrue(taken.issues.isEmpty)
        for bad in [0, -5] as [Int] {
            let refused = CaptureVoiceTunables(config: ["worker": ["capture_authority_timeout_ms": bad]])
            XCTAssertEqual(refused.captureAuthorityTimeoutMs, 1_500, "value \(bad)")
            XCTAssertFalse(refused.issues.contains("worker.capture_authority_timeout_ms"), "value \(bad)")
        }
    }

    // MARK: cost policy

    private func decodeCostPolicy(_ object: [String: Any]) throws -> CostPolicy {
        try VoiceWire.decode(CostPolicy.self, from: try serialize(object))
    }

    // Mutant: the observe policy leaves the limit out of the wire object, so the worker cannot tell "no limit" from "missing"
    func testAnObservePolicyWritesItsEmptyLimitAsNull() throws {
        let policy = try decodeCostPolicy(obj(["mode": "observe", "limit_usd_per_call_hour": NSNull(), "allowed_optional_changes": [String]()]))
        let object = try assertWireKeys(policy, ["mode", "limit_usd_per_call_hour", "allowed_optional_changes"])
        XCTAssertEqual(object["mode"] as? String, "observe")
        XCTAssertTrue(object["limit_usd_per_call_hour"] is NSNull)
        XCTAssertEqual((object["allowed_optional_changes"] as? [Any])?.count, 0)
        try assertRoundTrip(policy)
    }

    // Mutant: the economical policy is written with the short field names of the earlier draft
    func testAnEconomicalPolicyKeepsItsLimitAndItsDeclaredChanges() throws {
        let policy = try decodeCostPolicy(obj(["mode": "economical", "limit_usd_per_call_hour": 2.5,
                                               "allowed_optional_changes": ["shorter_context", "cheaper_summary"]]))
        let object = try assertWireKeys(policy, ["mode", "limit_usd_per_call_hour", "allowed_optional_changes"])
        XCTAssertEqual(object["mode"] as? String, "economical")
        XCTAssertEqual(object["limit_usd_per_call_hour"] as? Double, 2.5)
        XCTAssertEqual(object["allowed_optional_changes"] as? [String], ["shorter_context", "cheaper_summary"])
        try assertRoundTrip(policy)
    }

    // MARK: messages between the voice worker and local speech

    private func sourceRefObject() throws -> [String: Any] {
        try VoiceWire.object(Fixture.sourceRef(kind: .mic))
    }

    private var wordObject: [String: Any] {
        obj(["text": "hello", "first": 100, "end_exclusive": 8_000])
    }

    private var rangeObject: [String: Any] {
        obj(["first": 100, "end_exclusive": 16_000])
    }

    // Mutant: the hello drops the views, so local speech cannot know which rings the worker may ask about
    func testTheWorkerHelloCarriesTheViewsItGivesLocalSpeech() throws {
        let ref = try sourceRefObject()
        let hello = try VoiceWire.decode(LocalHello.self, from: try serialize(obj([
            "type": "hello", "v": 1, "proto": 1, "pid": 4_242, "build_sha": "abc123", "role": "voice_worker", "epoch": 0,
            "call_id": "call-1", "views": [ref]])))
        let object = try VoiceWire.object(hello)
        XCTAssertEqual(object["call_id"] as? String, "call-1")
        XCTAssertEqual(object["role"] as? String, "voice_worker")
        let views = try XCTUnwrap(object["views"] as? [[String: Any]])
        XCTAssertEqual(views.count, 1)
        XCTAssertEqual(views.first?["view_id"] as? String, ref["view_id"] as? String)
        try assertRoundTrip(hello)
    }

    // Mutant: a views change loses the list it announces
    func testAViewsChangedMessageCarriesTheNewViews() throws {
        let ref = try sourceRefObject()
        let message = try VoiceWire.decode(LocalViewsChanged.self, from: try serialize(obj(["type": "views_changed", "v": 1, "views": [ref, ref]])))
        let object = try VoiceWire.object(message)
        XCTAssertEqual((object["views"] as? [Any])?.count, 2)
        try assertRoundTrip(message)
    }

    // Mutant: the local speech hello loses the languages, so the worker thinks the model reads everything
    func testTheLocalSpeechHelloCarriesTheModelAndItsLanguages() throws {
        let hello = try VoiceWire.decode(LocalSpeechHello.self, from: try serialize(obj(["model": "tdt_v3", "languages": ["en", "de", "uk"]])))
        let object = try assertWireKeysContaining(hello, ["model", "languages"])
        XCTAssertEqual(object["model"] as? String, "tdt_v3")
        XCTAssertEqual(object["languages"] as? [String], ["en", "de", "uk"])
        try assertRoundTrip(hello)
    }

    // Mutant: an empty language list is dropped, so a model that failed to load looks like one with no list
    func testTheLocalSpeechHelloKeepsAnEmptyLanguageList() throws {
        let hello = try VoiceWire.decode(LocalSpeechHello.self, from: try serialize(obj(["model": "tdt_v3", "languages": [String]()])))
        let object = try VoiceWire.object(hello)
        XCTAssertEqual(object["languages"] as? [String], [])
        try assertRoundTrip(hello)
    }

    // Mutant: a language list of the wrong kind is accepted
    func testALocalSpeechHelloWithBadLanguagesIsRefused() throws {
        try assertRefused(LocalSpeechHello.self, obj(["model": "tdt_v3", "languages": "en"]))
        try assertRefused(LocalSpeechHello.self, obj(["model": "tdt_v3", "languages": [1, 2]]))
    }

    // Mutant: the type name or a key of the final is spelled another way
    func testAnAsrFinalIsWrittenWithItsTypeAndSnakeCaseKeys() throws {
        let ref = try sourceRefObject()
        let final = try VoiceWire.decode(AsrFinal.self, from: try serialize(obj([
            "type": "asr_final", "source_ref": ref, "job_id": "job-1", "words": [wordObject], "range": rangeObject,
            "model": "tdt_v3", "language": "es"])))
        let object = try assertWireKeysContaining(final, ["type", "source_ref", "job_id", "words", "range", "model", "language"])
        XCTAssertEqual(object["type"] as? String, "asr_final")
        XCTAssertEqual(object["job_id"] as? String, "job-1")
        XCTAssertEqual(object["model"] as? String, "tdt_v3")
        XCTAssertEqual(object["language"] as? String, "es")
        let word = try XCTUnwrap((object["words"] as? [[String: Any]])?.first)
        XCTAssertEqual(word["text"] as? String, "hello")
        XCTAssertEqual(word["first"] as? Int, 100)
        XCTAssertEqual(word["end_exclusive"] as? Int, 8_000)
        let range = try XCTUnwrap(object["range"] as? [String: Any])
        XCTAssertEqual(range["end_exclusive"] as? Int, 16_000)
        try assertRoundTrip(final)
    }

    // Mutant: a final with no language is written with an empty string, which the worker reads as a language
    func testAnAsrFinalWithNoLanguageWritesNoLanguage() throws {
        let ref = try sourceRefObject()
        let final = try VoiceWire.decode(AsrFinal.self, from: try serialize(obj([
            "type": "asr_final", "source_ref": ref, "job_id": "job-2", "words": [wordObject], "range": rangeObject,
            "model": "tdt_v3", "language": NSNull()])))
        let object = try VoiceWire.object(final)
        XCTAssertNil(object["language"] as? String)
        try assertRoundTrip(final)
    }

    // Mutant: the voice-activity message is written with another type name, so the worker's health never hears it
    func testALocalVadIsWrittenWithItsTypeAndTheSpeechFlag() throws {
        let ref = try sourceRefObject()
        let vad = try VoiceWire.decode(LocalVad.self, from: try serialize(obj([
            "type": "vad", "source_ref": ref, "range": rangeObject, "speech": true])))
        let object = try assertWireKeysContaining(vad, ["type", "source_ref", "range", "speech"])
        XCTAssertEqual(object["type"] as? String, "vad")
        XCTAssertEqual(object["speech"] as? Bool, true)
        try assertRoundTrip(vad)
    }

    // Mutant: the transcribe result loses the request id, so the worker cannot match it to its request
    func testATranscribeResultIsWrittenWithItsTypeIdAndSpeed() throws {
        let ref = try sourceRefObject()
        let result = try VoiceWire.decode(TranscribeResult.self, from: try serialize(obj([
            "type": "transcribe_result", "id": "request-9", "source_ref": ref, "words": [wordObject], "range": rangeObject,
            "rtf": 0.25])))
        let object = try assertWireKeysContaining(result, ["type", "id", "source_ref", "words", "range", "rtf"])
        XCTAssertEqual(object["type"] as? String, "transcribe_result")
        XCTAssertEqual(object["id"] as? String, "request-9")
        XCTAssertEqual(object["rtf"] as? Double, 0.25)
        try assertRoundTrip(result)
    }

    /// The wire object of `value`, after checking that it has at least the keys in `required`.
    private func assertWireKeysContaining<T: Encodable>(_ value: T, _ required: [String], file: StaticString = #filePath,
                                                        line: UInt = #line) throws -> [String: Any] {
        let object = try VoiceWire.object(value)
        for key in required {
            XCTAssertNotNil(object[key], "missing key \(key)", file: file, line: line)
        }
        return object
    }
}
