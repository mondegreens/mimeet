import XCTest
import CopilotKit

/// Every message capture receives from the voice worker, decoded from objects written the way the contract lists them.
final class WorkerToCaptureMessageTests: XCTestCase {
    private func decode<T: Decodable>(_ type: T.Type, _ object: [String: Any]) throws -> T {
        try VoiceWire.decode(type, from: try serialize(object))
    }

    func testTheWorkerHelloNamesItsInstanceProcessProtocolAndCall() throws {
        let hello = try decode(WorkerHello.self, obj(["worker_instance": "worker-1", "pid": 4242, "protocol": 1, "call_id": "call-1"]))
        XCTAssertEqual(hello.workerInstance, "worker-1")
        XCTAssertEqual(hello.pid, 4242)
        XCTAssertEqual(hello.protocol, 1)
        XCTAssertEqual(hello.callId, "call-1")
    }

    func testTheHelloReplyCarriesTargetsAndWhatEachLaneRestored() throws {
        let key = try Fixture.parentKey()
        let restore = obj(["target_generation": 3, "next_unit_ordinal": 12, "quarantined_parents": [key.text], "retry_eligible": [String]()])
        let reply = try decode(CaptureHelloReply.self, obj([
            "worker_instance": "worker-1", "journal_ready": true, "targets": [Fixture.targetObject()],
            "restored": obj(["speak": restore, "listen": replacing(restore, at: ["quarantined_parents"], with: [String]())])]))
        XCTAssertTrue(reply.journalReady)
        XCTAssertEqual(reply.targets.map { $0.bcp47 }, ["en"])
        XCTAssertEqual(reply.targets.first?.status, .documented)
        XCTAssertNil(reply.targets.first?.reason)
        XCTAssertEqual(reply.restored.speak.quarantinedParents, [key])
        XCTAssertEqual(reply.restored.speak.nextUnitOrdinal, 12)
        XCTAssertTrue(reply.restored.listen.quarantinedParents.isEmpty)
    }

    func testAPrepareReplyMayBePendingOrCarryTheRoute() throws {
        let pending = try decode(LanePrepareReply.self, obj(["prepared": true, "pending": true]))
        XCTAssertTrue(pending.prepared)
        XCTAssertEqual(pending.pending, true)
        XCTAssertNil(pending.route)
        let ready = try decode(LanePrepareReply.self, obj(["prepared": true, "route": Fixture.voicePlanObject()]))
        XCTAssertEqual(ready.route?.voicePlanId, "plan-1")
        XCTAssertEqual(ready.route?.sourcePlan.commit.strategy, "turn_prediction")
        XCTAssertEqual(ready.route?.sourcePlan.commit.safeguardAfterMs, 20_000)
        XCTAssertEqual(ready.route?.evidence.routeStatus, .documented)
    }

    func testCommitAndStopRepliesDecode() throws {
        XCTAssertTrue(try decode(LaneCommitReply.self, obj(["committed": true])).committed)
        let key = try Fixture.parentKey()
        let stop = try decode(LaneStopReply.self, obj(["cancelled_parents": [key.text]]))
        XCTAssertEqual(stop.cancelledParents, [key])
    }

    func testAVoicePlanSurvivesBeingPersistedAndReadBack() throws {
        let plan = try decode(VoicePlan.self, Fixture.voicePlanObject())
        XCTAssertEqual(plan.costPolicy.mode, "observe")
        XCTAssertNil(plan.target.script)
        try assertRoundTrip(plan)
    }

    func testLaneReadyAndPrepareFailureDecodeWithAndWithoutDetail() throws {
        let ready = try decode(LaneReady.self, obj(["control_id": "control-1", "lane": "listen", "target_generation": 2,
                                                    "first_unit_ready": false]))
        XCTAssertEqual(ready.lane, .listen)
        XCTAssertFalse(ready.firstUnitReady)
        let bare = try decode(LanePrepareFailed.self, obj(["control_id": "control-1", "lane": "speak", "reason": "target_unsupported"]))
        XCTAssertEqual(bare.reason, "target_unsupported")
        XCTAssertNil(bare.detail)
        let detailed = try decode(LanePrepareFailed.self, obj(["control_id": "control-1", "lane": "speak", "reason": "key_missing",
                                                              "detail": "no key"]))
        XCTAssertEqual(detailed.detail, "no key")
    }

