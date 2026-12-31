// Failure the person would see: the others hear nothing from them, and the window blames a recording that is on.
import CopilotKit
import XCTest
@testable import copilot_bar

@MainActor final class SilentMicrophoneTests: XCTestCase {
    func testTheReasonFollowsTheRecording() {
        XCTAssertTrue(VoiceOutSwitch.silentMicrophone(recording: .off).hasPrefix("Recording is off"))
        let on = VoiceOutSwitch.silentMicrophone(recording: .on)
        XCTAssertTrue(on.contains("cannot hear you") && on.contains("audio settings"), on)
        XCTAssertFalse(on.contains("Recording is off"))
    }
}
