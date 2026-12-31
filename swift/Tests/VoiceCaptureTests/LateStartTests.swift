// A microphone or a system sound that did not start when the call began. Failure the person would see: a whole call without their side,
// or without the other side, because the recorder tried once and never again.
import CopilotKit
import Foundation
import XCTest
@testable import copilot_capture

final class LateStartTests: XCTestCase {
    /// A recorder in the test run's own folder (tests/engine/voice/run.mjs sets it), never the one on this Mac.
    private func recorder() throws -> Capture {
        try XCTSkipUnless(isTestMode && ProcessInfo.processInfo.environment["MC_HOME"] != nil, "MC_HOME and COPILOT_TEST are not set")
        let capture = try Capture()
        capture.enabled = true
        capture.session = Capture.Session(kind: .test, source: .synthetic, app: nil, callID: nil)
        capture.startSources(continuing: false)
        return capture
    }
    private func stopped(_ source: inout AudioSource?) { source?.stop(); source = nil }
    private let longAgo: UInt64 = 4_000_000_000

    // catches: only a source that runs can be down, so one that never started is left alone for the whole call
    func testASideThatDidNotStartIsStartedAgain() throws {
        for side in [Channel.mic, .remote] {
            let capture = try recorder()
            defer { capture.stopSources(tail: .drain, fence: .callEnd) }
            if side == .mic { stopped(&capture.mic) } else { stopped(&capture.remote) }
            capture.checkIO()
            XCTAssertEqual(capture.rebuilds, 0, "it has three seconds to start")
            capture.sourcesStartedNs = HostClock.ns() - longAgo
            // the side that works has just delivered
            capture.pipes[side == .mic ? .remote : .mic]!.lastIoNs = HostClock.ns()
            capture.checkIO()
            XCTAssertEqual(capture.rebuilds, 1)
            XCTAssertNotNil(capture.mic); XCTAssertNotNil(capture.remote)
            XCTAssertNil(capture.ioStallSince[side], "it runs, so it is judged like any other")
        }
    }
    // catches: a microphone that never starts cuts the other side's recording every few seconds
    func testTriesGetRarer() throws {
        let capture = try recorder()
        defer { capture.stopSources(tail: .drain, fence: .callEnd) }
        var waits: [UInt64] = []
        for _ in 0..<5 {
            stopped(&capture.mic)
            capture.ioStallSince[.mic] = HostClock.ns()
            capture.ioStallRebuildAt = 0
            capture.checkIO()
            waits.append((capture.ioStallRebuildAt - HostClock.ns()) / 1_000_000_000 + 1)
        }
        XCTAssertEqual(waits, [5, 10, 20, 40, 60])
    }
}

/// Failure the person would see: the others hear nothing, in the person's own voice either, and nothing on the window says so.
final class SilentUplinkTests: XCTestCase {
    func testTheOthersHearNothingWhenNothingPlaysIntoTheirMicrophone() {
        XCTAssertTrue(VoiceSession.othersHearNothing(uplink: .unavailable, observation: .blackHole, stopped: false))
        XCTAssertTrue(VoiceSession.othersHearNothing(uplink: .processed, observation: .blackHole, stopped: true))
        XCTAssertFalse(VoiceSession.othersHearNothing(uplink: .processed, observation: .blackHole, stopped: false))
        XCTAssertFalse(VoiceSession.othersHearNothing(uplink: .unavailable, observation: .physical, stopped: true))
        XCTAssertFalse(VoiceSession.othersHearNothing(uplink: .unavailable, observation: .unknown, stopped: false))
    }
}
