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

/// When to open the microphone again because it has given nothing but zeros since it was opened: a Bluetooth headset does that when its
/// link broke while the sound was being opened, and it stays silent until it is opened again. A microphone that worked and then went
/// silent was muted by the person and is left alone. A few tries, further apart each time, because a try interrupts the sound.
struct SilentMicrophone {
    static let silentNs: UInt64 = 3_000_000_000
    /// A link that breaks does so within this time of the opening.
    static let openingNs: UInt64 = 4_000_000_000
    static let delaysNs: [UInt64] = [5_000_000_000, 10_000_000_000, 20_000_000_000, 40_000_000_000]
    private var tries = 0
    private var nextNs: UInt64 = 0

    /// `silentSinceNs`: when the microphone began to deliver only zeros, nil while it delivers sound.
    mutating func opensAgain(silentSinceNs: UInt64?, openedNs: UInt64, now: UInt64) -> Bool {
        guard let since = silentSinceNs else {
            if now >= nextNs { tries = 0 }
            return false
        }
        guard since <= openedNs + Self.openingNs, now >= max(since, openedNs) + Self.silentNs else { return false }
        guard tries < Self.delaysNs.count, now >= nextNs else { return false }
        nextNs = now + Self.delaysNs[tries]; tries += 1
        return true
    }
}

/// macOS's voice processing takes the Mac's default microphone the moment it is created. When that is a Bluetooth headset's, the headset
/// goes into its telephone mode, and comes back a second or two after another microphone is chosen. Sound started in between is rebuilt by
/// macOS under way, and may then run short for the whole call, so it starts only when the headset plays at a music rate again.
enum HeadsetRest {
    /// Bluetooth plays music at 44.1 kHz or more and a telephone call at 32 kHz or less.
    static let musicRate = 44_100.0
    static let steadyNs: UInt64 = 250_000_000
    /// A headset whose microphone another app holds does not come back: the sound then starts in the mode it is in.
    static let longestNs: UInt64 = 3_000_000_000
    static let lookNs: UInt64 = 20_000_000

    /// Returns whether the headset came to rest in its music mode.
    static func wait(now: () -> UInt64, sleep: (UInt64) -> Void, current: () -> Double) -> Bool {
        let start = now()
        var steadySince: UInt64?
        while now() - start < longestNs {
            if current() >= musicRate {
                let since = steadySince ?? now()
                if now() - since >= steadyNs { return true }
                steadySince = since
            } else { steadySince = nil }
            sleep(lookNs)
        }
        return false
    }
}

/// When to open the sound again because the headphones are fed at the wrong speed: opened while a Bluetooth headset changes its mode,
/// macOS's voice processing may take a few per cent less than the headphones play and fill the rest with silence, a hole in every device
/// turn, for as long as it runs. The frames taken are timed against the Mac's clock and the rate the device itself measures. A few tries,
/// further apart each time, because a try interrupts the sound.
struct HeadphonePace {
    struct Taken: Equatable { var ns: UInt64, frames: UInt64 }
    static let windowNs: UInt64 = 2_000_000_000
    /// Headphones and the clock agree to a few parts in a hundred thousand; a graph that runs short was 0.5 % or more away.
    static let furthest = 0.004
    /// One turn the Mac was late for is already past the limit in its window, and opening the sound again interrupts the call for seconds:
    /// a hiccup now and then falls into two windows by chance, into this many in a row only when something is wrong.
    static let windowsInARow = 4
    static let delaysNs: [UInt64] = [0, 10_000_000_000, 30_000_000_000]
    private var start: Taken?, windows = 0, tries = 0, nextNs: UInt64 = 0
    /// The speed of the last whole window, 1 when the headphones get what they play.
    private(set) var speed = 1.0

    /// `rate`: the frames a second the graph was opened for; `device`: how fast the device really runs, 1 when at its nominal rate.
    mutating func opensAgain(took: Taken?, rate: Double, device: Double, now: UInt64) -> Bool {
        guard let took, rate > 0, device > 0 else { return false }
        guard let from = start, took.frames >= from.frames, took.ns >= from.ns else { start = took; windows = 0; return false }
        guard took.ns - from.ns >= Self.windowNs else { return false }
        speed = Double(took.frames - from.frames) / (Double(took.ns - from.ns) / 1e9) / rate / device
        start = took
        windows = abs(speed - 1) > Self.furthest ? windows + 1 : 0
        guard windows >= Self.windowsInARow, tries < Self.delaysNs.count, now >= nextNs else { return false }
        tries += 1; windows = 0; start = nil
        if tries < Self.delaysNs.count { nextNs = now + Self.delaysNs[tries] }
        return true
    }
}

