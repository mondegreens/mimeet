import XCTest
import CopilotKit
@testable import copilot_localspeech

/// What local speech tells the voice worker about its own events: finals and voice activity of the bound ring epoch, in the
/// positions of the view the worker was given.
final class VoiceWorkerEventsTests: XCTestCase {
    private let views = boundViews([TestRefs.local(.mic)])
    /// One translator per test, as local speech keeps one: a voice-activity start is held until its end.
    private var events = VoiceWorkerEvents()

    private func translate(_ type: String, _ fields: [String: Any]) -> Any {
        guard let bound = views.byKind[.mic] else {
            XCTFail("the microphone view was not bound")
            return NSNull()
        }
        return events.translate(type, fields, kind: .mic, view: bound) as Any
    }

    private func finalOf(_ type: String, _ fields: [String: Any]) throws -> [String: Any]? {
        guard let message = payload(translate(type, fields), "final") as? AsrFinal else { return nil }
        return try VoiceWire.object(message)
    }

    private func vadOf(_ fields: [String: Any]) throws -> [String: Any]? {
        guard let message = payload(translate("vad", fields), "vad") as? LocalVad else { return nil }
        return try VoiceWire.object(message)
    }

    private func range(_ object: [String: Any]?) -> [Int]? {
        guard let range = object?["range"] as? [String: Any], let first = range["first"] as? Int,
              let end = range["end_exclusive"] as? Int else { return nil }
        return [first, end]
    }

    private func finalFields(epoch: Int = 7_654, language: String? = nil) -> [String: Any] {
        var fields = obj(["source": "shadow", "channel": "mic", "epoch": epoch, "first_sample": 1_000, "last_sample": 9_000,
                          "model": "tdt_v3", "text": "hello world",
                          "words": [obj(["w": "hello", "s0": 1_000, "s1": 4_000, "conf": 0.9]),
                                    obj(["w": "world", "s0": 4_000, "s1": 9_000, "conf": 0.8])]])
        if let language { fields["lang"] = language }
        return fields
    }

    // MARK: voice activity

    // Mutant: a speech start is sent as a stretch of speech that has not happened yet
    func testASpeechStartIsAnEmptyRangeAtTheStartSample() throws {
        let object = try XCTUnwrap(try vadOf(obj(["channel": "mic", "epoch": 7_654, "kind": "start", "sample": 1_000])))
        XCTAssertEqual(range(object), [1_000, 1_000])
        XCTAssertEqual(object["speech"] as? Bool, true)
        XCTAssertEqual((object["source_ref"] as? [String: Any])?["view_id"] as? String, TestRefs.localViewId(.mic))
    }

    // Mutant: the first moment of a sound is told as speech, and a cough stops a voice
    func testTheFirstMomentOfASoundIsAnEmptyRangeThatIsNotSpeech() throws {
        let object = try soundOf(kind: "start", sample: 1_000)
        XCTAssertEqual(range(object), [1_000, 1_000])
        XCTAssertEqual(object["speech"] as? Bool, false)
    }
    // Mutant: the end of a sound is lost on the way, or told as another beginning, and a stopped voice waits for the slower detector
    func testTheEndOfASoundIsTheWholeRangeFromItsStartAndNotSpeech() throws {
        _ = try soundOf(kind: "start", sample: 1_000)
        let object = try soundOf(kind: "end", sample: 5_000)
        XCTAssertEqual(range(object), [1_000, 5_000])
        XCTAssertEqual(object["speech"] as? Bool, false)
        XCTAssertNil(payload(translate("sound", obj(["channel": "mic", "epoch": 7_654, "kind": "end", "sample": 6_000])), "vad"))
    }
    private func soundOf(kind: String, sample: Int) throws -> [String: Any] {
        try VoiceWire.object(try XCTUnwrap(payload(translate("sound", obj(["channel": "mic", "epoch": 7_654, "kind": kind, "sample": sample])), "vad") as? LocalVad))
    }

