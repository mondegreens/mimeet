// Setup and the keys. Failures a person meets: they go on without keys and setup opens again at every start; the last page promises
// notes nobody will write; a call without the notes' key says for ever that they are being written; a key of a plan that cannot speak a translation is shown as working.
import XCTest
@testable import copilot_bar

@MainActor final class SetupTests: XCTestCase {
    override func setUpWithError() throws {
        // the settings written here are those of the test's own folder, never the person's
        try XCTSkipIf(ProcessInfo.processInfo.environment["MC_HOME"] == nil, "run through tests/engine/voice/run.mjs swift, which gives the tests a folder of their own")
        try? FileManager.default.removeItem(atPath: Config.path)
    }
    override func tearDown() { if ProcessInfo.processInfo.environment["MC_HOME"] != nil { try? FileManager.default.removeItem(atPath: Config.path) } }

    func testGoingOnWithoutKeysIsAnAnswer() throws {
        try Config.set("owner", "names", ["anna"]); try Config.set("setup", "check_version", "1")
        XCTAssertFalse(FirstRunChecks.anyKey, "the test's own keychain holds no key")
        XCTAssertEqual(FirstRunChecks.firstMissing(micOK: true), .keys)
        FirstRunModel.shared.left(.keys)
        XCTAssertNil(FirstRunChecks.firstMissing(micOK: true))
    }
    func testOtherPagesAreNotAnsweredByGoingOn() {
        for page in [FirstRunStep.welcome, .name, .hearing] { FirstRunModel.shared.left(page) }
        XCTAssertEqual(FirstRunChecks.skipped, [])
    }
    func testNotesArePromisedOnlyWithTheirKey() {
        XCTAssertTrue(FirstRunView.afterCall(notes: true).title.contains("Notes"))
        let without = FirstRunView.afterCall(notes: false)
        XCTAssertFalse(without.title.contains("Notes")); XCTAssertTrue(without.text.contains("Anthropic key"))
    }
    func testNotesWithoutTheirKeyAreNotBeingWritten() throws {
        let dir = MW.mc + "/call-without-key", queue = MW.mc + "/run/after-queue"
        defer { try? FileManager.default.removeItem(atPath: dir); try? FileManager.default.removeItem(atPath: queue + "/c1.json") }
        try FileManager.default.createDirectory(atPath: dir + "/live", withIntermediateDirectories: true); try FileManager.default.createDirectory(atPath: queue, withIntermediateDirectories: true)
        func write(_ path: String, _ value: [String: Any]) throws { try JSONSerialization.data(withJSONObject: value).write(to: URL(fileURLWithPath: path)) }
        // as the engine leaves them (after.ts drain): nobody spoke, then words but no key, then the key added, then the notes written
        try write(queue + "/c1.json", ["last_error": "no Claude key"]); try write(dir + "/after-status.json", ["state": "waiting_retry", "last_error": "no Claude key"])
        XCTAssertEqual(Meetings.notesNow(dir, callId: "c1"), ["not recorded"])
        try write(dir + "/live/transcript.jsonl", ["kind": "final", "text": "hello"])
        XCTAssertEqual(Meetings.notesNow(dir, callId: "c1"), [Meetings.notesNeedKey])
        try write(dir + "/after-status.json", ["state": "running", "last_error": NSNull()])
        XCTAssertEqual(Meetings.notesNow(dir, callId: "c1"), ["notes processing"])
        try write(dir + "/after-status.json", ["state": "waiting_retry", "last_error": "overloaded: busy"])
        XCTAssertEqual(Meetings.notesNow(dir, callId: "c1"), ["notes will be tried again"])
        try write(dir + "/after.json", ["summary": "s"]); try write(dir + "/after-status.json", ["state": "completed"])
        XCTAssertEqual(Meetings.notesNow(dir, callId: "c1"), ["notes ready"])
    }
    func testAnElevenLabsKeyIsJudgedForWhatItCanDo() {
        let free = Keys.judge("elevenlabs", code: 200, body: #"{"user_id":"u","subscription":{"tier":"free","status":"free"}}"#)
        XCTAssertEqual(free, Keys.Checked(text: "works, free plan", ok: true, note: Keys.freePlanNote))
        XCTAssertEqual(Keys.judge("elevenlabs", code: 200, body: #"{"subscription":{"tier":"starter"}}"#), Keys.Checked(text: "works", ok: true))
        XCTAssertEqual(Keys.judge("elevenlabs", code: 200, body: "not JSON"), Keys.Checked(text: "works", ok: true))
        let limited = Keys.judge("elevenlabs", code: 401, body: #"{"detail":{"status":"missing_permissions"}}"#)
        XCTAssertNil(limited.ok); XCTAssertEqual(limited.note, Keys.limitedKeyNote)
        XCTAssertEqual(Keys.judge("elevenlabs", code: 401, body: "{}").ok, false)
        XCTAssertEqual(Keys.judge("soniox", code: 200, body: #"{"subscription":{"tier":"free"}}"#).note, nil)
        XCTAssertNil(Keys.judge("anthropic", code: 529, body: "").ok)
    }
    func testEveryServiceIsOnThePage() {
        XCTAssertEqual(Set(Keys.names), Set(Keys.titles.keys)); XCTAssertEqual(Set(Keys.names), Set(Keys.pages.keys))
        XCTAssertEqual(Array(Keys.names.prefix(3)), ["elevenlabs", "anthropic", "pokee"], "the two that voice translation needs come first, then the one that answers Ask")
        XCTAssertEqual(Set(Keys.names).subtracting(Keys.optional), ["elevenlabs", "anthropic"], "with these two no feature is off")
    }
}
