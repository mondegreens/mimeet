import CoreAudio
import XCTest
@testable import copilot_capture

/// Which device a call app's microphone or speakers are, from what macOS lists for its process.
final class ProcessDeviceTests: XCTestCase {
    private let uids: [AudioObjectID: String] = [1: "AA-BB:input", 2: "AA-BB:output", 3: "BuiltInMicrophoneDevice", 4: "BuiltInSpeakerDevice"]
    private let inputs: Set<AudioObjectID> = [1, 3]
    private func pick(_ device: AudioObjectID, input: Bool) -> AudioObjectID? {
        HAL.withSound(device, input: input, channels: { d, wantsInput in self.inputs.contains(d) == wantsInput ? 1 : 0 },
                      uid: { self.uids[$0] }, find: { name in self.uids.first { $0.value == name }?.key })
    }
    /// catches: the listed device is opened as it is, so a headset's speakers stand in for its microphone and nothing is heard
    func testAHeadsetsSpeakersListedAsTheMicrophoneMeanItsMicrophone() { XCTAssertEqual(pick(2, input: true), 1); XCTAssertEqual(pick(1, input: false), 2) }
    func testADeviceWithSoundIsTakenAsListed() { XCTAssertEqual(pick(1, input: true), 1); XCTAssertEqual(pick(3, input: true), 3); XCTAssertEqual(pick(4, input: false), 4) }
    func testSpeakersWithNoOtherHalfAreNoMicrophone() { XCTAssertNil(pick(4, input: true)) }

