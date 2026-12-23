import XCTest
import CopilotKit
@testable import copilot_localspeech

/// The checks local speech makes before it transcribes a span for the worker, in the order it makes them, and the reason it gives.
final class VoiceSpanCheckTests: XCTestCase {
    private let views = boundViews([TestRefs.local(.mic), TestRefs.local(.remote)])

    private func refObject(_ kind: SourceKind = .mic) throws -> [String: Any] {
        try VoiceWire.object(TestRefs.local(kind))
    }

    private func span(ref: [String: Any]? = nil, first: Int = 0, end: Int = 16_000, model: String = "tdt_v3",
                      languages: [String] = ["en"]) throws -> TranscribeSpan {
        let source = try ref ?? refObject()
        return try VoiceWire.decode(TranscribeSpan.self, from: try serialize(obj([
            "type": "transcribe_span", "v": 1, "id": "request-1", "source_ref": source,
            "range": obj(["first": first, "end_exclusive": end]), "model": model, "languages": languages])))
    }

    private enum Load { case ready, loading, missing }

    /// The reason local speech gives for `span`: the microphone view was given at ring epoch 7654, and the ring is at epoch 7654
    /// unless `ringChanged`.
    private func refusal(_ span: TranscribeSpan, given: Bool = true, ringChanged: Bool = false, state: Load = .ready) -> String? {
        let view = given ? views.byKind[.mic] : nil
        switch state {
        case .ready:
            return reasonText(VoiceSpanCheck.refusal(span, given: view, currentRingEpoch: ringChanged ? 7_655 : 7_654, model: .ready))
        case .loading:
            return reasonText(VoiceSpanCheck.refusal(span, given: view, currentRingEpoch: ringChanged ? 7_655 : 7_654, model: .loading))
        case .missing:
            return reasonText(VoiceSpanCheck.refusal(span, given: view, currentRingEpoch: ringChanged ? 7_655 : 7_654, model: .missing))
        }
    }

    // MARK: serving

    // Mutant: a good request is refused
    func testASpanOfTheGivenViewOnAnUnchangedRingWithALoadedModelIsServed() throws {
        XCTAssertNil(refusal(try span()))
    }

    // Mutant: a request that names no language is refused, although an open-language call lists none
    func testASpanThatNamesNoLanguageIsServed() throws {
        XCTAssertNil(refusal(try span(languages: [])))
    }

    // Mutant: a regional tag of a listed language is refused
    func testASpanThatNamesARegionalTagOfAListedLanguageIsServed() throws {
        XCTAssertNil(refusal(try span(languages: ["ja", "en-US"])))
    }

    // MARK: the range

    // Mutant: an empty range is sent to the recognizer
    func testAnEmptyRangeIsADecodeError() throws {
        XCTAssertEqual(refusal(try span(first: 4_000, end: 4_000)), reasonName("decode_error"))
    }

    // Mutant: the range is checked after the view, so a malformed request reads as a view problem
    func testTheRangeIsCheckedBeforeTheView() throws {
        XCTAssertEqual(refusal(try span(first: 4_000, end: 4_000), given: false), reasonName("decode_error"))
    }

    // MARK: the view

    // Mutant: a request for a source whose view was never given is served from whatever ring is open
    func testASpanWithNoGivenViewIsABadView() throws {
        XCTAssertEqual(refusal(try span(), given: false), reasonName("bad_view"))
    }

    // Mutant: one identity field is left out of the comparison, so a span of another view, call or generation is served
    func testASpanWhoseViewDiffersInAnyIdentityFieldIsABadView() throws {
        let ref = try refObject()
        let differing: [(String, [String: Any])] = [
            ("view_id", replacing(ref, at: ["view_id"], with: "mic:processed:s16le:48000")),
            ("source_kind", replacing(ref, at: ["source_kind"], with: "remote")),
            ("call_id", replacing(ref, at: ["call_id"], with: "call-2")),
            ("capture_instance", replacing(ref, at: ["capture_instance"], with: "capture-2")),
            ("source_generation", replacing(ref, at: ["source_generation"], with: 2)),
            ("capture_epoch", replacing(ref, at: ["capture_epoch"], with: 3))
        ]
        for (name, changed) in differing {
            XCTAssertEqual(refusal(try span(ref: changed)), reasonName("bad_view"), name)
        }
    }

    // Mutant: a field that is not an identity field, such as the processing generation, makes a good span a bad view
    func testADifferentProcessingGenerationDoesNotMakeABadView() throws {
        let changed = replacing(try refObject(), at: ["processing_generation"], with: 4)
        XCTAssertNil(refusal(try span(ref: changed)))
    }

    // MARK: language and model

    // Mutant: a missing model still produces text
    func testAMissingModelIsLanguageUnsupported() throws {
        XCTAssertEqual(refusal(try span(), state: .missing), reasonName("language_unsupported"))
    }

    // Mutant: a request for another model is served by this one
    func testARequestForAnotherModelIsLanguageUnsupported() throws {
        XCTAssertEqual(refusal(try span(model: "other_model")), reasonName("language_unsupported"))
    }

    // Mutant: a language outside the model's list is transcribed anyway and the text comes back in the wrong language
    func testARequestWhoseLanguagesTheModelDoesNotReadIsLanguageUnsupported() throws {
        XCTAssertEqual(refusal(try span(languages: ["ja", "ko"])), reasonName("language_unsupported"))
    }

    // Mutant: the identity check comes after the language check, so a span of a foreign view is told it has the wrong language
    func testTheViewIsCheckedBeforeTheLanguage() throws {
        let foreign = replacing(try refObject(), at: ["call_id"], with: "call-2")
        XCTAssertEqual(refusal(try span(ref: foreign, languages: ["ja"]), state: .missing), reasonName("bad_view"))
    }

    // MARK: ring epoch and load

    // Mutant: a ring that was recreated since the view was given is read as if nothing changed
    func testASpanOnARingOfAnotherEpochIsEvicted() throws {
        XCTAssertEqual(refusal(try span(), ringChanged: true), reasonName("span_evicted"))
    }

    // Mutant: the ring epoch is checked before the language, so a request that can never be served is told to retry
    func testTheLanguageIsCheckedBeforeTheRingEpoch() throws {
        XCTAssertEqual(refusal(try span(languages: ["ja"]), ringChanged: true), reasonName("language_unsupported"))
        XCTAssertEqual(refusal(try span(), ringChanged: true, state: .missing), reasonName("language_unsupported"))
    }

    // Mutant: a model that is still loading is asked to transcribe
    func testAModelThatIsStillLoadingIsBusy() throws {
        XCTAssertEqual(refusal(try span(), state: .loading), reasonName("busy"))
    }

    // Mutant: busy hides that the span's audio is already gone, so the worker retries a span that can never be read
    func testAnEvictedSpanIsReportedBeforeALoadingModel() throws {
        XCTAssertEqual(refusal(try span(), ringChanged: true, state: .loading), reasonName("span_evicted"))
    }
}
