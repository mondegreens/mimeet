// Core Audio HAL helpers: process objects, devices, properties, listeners.
import AudioToolbox
import CoreAudio
import Foundation

enum HAL {
    static let system = AudioObjectID(kAudioObjectSystemObject)
    static func addr(_ s: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(mSelector: s, mScope: scope, mElement: kAudioObjectPropertyElementMain)
    }
    static func get<T>(_ obj: AudioObjectID, _ sel: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal, _ def: T) -> T {
        var a = addr(sel, scope); var v = def; var size = UInt32(MemoryLayout<T>.size)
        let st = AudioObjectGetPropertyData(obj, &a, 0, nil, &size, &v)
        return st == noErr ? v : def
    }
    static func array(_ obj: AudioObjectID, _ sel: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> [AudioObjectID] {
        var a = addr(sel, scope); var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(obj, &a, 0, nil, &size) == noErr, size > 0 else { return [] }
        var out = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
        guard AudioObjectGetPropertyData(obj, &a, 0, nil, &size, &out) == noErr else { return [] }
        return out
    }
    static func string(_ obj: AudioObjectID, _ sel: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> String? {
        var a = addr(sel, scope); var v: Unmanaged<CFString>?; var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        guard AudioObjectGetPropertyData(obj, &a, 0, nil, &size, &v) == noErr, let s = v?.takeRetainedValue() else { return nil }
        return s as String
    }

    // MARK: processes
    struct Proc { let obj: AudioObjectID; let pid: pid_t; let bundleID: String; let input: Bool; let output: Bool
        /// The app this process works for, when it is not named after it (CallApps)
        var owner = ""
        func works(for app: String) -> Bool { HAL.belongs(bundleID, to: app) || HAL.belongs(owner, to: app) }
        /// Its bundle id is shared by the helpers of other apps too (every app with a web view has a com.apple.WebKit.GPU)
        func isSharedHelper(of app: String) -> Bool { !HAL.belongs(bundleID, to: app) && bundleID.hasPrefix("com.apple.WebKit") }
    }
    static func processes() -> [Proc] {
        var all = array(system, kAudioHardwarePropertyProcessObjectList).map { o in
            Proc(obj: o, pid: get(o, kAudioProcessPropertyPID, kAudioObjectPropertyScopeGlobal, pid_t(-1)),
                 bundleID: string(o, kAudioProcessPropertyBundleID) ?? "",
                 input: get(o, kAudioProcessPropertyIsRunningInput, kAudioObjectPropertyScopeGlobal, UInt32(0)) != 0,
                 output: get(o, kAudioProcessPropertyIsRunningOutput, kAudioObjectPropertyScopeGlobal, UInt32(0)) != 0)
        }
        for (i, owner) in CallApps.owners(all.map { ($0.obj, $0.pid, $0.bundleID) }).enumerated() { all[i].owner = owner }
        return all
    }
    static func processObject(pid: pid_t) -> AudioObjectID? {
        var a = addr(kAudioHardwarePropertyTranslatePIDToProcessObject)
        var p = pid; var obj = AudioObjectID(kAudioObjectUnknown); var size = UInt32(MemoryLayout<AudioObjectID>.size)
        let st = AudioObjectGetPropertyData(system, &a, UInt32(MemoryLayout<pid_t>.size), &p, &size, &obj)
        return st == noErr && obj != kAudioObjectUnknown ? obj : nil
    }
    /// A process belongs to an app when its bundle ID equals the app ID or starts with "<id>.".
    static func belongs(_ bundle: String, to app: String) -> Bool { bundle == app || bundle.hasPrefix(app + ".") }
    /// The device itself when it has channels in this direction, else the other half of the same headset. A Bluetooth headset is two
    /// devices, "<address>:input" and "<address>:output", and macOS can name the speakers as a browser's microphone: opened as one, they
    /// never deliver the person's voice.
    static func withSound(_ d: AudioObjectID, input: Bool, channels: (AudioObjectID, Bool) -> Int = { channelCount($0, input: $1) },
                          uid: (AudioObjectID) -> String? = { HAL.uid($0) }, find: (String) -> AudioObjectID? = { device(uid: $0) }) -> AudioObjectID? {
        if channels(d, input) > 0 { return d }
        let (from, to) = input ? (":output", ":input") : (":input", ":output")
        guard let name = uid(d), name.hasSuffix(from), let half = find(String(name.dropLast(from.count)) + to), channels(half, input) > 0 else { return nil }
        return half
    }
    static func processDevices(_ obj: AudioObjectID, input: Bool) -> [AudioObjectID] {
        soundDevices(array(obj, kAudioProcessPropertyDevices, input ? kAudioObjectPropertyScopeInput : kAudioObjectPropertyScopeOutput),
                     sounds: { channelCount($0, input: input) > 0 }, half: { withSound($0, input: input) })
    }
    /// The device the first of these processes with one uses. Each process is asked once: headphones that go between two questions
    /// change the answer, and a lazy `compactMap(…).first` asks twice and stops the recorder when the second answer is empty.
    static func firstDevice(of processes: [Proc], input: Bool, devices: (AudioObjectID, Bool) -> [AudioObjectID] = { processDevices($0, input: $1) }) -> AudioObjectID? {
        for process in processes { if let device = devices(process.obj, input).first { return device } }
        return nil
    }
    /// The output an app plays on. A browser keeps the output it used before in its list, so after headphones are put on the Mac's speakers
    /// can stand first: the system's output is the one, when the app lists it.
    static func outputDevice(of processes: [Proc], system: AudioObjectID = defaultDevice(input: false),
                             devices: (AudioObjectID, Bool) -> [AudioObjectID] = { processDevices($0, input: $1) }) -> AudioObjectID? {
        let listed = processes.flatMap { devices($0.obj, false) }
        return listed.contains(system) ? system : listed.first
    }
    /// The devices of an app's list that have sound in this direction. A browser on a headset lists the headset's speakers among its
    /// microphones, before the microphone it uses: the other half of a headset stands in only when nothing listed has sound itself.
    static func soundDevices(_ listed: [AudioObjectID], sounds: (AudioObjectID) -> Bool, half: (AudioObjectID) -> AudioObjectID?) -> [AudioObjectID] {
        let own = listed.filter(sounds)
        return own.isEmpty ? listed.compactMap(half) : own
    }
    /// macOS names some streams by their USB terminal type instead of its own four letters: 0x0301 a speaker, 0x0302 wired headphones,
    /// and every other output up to 0x03FF. Microphones are 0x02xx, headsets that do both 0x04xx.
    private static let usbOutputTerminals: UInt32 = 0x0300
    /// Whether an input stream carries a microphone or a line. An echo canceller opened in this process gives the output it listens to an
    /// input stream of its own: what that output plays, on built-in speakers as six channels, under the output's own terminal type or none.
    static func isRealInput(terminal: UInt32, deviceHasOutput: Bool, transport: String) -> Bool {
        if [kAudioStreamTerminalTypeSpeaker, kAudioStreamTerminalTypeHeadphones, kAudioStreamTerminalTypeLFESpeaker,
            kAudioStreamTerminalTypeReceiverSpeaker].contains(terminal) || terminal & 0xFFFF_FF00 == usbOutputTerminals { return false }
        return terminal != kAudioStreamTerminalTypeUnknown || !deviceHasOutput || ["virtual", "aggregate"].contains(transport)
    }
    static func hasRealInput(_ d: AudioObjectID) -> Bool {
        let hasOutput = !array(d, kAudioDevicePropertyStreams, kAudioObjectPropertyScopeOutput).isEmpty, transport = transport(d)
        return array(d, kAudioDevicePropertyStreams, kAudioObjectPropertyScopeInput).contains {
            isRealInput(terminal: get($0, kAudioStreamPropertyTerminalType, kAudioObjectPropertyScopeGlobal, UInt32(0)), deviceHasOutput: hasOutput, transport: transport)
        }
    }

    // MARK: devices
    static func defaultDevice(input: Bool) -> AudioObjectID {
        get(system, input ? kAudioHardwarePropertyDefaultInputDevice : kAudioHardwarePropertyDefaultOutputDevice,
            kAudioObjectPropertyScopeGlobal, AudioObjectID(kAudioObjectUnknown))
    }
    static func uid(_ d: AudioObjectID) -> String? { string(d, kAudioDevicePropertyDeviceUID) }
    static func name(_ d: AudioObjectID) -> String { string(d, kAudioObjectPropertyName) ?? "?" }
    static func device(uid: String) -> AudioObjectID? {
        array(system, kAudioHardwarePropertyDevices).first { HAL.uid($0) == uid }
    }
    static func transport(_ d: AudioObjectID) -> String {
        switch get(d, kAudioDevicePropertyTransportType, kAudioObjectPropertyScopeGlobal, UInt32(0)) {
        case kAudioDeviceTransportTypeBuiltIn: return "builtin"
        case kAudioDeviceTransportTypeBluetooth, kAudioDeviceTransportTypeBluetoothLE: return "bluetooth"
        case kAudioDeviceTransportTypeUSB: return "usb"
        case kAudioDeviceTransportTypeAggregate: return "aggregate"
        case kAudioDeviceTransportTypeVirtual: return "virtual"
        case kAudioDeviceTransportTypeHDMI, kAudioDeviceTransportTypeDisplayPort: return "display"
        // the call's sound sent to an AirPlay speaker, and the iPhone's microphone used by the Mac (Continuity): the window warns (
        // macOS can switch to either unnoticed)
        case kAudioDeviceTransportTypeAirPlay: return "airplay"
        case kAudioDeviceTransportTypeContinuityCaptureWired, kAudioDeviceTransportTypeContinuityCaptureWireless: return "iphone"
        case 0: return "unknown"
        default: return "other"
        }
    }
    static func nominalRate(_ d: AudioObjectID) -> Double { get(d, kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal, Double(0)) }
    /// How fast a running device really goes against its nominal rate, 1 when it does not say.
    static func speed(_ d: AudioObjectID) -> Double {
        let nominal = nominalRate(d), actual = get(d, kAudioDevicePropertyActualSampleRate, kAudioObjectPropertyScopeGlobal, Double(0))
        return nominal > 0 && actual > 0 ? actual / nominal : 1
    }
    static func isAlive(_ d: AudioObjectID) -> Bool { get(d, kAudioDevicePropertyDeviceIsAlive, kAudioObjectPropertyScopeGlobal, UInt32(1)) != 0 }
    /// Output latency = device latency + stream latency + safety offset + buffer frame size (output scope).
    static func outputLatencyFrames(_ d: AudioObjectID) -> UInt32 {
        let sc = kAudioObjectPropertyScopeOutput
        let dev = get(d, kAudioDevicePropertyLatency, sc, UInt32(0))
        let safety = get(d, kAudioDevicePropertySafetyOffset, sc, UInt32(0))
        let buf = get(d, kAudioDevicePropertyBufferFrameSize, sc, UInt32(0))
        let streams = array(d, kAudioDevicePropertyStreams, sc)
        let stream = streams.first.map { get($0, kAudioStreamPropertyLatency, kAudioObjectPropertyScopeGlobal, UInt32(0)) } ?? 0
        return dev + safety + buf + stream
    }
    static func inputLatencyFrames(_ d: AudioObjectID) -> UInt32 {
        let sc = kAudioObjectPropertyScopeInput
        return get(d, kAudioDevicePropertyLatency, sc, UInt32(0)) + get(d, kAudioDevicePropertySafetyOffset, sc, UInt32(0))
            + get(d, kAudioDevicePropertyBufferFrameSize, sc, UInt32(0))
    }
    /// Headset = Bluetooth/USB output, or built-in output with the headphones data source ('hdpn').
    static func headsetPresent() -> Bool {
        let d = defaultDevice(input: false)
        let t = transport(d)
        if t == "bluetooth" || t == "usb" { return true }
        let src = get(d, kAudioDevicePropertyDataSource, kAudioObjectPropertyScopeOutput, UInt32(0))
        return src == 0x6864_706E // 'hdpn'
    }
    /// If `d` is an aggregate, its first active input sub-device.
    static func resolveInput(_ d: AudioObjectID) -> AudioObjectID {
        guard transport(d) == "aggregate" else { return d }
        let subs = array(d, kAudioAggregateDevicePropertyActiveSubDeviceList)
        return subs.first(where: hasRealInput) ?? d
    }
    static func inputStreamFormat(_ d: AudioObjectID) -> AudioStreamBasicDescription? {
        guard let s = array(d, kAudioDevicePropertyStreams, kAudioObjectPropertyScopeInput).first else { return nil }
        var a = addr(kAudioStreamPropertyVirtualFormat); var f = AudioStreamBasicDescription(); var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        return AudioObjectGetPropertyData(s, &a, 0, nil, &size, &f) == noErr ? f : nil
    }
    /// Channels of a device in one direction, from its stream configuration (0 when it has none, or no microphone or line among them).
    static func channelCount(_ d: AudioObjectID, input: Bool) -> Int {
        guard !input || hasRealInput(d) else { return 0 }
        var a = addr(kAudioDevicePropertyStreamConfiguration, input ? kAudioObjectPropertyScopeInput : kAudioObjectPropertyScopeOutput)
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(d, &a, 0, nil, &size) == noErr, size >= UInt32(MemoryLayout<AudioBufferList>.size) else { return 0 }
        let memory = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
        defer { memory.deallocate() }
        guard AudioObjectGetPropertyData(d, &a, 0, nil, &size, memory) == noErr else { return 0 }
        let list = memory.assumingMemoryBound(to: AudioBufferList.self)
        let capacity = 1 + (Int(size) - MemoryLayout<AudioBufferList>.size) / MemoryLayout<AudioBuffer>.size
        guard Int(list.pointee.mNumberBuffers) <= capacity else { return 0 }
        return UnsafeMutableAudioBufferListPointer(list).reduce(0) { $0 + Int($1.mNumberChannels) }
    }
    /// The output is a headphone-class device: Bluetooth or USB output, or built-in output on the headphones data source.
    static func isHeadphoneClass(_ d: AudioObjectID) -> Bool {
        let t = transport(d)
        if t == "bluetooth" || t == "usb" { return true }
        return t == "builtin" && get(d, kAudioDevicePropertyDataSource, kAudioObjectPropertyScopeOutput, UInt32(0)) == 0x6864_706E
    }
    static func externalDeviceUIDs() -> Set<String> {
        Set(array(system, kAudioHardwarePropertyDevices).compactMap { uid($0) }.filter { uid in !ownDevicePrefixes.contains { uid.hasPrefix($0) } })
    }
    /// Devices that exist only inside this process: the recorder's own, and those macOS makes for its echo canceller and for a unit on
    /// the default device, under a new name each time. Taken for the person's devices, each one would start the sound again.
    static let ownDevicePrefixes = ["io.meetingcopilot.mc.", "VPAUAggregateAudioDevice-", "CADefaultDeviceAggregate-"]
    static func ourAggregates() -> [String] {
        array(system, kAudioHardwarePropertyDevices).compactMap { uid($0) }.filter { $0.hasPrefix("io.meetingcopilot.mc.") }
    }

    // MARK: listeners
    static func listen(_ obj: AudioObjectID, _ sel: AudioObjectPropertySelector, _ q: DispatchQueue, scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal,
                       _ block: @escaping () -> Void) -> (AudioObjectID, AudioObjectPropertyAddress, AudioObjectPropertyListenerBlock)? {
        var a = addr(sel, scope)
        let b: AudioObjectPropertyListenerBlock = { _, _ in block() }
        return AudioObjectAddPropertyListenerBlock(obj, &a, q, b) == noErr ? (obj, a, b) : nil
    }
    static func unlisten(_ l: (AudioObjectID, AudioObjectPropertyAddress, AudioObjectPropertyListenerBlock)?, _ q: DispatchQueue) {
        guard var l else { return }
        AudioObjectRemovePropertyListenerBlock(l.0, &l.1, q, l.2)
    }
}