    /// catches: a browser on a headset lists its speakers before BlackHole, the headset's microphone stands in for BlackHole, and Mimeet says
    /// that the others cannot hear the person
    func testABrowserOnAHeadsetWithBlackHoleUsesBlackHole() {
        let blackHole: AudioObjectID = 5
        let real: Set<AudioObjectID> = [1, blackHole]
        XCTAssertEqual(HAL.soundDevices([2, blackHole], sounds: { real.contains($0) }, half: { _ in 1 }), [blackHole])
        XCTAssertEqual(HAL.soundDevices([2, 1], sounds: { real.contains($0) }, half: { _ in 1 }), [1])
        XCTAssertEqual(HAL.soundDevices([2], sounds: { real.contains($0) }, half: { _ in 1 }), [1])
    }
    /// catches: any input stream is a microphone, also the one an echo canceller gives the output it listens to
    func testAnEchoCancellersStreamIsNoMicrophone() {
        func real(_ terminal: UInt32, output: Bool, _ transport: String) -> Bool { HAL.isRealInput(terminal: terminal, deviceHasOutput: output, transport: transport) }
        XCTAssertFalse(real(kAudioStreamTerminalTypeHeadphones, output: true, "bluetooth"))
        XCTAssertFalse(real(kAudioStreamTerminalTypeUnknown, output: true, "builtin"))
        // wired headphones, and any other output macOS names by its USB terminal type
        XCTAssertFalse(real(0x0302, output: true, "builtin"))
        XCTAssertFalse(real(0x0301, output: true, "usb"))
        XCTAssertTrue(real(0x0201, output: true, "usb"))
        XCTAssertTrue(real(kAudioStreamTerminalTypeMicrophone, output: true, "virtual"))
        XCTAssertTrue(real(kAudioStreamTerminalTypeUnknown, output: false, "iphone"))
        XCTAssertTrue(real(kAudioStreamTerminalTypeUnknown, output: true, "virtual"))
        XCTAssertTrue(real(0x0402, output: true, "usb"))
    }
    /// catches: every change of the devices starts the sound again at once, and changes that keep coming leave no moment to record
    func testRebuildsThatKeepComingAreFurtherAndFurtherApart() {
        var pace = RebuildPace(); var now: UInt64 = 1_000_000_000_000
        var waits: [UInt64] = []
        for _ in 0..<9 { let w = pace.wait(now: now); waits.append(w / 1_000_000); now += w + 100_000_000 }
        XCTAssertEqual(waits, [100, 100, 100, 100, 2000, 4000, 8000, 15000, 15000])
        now += RebuildPace.windowNs * 2
        XCTAssertEqual(pace.wait(now: now), RebuildPace.atOnceNs)
    }
    /// catches: sound is opened on a headset that is still changing its mode, Core Audio waits for it for seconds and fails, and one change of
    /// the microphone is twenty seconds of silence
    func testSoundIsOpenedWhenTheHeadsetHasComeToRest() {
        func look(_ rate: Int, app: Bool = true, bluetooth: Bool = true) -> DeviceSettling.Picture {
            .init(devices: ["headset \(rate)"], hasBluetooth: bluetooth, appHasNone: !app)
        }
        /// When the devices are found at rest, in ms from the first look; `at` says what is seen at each moment.
        func rest(_ at: (Int) -> DeviceSettling.Picture) -> Int? {
            var settling = DeviceSettling()
            return stride(from: 0, through: 10_000, by: 100).first { settling.atRest(at($0), now: 1_000_000_000_000 + UInt64($0) * 1_000_000) }
        }
        // the app lets go, the headset changes its rate twice, the app takes the headset 1.2 s later
        XCTAssertEqual(rest { look($0 < 300 ? 48_000 : $0 < 900 ? 16_000 : 24_000, app: $0 >= 1200) }, 1700)
        // a headset that keeps changing and an app that never comes back are not waited for without end
        XCTAssertEqual(rest { look($0) }, 3000)
        XCTAssertEqual(rest { _ in look(48_000, app: false) }, 3000)
        // wired and built-in devices are ready at once
        XCTAssertEqual(rest { _ in look(48_000, bluetooth: false) }, 0)
    }
    /// catches: headphones that go while the call app's devices are read stop the recorder in the middle of the call
    func testHeadphonesThatGoWhileTheDevicesAreRead() {
        let browser = [11, 12].map { HAL.Proc(obj: $0, pid: pid_t($0), bundleID: "browser", input: true, output: true) }
        var asked = 0
        let device = HAL.firstDevice(of: browser, input: true) { process, _ in
            asked += 1
            return process == 12 && asked <= 2 ? [5] : []
        }
        XCTAssertEqual(device, 5)
        XCTAssertEqual(asked, 2)
    }
    /// catches: a browser that played on the Mac's speakers before still lists them first, the sound moves to them in the middle of the call,
    /// and the headset's microphone falls silent
    func testABrowserThatListsTheSpeakersFirstPlaysOnTheHeadset() {
        let speakers: AudioObjectID = 4, headset: AudioObjectID = 2, blackHole: AudioObjectID = 5
        let browser = [11, 12].map { HAL.Proc(obj: $0, pid: pid_t($0), bundleID: "browser", input: true, output: true) }
        func output(_ lists: [AudioObjectID: [AudioObjectID]], system: AudioObjectID) -> AudioObjectID? {
            HAL.outputDevice(of: browser, system: system) { process, input in input ? [] : lists[process] ?? [] }
        }
        XCTAssertEqual(output([11: [speakers, headset]], system: headset), headset)
        XCTAssertEqual(output([11: [speakers], 12: [headset]], system: headset), headset)
        XCTAssertEqual(output([11: [speakers]], system: headset), speakers)
        XCTAssertEqual(output([11: [blackHole]], system: headset), blackHole)
        XCTAssertNil(output([:], system: headset))
    }
    /// catches: a headset whose link broke while its microphone was opened stays silent until the person changes something
    func testAMicrophoneSilentSinceItsOpeningIsOpenedAgainAFewTimes() {
        let second: UInt64 = 1_000_000_000, opened = 100 * second
        var repair = SilentMicrophone(), tries: [UInt64] = []
        for now in stride(from: opened, through: opened + 200 * second, by: Int(second / 4))
        where repair.opensAgain(silentSinceNs: opened + second, openedNs: opened, now: now) { tries.append((now - opened) / second) }
        XCTAssertEqual(tries, [4, 9, 19, 39])
        XCTAssertFalse(repair.opensAgain(silentSinceNs: nil, openedNs: opened, now: opened + 300 * second))
        XCTAssertTrue(repair.opensAgain(silentSinceNs: opened + 401 * second, openedNs: opened + 400 * second, now: opened + 405 * second))
    }
    /// catches: a person who mutes the headset has the call's sound interrupted again and again
    func testAMicrophoneMutedByThePersonIsLeftAlone() {
        let second: UInt64 = 1_000_000_000, opened = 100 * second
        var repair = SilentMicrophone()
        for now in stride(from: opened, through: opened + 200 * second, by: Int(second / 4)) {
            let mutedAt = opened + 30 * second
            XCTAssertFalse(repair.opensAgain(silentSinceNs: now >= mutedAt ? mutedAt : nil, openedNs: opened, now: now))
        }
    }
}
