import XCTest
import CopilotKit

final class ParentKeyTests: XCTestCase {
    func testTheKeyIsTheCompactJsonArrayOfItsFiveIdentityFields() throws {
        let key = try Fixture.parentKey()
        XCTAssertEqual(key.text, #"["call-1","speak","parent-1",0,3]"#)
        XCTAssertEqual(key.description, key.text)
    }

    func testAParsedCanonicalKeyIsTheSameKey() throws {
        let key = try Fixture.parentKey(lane: .listen, parent: "parent-9", attempt: 2, epoch: 11)
        let parsed = try ParentKey(parsing: key.text)
        XCTAssertEqual(parsed, key)
        XCTAssertEqual(parsed.callId, "call-1")
        XCTAssertEqual(parsed.lane, .listen)
        XCTAssertEqual(parsed.parentId, "parent-9")
        XCTAssertEqual(parsed.attempt, 2)
        XCTAssertEqual(parsed.outputEpoch, 11)
    }

    func testIdentitiesWithSlashesAndQuotesKeepOneCanonicalSpelling() throws {
        let key = try ParentKey(callId: "a/b\"c", lane: .speak, parentId: "p", attempt: 1, outputEpoch: 2)
        XCTAssertEqual(key.text, #"["a/b\"c","speak","p",1,2]"#)
        XCTAssertEqual(try ParentKey(parsing: key.text), key)
    }

    func testEveryIdentityFieldMakesADifferentKey() throws {
        let base = try Fixture.parentKey()
        let others = [try Fixture.parentKey(lane: .listen), try Fixture.parentKey(parent: "parent-2"),
                      try Fixture.parentKey(attempt: 1), try Fixture.parentKey(epoch: 4)]
        for other in others { XCTAssertNotEqual(base, other) }
        XCTAssertEqual(Set([base] + others).count, 5)
    }

    func testAKeyThatIsNotCanonicalOrNotWellFormedIsRefused() {
        let refused = [
            "not json",
            #"["call-1","speak","parent-1",0]"#,
            #"["call-1","both","parent-1",0,3]"#,
            #"["call-1", "speak", "parent-1", 0, 3]"#,
            #"["call-1","speak","parent-1",-1,3]"#,
            #"["call-1","speak","parent-1","0",3]"#,
            #"["call-1","speak","parent-1",0.5,3]"#,
            #"["","speak","parent-1",0,3]"#,
            #"["call-1","speak","",0,3]"#,
            #"{"call":"call-1"}"#,
        ]
        for text in refused {
            XCTAssertThrowsError(try ParentKey(parsing: text), text) { error in
                XCTAssertEqual((error as? VoiceWireError)?.reason, "decode_error", text)
            }
        }
    }

    func testAKeyCannotBeBuiltFromAnEmptyIdentityOrANegativeCounter() {
        XCTAssertThrowsError(try ParentKey(callId: "", lane: .speak, parentId: "p", attempt: 0, outputEpoch: 0))
        XCTAssertThrowsError(try ParentKey(callId: "c", lane: .speak, parentId: "", attempt: 0, outputEpoch: 0))
        XCTAssertThrowsError(try ParentKey(callId: "c", lane: .speak, parentId: "p", attempt: -1, outputEpoch: 0))
        XCTAssertThrowsError(try ParentKey(callId: "c", lane: .speak, parentId: "p", attempt: 0, outputEpoch: -1))
    }

    func testAKeyTravelsAsItsCanonicalStringInsideMessages() throws {
        let key = try Fixture.parentKey()
        let object = try VoiceWire.object(CancelStatusReply(requestId: "request-1", parentKey: key,
            result: CancelResult(parentKey: key, fencedAtFrame: 0, irrevocableFrames: 0, effectStateRevoked: true, status: .zeroOutput)))
        XCTAssertEqual(object["parent_key"] as? String, key.text)
        XCTAssertEqual((object["result"] as? [String: Any])?["parent_key"] as? String, key.text)
        let noncanonical = replacing(object, at: ["parent_key"], with: #"["call-1", "speak", "parent-1", 0, 3]"#)
        try assertRefused(CancelStatusReply.self, noncanonical)
    }
}
