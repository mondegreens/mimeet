import XCTest
import CopilotKit
@testable import copilot_capture

final class RouteAndInitialStateTests: XCTestCase {
    private typealias Device = VoiceRouteResolver.OutputDevice
    /// The output chosen with the call app on `app`, the system on `system`, and only `connected` devices present.
    private func output(app: String?, system: String?, configured: String? = nil, connected: [String: Device]) -> String? {
        var tunables = CaptureVoiceTunables()
        tunables.headphonesUID = configured
        return VoiceRouteResolver.outputUID(tunables: tunables, appOutputUID: app, systemOutputUID: { system }, device: { connected[$0] })
    }
    private let speakers = Device(alive: true, transport: "builtin", channels: 2)
    private let airpods = Device(alive: true, transport: "bluetooth", channels: 2)

    /// Headphones put on during a call: the person hears nothing in them while the sound stays on the device the call began on.
    func testTheCallsSoundFollowsHeadphonesPutOnAndTakenOffDuringTheCall() {
        XCTAssertEqual(output(app: "speakers", system: "speakers", connected: ["speakers": speakers]), "speakers")
        XCTAssertEqual(output(app: "airpods", system: "airpods", connected: ["speakers": speakers, "airpods": airpods]), "airpods")
        XCTAssertEqual(output(app: "speakers", system: "speakers", connected: ["speakers": speakers]), "speakers")
    }
    /// The call app may still name headphones that are gone; staying with them would leave the person in silence.
    func testHeadphonesThatWentAwayGiveTheSoundBackToTheSystemsOutput() {
        let gone = Device(alive: false, transport: "bluetooth", channels: 2)
        XCTAssertEqual(output(app: "airpods", system: "speakers", connected: ["speakers": speakers]), "speakers")
        XCTAssertEqual(output(app: "airpods", system: "speakers", connected: ["speakers": speakers, "airpods": gone]), "speakers")
        XCTAssertEqual(output(app: nil, system: "speakers", configured: "airpods", connected: ["speakers": speakers]), "speakers")
    }
    func testTheCallAppsOwnChoiceOfOutputWinsOverTheSystems() {
        let both = ["speakers": speakers, "airpods": airpods]
        XCTAssertEqual(output(app: "speakers", system: "airpods", connected: both), "speakers")
        XCTAssertEqual(output(app: "airpods", system: "speakers", connected: both), "airpods")
        XCTAssertEqual(output(app: "speakers", system: "speakers", configured: "airpods", connected: both), "airpods")
    }
    /// The call's sound must never be sent to a virtual device or to an app's private aggregate: nobody hears those.
    func testADeviceNobodyHearsIsNeverTheOutput() {
        let connected = ["speakers": speakers, "virtual": Device(alive: true, transport: "virtual", channels: 2),
                         "private": Device(alive: true, transport: "aggregate", channels: 2), "input": Device(alive: true, transport: "usb", channels: 0)]
        for app in ["virtual", "private", "input"] {
            XCTAssertEqual(output(app: app, system: "speakers", connected: connected), "speakers", app)
        }
        XCTAssertNil(output(app: nil, system: "virtual", connected: connected))
    }
    /// Listen as on speakers is allowed only while the voice graph cancels what the speakers play.
    func testTranslationPlaysOnSpeakersOnlyWhileTheirEchoIsCancelled() {
        XCTAssertTrue(VoiceSession.echoFree(headphones: false, airPlay: false, mode: .voiceProcessing, microphoneReady: true))
        XCTAssertFalse(VoiceSession.echoFree(headphones: false, airPlay: false, mode: .voiceProcessing, microphoneReady: false))
        XCTAssertFalse(VoiceSession.echoFree(headphones: false, airPlay: false, mode: .listenOnly, microphoneReady: true))
        XCTAssertTrue(VoiceSession.echoFree(headphones: true, airPlay: false, mode: .listenOnly, microphoneReady: false))
        XCTAssertFalse(VoiceSession.echoFree(headphones: false, airPlay: true, mode: .voiceProcessing, microphoneReady: true))
    }