    func testAPcmBlockMessageCarriesTheWholeDescriptor() throws {
        let message = try decode(PCMBlockMessage.self, obj(["block": try VoiceWire.object(Fixture.pcmBlock(predecessor: 0))]))
        XCTAssertEqual(message.block.frames, SampleRange(first: 0, endExclusive: 4_800))
        XCTAssertEqual(message.block.predecessorFirstFrame, 0)
        XCTAssertEqual(try message.block.parentKey(), try Fixture.parentKey())
        XCTAssertTrue(message.block.written)
        XCTAssertEqual(message.block.format.bytesPerFrame * message.block.frameCount, message.block.byteCount)
    }

    func testTheFirstBlockOfAParentSendsANullPredecessor() throws {
        let object = try VoiceWire.object(Fixture.pcmBlock())
        XCTAssertTrue(object["predecessor_first_frame"] is NSNull)
        XCTAssertEqual(object.keys.sorted(), ["attempt", "byte_count", "byte_offset", "call_id", "file", "first_frame", "format",
                                             "frame_count", "lane", "output_epoch", "page_id", "parent_id",
                                             "predecessor_first_frame", "target_generation", "written"])
    }

    func testParentEndNamesTheFinalFrameCountAndHowGenerationEnded() throws {
        let key = try Fixture.parentKey()
        let complete = try decode(ParentEnd.self, obj(["parent_key": key.text, "final_frame_count": 9_600, "generation": "complete"]))
        XCTAssertEqual(complete.finalFrameCount, 9_600)
        XCTAssertEqual(complete.generation, .complete)
        XCTAssertNil(complete.reason)
        let failed = try decode(ParentEnd.self, obj(["parent_key": key.text, "final_frame_count": 4_800, "generation": "failed",
                                                    "reason": "synthesis_timeout"]))
        XCTAssertEqual(failed.generation, .failed)
        XCTAssertEqual(failed.reason, "synthesis_timeout")
        try assertRefused(ParentEnd.self, obj(["parent_key": key.text, "final_frame_count": 4_800, "generation": "paused"]))
    }

    func testCancelStatusAndCancelLaneNameTheirParents() throws {
        let key = try Fixture.parentKey()
        let status = try decode(CancelStatus.self, obj(["request_id": "request-1", "parent_key": key.text, "reason": "synthesis_timeout"]))
        XCTAssertEqual(status.parentKey, key)
        let lane = try decode(CancelLane.self, obj(["lane": "speak", "target_generation": 4, "reason": "cancelled_by_person",
                                                   "cancelled_parents": [key.text]]))
        XCTAssertEqual(lane.targetGeneration, 4)
        XCTAssertEqual(lane.cancelledParents, [key])
    }

    func testLaneStatusCarriesBacklogHealthCountsTimingAndFaults() throws {
        let status = try decode(LaneStatus.self, obj([
            "lane": "listen",
            "backlog": obj(["unsynthesized_ms": 800, "unsynthesized_chars": 120, "unrendered_ms": 300, "delayed": true]),
            "source_health": "gap",
            "counts": obj(["said": 4, "unsaid": 1, "uncertain": 0, "cancelled_by_person": 2]),
            "timing": obj(["first_pcm_ms": 640, "complete_pcm_ms": NSNull(), "first_render_ms": NSNull()]),
            "faults": [obj(["reason": "journal_lane_full", "since_host_ns": "123456789012345678"])]]))
        XCTAssertTrue(status.backlog.delayed)
        XCTAssertEqual(status.sourceHealth, .gap)
        XCTAssertEqual(status.counts.cancelledByPerson, 2)
        XCTAssertEqual(status.timing.firstPcmMs, 640)
        XCTAssertNil(status.timing.completePcmMs)
        XCTAssertEqual(status.faults.first?.sinceHostNs.value, 123_456_789_012_345_678)
    }

