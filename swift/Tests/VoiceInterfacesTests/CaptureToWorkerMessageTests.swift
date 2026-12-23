import XCTest
import CopilotKit

/// Every message capture sends to the voice worker, checked by the exact field names on the wire.
final class CaptureToWorkerMessageTests: XCTestCase {
    func testEveryMessageCarriesTheEnvelopeWithANullWorkerInstanceBeforeTheHello() throws {
        let envelope = ChannelEnvelope(type: "heartbeat", callId: "call-1", captureInstance: "capture-1", workerInstance: nil, seq: 1)
        let object = try assertWireKeys(envelope, ["v", "type", "call_id", "capture_instance", "worker_instance", "seq"])
        XCTAssertEqual((object["v"] as? NSNumber)?.int64Value, 1)
        XCTAssertTrue(object["worker_instance"] is NSNull)
        let named = ChannelEnvelope(type: "heartbeat", callId: "call-1", captureInstance: "capture-1", workerInstance: "worker-1", seq: 2)
        XCTAssertEqual(try VoiceWire.object(named)["worker_instance"] as? String, "worker-1")
    }

    func testAnEnvelopeAndABodyMergeIntoOneObjectBothSidesCanDecode() throws {
        let envelope = ChannelEnvelope(type: "lane_stop", callId: "call-1", captureInstance: "capture-1", workerInstance: "worker-1", seq: 9)
        let body = LaneStop(requestId: "request-1", controlId: "control-1", lane: .listen, mode: .off, atBlock: 4)
        let merged = try VoiceWire.object(envelope).merging(try VoiceWire.object(body)) { first, _ in first }
        let data = try serialize(merged)
        XCTAssertEqual(try VoiceWire.decode(ChannelEnvelope.self, from: data).seq, 9)
        let decodedBody = try VoiceWire.decode(LaneStop.self, from: data)
        XCTAssertEqual(decodedBody.lane, .listen)
        XCTAssertEqual(decodedBody.mode, .off)
        XCTAssertEqual(decodedBody.atBlock, 4)
    }

    func testTheHelloCarriesSourcesViewsLanesInventoryReceiptsAndIntervalsAndOmitsAnAbsentSource() throws {
        let key = try Fixture.parentKey()
        let hello = CaptureHello(
            requestId: "request-1",
            sources: PerSource<SourceStart>(mic: SourceStart(sourceGeneration: 1, captureEpoch: 2, processingGeneration: 3,
                                                           view: Fixture.sourceRef(kind: .mic), startSample: 0,
                                                           startHostNs: HostNs(100)), remote: nil),
            views: [Fixture.sourceRef(kind: .mic), Fixture.sourceRef(kind: .remote)],
            lanes: PerLane<LaneDesired>(
                speak: LaneDesired(mode: .own, target: nil, targetGeneration: 0, cut: nil, voicePlanId: nil),
                listen: LaneDesired(mode: .translate, target: "en", targetGeneration: 2, cut: Fixture.cut(), voicePlanId: "plan-1")),
            inventory: Inventory(parents: [ParentInventory(parentKey: key, counters: ProgressCounters(),
                pages: [InventoryPage(pageId: "page-1", file: "/run/page-1.pcm", firstFrame: 0, byteCount: 960)], state: .queued)]),
            receipts: [Fixture.receipt(key: key)], commandIntervals: [Fixture.interval(released: false)],
            privacyStopped: false, callEnded: false)
        let object = try assertWireKeys(hello, ["request_id", "sources", "views", "lanes", "inventory", "receipts",
                                                "command_intervals", "privacy_stopped", "call_ended"])
        XCTAssertEqual((object["sources"] as? [String: Any])?.keys.sorted(), ["mic"])
        XCTAssertEqual((object["views"] as? [Any])?.count, 2)
        XCTAssertEqual((object["inventory"] as? [String: Any])?["complete"] as? Bool, true)
        let lanes = try XCTUnwrap(object["lanes"] as? [String: Any])
        XCTAssertEqual(lanes.keys.sorted(), ["listen", "speak"])
        XCTAssertTrue((lanes["speak"] as? [String: Any])?["target"] is NSNull)
        XCTAssertTrue((lanes["speak"] as? [String: Any])?["cut"] is NSNull)
        XCTAssertTrue((lanes["speak"] as? [String: Any])?["voice_plan_id"] is NSNull)
        try assertRoundTrip(hello)
    }