    /// Devices refuse for a moment while they are being connected; without another try the person's voice stays gone for the whole call.
    func testAGraphThatCameUpWithoutTheMicrophoneIsBuiltAgainAFewTimes() {
        var retry = GraphRetry(), tries: [UInt64] = []
        for second in UInt64(0)...60 where retry.due(working: false, now: second * 1_000_000_000) { tries.append(second) }
        XCTAssertEqual(tries.count, GraphRetry.delaysNs.count)
        XCTAssertEqual(tries.first, 1)
        XCTAssertLessThan(try XCTUnwrap(tries.last), 30)
        var healthy = GraphRetry()
        for second in UInt64(0)...60 { XCTAssertFalse(healthy.due(working: true, now: second * 1_000_000_000)) }
    }

    func testAnOutputThatIsGoneIsReportedAsLost() {
        var tunables = CaptureVoiceTunables()
        tunables.headphonesUID = "no-such-headphones-uid"
        let route = VoiceRouteResolver.resolve(tunables: tunables, outputUID: "no-such-headphones-uid", appMicUID: nil)
        XCTAssertEqual(route.outputUID, "no-such-headphones-uid")
        XCTAssertFalse(route.outputPresent)
        XCTAssertNil(route.output)
    }

    func testTheUplinkIsBlackHoleOnlyWhenTheCallAppsInputWasReadBackAsBlackHole() {
        XCTAssertEqual(VoiceRouteResolver.uplink(appMicUID: "BlackHole2ch_UID", blackHoleUID: "BlackHole2ch_UID"), .blackHole)
        XCTAssertEqual(VoiceRouteResolver.uplink(appMicUID: "BuiltInMicrophoneDevice", blackHoleUID: "BlackHole2ch_UID"), .physical)
        XCTAssertEqual(VoiceRouteResolver.uplink(appMicUID: nil, blackHoleUID: "BlackHole2ch_UID"), .unknown)
    }

    /// The microphone chosen in Settings is the one recorded and translated, not only the one the others hear; a call app with a
    /// microphone of its own is recorded from that one.
    func testTheChosenMicrophoneIsRecordedToo() {
        var tunables = CaptureVoiceTunables()
        XCTAssertNil(VoiceRouteResolver.chosenMicUID(tunables: tunables, appMicUID: "BlackHole2ch_UID"))
        tunables.micUID = "USBMicrophone"
        XCTAssertEqual(VoiceRouteResolver.chosenMicUID(tunables: tunables, appMicUID: "BlackHole2ch_UID"), "USBMicrophone")
        XCTAssertEqual(VoiceRouteResolver.chosenMicUID(tunables: tunables, appMicUID: nil), "USBMicrophone")
        XCTAssertNil(VoiceRouteResolver.chosenMicUID(tunables: tunables, appMicUID: "BuiltInMicrophoneDevice"))
    }

    /// Settings names one virtual microphone and the call app listens to BlackHole: Mimeet speaks into the one the call listens to.
    /// Spoken into the other, nobody hears the person, and the empty BlackHole is recorded in place of their microphone.
    func testTheVoiceGoesIntoTheBlackHoleTheCallListensTo() {
        var tunables = CaptureVoiceTunables()
        tunables.blackHoleUID = "MSLoopbackDriverDevice_UID"
        XCTAssertEqual(VoiceRouteResolver.virtualMicUID(tunables: tunables, appMicUID: "BlackHole2ch_UID"), "BlackHole2ch_UID")
        XCTAssertEqual(VoiceRouteResolver.virtualMicUID(tunables: tunables, appMicUID: "BlackHole16ch_UID"), "BlackHole16ch_UID")
        for app in ["BuiltInMicrophoneDevice", "MSLoopbackDriverDevice_UID", nil] {
            XCTAssertEqual(VoiceRouteResolver.virtualMicUID(tunables: tunables, appMicUID: app), "MSLoopbackDriverDevice_UID")
        }
        let route = VoiceRouteResolver.resolve(tunables: tunables, outputUID: "none", appMicUID: "BlackHole2ch_UID")
        XCTAssertEqual(route.blackHoleUID, "BlackHole2ch_UID")
        XCTAssertNotEqual(route.micUID, "BlackHole2ch_UID")
    }

