import XCTest
import CopilotKit

final class HostTimeAndNumberRulesTests: XCTestCase {
    private func laneStop(atBlock: Int64 = 12) throws -> [String: Any] {
        try VoiceWire.object(LaneStop(requestId: "request-1", controlId: "control-1", lane: .speak, mode: .own, atBlock: atBlock))
    }

    private func heartbeat() throws -> [String: Any] {
        try VoiceWire.object(Heartbeat(rawMaps: PerSource<RawMap>(), viewsRevision: 1, hostNs: HostNs(5)))
    }

    func testHostTimeTravelsAsADecimalStringSoNothingIsRoundedPastTwoToThePowerFiftyThree() throws {
        let beyondDoublePrecision: UInt64 = 9_007_199_254_740_993
        let object = try VoiceWire.object(Heartbeat(rawMaps: PerSource<RawMap>(), viewsRevision: 1, hostNs: HostNs(beyondDoublePrecision)))
        XCTAssertEqual(object["host_ns"] as? String, "9007199254740993")
        let decoded = try VoiceWire.decode(Heartbeat.self, from: try serialize(object))
        XCTAssertEqual(decoded.hostNs.value, beyondDoublePrecision)
    }

    func testTheLargestHostTimeAndZeroRoundTripExactly() throws {
        for value in [UInt64.max, 0] {
            let object = try VoiceWire.object(Heartbeat(rawMaps: PerSource<RawMap>(), viewsRevision: 1, hostNs: HostNs(value)))
            XCTAssertEqual(object["host_ns"] as? String, String(value))
            let decoded = try VoiceWire.decode(Heartbeat.self, from: try serialize(object))
            XCTAssertEqual(decoded.hostNs.value, value)
        }
    }

    func testHostTimeSentAsAJsonNumberIsRefused() throws {
        try assertRefused(Heartbeat.self, replacing(try heartbeat(), at: ["host_ns"], with: 12_345))
    }

    func testHostTimeThatIsNotCanonicalDecimalIsRefused() throws {
        let base = try heartbeat()
        let refused = ["", "007", "+5", "-5", "1.5", "1e3", " 5", "5 ", "0x10", "18446744073709551616"]
        for text in refused {
            try assertRefused(Heartbeat.self, replacing(base, at: ["host_ns"], with: text))
        }
    }

    func testHostTimeOrdersByNumericValueNotByText() {
        XCTAssertLessThan(HostNs(9), HostNs(10))
        XCTAssertGreaterThan(HostNs(1_000_000_000_000), HostNs(999_999_999_999))
    }

    func testANegativeCounterIsRefusedNotClamped() throws {
        try assertRefused(LaneStop.self, replacing(try laneStop(), at: ["at_block"], with: Int64(-1)))
    }

    func testACounterBeyondTheSafeIntegerRangeIsRefusedNotRounded() throws {
        for value in [Int64(9_007_199_254_740_992), Int64.max] {
            try assertRefused(LaneStop.self, replacing(try laneStop(), at: ["at_block"], with: value))
        }
    }

    func testTheLargestSafeIntegerAndZeroAreAccepted() throws {
        for value in [Int64(9_007_199_254_740_991), 0] {
            let decoded = try VoiceWire.decode(LaneStop.self, from: try serialize(try laneStop(atBlock: value)))
            XCTAssertEqual(decoded.atBlock, value)
        }
    }

    func testNegativeAndUnsafeNumbersAreRefusedAtEveryDepth() throws {
        let receipt = try VoiceWire.object(ReceiptMessage(requestId: "request-1", receipt: Fixture.receipt(key: try Fixture.parentKey())))
        try assertRefused(ReceiptMessage.self, replacing(receipt, at: ["receipt", "counters", "queued_through"], with: Int64(-1)))
        try assertRefused(ReceiptMessage.self, replacing(receipt, at: ["receipt", "counters", "rendered_through"], with: Int64(9_007_199_254_740_992)))
        try assertRefused(ReceiptMessage.self, replacing(receipt, at: ["receipt", "discarded"], with: obj(["first": -4, "end_exclusive": 8])))
        let block = obj(["block": try VoiceWire.object(Fixture.pcmBlock())])
        try assertRefused(PCMBlockMessage.self, replacing(block, at: ["block", "first_frame"], with: Int64(-1)))
        try assertRefused(PCMBlockMessage.self, replacing(block, at: ["block", "format", "sample_rate"], with: Int64(9_007_199_254_740_993)))
    }

    func testTheSocketLineKeepsZeroAndOneAsNumbersAndBooleansAsBooleans() throws {
        // a talk-key acknowledgement with generation 1 must not reach main as `true` and be dropped
        let object = try VoiceWire.object(Heartbeat(rawMaps: PerSource<RawMap>(), viewsRevision: 1, hostNs: HostNs(5)))
        let line = JSONLine.encode(object.merging(["zero": NSNumber(value: 0), "flag": true, "off": false, "count": 1, "rate": 0.5]) { a, _ in a })
        let parsed = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any])
        for (key, expected) in [("views_revision", 1.0), ("zero", 0.0), ("count", 1.0), ("rate", 0.5)] {
            let value = parsed[key] as? NSNumber
            XCTAssertNotNil(value, key)
            XCTAssertNotEqual(value.map { CFGetTypeID($0) }, CFBooleanGetTypeID(), "\(key) became a boolean in \(line)")
            XCTAssertEqual(value?.doubleValue, expected, key)
        }
        XCTAssertTrue(line.contains("\"flag\":true") && line.contains("\"off\":false"), line)
    }

    func testBooleansAreNotMistakenForIntegers() throws {
        let message = obj(["control_id": "control-1", "lane": "listen", "target_generation": 2, "first_unit_ready": true])
        let decoded = try VoiceWire.decode(LaneReady.self, from: try serialize(message))
        XCTAssertTrue(decoded.firstUnitReady)
    }

    func testMalformedJsonAndMissingFieldsAreDecodeErrors() throws {
        XCTAssertThrowsError(try VoiceWire.decode(LaneStop.self, from: Data("{".utf8))) { error in
            XCTAssertEqual((error as? VoiceWireError)?.reason, "decode_error")
        }
        try assertRefused(LaneStop.self, removing(try laneStop(), key: "at_block"))
        try assertRefused(LaneStop.self, replacing(try laneStop(), at: ["lane"], with: "both"))
        try assertRefused(LaneStop.self, replacing(try laneStop(), at: ["mode"], with: "mute"))
    }

    func testUnknownFieldsAreIgnoredSoAnOptionalFieldCanBeAddedLater() throws {
        var object = try laneStop()
        object["added_later"] = ["anything": 1]
        let decoded = try VoiceWire.decode(LaneStop.self, from: try serialize(object))
        XCTAssertEqual(decoded.controlId, "control-1")
    }

    func testAValueAlreadyParsedFromJsonFollowsTheSameNumberRules() throws {
        let decoded = try VoiceWire.decode(LaneStop.self, fromObject: try laneStop())
        XCTAssertEqual(decoded.atBlock, 12)
        XCTAssertThrowsError(try VoiceWire.decode(LaneStop.self, fromObject: replacing(try laneStop(), at: ["at_block"], with: Int64(-3)))) { error in
            XCTAssertEqual((error as? VoiceWireError)?.reason, "decode_error")
        }
    }
}
