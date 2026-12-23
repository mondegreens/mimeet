// The physical microphone beside BlackHole, and the processes a global tap must leave out.
import CoreAudio
import CopilotKit
import Darwin
import Foundation

enum VoiceOutDevice {
    static let playerBundleID = "io.meetingcopilot.voiceout"
    /// The person's real microphone: the system default input unless that is the virtual device too, else the built-in mic, else any
    /// input that is not virtual.
    static func realMic(excluding blackHoleUID: String) -> AudioObjectID {
        let def = HAL.resolveInput(HAL.defaultDevice(input: true))
        if HAL.uid(def) != blackHoleUID && HAL.transport(def) != "virtual" { return def }
        let inputs = HAL.array(HAL.system, kAudioHardwarePropertyDevices).filter {
            !HAL.array($0, kAudioDevicePropertyStreams, kAudioObjectPropertyScopeInput).isEmpty && HAL.uid($0) != blackHoleUID
        }
        return inputs.first { HAL.transport($0) == "builtin" }
            ?? inputs.first { HAL.transport($0) != "virtual" && HAL.transport($0) != "aggregate" } ?? def
    }
    static func isPlayer(pid: pid_t) -> Bool {
        guard pid > 0 else { return false }
        var name = [CChar](repeating: 0, count: 256)
        guard proc_name(pid, &name, UInt32(name.count)) > 0 else { return false }
        return String(cString: name) == "copilot-voiceout"
    }
}