    func testNanosecondsConvertToMachTicksWithTheSystemTimebase() {
        var timebase = mach_timebase_info_data_t()
        mach_timebase_info(&timebase)
        XCTAssertEqual(HostTicks.fromNs(0), 0)
        let samples: [UInt64] = [1_000, 1_000_000, 123_456_789, 10_000_000_000]
        for nanoseconds in samples {
            let expected = nanoseconds * UInt64(timebase.denom) / UInt64(timebase.numer)
            let ticks = HostTicks.fromNs(nanoseconds)
            XCTAssertLessThanOrEqual(ticks > expected ? ticks - expected : expected - ticks, 1, "\(nanoseconds) ns")
        }
    }

    func testBeforeAnyCallTheSnapshotHasNoCallListenOriginalAndSpeakOwn() {
        let snapshot = VoiceSession.idleSnapshot(captureInstance: "capture-1", recording: .on, revision: 4)
        XCTAssertNil(snapshot.callId)
        XCTAssertEqual(snapshot.captureInstance, "capture-1")
        XCTAssertEqual(snapshot.stateRevision, 4)
        XCTAssertEqual(snapshot.recording, .on)
        XCTAssertEqual(snapshot.worker.state, .absent)
        XCTAssertEqual(snapshot.speak.arbiter, .own)
        XCTAssertEqual(snapshot.listen.selector, .original)
        XCTAssertEqual(snapshot.speak.state, .own)
        XCTAssertEqual(snapshot.listen.state, .off)
        XCTAssertNil(snapshot.speak.requestedTarget)
        XCTAssertNil(snapshot.listen.requestedTarget)
        XCTAssertFalse(snapshot.command.held)
    }

    func testTheIdleSnapshotReportsRecordingOffWhenRecordingIsOff() {
        XCTAssertEqual(VoiceSession.idleSnapshot(captureInstance: "capture-1", recording: .off, revision: 9).recording, .off)
    }

    func testAnIdleLaneHasNoParents() throws {
        for lane in [VoiceLane.speak, .listen] {
            let playbackLane = try PlaybackLane(lane: lane)
            XCTAssertFalse(playbackLane.hasParents)
            XCTAssertTrue(playbackLane.activeKeys.isEmpty)
        }
    }

    /// The call app listens to the virtual microphone but it is not running: the other side hears nothing of the translation, and
    /// the window must say so instead of showing the voice as sent.
    func testTheUplinkIsUnavailableWhenTheCallListensToAStoppedVirtualMicrophone() {
        XCTAssertEqual(VoiceSession.uplink(microphoneReady: true, blackHoleRunning: false, observation: .blackHole),
                       Uplink(status: .unavailable, reason: VoiceReason.uplinkUnavailable.rawValue))
        XCTAssertEqual(VoiceSession.uplink(microphoneReady: true, blackHoleRunning: true, observation: .blackHole), Uplink(status: .processed, reason: nil))
        XCTAssertEqual(VoiceSession.uplink(microphoneReady: true, blackHoleRunning: true, observation: .physical), Uplink(status: .notBlackhole, reason: nil))
        XCTAssertEqual(VoiceSession.uplink(microphoneReady: false, blackHoleRunning: true, observation: .blackHole).status, .unavailable)
    }

    /// An output that is listed but no longer alive is no output.
    func testADeadOutputGivesNoOutput() {
        XCTAssertNil(VoiceRouteResolver.liveOutput("headphones", device: { _ in 42 }, isAlive: { _ in false }))
        XCTAssertEqual(VoiceRouteResolver.liveOutput("headphones", device: { _ in 42 }, isAlive: { _ in true }), 42)
        XCTAssertNil(VoiceRouteResolver.liveOutput("headphones", device: { _ in nil }, isAlive: { _ in true }))
    }
}