/// How long a rebuild after a device change waits. The first ones in a minute follow at once; when changes keep coming, each next one
/// waits longer, so the call is recorded between them whatever causes the changes.
struct RebuildPace {
    static let atOnceNs: UInt64 = 100_000_000
    static let windowNs: UInt64 = 60_000_000_000
    static let laterNs: [UInt64] = [2_000_000_000, 4_000_000_000, 8_000_000_000, 15_000_000_000]
    static let atOnceCount = 4
    private var rebuilds: [UInt64] = []

    mutating func wait(now: UInt64) -> UInt64 {
        rebuilds.removeAll { now - min($0, now) > Self.windowNs }
        let extra = rebuilds.count - Self.atOnceCount
        let wait = extra < 0 ? Self.atOnceNs : Self.laterNs[min(extra, Self.laterNs.count - 1)]
        rebuilds.append(now)
        return wait
    }
}

/// Whether the call's devices have come to rest after a change. A Bluetooth headset that a call app starts or stops using as a microphone
/// changes its mode for about a second, and the app holds no device in between. Sound opened on the headset in that time makes Core Audio
/// wait for its format and then six seconds for its start, which fails: the sources stay open as they are until the devices are at rest.
struct DeviceSettling {
    struct Picture: Equatable {
        /// Every device of the call with its format, and the devices the call app uses.
        var devices: [String]
        var hasBluetooth: Bool
        /// The call app had devices when the sources were opened and has none now.
        var appHasNone: Bool
    }
    static let lookNs: UInt64 = 100_000_000
    static let quietNs: UInt64 = 500_000_000
    static let longestNs: UInt64 = 3_000_000_000
    private var last: Picture?
    private var firstNs: UInt64 = 0
    private var sameSinceNs: UInt64 = 0

    mutating func atRest(_ picture: Picture, now: UInt64) -> Bool {
        if last == nil { firstNs = now }
        if last != picture { last = picture; sameSinceNs = now }
        if now - firstNs >= Self.longestNs { return true }
        return !picture.appHasNone && (!picture.hasBluetooth || now - sameSinceNs >= Self.quietNs)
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
    /// The virtual microphone to speak into: the BlackHole the call app listens to, whichever one Settings names, else the one in
    /// Settings. BlackHole has no sound of its own, so a call that listens to it is waiting for Mimeet.
    static func virtualMicUID(tunables: CaptureVoiceTunables, appMicUID: String?) -> String {
        guard let app = appMicUID, app.hasPrefix("BlackHole") else { return tunables.blackHoleUID }
        return app
    }
    /// The microphone chosen in Settings, when the call hears the person through Mimeet: the recording and the translation then take
    /// the voice the others hear. A call app that listens to a microphone of its own is recorded from that one.
    static func chosenMicUID(tunables: CaptureVoiceTunables, appMicUID: String?) -> String? {
        guard appMicUID == nil || appMicUID == virtualMicUID(tunables: tunables, appMicUID: appMicUID) else { return nil }
        return tunables.micUID
    }
    static func resolve(tunables: CaptureVoiceTunables, outputUID: String, appMicUID: String?) -> VoiceRoute {
        let blackHoleUID = virtualMicUID(tunables: tunables, appMicUID: appMicUID)
        let blackHole = HAL.device(uid: blackHoleUID)
        let output = liveOutput(outputUID)
        var mic: AudioObjectID?
        if let configured = tunables.micUID { mic = HAL.device(uid: configured) }
        else if let app = appMicUID, app != blackHoleUID, let device = HAL.device(uid: app), HAL.transport(device) != "virtual" { mic = device }
        else {
            let fallback = VoiceOutDevice.realMic(excluding: blackHoleUID)
            mic = fallback == kAudioObjectUnknown ? nil : fallback
        }
        if let m = mic, HAL.channelCount(m, input: true) == 0 || !HAL.isAlive(m) { mic = nil }
        return VoiceRoute(micUID: mic.flatMap { HAL.uid($0) }, mic: mic, outputUID: outputUID, output: output,
                          outputIsHeadphones: output.map { tunables.headphonesUID == outputUID || HAL.isHeadphoneClass($0) } ?? false,
                          outputIsAirPlay: output.map { HAL.transport($0) == "airplay" } ?? false,
                          blackHoleUID: blackHoleUID, blackHole: blackHole,
                          micRate: mic.map { HAL.nominalRate($0) } ?? 0, outputRate: output.map { HAL.nominalRate($0) } ?? 0,
                          blackHoleRate: blackHole.map { HAL.nominalRate($0) } ?? 0)
    }
    /// The conference's microphone as read back from the call app's processes.
    static func uplink(appMicUID: String?, blackHoleUID: String) -> UplinkObservation {
        guard let app = appMicUID else { return .unknown }
        return app == blackHoleUID ? .blackHole : .physical
    }
}