    func testLaneFaultMessageKeepsTheUnitsAndTheUncoveredInterval() throws {
        let bare = try decode(LaneFaultMessage.self, obj(["lane": "speak", "reason": "spool_full"]))
        XCTAssertNil(bare.unitIds)
        XCTAssertNil(bare.interval)
        let full = try decode(LaneFaultMessage.self, obj(["lane": "speak", "reason": "source_gap", "unit_ids": ["unit-1", "unit-2"],
                                                         "interval": obj(["first": 100, "end_exclusive": 200])]))
        XCTAssertEqual(full.unitIds, ["unit-1", "unit-2"])
        XCTAssertEqual(full.interval, SampleRange(first: 100, endExclusive: 200))
    }

    func testCheckpointAndReceiptAcknowledgementsDecode() throws {
        let key = try Fixture.parentKey()
        let checkpoint = try decode(PCMCheckpointAck.self, obj(["parent_key": key.text, "durable_through": 2_400]))
        XCTAssertEqual(checkpoint.durableThrough, 2_400)
        XCTAssertEqual(try decode(ReceiptAck.self, obj(["receipt_id": Fixture.receiptA])).receiptId, Fixture.receiptA)
    }

    func testCallEndCompleteReportsEachSourceDrain() throws {
        let done = try decode(CallEndComplete.self, obj(["sources": [
            obj(["source_kind": "mic", "drained": "complete", "last_final": "final-1"]),
            obj(["source_kind": "remote", "drained": "timeout"])]]))
        XCTAssertEqual(done.sources.map { $0.drained }, [.complete, .timeout])
        XCTAssertEqual(done.sources.first?.lastFinal, "final-1")
        XCTAssertNil(done.sources.last?.lastFinal)
        try assertRefused(CallEndComplete.self, obj(["sources": [obj(["source_kind": "mic", "drained": "unknown"])]]))
    }

    func testAReplayRequestCarriesTheLaneIntervalAndCommandGeneration() throws {
        let request = ReplayRequest(lane: .listen, intervalId: "interval-1", commandGeneration: 6)
        let object = try assertWireKeys(request, ["lane", "interval_id", "command_generation"])
        XCTAssertEqual(object["interval_id"] as? String, "interval-1")
        try assertRoundTrip(request)
        try assertRefused(ReplayRequest.self, replacing(object, at: ["command_generation"], with: Int64(-1)))
    }

    func testASourcePinNamesTheSourceAndAHalfOpenSampleSpanAndRefusesANegativeStart() throws {
        let pin = try decode(SourcePin.self, obj(["pin_id": "pin-1", "kind": "remote", "from_sample": 4_800, "to_sample": 9_600]))
        XCTAssertEqual(pin.pinId, "pin-1")
        XCTAssertEqual(pin.kind, .remote)
        XCTAssertEqual(pin.fromSample, 4_800)
        XCTAssertEqual(pin.toSample, 9_600)
        try assertRoundTrip(pin)
        try assertRefused(SourcePin.self, obj(["pin_id": "pin-1", "kind": "remote", "from_sample": -1, "to_sample": 9_600]))
        try assertRefused(SourcePin.self, obj(["pin_id": "pin-1", "kind": "both", "from_sample": 0, "to_sample": 9_600]))
    }

    func testASourceUnpinNamesOnlyThePin() throws {
        let unpin = try decode(SourceUnpin.self, obj(["pin_id": "pin-1"]))
        XCTAssertEqual(unpin.pinId, "pin-1")
        try assertWireKeys(unpin, ["pin_id"])
    }

    func testAPinResultOmitsTheReasonWhenThePinIsHeldAndNamesItWhenRefused() throws {
        let held = SourcePinResult(pinId: "pin-1", ok: true, reason: nil)
        try assertWireKeys(held, ["pin_id", "ok"])
        let refused = SourcePinResult(pinId: "pin-2", ok: false, reason: "retention_exhausted")
        let object = try assertWireKeys(refused, ["pin_id", "ok", "reason"])
        XCTAssertEqual(object["reason"] as? String, "retention_exhausted")
        try assertRoundTrip(held)
        try assertRoundTrip(refused)
    }
}
