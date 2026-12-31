// What a promise in the notes becomes in Reminders, and what the notes page says when they failed. Failures the person would see: "by
// Friday" said last Tuesday put on the Friday after the click; a click that does nothing; an answer cut short called a busy service.
import CopilotKit
import XCTest
@testable import copilot_bar

@MainActor final class PromiseTests: XCTestCase {
    private func day(_ year: Int, _ month: Int, _ day: Int, _ hour: Int = 0) -> Date {
        Calendar.current.date(from: DateComponents(year: year, month: month, day: day, hour: hour))!
    }

    func testTheNotesDayIsTheDueDayWheneverTheButtonIsClicked() {
        let due = Reminders.due(day: "2026-12-25", words: "by Friday", meeting: day(2026, 12, 22, 15), now: day(2027, 1, 4, 9))
        XCTAssertEqual(due, .init(date: day(2026, 12, 25), allDay: true))
    }
    // catches: the words are read on the day of the click
    func testWordsOfAnEarlierCallNameNoDay() {
        XCTAssertNil(Reminders.due(day: nil, words: "by Friday", meeting: Date().addingTimeInterval(-6 * 86_400)))
        XCTAssertNil(Reminders.due(day: nil, words: "tomorrow", meeting: Date().addingTimeInterval(-6 * 86_400)))
    }
    func testWordsOfTodaysCallNameTheirDay() throws {
        let due = try XCTUnwrap(Reminders.due(day: nil, words: "tomorrow", meeting: Date()))
        XCTAssertTrue(Calendar.current.isDateInTomorrow(due.date))
        XCTAssertNil(Reminders.due(day: nil, words: nil, meeting: Date()))
        XCTAssertNil(Reminders.due(day: "soon", words: "soon", meeting: Date()))
    }
    // catches: the button reads the day under another name than the notes give it, and every reminder comes without one
    func testAPromiseOfTheNotesReachesRemindersWithItsDay() async throws {
        let file = NSTemporaryDirectory() + "mc-promise-\(UUID().uuidString).jsonl", dir = "/meetings/promise-\(UUID().uuidString)"
        setenv("MC_REMINDERS_FILE", file, 1)
        defer {
            unsetenv("MC_REMINDERS_FILE"); try? FileManager.default.removeItem(atPath: file)
            for i in 0...1 { UserDefaults.standard.removeObject(forKey: Reminders.key(dir, i)) }
        }
        // the shapes the engine writes: after.json (tests/engine/notes.ts A12) and call.json
        func read(_ json: String) throws -> [String: Any] { try XCTUnwrap(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any]) }
        let call = try read(#"{"call_id":"c1","started_at":"2026-12-22T15:00:00.000Z"}"#)
        let dated = try read(#"{"who":"Alex","what":"Send the report","when":"by Friday","due":"2026-12-25"}"#)
        let undated = try read(#"{"who":"Alex","what":"Call back","when":"by Friday"}"#)
        let first = await Reminders.add(action: dated, call: call, dir: dir, index: 0), second = await Reminders.add(action: undated, call: call, dir: dir, index: 1)
        XCTAssertNil(first); XCTAssertNil(second)
        let saved = try String(contentsOfFile: file, encoding: .utf8).split(separator: "\n").map { try read(String($0)) }
        XCTAssertEqual(saved.map { $0["title"] as? String }, ["Send the report", "Call back"])
        XCTAssertEqual(saved.first?["due"] as? String, isoString(day(2026, 12, 25))); XCTAssertEqual(saved.first?["all_day"] as? Bool, true)
        // the call was days ago: "by Friday" counted from today would be a wrong day, so the words go along as they were said
        XCTAssertTrue(saved.last?["due"] is NSNull); XCTAssertEqual(saved.last?["said"] as? String, "by Friday")
    }
    func testAnAnswerCutShortIsNotCalledABusyService() {
        XCTAssertEqual(NotesError.words("truncated: max_tokens"), NotesError.words("parse_failed"))
    }
}
