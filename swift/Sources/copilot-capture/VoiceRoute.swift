// Devices of a call's voice graph, bound by UID: the physical microphone, the output, BlackHole. The output is where the person hears
// the call now: it follows the call app and the system when headphones are put on or taken off. Control queue only; never a render
// callback.
import CoreAudio
import CopilotKit
import Foundation

struct VoiceRoute: Equatable {
    var micUID: String?
    var mic: AudioObjectID?
    var outputUID: String
    var output: AudioObjectID?
    var outputIsHeadphones: Bool
    /// An AirPlay speaker plays about two seconds late, further than an echo canceller looks back.
    var outputIsAirPlay = false
    var blackHoleUID: String
    var blackHole: AudioObjectID?
    var micRate: Double
    var outputRate: Double
    var blackHoleRate: Double

    var outputPresent: Bool { output != nil }
    /// A route record: every device and its rate. Any difference is a route change.
    var record: String {
        "\(micUID ?? "-")@\(Int(micRate))|\(outputUID)@\(Int(outputRate))|\(blackHole == nil ? "-" : blackHoleUID)@\(Int(blackHoleRate))"
    }
    var outputRecord: String { "\(outputUID)@\(Int(outputRate))|\(micUID ?? "-")@\(Int(micRate))" }
    var blackHoleRecord: String { "\(blackHole == nil ? "-" : blackHoleUID)@\(Int(blackHoleRate))" }
}

/// When to build the voice graph again after it came up without the microphone or not at all: devices that are just being connected
/// or taken away refuse for a moment. A few tries for each set of devices, further apart each time, because a try interrupts the sound.
struct GraphRetry {
    static let delaysNs: [UInt64] = [1_000_000_000, 2_000_000_000, 4_000_000_000, 8_000_000_000]
    private var attempts = 0
    private var dueNs: UInt64?

    mutating func due(working: Bool, now: UInt64) -> Bool {
        guard !working, attempts < Self.delaysNs.count else { return false }
        guard let due = dueNs else { dueNs = now + Self.delaysNs[attempts]; return false }
        guard now >= due else { return false }
        attempts += 1; dueNs = nil
        return true
    }
}

enum VoiceRouteResolver {
    /// What the choice of an output needs to know about a device.
    struct OutputDevice: Equatable {
        var alive: Bool
        var transport: String
        var channels: Int
    }
    /// Where the person hears the call now: the headphones chosen in Settings while they are connected, else the output the call app
    /// plays on, else the system's. An app may play through a private aggregate and the system through a virtual device; neither is
    /// something the person listens to. nil when there is no such output.
    static func outputUID(tunables: CaptureVoiceTunables, appOutputUID: String?,
                          systemOutputUID: () -> String? = { HAL.uid(HAL.defaultDevice(input: false)) },
                          device: (String) -> OutputDevice? = { uid in
                              HAL.device(uid: uid).map { OutputDevice(alive: HAL.isAlive($0), transport: HAL.transport($0),
                                                                      channels: HAL.channelCount($0, input: false)) }
                          }) -> String? {
        func plays(_ uid: String?, except transports: Set<String>) -> String? {
            guard let uid, let found = device(uid), found.alive, found.channels > 0, !transports.contains(found.transport) else { return nil }
            return uid
        }
        return plays(tunables.headphonesUID, except: []) ?? plays(appOutputUID, except: ["virtual", "aggregate"])
            ?? plays(systemOutputUID(), except: ["virtual"])
    }
    /// The output, only while it is alive.
    static func liveOutput(_ uid: String, device: (String) -> AudioObjectID? = { HAL.device(uid: $0) },
                           isAlive: (AudioObjectID) -> Bool = { HAL.isAlive($0) }) -> AudioObjectID? {
        device(uid).flatMap { isAlive($0) ? $0 : nil }
    }
    static func resolve(tunables: CaptureVoiceTunables, outputUID: String, appMicUID: String?) -> VoiceRoute {
        let blackHole = HAL.device(uid: tunables.blackHoleUID)
        let output = liveOutput(outputUID)
        var mic: AudioObjectID?
        if let configured = tunables.micUID { mic = HAL.device(uid: configured) }
        else if let app = appMicUID, app != tunables.blackHoleUID, let device = HAL.device(uid: app), HAL.transport(device) != "virtual" { mic = device }
        else {
            let fallback = VoiceOutDevice.realMic(excluding: tunables.blackHoleUID)
            mic = fallback == kAudioObjectUnknown ? nil : fallback
        }
        if let m = mic, HAL.channelCount(m, input: true) == 0 || !HAL.isAlive(m) { mic = nil }
        return VoiceRoute(micUID: mic.flatMap { HAL.uid($0) }, mic: mic, outputUID: outputUID, output: output,
                          outputIsHeadphones: output.map { tunables.headphonesUID == outputUID || HAL.isHeadphoneClass($0) } ?? false,
                          outputIsAirPlay: output.map { HAL.transport($0) == "airplay" } ?? false,
                          blackHoleUID: tunables.blackHoleUID, blackHole: blackHole,
                          micRate: mic.map { HAL.nominalRate($0) } ?? 0, outputRate: output.map { HAL.nominalRate($0) } ?? 0,
                          blackHoleRate: blackHole.map { HAL.nominalRate($0) } ?? 0)
    }
    /// The conference's microphone as read back from the call app's processes.
    static func uplink(appMicUID: String?, blackHoleUID: String) -> UplinkObservation {
        guard let app = appMicUID else { return .unknown }
        return app == blackHoleUID ? .blackHole : .physical
    }
}
