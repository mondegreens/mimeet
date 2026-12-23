import XCTest
import CopilotKit
@testable import copilot_capture

/// Capture forwards a person's replay request to the worker as it is, or refuses it with a stable reason. It keeps no replay state.
final class ReplayForwardTests: XCTestCase {
    private func args(_ pairs: KeyValuePairs<String, Any>) throws -> VoiceControlArgs {
        var object: [String: Any] = [:]
        for pair in pairs { object[pair.key] = pair.value }
        let data = try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
        return try VoiceWire.decode(VoiceControlArgs.self, from: data)
    }

    private func live(workerPresent: Bool = true, workerReason: String? = nil) -> ReplayForward.Availability {
        ReplayForward.Availability(callLive: true, workerPresent: workerPresent, workerReason: workerReason)
    }

    private func failureReason(_ result: Result<ReplayRequest, VoiceWireError>) -> String? {
        if case .failure(let error) = result { return error.reason }
        return nil
    }

    // MARK: forwarding

    // Mutant: the request carries the wrong lane, the wrong interval, or a stale command generation
    func testAValidRequestIsForwardedWithItsLaneIntervalAndTheCurrentCommandGeneration() throws {
        let result = ReplayForward.request(try args(["lane": "listen", "interval_id": "admission-1"]), commandGeneration: 6,
                                           availability: live())
        let request = try result.get()
        let object = try VoiceWire.object(request)
        XCTAssertEqual(object.keys.sorted(), ["command_generation", "interval_id", "lane"])
        XCTAssertEqual(object["lane"] as? String, "listen")
        XCTAssertEqual(object["interval_id"] as? String, "admission-1")
        XCTAssertEqual(object["command_generation"] as? Int, 6)
    }

    // Mutant: the lane is fixed to one lane
    func testTheSpeakLaneAndAGenerationOfZeroAreForwardedAsGiven() throws {
        let request = try ReplayForward.request(try args(["lane": "speak", "interval_id": "admission-2"]), commandGeneration: 0,
                                                availability: live()).get()
        let object = try VoiceWire.object(request)
        XCTAssertEqual(object["lane"] as? String, "speak")
        XCTAssertEqual(object["interval_id"] as? String, "admission-2")
        XCTAssertEqual(object["command_generation"] as? Int, 0)
    }

    // Mutant: a worker reason left over from an earlier failure refuses a request while the worker is present
    func testAWorkerThatIsPresentGetsTheRequestWhateverReasonWasLeftBehind() throws {
        let result = ReplayForward.request(try args(["lane": "listen", "interval_id": "admission-1"]), commandGeneration: 2,
                                           availability: live(workerPresent: true, workerReason: "worker_lost"))
        XCTAssertNil(failureReason(result))
    }

    // MARK: arguments

    // Mutant: a request with no lane is forwarded and the worker has to guess
    func testARequestWithoutALaneIsADecodeError() throws {
        let result = ReplayForward.request(try args(["interval_id": "admission-1"]), commandGeneration: 1, availability: live())
        XCTAssertEqual(failureReason(result), "decode_error")
    }

    // Mutant: a request with no interval is forwarded
    func testARequestWithoutAnIntervalIsADecodeError() throws {
        let result = ReplayForward.request(try args(["lane": "listen"]), commandGeneration: 1, availability: live())
        XCTAssertEqual(failureReason(result), "decode_error")
    }

    // Mutant: an empty interval id passes the presence check
    func testARequestWithAnEmptyIntervalIsADecodeError() throws {
        let result = ReplayForward.request(try args(["lane": "listen", "interval_id": ""]), commandGeneration: 1, availability: live())
        XCTAssertEqual(failureReason(result), "decode_error")
    }

    // Mutant: the arguments are checked after the availability, so a malformed request on a quiet call reads as a capture problem
    func testMalformedArgumentsAreReportedBeforeAnUnavailableCall() throws {
        let result = ReplayForward.request(try args(["lane": "listen"]), commandGeneration: 1,
                                           availability: ReplayForward.Availability(callLive: false, workerPresent: false, workerReason: nil))
        XCTAssertEqual(failureReason(result), "decode_error")
    }

    // MARK: availability

    // Mutant: a replay is forwarded when Recording Off or a finished call means capture holds nothing
    func testACallThatIsNotLiveRefusesWithCaptureUnavailable() throws {
        let result = ReplayForward.request(try args(["lane": "listen", "interval_id": "admission-1"]), commandGeneration: 1,
                                           availability: ReplayForward.Availability(callLive: false, workerPresent: true, workerReason: nil))
        XCTAssertEqual(failureReason(result), "capture_unavailable")
    }

    // Mutant: a missing worker is reported before the call being over
    func testACallThatIsNotLiveIsReportedBeforeAMissingWorker() throws {
        let result = ReplayForward.request(try args(["lane": "listen", "interval_id": "admission-1"]), commandGeneration: 1,
                                           availability: ReplayForward.Availability(callLive: false, workerPresent: false,
                                                                                    workerReason: "worker_restart_limit"))
        XCTAssertEqual(failureReason(result), "capture_unavailable")
    }

    // Mutant: a missing worker gives a made-up reason instead of the one the link ended with
    func testAMissingWorkerRefusesWithTheReasonItsLinkEndedWith() throws {
        let result = ReplayForward.request(try args(["lane": "listen", "interval_id": "admission-1"]), commandGeneration: 1,
                                           availability: live(workerPresent: false, workerReason: "worker_restart_limit"))
        XCTAssertEqual(failureReason(result), "worker_restart_limit")
    }

    // Mutant: a missing worker with no recorded reason is refused with an empty or invented reason
    func testAMissingWorkerWithNoReasonRefusesWithWorkerLost() throws {
        let result = ReplayForward.request(try args(["lane": "listen", "interval_id": "admission-1"]), commandGeneration: 1,
                                           availability: live(workerPresent: false, workerReason: nil))
        XCTAssertEqual(failureReason(result), "worker_lost")
    }
}
