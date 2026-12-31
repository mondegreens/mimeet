import XCTest
import CopilotKit

/// The messages between capture and the attach child, and the state capture shows.
final class ControlChannelMessageTests: XCTestCase {
    private func decode<T: Decodable>(_ type: T.Type, _ object: [String: Any]) throws -> T {
        try VoiceWire.decode(type, from: try serialize(object))
    }

    func testAPressCommandDecodesWithItsExpectedCallAndCaptureIdentity() throws {
        let command = try decode(VoiceControlCmd.self, obj([
            "v": 1, "type": "cmd", "id": "control-1", "cmd": "voice_ptt", "args": obj(["on": true]),
            "expected_call_id": "call-1", "expected_capture_instance": "capture-1", "control_seq": 7]))
        XCTAssertEqual(command.cmd, .voicePtt)
        XCTAssertEqual(command.args.on, true)
        XCTAssertNil(command.args.target)
        XCTAssertEqual(command.expectedCallId, "call-1")
        XCTAssertEqual(command.expectedCaptureInstance, "capture-1")
        XCTAssertEqual(command.controlSeq, 7)
    }

    func testACommandWithNullExpectedIdentitiesStillDecodes() throws {
        let command = try decode(VoiceControlCmd.self, obj([
            "v": 1, "type": "cmd", "id": "control-2", "cmd": "voice_listen", "args": obj(["target": "zh-Hant"]),
            "expected_call_id": NSNull(), "expected_capture_instance": NSNull(), "control_seq": 8]))
        XCTAssertNil(command.expectedCallId)
        XCTAssertEqual(command.args.target, "zh-Hant")
    }

    func testEveryCommandOfTheContractDecodesAndOnlyTheNativeOnesArePriority() throws {
        let priority: Set<String> = ["voice_own", "voice_off", "voice_ptt", "voice_live_volume", "recording_stop"]
        for name in ["voice_status", "voice_speak", "voice_listen", "voice_own", "voice_off", "voice_ptt", "voice_live_volume", "voice_replay", "recording_stop"] {
            let command = try decode(VoiceControlCmd.self, obj(["v": 1, "type": "cmd", "id": "c", "cmd": name, "args": obj([:]),
                                                                "expected_call_id": NSNull(), "expected_capture_instance": NSNull(),
                                                                "control_seq": 1]))
            XCTAssertEqual(command.cmd.rawValue, name)
            XCTAssertEqual(command.cmd.isPriority, priority.contains(name), name)
        }
        try assertRefused(VoiceControlCmd.self, obj(["v": 1, "type": "cmd", "id": "c", "cmd": "voice_shout", "args": obj([:]),
                                                     "expected_call_id": NSNull(), "expected_capture_instance": NSNull(),
                                                     "control_seq": 1]))
    }

    func testAnAckCarriesTheStateRevisionAndANullErrorOnSuccess() throws {
        let ack = VoiceControlAck(id: "control-1", ok: true, err: nil, stateRevision: 9)
        let object = try assertWireKeys(ack, ["v", "type", "id", "ok", "err", "state_revision"])
        XCTAssertEqual(object["type"] as? String, "ack")
        XCTAssertTrue(object["err"] is NSNull)
        XCTAssertEqual((object["state_revision"] as? NSNumber)?.int64Value, 9)
        let refusal = try VoiceWire.object(VoiceControlAck(id: "control-2", ok: false, err: "stale_call", stateRevision: 9))
        XCTAssertEqual(refusal["err"] as? String, "stale_call")
        XCTAssertEqual(refusal["ok"] as? Bool, false)
    }

    func testThePressReplyCarriesTheAcknowledgedStartAsAHostTimeString() throws {
        let press = PttPress(commandGeneration: 5, firstSample: 123_456, startHostNs: HostNs(9_007_199_254_740_993))
        let object = try assertWireKeys(press, ["command_generation", "first_sample", "start_host_ns"])
        XCTAssertEqual(object["start_host_ns"] as? String, "9007199254740993")
        try assertRoundTrip(press)
    }

    func testTheSnapshotEnvelopeMirrorsTheRevisionAndSendsANullCallWhenIdle() throws {
        let envelope = VoiceControlEnvelope(payload: Fixture.snapshot(callId: nil, revision: 12))
        let object = try assertWireKeys(envelope, ["v", "type", "call_id", "capture_instance", "state_revision", "last_control_seq", "payload"])
        XCTAssertEqual(object["type"] as? String, "voice_control")
        XCTAssertTrue(object["call_id"] is NSNull)
        XCTAssertEqual((object["state_revision"] as? NSNumber)?.int64Value, 12)
        XCTAssertEqual((object["last_control_seq"] as? NSNumber)?.int64Value, 3)
        try assertRoundTrip(envelope)
        let live = try VoiceWire.object(VoiceControlEnvelope(payload: Fixture.snapshot()))
        XCTAssertEqual(live["call_id"] as? String, "call-1")
    }

