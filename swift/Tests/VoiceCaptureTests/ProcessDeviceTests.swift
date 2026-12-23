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
}