    // Mutant: a speech end is sent as the end sample alone
    // (the detectors send the start sample only with the start; the end carries its own sample)
    func testASpeechEndIsTheWholeRangeFromItsStart() throws {
        _ = try vadOf(obj(["channel": "mic", "epoch": 7_654, "kind": "start", "sample": 1_000]))
        let object = try XCTUnwrap(try vadOf(obj(["channel": "mic", "epoch": 7_654, "kind": "end", "sample": 5_000])))
        XCTAssertEqual(range(object), [1_000, 5_000])
        XCTAssertEqual(object["speech"] as? Bool, true)
    }

    // Mutant: an end with no start held is sent as a stretch from sample zero
    func testAnEndWithNoStartHeldIsNotSent() throws {
        XCTAssertNil(try vadOf(obj(["channel": "mic", "epoch": 7_654, "kind": "end", "sample": 5_000])))
    }

    // Mutant: voice activity of a ring that has been recreated is passed on with positions of the old ring
    func testVoiceActivityOfAnotherRingEpochIsDropped() throws {
        XCTAssertNil(try vadOf(obj(["channel": "mic", "epoch": 7_655, "kind": "start", "sample": 1_000])))
        XCTAssertNil(try vadOf(obj(["channel": "mic", "epoch": 7_653, "kind": "end", "sample": 5_000])))
    }

    // MARK: finals

    // Mutant: the words carry the model's own field names, or the range is shifted by one
    func testAFinalCarriesItsWordsAndRangeInTheGivenViewsPositions() throws {
        let object = try XCTUnwrap(try finalOf("asr_final", finalFields()))
        XCTAssertEqual(object["type"] as? String, "asr_final")
        XCTAssertEqual(object["model"] as? String, "tdt_v3")
        XCTAssertEqual(range(object), [1_000, 9_000])
        let words = try XCTUnwrap(object["words"] as? [[String: Any]])
        XCTAssertEqual(words.map { $0["text"] as? String }, ["hello", "world"])
        XCTAssertEqual(words.map { $0["first"] as? Int }, [1_000, 4_000])
        XCTAssertEqual(words.map { $0["end_exclusive"] as? Int }, [4_000, 9_000])
        XCTAssertEqual((object["source_ref"] as? [String: Any])?["view_id"] as? String, TestRefs.localViewId(.mic))
    }

    // Mutant: a final of another ring epoch is passed on
    func testAFinalOfAnotherRingEpochIsDropped() throws {
        XCTAssertNil(try finalOf("asr_final", finalFields(epoch: 7_655)))
    }

    // Mutant: a language is made up when the model names none, and the worker admits the final as that language
    func testAFinalNamesALanguageOnlyWhenTheModelDoes() throws {
        let unnamed = try XCTUnwrap(try finalOf("asr_final", finalFields()))
        XCTAssertNil(unnamed["language"] as? String)
        let named = try XCTUnwrap(try finalOf("asr_final", finalFields(language: "es")))
        XCTAssertEqual(named["language"] as? String, "es")
    }

    // Mutant: every final reuses one job id, so the worker's single owner reads the second as a repeat of the first
    func testEveryFinalGetsAFreshJobId() throws {
        let first = try XCTUnwrap(try finalOf("asr_final", finalFields()))
        let second = try XCTUnwrap(try finalOf("asr_final", finalFields()))
        let firstId = try XCTUnwrap(first["job_id"] as? String)
        let secondId = try XCTUnwrap(second["job_id"] as? String)
        XCTAssertFalse(firstId.isEmpty)
        XCTAssertNotEqual(firstId, secondId)
    }

    // MARK: everything else

    // Mutant: partial text, speaker labels and resets are forwarded, and the worker has to learn to ignore them
    func testOtherEventsAreNotSent() {
        for type in ["asr_partial", "diar_segment", "diar_frames", "diar_reset", "embed_result", "status"] {
            let result = translate(type, obj(["channel": "mic", "epoch": 7_654, "first_sample": 1_000, "last_sample": 9_000, "text": "hi"]))
            XCTAssertNil(payload(result, "final"), type)
            XCTAssertNil(payload(result, "vad"), type)
        }
    }
}
