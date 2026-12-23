import XCTest
import CopilotKit

final class FilesPathsAndReasonsTests: XCTestCase {
    func testTheReceiptOutboxFileKeepsEveryReceiptUnderItsIdAndRoundTrips() throws {
        let first = Fixture.receipt(id: Fixture.receiptA, key: try Fixture.parentKey(parent: "parent-1"))
        let second = Fixture.receipt(id: Fixture.receiptB, key: try Fixture.parentKey(lane: .listen, parent: "parent-2", attempt: 1),
                                     fence: Fence(kind: .previousCaptureExited, complete: false))
        let file = ReceiptOutboxFile(callId: "call-1", captureInstance: "capture-1",
                                     receipts: [Fixture.receiptA: first, Fixture.receiptB: second])
        let object = try assertWireKeys(file, ["call_id", "capture_instance", "receipts"])
        let receipts = try XCTUnwrap(object["receipts"] as? [String: Any])
        XCTAssertEqual(receipts.keys.sorted(), [Fixture.receiptA, Fixture.receiptB].sorted())
        let decoded = try VoiceWire.decode(ReceiptOutboxFile.self, from: try serialize(object))
        XCTAssertEqual(decoded.callId, "call-1")
        XCTAssertEqual(decoded.captureInstance, "capture-1")
        XCTAssertEqual(decoded.receipts[Fixture.receiptA], first)
        XCTAssertEqual(decoded.receipts[Fixture.receiptB], second)
    }

    func testAnEmptyOutboxFileStillNamesItsCallAndCaptureInstance() throws {
        let file = ReceiptOutboxFile(callId: "call-9", captureInstance: "capture-9", receipts: [:])
        let object = try assertWireKeys(file, ["call_id", "capture_instance", "receipts"])
        XCTAssertEqual((object["receipts"] as? [String: Any])?.count, 0)
        try assertRoundTrip(file)
    }

    func testCaptureVoiceStatePersistsGenerationsLanesPlansIntervalsAndEpochs() throws {
        let plan = try VoiceWire.decode(VoicePlan.self, from: try serialize(Fixture.voicePlanObject()))
        let state = CaptureVoiceState(
            callId: "call-1", sourceGenerations: PerLaneSource(mic: 2, remote: 3),
            lanes: PerLane<LaneDesired>(speak: LaneDesired(mode: .translate, target: "en", targetGeneration: 4, cut: Fixture.cut(lane: .speak),
                                                         voicePlanId: "plan-1"),
                                        listen: LaneDesired(mode: .off, target: nil, targetGeneration: 0, cut: nil, voicePlanId: nil)),
            voicePlans: [plan], commandIntervals: [Fixture.interval(released: true), Fixture.interval(generation: 5, released: false)],
            outputEpochs: PerLane<Int64>(speak: 6, listen: 7))
        let object = try assertWireKeys(state, ["call_id", "source_generations", "lanes", "voice_plans", "command_intervals", "output_epochs"])
        XCTAssertEqual((object["source_generations"] as? [String: Any])?.keys.sorted(), ["mic", "remote"])
        XCTAssertEqual((object["output_epochs"] as? [String: Any])?.keys.sorted(), ["listen", "speak"])
        let decoded = try VoiceWire.decode(CaptureVoiceState.self, from: try serialize(object))
        XCTAssertEqual(decoded.sourceGenerations, PerLaneSource(mic: 2, remote: 3))
        XCTAssertEqual(decoded.lanes.speak.cut, Fixture.cut(lane: .speak))
        XCTAssertEqual(decoded.lanes.listen.mode, .off)
        XCTAssertEqual(decoded.voicePlans, [plan])
        XCTAssertEqual(decoded.commandIntervals.count, 2)
        XCTAssertNil(decoded.commandIntervals.last?.endExclusive)
        XCTAssertEqual(decoded.outputEpochs.listen, 7)
        try assertRoundTrip(state)
    }

    func testTheRunFolderPathsAreTheOnesTheWorkerAndTheRingReadersOpen() {
        let mc = "/m"
        XCTAssertEqual(VoicePaths.master(mc, .mic), "/m/run/voice-master/mic.ring")
        XCTAssertEqual(VoicePaths.master(mc, .remote), "/m/run/voice-master/remote.ring")
        XCTAssertEqual(VoicePaths.localView(mc, .mic), "/m/run/voice-source/mic.ring")
        XCTAssertEqual(VoicePaths.converted(mc, .remote, rate: 16_000), "/m/run/voice-source/remote-16000.ring")
        XCTAssertEqual(VoicePaths.workerSocket(mc, "call-1"), "/m/run/vw-call1.sock")
        XCTAssertEqual(VoicePaths.workerSocket(mc, "01a29aa1-66e6-7c2b-81e5-9100e992c958"), "/m/run/vw-9100e992c958.sock")
        XCTAssertEqual(VoicePaths.callDir(mc, "call-1"), "/m/run/voice-call-1")
        XCTAssertEqual(VoicePaths.spool(mc, "call-1", .speak), "/m/run/voice-call-1/live/voice-pcm/speak")
        XCTAssertEqual(VoicePaths.spool(mc, "call-1", .listen), "/m/run/voice-call-1/live/voice-pcm/listen")
        XCTAssertEqual(VoicePaths.receipts(mc, "call-1"), "/m/run/voice-call-1/live/capture-receipts.json")
        XCTAssertEqual(VoicePaths.voiceState(mc, "call-1"), "/m/run/voice-call-1/live/capture-voice-state.json")
        XCTAssertEqual(VoicePaths.workerLog(mc, "call-1"), "/m/run/voice-worker-call-1.log")
    }

