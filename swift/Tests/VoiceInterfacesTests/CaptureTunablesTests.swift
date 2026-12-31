import XCTest
import CopilotKit

final class CaptureTunablesTests: XCTestCase {
    func testDefaultsAreTheDocumentedBounds() {
        let tunables = CaptureVoiceTunables()
        XCTAssertEqual(tunables.maxLineBytes, 1 << 20)
        XCTAssertEqual(tunables.peerOutputQueueBytes, 4 << 20)
        XCTAssertEqual(tunables.workerConnectRetryMs, 100)
        XCTAssertEqual(tunables.workerStartTimeoutMs, 5_000)
        XCTAssertEqual(tunables.workerReplyTimeoutMs, 2_000)
        XCTAssertEqual(tunables.workerRestartBackoffMs, 1_000)
        XCTAssertEqual(tunables.workerRestartBackoffMaxMs, 8_000)
        XCTAssertEqual(tunables.workerRestartsPerCall, 20)
        XCTAssertEqual(tunables.callEndDrainMs, 5_000)
        XCTAssertEqual(tunables.journalShutdownMs, 2_000)
        XCTAssertEqual(tunables.prepareAckMs, 200)
        XCTAssertEqual(tunables.controlTimeoutMs, 6_000)
        XCTAssertEqual(tunables.controlReplyCache, 256)
        XCTAssertEqual(tunables.snapshotRateHz, 20)
        XCTAssertEqual(tunables.receiptsMax, 256)
        XCTAssertEqual(tunables.commandIntervalHistory, 64)
        XCTAssertEqual(tunables.ringSeconds, 900)
        XCTAssertEqual(tunables.devicePrebufferMs, 120)
        XCTAssertEqual(tunables.deviceQueueMs, 2_000)
        XCTAssertEqual(tunables.memoryBytesPerLane, 2 << 20)
        XCTAssertEqual(tunables.bridgeLeadMinMs, 40)
        XCTAssertEqual(tunables.bridgeFifoMs, 500)
        XCTAssertEqual(tunables.bridgeReserveMs, 100)
        XCTAssertEqual(tunables.aecReferenceRingSeconds, 10)
        XCTAssertEqual(tunables.aecFilters, 64)
        XCTAssertEqual(tunables.speed, 1.0)
        XCTAssertEqual(tunables.callSource, "auto")
        XCTAssertNil(tunables.headphonesUID)
        XCTAssertNil(tunables.micUID)
    }

    func testAnEmptyConfigurationChangesNothingAndReportsNoIssue() {
        let tunables = CaptureVoiceTunables(config: [:])
        XCTAssertTrue(tunables.issues.isEmpty)
        XCTAssertEqual(tunables.speed, 1.0)
        XCTAssertEqual(tunables.receiptsMax, 256)
    }

    func testAnExplicitSpeedInTheFileIsKeptAndAnOutOfRangeOneIsNamed() {
        XCTAssertEqual(CaptureVoiceTunables(config: ["voice_out": ["speed": 0.85]]).speed, 0.85)
        XCTAssertEqual(CaptureVoiceTunables(config: ["voice_out": ["speed": 1.2]]).speed, 1.2)
        let tooFast = CaptureVoiceTunables(config: ["voice_out": ["speed": 2.0]])
        XCTAssertEqual(tooFast.speed, 1.0)
        XCTAssertEqual(tooFast.issues, ["voice_out.speed"])
        let tooSlow = CaptureVoiceTunables(config: ["voice_out": ["speed": 0.5]])
        XCTAssertEqual(tooSlow.speed, 1.0)
        XCTAssertEqual(tooSlow.issues, ["voice_out.speed"])
    }

    func testAValueOfTheWrongKindKeepsTheDefaultAndIsNamed() {
        let tunables = CaptureVoiceTunables(config: ["voice_out": ["speed": true], "aec": ["filters": 64.5],
                                                    "capture": ["receipts_max": "many"]])
        XCTAssertEqual(tunables.speed, 1.0)
        XCTAssertEqual(tunables.aecFilters, 64)
        XCTAssertEqual(tunables.receiptsMax, 256)
        XCTAssertEqual(Set(tunables.issues), ["voice_out.speed", "aec.filters", "capture.receipts_max"])
    }