    func testTheHeartbeatCarriesRawMapsViewsRevisionAndHostTimeOnly() throws {
        let raw = RawMap(viewId: "mic:raw:f32le:48000", sampleRate: 48_000, anchorSample: 10, anchorNs: HostNs(20))
        let heartbeat = Heartbeat(rawMaps: PerSource<RawMap>(mic: raw, remote: nil), viewsRevision: 5, hostNs: HostNs(30))
        let object = try assertWireKeys(heartbeat, ["raw_maps", "views_revision", "host_ns"])
        XCTAssertEqual(object["host_ns"] as? String, "30")
        let maps = try XCTUnwrap(object["raw_maps"] as? [String: Any])
        XCTAssertEqual(maps.keys.sorted(), ["mic"])
        XCTAssertEqual((maps["mic"] as? [String: Any])?["anchor_ns"] as? String, "20")
        try assertRoundTrip(heartbeat)
    }

    func testViewsChangedNamesEveryViewAndEachDiscontinuity() throws {
        let message = ViewsChanged(requestId: "request-1", views: [Fixture.sourceRef()],
                                   discontinuity: [Discontinuity(sourceKind: .mic, processingGeneration: 4, atSample: 9_600)])
        let object = try assertWireKeys(message, ["request_id", "views", "discontinuity"])
        let first = try XCTUnwrap((object["discontinuity"] as? [[String: Any]])?.first)
        XCTAssertEqual(first.keys.sorted(), ["at_sample", "processing_generation", "source_kind"])
        try assertRoundTrip(message)
    }

    func testLanePrepareCarriesTheControlTargetAndAnExplicitNullPlan() throws {
        let message = LanePrepare(requestId: "request-1", controlId: "control-1", lane: .listen, target: "zh-Hant",
                                  targetGeneration: 3, voicePlan: nil)
        let object = try assertWireKeys(message, ["request_id", "control_id", "lane", "target", "target_generation", "voice_plan"])
        XCTAssertTrue(object["voice_plan"] is NSNull)
        XCTAssertEqual(object["target"] as? String, "zh-Hant")
        try assertRoundTrip(message)
    }

    func testLanePrepareCarriesThePersistedPlanWhenReprepared() throws {
        let plan = try VoiceWire.decode(VoicePlan.self, from: try serialize(Fixture.voicePlanObject()))
        let message = LanePrepare(requestId: "request-1", controlId: "control-1", lane: .listen, target: "en", targetGeneration: 3,
                                  voicePlan: plan)
        let object = try VoiceWire.object(message)
        XCTAssertEqual((object["voice_plan"] as? [String: Any])?["voice_plan_id"] as? String, "plan-1")
        try assertRoundTrip(message)
    }

    func testLaneCommitCarriesTheCut() throws {
        let message = LaneCommit(requestId: "request-1", controlId: "control-1", cut: Fixture.cut())
        let object = try assertWireKeys(message, ["request_id", "control_id", "cut"])
        let cut = try XCTUnwrap(object["cut"] as? [String: Any])
        XCTAssertEqual(cut.keys.sorted(), ["capture_epoch", "control_id", "cut_sample", "host_ns", "lane", "processing_generation",
                                          "requested_target", "source_kind", "target_generation"])
        XCTAssertEqual(cut["host_ns"] as? String, "2000000000")
        XCTAssertEqual(cut["source_kind"] as? String, "remote")
        try assertRoundTrip(message)
    }

    func testLaneAbortAndLaneStopCarryTheirControlIdentity() throws {
        let abort = LaneAbort(requestId: "request-1", controlId: "control-1", lane: .speak, reason: "prepare_superseded")
        try assertWireKeys(abort, ["request_id", "control_id", "lane", "reason"])
        try assertRoundTrip(abort)
        let stop = LaneStop(requestId: "request-2", controlId: "control-2", lane: .listen, mode: .off, atBlock: 40)
        let object = try assertWireKeys(stop, ["request_id", "control_id", "lane", "mode", "at_block"])
        XCTAssertEqual(object["mode"] as? String, "off")
        try assertRoundTrip(stop)
    }