    func testTheWorkerSocketOfTheInstalledAppFitsTheUnixSocketPathLimit() {
        // the installed data folder of an account with a 20-character name
        let mc = ["", "Users", String(repeating: "a", count: 20), "Library", "Application Support", "MeetingCopilot"].joined(separator: "/")
        let path = VoicePaths.workerSocket(mc, "01a29aa1-66e6-7c2b-81e5-9100e992c958")
        XCTAssertLessThan(path.utf8.count, MemoryLayout.size(ofValue: sockaddr_un().sun_path), path)
    }

    func testTheRingHeaderLayoutIsVersionTwoWithTheDocumentedOffsets() {
        XCTAssertEqual(VoiceRingLayout.headerBytes, 4096)
        XCTAssertEqual(VoiceRingLayout.magic, "MCRG")
        XCTAssertEqual(VoiceRingLayout.version, 2)
        let offsets: [(String, Int, Int)] = [
            ("magic", VoiceRingLayout.magicOffset, 0), ("version", VoiceRingLayout.versionOffset, 4),
            ("source kind", VoiceRingLayout.sourceKind, 6), ("sample rate", VoiceRingLayout.sampleRate, 8),
            ("encoding", VoiceRingLayout.encoding, 12), ("capacity frames", VoiceRingLayout.capacityFrames, 16),
            ("capture epoch", VoiceRingLayout.captureEpoch, 24), ("epoch start", VoiceRingLayout.epochStartHostNs, 32),
            ("source generation", VoiceRingLayout.sourceGeneration, 40), ("seq", VoiceRingLayout.seq, 48),
            ("write index", VoiceRingLayout.writeIndex, 56), ("anchor sample", VoiceRingLayout.anchorSample, 64),
            ("anchor host", VoiceRingLayout.anchorHostNs, 72), ("state", VoiceRingLayout.state, 80),
            ("enabled", VoiceRingLayout.enabled, 84), ("overruns", VoiceRingLayout.overruns, 88),
            ("io cycles", VoiceRingLayout.ioCycles, 96), ("last io", VoiceRingLayout.lastIoHostNs, 104),
            ("processing delay", VoiceRingLayout.processingDelayNs, 112), ("leading frames", VoiceRingLayout.converterLeadingFrames, 120),
            ("processing generation", VoiceRingLayout.processingGeneration, 128), ("capture rate", VoiceRingLayout.captureRate, 136),
            ("channels", VoiceRingLayout.channels, 140), ("command mask generation", VoiceRingLayout.commandMaskGeneration, 144),
            ("discontinuity index", VoiceRingLayout.discontinuityIndex, 152),
        ]
        for (name, actual, expected) in offsets { XCTAssertEqual(actual, expected, name) }
        XCTAssertEqual(VoiceRingLayout.sourceKindCode(.mic), 0)
        XCTAssertEqual(VoiceRingLayout.sourceKindCode(.remote), 1)
    }

    func testRingEncodingCodesAndFrameSizesFollowTheFormat() {
        XCTAssertEqual(PCMEncoding.s16le.ringCode, 1)
        XCTAssertEqual(PCMEncoding.f32le.ringCode, 2)
        XCTAssertEqual(PCMEncoding(ringCode: 1), .s16le)
        XCTAssertEqual(PCMEncoding(ringCode: 2), .f32le)
        XCTAssertNil(PCMEncoding(ringCode: 0))
        XCTAssertNil(PCMEncoding(ringCode: 3))
        XCTAssertEqual(PCMFormat(sampleRate: 48_000, channels: 2, encoding: .f32le).bytesPerFrame, 8)
        XCTAssertEqual(PCMFormat(sampleRate: 24_000, channels: 1, encoding: .s16le).bytesPerFrame, 2)
        XCTAssertTrue(PCMFormat(sampleRate: 16_000, channels: 1, encoding: .s16le).isValid)
        XCTAssertFalse(PCMFormat(sampleRate: 0, channels: 1, encoding: .s16le).isValid)
        XCTAssertFalse(PCMFormat(sampleRate: 48_000, channels: 0, encoding: .f32le).isValid)
        XCTAssertEqual(VoiceRingState.idle.rawValue, 0)
        XCTAssertEqual(VoiceRingState.capturing.rawValue, 1)
        XCTAssertEqual(VoiceRingState.rebuilding.rawValue, 2)
        XCTAssertEqual(VoiceRingState.off.rawValue, 3)
    }