    func testTheSnapshotHasTheContractFields() throws {
        let object = try assertWireKeys(Fixture.snapshot(), ["call_id", "capture_instance", "state_revision", "last_control_seq",
                                                              "recording", "worker", "speak", "listen", "uplink", "headphones",
                                                              "command", "targets", "conference_input_silent"])
        XCTAssertEqual((object["worker"] as? [String: Any])?.keys.sorted(), ["reason", "state", "worker_instance"])
        XCTAssertEqual((object["headphones"] as? [String: Any])?.keys.sorted(), ["route_confidence", "state", "uid"])
        XCTAssertEqual((object["command"] as? [String: Any])?.keys.sorted(), ["command_generation", "held"])
        XCTAssertEqual((object["uplink"] as? [String: Any])?.keys.sorted(), ["reason", "status"])
    }

    func testOnlyListenCarriesASelectorAndOnlySpeakCarriesAnArbiter() throws {
        let snapshot = try VoiceWire.object(Fixture.snapshot())
        let speak = try XCTUnwrap(snapshot["speak"] as? [String: Any])
        let listen = try XCTUnwrap(snapshot["listen"] as? [String: Any])
        XCTAssertEqual(speak["arbiter"] as? String, "OWN")
        XCTAssertNil(speak["selector"])
        XCTAssertEqual(listen["selector"] as? String, "ORIGINAL")
        XCTAssertNil(listen["arbiter"])
        let shared = ["lane", "requested_target", "audible_target", "target_generation", "state", "pending", "cut", "backlog",
                      "voice", "translator_model", "source", "faults", "counts", "timing"]
        XCTAssertEqual(speak.keys.sorted(), (shared + ["arbiter"]).sorted())
        XCTAssertEqual(listen.keys.sorted(), (shared + ["selector"]).sorted())
        XCTAssertTrue(speak["requested_target"] is NSNull)
        XCTAssertTrue(speak["pending"] is NSNull)
    }

    func testEverySelectorAndArbiterStateKeepsItsContractSpelling() throws {
        for name in ["ORIGINAL", "PREPARING", "INTERPRETED", "RECOVERING"] {
            let wire = replacing(try VoiceWire.object(Fixture.laneSnapshot(.listen)), at: ["selector"], with: name)
            XCTAssertEqual(try decode(LaneSnapshot.self, wire).selector?.rawValue, name)
        }
        for name in ["OWN", "TRANSLATED", "STOPPED"] {
            let wire = replacing(try VoiceWire.object(Fixture.laneSnapshot(.speak)), at: ["arbiter"], with: name)
            XCTAssertEqual(try decode(LaneSnapshot.self, wire).arbiter?.rawValue, name)
        }
        try assertRefused(LaneSnapshot.self, replacing(try VoiceWire.object(Fixture.laneSnapshot(.listen)), at: ["selector"], with: "original"))
    }

    func testEveryLaneStateOfTheContractDecodes() throws {
        for name in ["own", "off", "preparing", "translating", "recovering", "suspended", "faulted"] {
            let wire = replacing(try VoiceWire.object(Fixture.laneSnapshot(.speak)), at: ["state"], with: name)
            XCTAssertEqual(try decode(LaneSnapshot.self, wire).state.rawValue, name)
        }
    }

    func testAPendingTargetKeepsItsControlAndItsExpiryAsHostTime() throws {
        var lane = Fixture.laneSnapshot(.listen)
        lane.pending = LanePending(controlId: "control-1", target: "en", expiresHostNs: HostNs(8_000_000_000))
        let pending = try XCTUnwrap(try VoiceWire.object(lane)["pending"] as? [String: Any])
        XCTAssertEqual(pending.keys.sorted(), ["control_id", "expires_host_ns", "target"])
        XCTAssertEqual(pending["expires_host_ns"] as? String, "8000000000")
        try assertRoundTrip(lane)
    }

    func testRouteStatusesKeepTheirContractSpelling() throws {
        let names = ["documented", "metadata_eligible", "access_confirmed", "quality_observed", "catalog_conflict", "unavailable",
                     "not_established", "price_unknown"]
        for name in names {
            let option = try decode(TargetOption.self, replacing(Fixture.targetObject(), at: ["status"], with: name))
            XCTAssertEqual(option.status.rawValue, name)
        }
        try assertRefused(TargetOption.self, replacing(Fixture.targetObject(), at: ["status"], with: "available"))
    }
}
