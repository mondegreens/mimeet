import CopilotKit
import XCTest
@testable import copilot_capture

/// The file with the translated voice that a player left behind, days before the call that reads it.
final class OldPlayedSoundTests: XCTestCase {
    private let day: UInt64 = 86_400_000_000_000
    private func folder() throws -> String {
        let mc = NSTemporaryDirectory() + "mc-played-" + UUID().uuidString
        try FileManager.default.createDirectory(atPath: mc + "/run", withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(atPath: mc) }
        return mc
    }
    /// catches: the age of the file times the sample rate overflows after a week, and the recorder stops at the first word of every call
    /// on the Mac's speakers, starts again and stops again
    func testAFileOfAnyAgeIsReadAsSilence() throws {
        let path = try folder() + "/run/" + PlayedLayout.name
        let writer = try XCTUnwrap(PlayedBuffer(path: path, writer: true)), sound = [Int16](repeating: 500, count: 160)
        let playedNs = 5 * day
        writer.append(sound, sound.count, firstNs: playedNs)
        let reader = try XCTUnwrap(PlayedBuffer(path: path, writer: false))
        var out = [Int16](repeating: 1, count: 160)
        XCTAssertEqual(reader.read(atNs: playedNs, into: &out, 160), 160)
        XCTAssertEqual(out, sound)
        for age in [1, 9, 300] as [UInt64] {
            out = [Int16](repeating: 1, count: 160)
            XCTAssertEqual(reader.read(atNs: playedNs + age * day, into: &out, 160), 0)
            XCTAssertEqual(out, [Int16](repeating: 0, count: 160))
        }
        // the Mac was started again since: its clock is behind the file's
        XCTAssertEqual(reader.read(atNs: 1_000_000_000, into: &out, 160), 0)
    }
    /// catches: seconds of the translated voice stay on the disk after the call
    func testTheTranslatedVoiceIsRemovedWithTheOtherSound() throws {
        let mc = try folder(), path = mc + "/run/" + PlayedLayout.name
        XCTAssertNotNil(PlayedBuffer(path: path, writer: true))
        VoiceLeftovers.removeSound(mc: mc)
        XCTAssertFalse(FileManager.default.fileExists(atPath: path))
    }
}
