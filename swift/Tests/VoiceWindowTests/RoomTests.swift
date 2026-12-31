// People in one room at the person's microphone, as the window reads them. Failures a person meets: a colleague's words stand under
// "You", in the call or in the saved transcript; the name they gave reaches some lines and not others; a copied transcript differs
// from the one on screen.
import XCTest
@testable import copilot_bar

@MainActor final class RoomTests: XCTestCase {
    private let state: [String: Any] = ["on": true, "settled": true, "voices": ["p1", "", "p3"], "owner": ["p1"], "names": [:] as [String: String], "labels": ["s2|x": "p3"], "note": ""]
    private func line(_ parts: [RoomPart], channel: String = "mic", text: String = "Is it ready? Yes.") -> TLine {
        TLine(id: "a", who: "Anna Berg", channel: channel, text: text, t: Date(timeIntervalSince1970: 60), parts: parts)
    }

    func testALineIsReadBySpeaker() {
        let room = Room(state)
        let pieces = room.spoken(line([RoomPart(voice: "p1", text: "Is it ready?"), RoomPart(voice: "p3", text: "Yes.")]))
        XCTAssertEqual(pieces?.map(\.who), ["You", "Speaker 3"]); XCTAssertEqual(pieces?.map(\.text), ["Is it ready?", "Yes."])
        XCTAssertEqual(room.people, ["p1", "p3"])
    }
    func testWordsNobodyCouldTellAreNotThePersons() {
        XCTAssertEqual(Room(state).spoken(line([]))?.map(\.who), ["Someone"])
        XCTAssertEqual(Room(state).spoken(line([RoomPart(voice: "pending:s9|q", text: "Yes.")]))?.map(\.who), ["Someone"])
        XCTAssertEqual(Room(state).spoken(line([RoomPart(voice: "pending:s2|x", text: "Yes.")]))?.map(\.who), ["Speaker 3"])
    }
    func testOutsideARoomNothingChanges() {
        let two = [RoomPart(voice: "p1", text: "Is it ready?"), RoomPart(voice: "p3", text: "Yes.")]
        XCTAssertEqual(TranscriptRow.spoken(line(two), voice: nil, room: Room()).map(\.who), ["You"])
        XCTAssertEqual(TranscriptRow.spoken(line([], channel: "remote"), voice: ("Jonas", .orange), room: Room(state)).map(\.who), ["Jonas"])
    }
    func testTheSavedTranscriptAndItsCopyReadLikeTheWindow() throws {
        let dir = NSTemporaryDirectory() + "mimeet-room-" + UUID().uuidString
        try FileManager.default.createDirectory(atPath: dir + "/live", withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(atPath: dir) }
        try """
        {"kind":"final","used":true,"seg_id":"a","channel":"mic","who":"Anna Berg","text":"Is it ready? Yes.","t_ms":61000}
        {"kind":"room","seg_id":"a","parts":[{"voice":"p1","text":"Is it ready? Yes.","samples":9}]}
        {"kind":"room","seg_id":"a","parts":[{"voice":"p1","text":"Is it ready?","samples":5},{"voice":"p3","text":"Yes.","samples":4}]}
        """.write(toFile: dir + "/live/transcript.jsonl", atomically: true, encoding: .utf8)
        try JSONSerialization.data(withJSONObject: state).write(to: URL(fileURLWithPath: dir + "/room.json"))
        XCTAssertEqual(TranscriptCopy.text(Transcript.read(dir), start: nil, room: Room.read(dir)), "You: Is it ready?\nSpeaker 3: Yes.")
    }
    func testTheEngineSaysWhoIsWhoWhileTheCallGoesOn() {
        let live = LiveStream()
        live.handle(["type": "transcript", "seg_id": "a", "channel": "mic", "who": "Anna Berg", "text": "Is it ready? Yes."])
        live.handle(["type": "room_line", "seg_id": "a", "parts": [["voice": "p1", "text": "Is it ready?"], ["voice": "p3", "text": "Yes."]]])
        XCTAssertEqual(live.transcript.flatMap { TranscriptRow.spoken($0, voice: nil, room: live.room) }.map(\.who), ["You"])
        live.handle(["type": "room"].merging(state) { a, _ in a })
        XCTAssertEqual(live.transcript.flatMap { TranscriptRow.spoken($0, voice: nil, room: live.room) }.map(\.who), ["You", "Speaker 3"])
        // the line written again keeps its speakers
        live.handle(["type": "transcript", "seg_id": "a", "channel": "mic", "who": "Anna Berg", "text": "Is it ready? Yes."])
        XCTAssertEqual(live.transcript.first?.parts.count, 2)
    }
    func testAPickNamesTheCallAndTheVoice() {
        let me = RoomPick.command(callID: "c1", voice: "p3", ["value": "me"])
        XCTAssertEqual(me as? [String: String], ["cmd": "room_voice", "call_id": "c1", "chip_id": "p3", "value": "me"])
        XCTAssertEqual(RoomPick.onlyMe(callID: "c1") as? [String: String], ["cmd": "room_voice", "call_id": "c1", "value": "only_me"])
    }
}
