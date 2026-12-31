import CoreAudio
import XCTest
@testable import copilot_capture

/// The Mac's own devices as this process sees them while an echo canceller works in it. Nothing is played or recorded.
final class EchoCancellerDevicesTests: XCTestCase {
    /// The per-process switch macOS's echo canceller sets on the output it listens to; it has no name in the public headers.
    private static let outputTapSwitch: AudioObjectPropertySelector = 0x7461_7064   // 'tapd'

    private func outputs() -> [AudioObjectID] {
        HAL.array(HAL.system, kAudioHardwarePropertyDevices).filter { ["builtin", "bluetooth"].contains(HAL.transport($0)) && HAL.channelCount($0, input: false) > 0 }
    }
    private func setTap(_ on: Bool, _ device: AudioObjectID) {
        var address = AudioObjectPropertyAddress(mSelector: Self.outputTapSwitch, mScope: kAudioObjectPropertyScopeOutput, mElement: kAudioObjectPropertyElementMain)
        var value: UInt32 = on ? 1 : 0
        AudioObjectSetPropertyData(device, &address, 0, nil, UInt32(MemoryLayout<UInt32>.size), &value)
    }
    /// catches: speakers the echo canceller listens to are taken for a microphone. The recorder then moves between the headset's
    /// microphone and its speakers for as long as the call lasts, and the person is not heard
    func testSpeakersAnEchoCancellerListensToAreNoMicrophone() throws {
        let tapped = outputs().filter { HAL.channelCount($0, input: true) == 0 }
        try XCTSkipIf(tapped.isEmpty, "this Mac has no built-in or Bluetooth output")
        let microphone = VoiceOutDevice.realMic(excluding: "BlackHole2ch_UID")
        tapped.forEach { setTap(true, $0) }
        defer { tapped.forEach { setTap(false, $0) } }
        let deadline = Date().addingTimeInterval(3)
        while Date() < deadline, tapped.contains(where: { HAL.array($0, kAudioDevicePropertyStreams, kAudioObjectPropertyScopeInput).isEmpty }) { usleep(20_000) }
        for device in tapped {
            XCTAssertFalse(HAL.array(device, kAudioDevicePropertyStreams, kAudioObjectPropertyScopeInput).isEmpty, "\(HAL.name(device)): macOS did not open the extra stream")
            XCTAssertEqual(HAL.channelCount(device, input: true), 0, HAL.name(device))
            XCTAssertNotEqual(HAL.withSound(device, input: true), device, HAL.name(device))
        }
        XCTAssertEqual(VoiceOutDevice.realMic(excluding: "BlackHole2ch_UID"), microphone)
    }
    /// catches: the device macOS makes for the echo canceller counts as one the person connected, so opening the sound opens it again
    func testTheEchoCancellersOwnDeviceIsNotTheirs() throws {
        let before = HAL.externalDeviceUIDs()
        let uid = "VPAUAggregateAudioDevice-0x\(String(getpid(), radix: 16))"
        let description: [String: Any] = [kAudioAggregateDeviceUIDKey: uid, kAudioAggregateDeviceNameKey: uid, kAudioAggregateDeviceIsPrivateKey: 1]
        var device = AudioObjectID(kAudioObjectUnknown)
        XCTAssertEqual(AudioHardwareCreateAggregateDevice(description as CFDictionary, &device), noErr)
        defer { AudioHardwareDestroyAggregateDevice(device) }
        let deadline = Date().addingTimeInterval(3)
        while Date() < deadline, HAL.device(uid: uid) == nil { usleep(20_000) }
        XCTAssertNotNil(HAL.device(uid: uid))
        XCTAssertEqual(HAL.externalDeviceUIDs(), before)
    }
}
