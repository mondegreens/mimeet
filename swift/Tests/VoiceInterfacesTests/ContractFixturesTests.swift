import XCTest
import CopilotKit

/// The shared message fixtures (`tests/fixtures/voice/messages`), the same files the worker's TypeScript decoder reads: every valid
/// example decodes here, and every invalid one is refused here too, so the two sides cannot disagree on a field.
final class ContractFixturesTests: XCTestCase {
    private static let directory = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        .appendingPathComponent("tests/fixtures/voice/messages")

    private typealias Decode = (Data) throws -> Void
    private static func decoder<T: Decodable>(_ type: T.Type) -> Decode { { _ = try VoiceWire.decode(type, from: $0) } }

    private static let captureToWorker: [String: Decode] = [
        "capture_hello": decoder(CaptureHello.self), "heartbeat": decoder(Heartbeat.self), "views_changed": decoder(ViewsChanged.self),
        "lane_prepare": decoder(LanePrepare.self), "lane_commit": decoder(LaneCommit.self), "lane_abort": decoder(LaneAbort.self),
        "lane_stop": decoder(LaneStop.self), "command_interval": decoder(CommandIntervalMessage.self), "progress": decoder(ProgressMessage.self),
        "receipt": decoder(ReceiptMessage.self), "cancel_status_reply": decoder(CancelStatusReply.self), "device_route": decoder(DeviceRoute.self),
        "capture_fault": decoder(CaptureFault.self), "privacy_stop": decoder(PrivacyStop.self), "call_end": decoder(CallEnd.self),
        "replay_request": decoder(ReplayRequest.self), "source_pin_result": decoder(SourcePinResult.self), "shutdown": decoder(Shutdown.self),
    ]
    private static let workerToCapture: [String: Decode] = [
        "worker_hello": decoder(WorkerHello.self), "lane_ready": decoder(LaneReady.self), "lane_prepare_failed": decoder(LanePrepareFailed.self),
        "pcm_block": decoder(PCMBlockMessage.self), "parent_end": decoder(ParentEnd.self), "cancel_status": decoder(CancelStatus.self),
        "cancel_lane": decoder(CancelLane.self), "hold_voice": decoder(HoldVoice.self), "lower_voice": decoder(LowerVoice.self), "lane_status": decoder(LaneStatus.self), "lane_fault": decoder(LaneFaultMessage.self),
        "pcm_checkpoint_ack": decoder(PCMCheckpointAck.self), "receipt_ack": decoder(ReceiptAck.self), "call_end_complete": decoder(CallEndComplete.self),
        "source_pin": decoder(SourcePin.self), "source_unpin": decoder(SourceUnpin.self),
    ]
    private static let localToWorker: [String: Decode] = [
        "hello": decoder(LocalSpeechHello.self), "asr_final": decoder(AsrFinal.self), "vad": decoder(LocalVad.self),
        "transcribe_result": decoder(TranscribeResult.self),
    ]
    private static let workerToLocal: [String: Decode] = [
        "hello": decoder(LocalHello.self), "views_changed": decoder(LocalViewsChanged.self), "transcribe_span": decoder(TranscribeSpan.self),
    ]

    private func load(_ name: String) throws -> [String: (valid: [Data], invalid: [(String, Data)])] {
        let data = try Data(contentsOf: Self.directory.appendingPathComponent(name))
        let root = try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? [String: Any])
        let messages = try XCTUnwrap(root["messages"] as? [String: [String: Any]])
        var out: [String: (valid: [Data], invalid: [(String, Data)])] = [:]
        for (type, entry) in messages {
            let valid = try XCTUnwrap(entry["valid"] as? [Any]).map { try JSONSerialization.data(withJSONObject: $0) }
            let invalid = try XCTUnwrap(entry["invalid"] as? [[String: Any]]).map { example in
                (try XCTUnwrap(example["why"] as? String), try JSONSerialization.data(withJSONObject: try XCTUnwrap(example["message"])))
            }
            out[type] = (valid, invalid)
        }
        return out
    }

    private func check(_ name: String, _ decoders: [String: Decode]) throws {
        let fixtures = try load(name)
        XCTAssertEqual(Set(fixtures.keys), Set(decoders.keys), "\(name): every message type has a decoder and a fixture")
        for (type, set) in fixtures.sorted(by: { $0.key < $1.key }) {
            let decode = try XCTUnwrap(decoders[type], "\(name): no decoder for \(type)")
            XCTAssertGreaterThanOrEqual(set.invalid.count, 2, "\(name) \(type): at least two invalid examples")
            for data in set.valid { XCTAssertNoThrow(try decode(data), "\(name) \(type): the valid example decodes") }
            for (why, data) in set.invalid { XCTAssertThrowsError(try decode(data), "\(name) \(type): refused because \(why)") }
        }
    }

    // catches: a capture-side message type gains a field the worker never sends, or loses one it sends
    func testCaptureDecodesEveryMessageTheWorkerSendsAndRefusesTheBrokenOnes() throws {
        try check("ch1-worker-to-capture.json", Self.workerToCapture)
    }
    // catches: a field of a capture message changes its name or type on one side only
    func testEveryMessageCaptureSendsDecodesWithItsOwnTypes() throws {
        try check("ch1-capture-to-worker.json", Self.captureToWorker)
    }
    // catches: local speech's hello requires a field the worker treats as optional
    func testLocalSpeechMessagesAgreeWithTheWorker() throws {
        try check("ch8-local-to-worker.json", Self.localToWorker)
        try check("ch8-worker-to-local.json", Self.workerToLocal)
    }
}