    func testRangesAreHalfOpenAndConvertToAClosedRangeOnce() {
        XCTAssertEqual(SampleRange(first: 3, endExclusive: 6).count, 3)
        XCTAssertEqual(SampleRange(first: 3, endExclusive: 6).closed, 3...5)
        XCTAssertTrue(SampleRange(first: 3, endExclusive: 3).isEmpty)
        XCTAssertNil(SampleRange(first: 3, endExclusive: 3).closed)
        XCTAssertNil(SampleRange(first: 5, endExclusive: 3).closed)
    }

    func testViewAndAnchorIdsAreBuiltFromTheirParts() {
        XCTAssertEqual(SourceRef.viewId(kind: .remote, role: .converted, encoding: .s16le, rate: 16_000), "remote:converted:s16le:16000")
        XCTAssertEqual(SourceRef.viewId(kind: .mic, role: .processed, encoding: .f32le, rate: 48_000), "mic:processed:f32le:48000")
        XCTAssertEqual(SourceRef.hostAnchorId(captureInstance: "capture-1", captureEpoch: 2, kind: .mic), "capture-1:2:mic")
        XCTAssertEqual(VoiceLane.speak.sourceKind, .mic)
        XCTAssertEqual(VoiceLane.listen.sourceKind, .remote)
        XCTAssertEqual(SourceKind.mic.lane, .speak)
        XCTAssertEqual(SourceKind.remote.lane, .listen)
    }

    func testASourceRefSendsNullForEachFieldThatHasNoValue() throws {
        let object = try assertWireKeys(Fixture.sourceRef(), ["call_id", "capture_instance", "source_kind", "source_generation",
                                                              "capture_epoch", "processing_generation", "view_id", "sample_rate",
                                                              "format", "capture_rate", "host_anchor_id", "anchor",
                                                              "processing_delay_frames", "resampler_delay_frames",
                                                              "parent_view_id", "raw_map"])
        XCTAssertTrue(object["capture_rate"] is NSNull)
        XCTAssertTrue(object["parent_view_id"] is NSNull)
        XCTAssertTrue(object["raw_map"] is NSNull)
        XCTAssertEqual((object["anchor"] as? [String: Any])?["host_ns"] as? String, "1000000000")
        let withRate = try VoiceWire.object(Fixture.sourceRef(captureRate: 44_100))
        XCTAssertEqual((withRate["capture_rate"] as? NSNumber)?.int64Value, 44_100)
        try assertRoundTrip(Fixture.sourceRef())
        try assertRoundTrip(Fixture.sourceRef(kind: .remote, captureRate: 44_100))
    }

    func testEveryReasonOfTheCatalogueExistsAndIsSnakeCase() throws {
        let catalogue = [
            "protocol_version", "stale_identity", "stale_call", "stale_generation", "decode_error", "line_too_long", "queue_full",
            "main_is_read_only", "worker_start_timeout", "worker_lost", "worker_restart_limit", "capture_authority_lost",
            "journal_unavailable", "journal_mailbox_full", "journal_identity_conflict", "journal_revision_conflict",
            "journal_lane_full", "journal_timeout", "key_missing", "key_read_timeout", "api_route_not_selected", "route_unavailable",
            "price_unknown", "source_not_acknowledged", "source_epoch_changed", "source_gap", "source_view_mismatch",
            "recognizer_down", "commit_safeguard_unavailable", "drain_timeout", "call_end_drain_timeout", "reconnect_failed",
            "retention_exhausted", "rotation_due", "local_language_unsupported", "pending_bound_reached", "translation_unresolved",
            "translation_truncated", "translation_refused", "translation_invalid", "translation_timeout", "literal_check_failed",
            "synthesis_protocol_error", "synthesis_timeout", "format_unsupported", "pcm_conflict", "pcm_file_unavailable",
            "pcm_file_short_read", "spool_full", "spool_write_failed", "generation_exceeds_reservation", "device_lost",
            "route_changed", "vpio_failed", "bridge_underflow", "bridge_overflow", "uplink_unavailable", "headphones_needed",
            "call_app_unknown", "tap_failed",
            "unmute_failed", "receipt_outbox_full", "effect_underrun", "prepare_superseded", "prepare_timeout",
            "target_unsupported", "control_expired", "capture_unavailable", "replay_unavailable",
        ]
        for reason in catalogue {
            XCTAssertNotNil(VoiceReason(rawValue: reason), "missing reason \(reason)")
        }
        let snakeCase = try NSRegularExpression(pattern: "^[a-z0-9]+(_[a-z0-9]+)*$")
        for reason in VoiceReason.allCases {
            let range = NSRange(reason.rawValue.startIndex..., in: reason.rawValue)
            XCTAssertNotNil(snakeCase.firstMatch(in: reason.rawValue, range: range), "not snake case: \(reason.rawValue)")
        }
    }

    func testReasonsWithAVariablePartKeepTheirPrefix() {
        XCTAssertEqual(VoiceReason.returnEchoBypassed("physical_mic"), "return_echo_bypassed:physical_mic")
        XCTAssertEqual(VoiceReason.recognizerRefused("rate_limit"), "recognizer_refused:rate_limit")
        XCTAssertEqual(VoiceReason.synthesisRefused("quota"), "synthesis_refused:quota")
    }
}