    func testACommandIntervalHeldIsSentWithNullEndsAndAReleasedOneWithTheirValues() throws {
        let held = CommandIntervalMessage(requestId: "request-1", interval: Fixture.interval(released: false))
        let heldInterval = try XCTUnwrap(try assertWireKeys(held, ["request_id", "interval"])["interval"] as? [String: Any])
        XCTAssertEqual(heldInterval.keys.sorted(), ["call_id", "capture_epoch", "command_generation", "end_exclusive", "end_host_ns",
                                                    "first", "source_kind", "start_host_ns"])
        XCTAssertTrue(heldInterval["end_exclusive"] is NSNull)
        XCTAssertTrue(heldInterval["end_host_ns"] is NSNull)
        XCTAssertEqual(heldInterval["source_kind"] as? String, "mic")
        let released = CommandIntervalMessage(requestId: "request-2", interval: Fixture.interval(released: true))
        let releasedInterval = try XCTUnwrap(try VoiceWire.object(released)["interval"] as? [String: Any])
        XCTAssertEqual((releasedInterval["end_exclusive"] as? NSNumber)?.int64Value, 9_600)
        XCTAssertEqual(releasedInterval["end_host_ns"] as? String, "3100000000")
        try assertRoundTrip(held)
        try assertRoundTrip(released)
    }

    func testProgressAndTerminalReceiptsCarryAllFiveCountersAndTheFence() throws {
        let key = try Fixture.parentKey()
        let receipt = Fixture.receipt(key: key, kind: .terminal, fence: Fence(kind: .privacyStop, complete: true),
                                      discarded: SampleRange(first: 2_000, endExclusive: 4_800),
                                      uncertain: SampleRange(first: 2_000, endExclusive: 3_000))
        let progress = ProgressMessage(receipt: Fixture.receipt(key: key, kind: .progress))
        try assertWireKeys(progress, ["receipt"])
        let terminal = ReceiptMessage(requestId: "request-1", receipt: receipt)
        let object = try assertWireKeys(terminal, ["request_id", "receipt"])
        let wire = try XCTUnwrap(object["receipt"] as? [String: Any])
        XCTAssertEqual(wire.keys.sorted(), ["attempt", "call_id", "capture_instance", "counters", "discarded", "failure", "fence",
                                           "host_ns", "kind", "lane", "origin_capture_instance", "output_epoch", "parent_id",
                                           "parent_key", "post_effect_frames_rendered", "receipt_id", "uncertain"])
        XCTAssertEqual((wire["counters"] as? [String: Any])?.keys.sorted(),
                       ["device_accepted_through", "durable_through", "queued_through", "rendered_through", "written_through"])
        XCTAssertEqual((wire["fence"] as? [String: Any])?["kind"] as? String, "privacy_stop")
        XCTAssertEqual((wire["discarded"] as? [String: Any])?.keys.sorted(), ["end_exclusive", "first"])
        XCTAssertTrue(wire["failure"] is NSNull)
        XCTAssertTrue(wire["post_effect_frames_rendered"] is NSNull)
        try assertRoundTrip(terminal)
        try assertRoundTrip(progress)
    }

    func testAReceiptWithNoDiscardedOrUncertainRangeSendsNullForBoth() throws {
        let wire = try VoiceWire.object(Fixture.receipt(key: try Fixture.parentKey()))
        XCTAssertTrue(wire["discarded"] is NSNull)
        XCTAssertTrue(wire["uncertain"] is NSNull)
    }

    func testEveryFenceKindOfTheContractSurvivesTheWire() throws {
        let kinds = ["none", "cancel", "graph_rebuild", "privacy_stop", "call_end", "device_retired", "capture_exit",
                     "previous_capture_exited"]
        for kind in kinds {
            let decoded = try VoiceWire.decode(Fence.self, from: try serialize(obj(["kind": kind, "complete": false])))
            XCTAssertEqual(decoded.kind.rawValue, kind)
        }
        try assertRefused(Fence.self, obj(["kind": "unconditional", "complete": true]))
    }

    func testAReceiptWhoseIdentityFieldsDisagreeWithItsParentKeyIsNotCoherent() throws {
        let receipt = Fixture.receipt(key: try Fixture.parentKey(attempt: 1, epoch: 4))
        XCTAssertTrue(receipt.isCoherent)
        let wire = replacing(try VoiceWire.object(receipt), at: ["attempt"], with: 2)
        let decoded = try VoiceWire.decode(PlaybackReceipt.self, from: try serialize(wire))
        XCTAssertFalse(decoded.isCoherent)
    }