    func testBoundsReadFromTheFileApplyWithinTheirRangesOnly() {
        let inRange = CaptureVoiceTunables(config: [
            "capture": ["receipts_max": 300, "command_interval_history": 32, "prepare_ack_ms": 150, "ring_seconds": 600],
            "aec": ["filters": 32, "reference_ring_s": 5], "bridge": ["fifo_ms": 400, "lead_min_ms": 50, "reserve_ms": 80],
            "voice": ["prebuffer_ms": 60]])
        XCTAssertEqual(inRange.receiptsMax, 300)
        XCTAssertEqual(inRange.commandIntervalHistory, 32)
        XCTAssertEqual(inRange.prepareAckMs, 150)
        XCTAssertEqual(inRange.ringSeconds, 600)
        XCTAssertEqual(inRange.aecFilters, 32)
        XCTAssertEqual(inRange.aecReferenceRingSeconds, 5)
        XCTAssertEqual(inRange.bridgeFifoMs, 400)
        XCTAssertEqual(inRange.bridgeLeadMinMs, 50)
        XCTAssertEqual(inRange.bridgeReserveMs, 80)
        XCTAssertEqual(inRange.devicePrebufferMs, 60)
        XCTAssertTrue(inRange.issues.isEmpty)
        let outOfRange = CaptureVoiceTunables(config: ["capture": ["receipts_max": 8, "worker_start_timeout_ms": 100], "aec": ["filters": 0]])
        XCTAssertEqual(outOfRange.receiptsMax, 256)
        XCTAssertEqual(outOfRange.workerStartTimeoutMs, 5_000)
        XCTAssertEqual(outOfRange.aecFilters, 64)
        XCTAssertEqual(Set(outOfRange.issues), ["capture.receipts_max", "capture.worker_start_timeout_ms", "aec.filters"])
    }

    func testDevicesAreChosenByUidAndABlankUidIsReportedNotUsed() {
        let tunables = CaptureVoiceTunables(config: ["voice_out": ["device": "BlackHole-UID", "headphones_uid": "headphones-uid",
                                                                   "mic_uid": "   ", "call_source": "us.zoom.xos"]])
        XCTAssertEqual(tunables.blackHoleUID, "BlackHole-UID")
        XCTAssertEqual(tunables.headphonesUID, "headphones-uid")
        XCTAssertNil(tunables.micUID)
        XCTAssertEqual(tunables.callSource, "us.zoom.xos")
        XCTAssertEqual(tunables.issues, ["voice_out.mic_uid"])
    }
    // catches: a volume the person chose in the last call is forgotten or taken for the other voice's, or a broken one is heard as a blast
    func testTheVolumesOfTheLiveVoicesAreKeptForTheNextCall() {
        let start = CaptureVoiceTunables(config: [:])
        XCTAssertEqual([start.ownVolume, start.originalVolume], [CaptureVoiceTunables.liveVolume, CaptureVoiceTunables.liveVolume])
        for chosen in [0.0, 0.2, 1] {
            let own = CaptureVoiceTunables(config: ["voice_out": ["own_volume": chosen]]), theirs = CaptureVoiceTunables(config: ["voice_out": ["original_volume": chosen]])
            XCTAssertEqual([own.ownVolume, own.originalVolume], [chosen, CaptureVoiceTunables.liveVolume])
            XCTAssertEqual([theirs.ownVolume, theirs.originalVolume], [CaptureVoiceTunables.liveVolume, chosen])
        }
        let broken = CaptureVoiceTunables(config: ["voice_out": ["original_volume": 7]])
        XCTAssertEqual(broken.originalVolume, CaptureVoiceTunables.liveVolume); XCTAssertEqual(broken.issues, ["voice_out.original_volume"])
    }
    // catches: a choice that cannot be read sends the person's own voice to the others
    func testAnUnreadableVolumeKeepsTheOwnVoiceBack() {
        for wrong in [7, "0.2", true] as [Any] {
            let tunables = CaptureVoiceTunables(config: ["voice_out": ["own_volume": wrong]])
            XCTAssertEqual(tunables.ownVolume, 0); XCTAssertEqual(tunables.issues, ["voice_out.own_volume"])
        }
    }
}
