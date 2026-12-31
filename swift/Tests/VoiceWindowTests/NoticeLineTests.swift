// The notice to the other side in a saved meeting. Failure the person would see: a notice nobody heard shown as said, or shown twice.
import CopilotKit
import XCTest
@testable import copilot_bar

@MainActor final class NoticeLineTests: XCTestCase {
    func testTheLastRowOfANoticeIsItsLine() throws {
        let dir = NSTemporaryDirectory() + "notice-line-\(UUID().uuidString)"
        try FileManager.default.createDirectory(atPath: dir + "/live", withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(atPath: dir) }
        try [#"{"kind":"notice","seg_id":"n1","t_ms":1000,"start_ms":1000,"who":"Mimeet","channel":"notice","text":"In Spanish: hello"}"#,
             #"{"kind":"final","seg_id":"f1","t_ms":2000,"who":"Alex","channel":"mic","text":"Good morning"}"#,
             #"{"kind":"notice","seg_id":"n1","t_ms":1000,"start_ms":1000,"who":"Mimeet","channel":"notice","text":"In Spanish (not heard): hello"}"#,
        ].joined(separator: "\n").write(toFile: dir + "/live/transcript.jsonl", atomically: true, encoding: .utf8)
        let lines = Transcript.read(dir)
        XCTAssertEqual(lines.map(\.text), ["In Spanish (not heard): hello", "Good morning"])
        XCTAssertEqual(TranscriptCopy.text(lines, start: nil), "Mimeet: In Spanish (not heard): hello\nYou: Good morning")
    }
}