    func testCancelStatusReplyCarriesTheResultOfTheFence() throws {
        let key = try Fixture.parentKey()
        let result = CancelResult(parentKey: key, fencedAtFrame: 4_800, irrevocableFrames: 960, effectStateRevoked: false, status: .partial)
        let reply = CancelStatusReply(requestId: "request-1", parentKey: key, result: result)
        let object = try assertWireKeys(reply, ["request_id", "parent_key", "result"])
        XCTAssertEqual((object["result"] as? [String: Any])?.keys.sorted(),
                       ["effect_state_revoked", "fenced_at_frame", "irrevocable_frames", "parent_key", "status"])
        for status in ["zero_output", "partial", "unknown"] {
            let wire = replacing(object, at: ["result", "status"], with: status)
            XCTAssertEqual(try VoiceWire.decode(CancelStatusReply.self, from: try serialize(wire)).result.status.rawValue, status)
        }
        try assertRefused(CancelStatusReply.self, replacing(object, at: ["result", "status"], with: "nothing"))
        try assertRoundTrip(reply)
    }

    func testDeviceRouteCarriesTheEpochUidFormatAndLatency() throws {
        let message = DeviceRoute(requestId: "request-1", lane: .listen, outputEpoch: 6, state: .migrating, uid: "headphones-uid",
                                  format: PCMFormat(sampleRate: 44_100, channels: 2, encoding: .f32le), latencyFrames: 512)
        let object = try assertWireKeys(message, ["request_id", "lane", "output_epoch", "state", "uid", "format", "latency_frames"])
        XCTAssertEqual(object["state"] as? String, "migrating")
        XCTAssertEqual((object["format"] as? [String: Any])?.keys.sorted(), ["channels", "encoding", "sample_rate"])
        try assertRoundTrip(message)
    }

    func testFaultsPrivacyStopCallEndAndShutdownCarryTheirOwnFields() throws {
        let fault = CaptureFault(scope: .sourceRemote, reason: "uplink_unavailable")
        let faultObject = try assertWireKeys(fault, ["scope", "reason"])
        XCTAssertEqual(faultObject["scope"] as? String, "source_remote")
        let refused = CaptureFault(scope: .listen, reason: "pcm_conflict", parentKey: try ParentKey(callId: "call-1", lane: .listen, parentId: "parent-1", attempt: 0, outputEpoch: 1), acceptedFrames: 480)
        try assertWireKeys(refused, ["scope", "reason", "parent_key", "accepted_frames"])
        try assertRoundTrip(refused)
        try assertWireKeys(PrivacyStop(requestId: "request-1"), ["request_id"])
        let callEnd = CallEnd(requestId: "request-2", lastSamples: PerSource<Int64>(mic: 9_600, remote: 4_800))
        let callEndObject = try assertWireKeys(callEnd, ["request_id", "last_samples"])
        XCTAssertEqual((callEndObject["last_samples"] as? [String: Any])?.keys.sorted(), ["mic", "remote"])
        try assertWireKeys(Shutdown(requestId: "request-3", reason: "call_ended"), ["request_id", "reason"])
        try assertRoundTrip(fault)
        try assertRoundTrip(callEnd)
    }

    func testACallEndForOneSourceOnlyOmitsTheOtherSource() throws {
        let callEnd = CallEnd(requestId: "request-1", lastSamples: PerSource<Int64>(mic: nil, remote: 77))
        let samples = try XCTUnwrap(try VoiceWire.object(callEnd)["last_samples"] as? [String: Any])
        XCTAssertEqual(samples.keys.sorted(), ["remote"])
    }

    func testTheNamesOfTheCaptureFaultScopesAreTheContractNames() throws {
        for scope in ["speak", "listen", "source_mic", "source_remote", "capture"] {
            let decoded = try VoiceWire.decode(CaptureFault.self, from: try serialize(obj(["scope": scope, "reason": "tap_failed"])))
            XCTAssertEqual(decoded.scope.rawValue, scope)
        }
        try assertRefused(CaptureFault.self, obj(["scope": "everything", "reason": "tap_failed"]))
    }
}
