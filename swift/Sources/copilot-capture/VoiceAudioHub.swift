// Capture's physical audio graph during a call: Apple VoiceProcessingIO bound by device to the physical microphone (element 1) and
// the chosen output (element 0), or an ordinary output unit when the microphone is unavailable, plus a separate output unit on
// BlackHole. Callbacks only copy between preallocated queues, gate the microphone and publish progress: no allocation, lock, file,
// string or system call. Queues are attached while the units are stopped; the callbacks read them through atomic slots.
import AudioToolbox
import AVFoundation
import CAtomics
import CopilotKit
import Foundation

final class VoiceAudioHub {
    static let maximumFrames = 8192
    /// Input render errors within one health check that mean the graph failed.
    static let inputErrorLimit: UInt64 = 8

    enum Mode { case voiceProcessing, listenOnly }
    enum Health: Equatable { case ok, failed(String) }

    private(set) var mode: Mode = .listenOnly
    private(set) var clientRate: Double = 0
    private(set) var blackHoleRate: Double = 0
    private(set) var outputLatencyNs: UInt64 = 0
    private(set) var blackHoleLatencyNs: UInt64 = 0
    private(set) var inputDelayNs: UInt64 = 0
    private(set) var microphoneReady = false
    private(set) var running = false
    private(set) var blackHoleRunning = false
    private(set) var outputUID: String?
    private(set) var micUID: String?

    fileprivate var mainUnit: AudioUnit?
    private var blackHoleUnit: AudioUnit?
    let commandGate: OpaquePointer
    let processedMic: OpaquePointer
    let ownInput: OpaquePointer
    let returnReference: OpaquePointer
    let listenProgress: OpaquePointer
    let speakProgress: OpaquePointer
    fileprivate let listenProgram = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    fileprivate let speakProgram = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    fileprivate let originalSlot = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    fileprivate let ownSlot = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    fileprivate let listenScheduleSlot = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    fileprivate let speakScheduleSlot = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    fileprivate let inputErrors = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    fileprivate let maskApplied = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    fileprivate let inputDelaySlot = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    fileprivate let listenPull = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    /// The frames the headphones took before their latest callback, and the time of that callback, 0 while the pair is being written.
    fileprivate let listenTaken = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    fileprivate let listenTakenNs = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    fileprivate var listenFrames: UInt64 = 0
    fileprivate let speakPull = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    /// How each lane's voice gives way to the one who listens to it.
    let speakGivesWay = VoiceGivesWay(), listenGivesWay = VoiceGivesWay()
    /// The live voice under each lane's translation. The person's own is not sent before their volume for it is known.
    private let originalUnderneath = OriginalUnderneath(), ownUnderneath = OriginalUnderneath(heard: false)
    fileprivate let inputScratch = UnsafeMutablePointer<Float>.allocate(capacity: maximumFrames)
    fileprivate let renderScratch = UnsafeMutablePointer<Float>.allocate(capacity: maximumFrames)
    fileprivate let discardScratch = UnsafeMutablePointer<Float>.allocate(capacity: maximumFrames)
    fileprivate let ownScratch = UnsafeMutablePointer<Float>.allocate(capacity: maximumFrames)
    fileprivate let speakScratch = UnsafeMutablePointer<Float>.allocate(capacity: maximumFrames)
    fileprivate var inputList: UnsafeMutablePointer<AudioBufferList>
    private var lastListenCallbacks: UInt64 = 0, lastCallbackChangeNs: UInt64 = 0, lastInputErrors: UInt64 = 0
    /// Listen callbacks that stop for this long while the graph should run mean the graph failed.
    let stallNs: UInt64

    init(listenProgress: OpaquePointer, speakProgress: OpaquePointer,
         stallNs: UInt64 = UInt64(CaptureVoiceTunables().deviceStallMs) * 1_000_000) throws {
        self.stallNs = stallNs
        guard let gate = mc_voice_gate_create(), let mic = mc_spsc_create(96_000 * 2, 4096), let own = mc_spsc_create(96_000 * 2, 4096),
              let reference = mc_spsc_create(96_000 * 2, 4096) else { throw VoiceWireError("queue_full", "hub queues") }
        commandGate = gate; processedMic = mic; ownInput = own; returnReference = reference
        self.listenProgress = listenProgress; self.speakProgress = speakProgress
        for p in [listenProgram, speakProgram, originalSlot, ownSlot, listenScheduleSlot, speakScheduleSlot, inputErrors, maskApplied, inputDelaySlot, listenPull, listenTaken, listenTakenNs, speakPull] {
            p.initialize(to: 0)
        }
        speakProgram.pointee = SpeakProgram.own.rawValue
        for p in [inputScratch, renderScratch, discardScratch, ownScratch, speakScratch] { p.initialize(repeating: 0, count: Self.maximumFrames) }
        inputList = .allocate(capacity: 1)
        inputList.initialize(to: AudioBufferList(mNumberBuffers: 1, mBuffers: AudioBuffer(mNumberChannels: 1,
            mDataByteSize: UInt32(Self.maximumFrames * 4), mData: inputScratch)))
        _ = HostClock.ns()
    }
    deinit {
        stop()
        for p in [listenProgram, speakProgram, originalSlot, ownSlot, listenScheduleSlot, speakScheduleSlot, inputErrors, maskApplied, inputDelaySlot, listenPull, listenTaken, listenTakenNs, speakPull] {
            p.deallocate()
        }
        for p in [inputScratch, renderScratch, discardScratch, ownScratch, speakScratch] { p.deallocate() }
        inputList.deallocate()
        mc_voice_gate_destroy(commandGate)
        mc_spsc_destroy(processedMic); mc_spsc_destroy(ownInput); mc_spsc_destroy(returnReference)
    }

    private static func monoFloat(_ rate: Double) -> AudioStreamBasicDescription {
        AudioStreamBasicDescription(mSampleRate: rate, mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kAudioFormatFlagsNativeFloatPacked | kAudioFormatFlagIsNonInterleaved,
            mBytesPerPacket: 4, mFramesPerPacket: 1, mBytesPerFrame: 4, mChannelsPerFrame: 1, mBitsPerChannel: 32, mReserved: 0)
    }
    private static func set<T>(_ unit: AudioUnit, _ property: AudioUnitPropertyID, _ scope: AudioUnitScope, _ element: AudioUnitElement,
                               _ value: inout T) -> OSStatus {
        withUnsafeBytes(of: &value) { AudioUnitSetProperty(unit, property, scope, element, $0.baseAddress, UInt32($0.count)) }
    }
    private static func get<T>(_ unit: AudioUnit, _ property: AudioUnitPropertyID, _ scope: AudioUnitScope, _ element: AudioUnitElement,
                               _ value: inout T) -> OSStatus {
        withUnsafeMutableBytes(of: &value) { raw in
            var size = UInt32(raw.count)
            return AudioUnitGetProperty(unit, property, scope, element, raw.baseAddress!, &size)
        }
    }

    /// Prepares VoiceProcessingIO, stopped: devices bound and read back by element, the client format read back, AGC off, advanced
    /// ducking off at the minimum other-audio level, each read back. `start()` runs it after the queues are attached.
    func prepareVoiceProcessing(mic: AudioObjectID, output: AudioObjectID) -> OSStatus {
        stopMain()
        var description = AudioComponentDescription(componentType: kAudioUnitType_Output, componentSubType: kAudioUnitSubType_VoiceProcessingIO,
            componentManufacturer: kAudioUnitManufacturer_Apple, componentFlags: 0, componentFlagsMask: 0)
        guard let component = AudioComponentFindNext(nil, &description) else { return kAudioUnitErr_NoConnection }
        var status = AudioComponentInstanceNew(component, &mainUnit)
        guard status == noErr, let unit = mainUnit else { return status }
        var micDevice = mic, outDevice = output
        status = Self.set(unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 1, &micDevice)
        if status == noErr { status = Self.set(unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &outDevice) }
        var boundMic = AudioObjectID(kAudioObjectUnknown), boundOut = AudioObjectID(kAudioObjectUnknown)
        if status == noErr { status = Self.get(unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 1, &boundMic) }
        if status == noErr { status = Self.get(unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &boundOut) }
        if status == noErr && (boundMic != mic || boundOut != output) { status = kAudioUnitErr_InvalidPropertyValue }
        // a headset whose own microphone was chosen stays in its telephone mode: there is nothing to wait for
        if status == noErr && HAL.transport(output) == "bluetooth" && HAL.transport(mic) != "bluetooth" {
            let started = HostClock.ns()
            let rested = HeadsetRest.wait(now: HostClock.ns, sleep: { usleep(UInt32($0 / 1000)) }, current: { HAL.nominalRate(output) })
            Log.shared.event("voice_headset_rest", ["rested": rested, "rate": HAL.nominalRate(output), "waited_ms": Int(HostClock.since(started) / 1_000_000)])
        }
        var offered = AudioStreamBasicDescription()
        if status == noErr { status = Self.get(unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Output, 1, &offered) }
        let rate = offered.mSampleRate > 0 ? offered.mSampleRate : HAL.nominalRate(output)
        var format = Self.monoFloat(rate), maximum = UInt32(Self.maximumFrames)
        if status == noErr { status = Self.set(unit, kAudioUnitProperty_MaximumFramesPerSlice, kAudioUnitScope_Global, 0, &maximum) }
        if status == noErr { status = Self.set(unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Output, 1, &format) }
        if status == noErr { status = Self.set(unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Input, 0, &format) }
        var actualIn = AudioStreamBasicDescription(), actualOut = AudioStreamBasicDescription()
        if status == noErr { status = Self.get(unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Output, 1, &actualIn) }
        if status == noErr { status = Self.get(unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Input, 0, &actualOut) }
        if status == noErr && (actualIn.mSampleRate != actualOut.mSampleRate || actualIn.mChannelsPerFrame != 1 || actualOut.mChannelsPerFrame != 1
                               || actualIn.mBytesPerFrame != 4) { status = kAudioUnitErr_FormatNotSupported }
        var agcOff: UInt32 = 0, agcRead: UInt32 = 1
        if status == noErr { status = Self.set(unit, kAUVoiceIOProperty_VoiceProcessingEnableAGC, kAudioUnitScope_Global, 0, &agcOff) }
        if status == noErr { status = Self.get(unit, kAUVoiceIOProperty_VoiceProcessingEnableAGC, kAudioUnitScope_Global, 0, &agcRead) }
        if status == noErr && agcRead != 0 { status = kAudioUnitErr_InvalidPropertyValue }
        var ducking = AUVoiceIOOtherAudioDuckingConfiguration(mEnableAdvancedDucking: false, mDuckingLevel: .min)
        var duckingRead = AUVoiceIOOtherAudioDuckingConfiguration()
        if status == noErr { status = Self.set(unit, kAUVoiceIOProperty_OtherAudioDuckingConfiguration, kAudioUnitScope_Global, 0, &ducking) }
        if status == noErr { status = Self.get(unit, kAUVoiceIOProperty_OtherAudioDuckingConfiguration, kAudioUnitScope_Global, 0, &duckingRead) }
        if status == noErr && (duckingRead.mEnableAdvancedDucking.boolValue || duckingRead.mDuckingLevel != .min) {
            status = kAudioUnitErr_InvalidPropertyValue
        }
        var render = AURenderCallbackStruct(inputProc: hubRenderCallback, inputProcRefCon: Unmanaged.passUnretained(self).toOpaque())
        var input = AURenderCallbackStruct(inputProc: hubInputCallback, inputProcRefCon: Unmanaged.passUnretained(self).toOpaque())
        if status == noErr { status = Self.set(unit, kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input, 0, &render) }
        if status == noErr { status = Self.set(unit, kAudioOutputUnitProperty_SetInputCallback, kAudioUnitScope_Global, 1, &input) }
        if status == noErr { status = AudioUnitInitialize(unit) }
        guard status == noErr else { stopMain(); return status }
        var processing: Float64 = 0
        _ = Self.get(unit, kAudioUnitProperty_Latency, kAudioUnitScope_Global, 0, &processing)
        clientRate = actualIn.mSampleRate
        inputDelayNs = UInt64(max(0, processing + Double(HAL.inputLatencyFrames(mic)) / max(1, HAL.nominalRate(mic))) * 1e9)
        inputDelaySlot.pointee = inputDelayNs
        outputLatencyNs = latency(device: output, unit: unit)
        mode = .voiceProcessing; microphoneReady = true; micUID = HAL.uid(mic); outputUID = HAL.uid(output)
        return noErr
    }
    /// Prepares an ordinary output unit on the chosen output, stopped: Listen without the microphone.
    func prepareListenOnly(output: AudioObjectID) -> OSStatus {
        stopMain()
        var description = AudioComponentDescription(componentType: kAudioUnitType_Output, componentSubType: kAudioUnitSubType_HALOutput,
            componentManufacturer: kAudioUnitManufacturer_Apple, componentFlags: 0, componentFlagsMask: 0)
        guard let component = AudioComponentFindNext(nil, &description) else { return kAudioUnitErr_NoConnection }
        var status = AudioComponentInstanceNew(component, &mainUnit)
        guard status == noErr, let unit = mainUnit else { return status }
        var zero: UInt32 = 0, one: UInt32 = 1, device = output, bound = AudioObjectID(kAudioObjectUnknown)
        status = Self.set(unit, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Input, 1, &zero)
        if status == noErr { status = Self.set(unit, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Output, 0, &one) }
        if status == noErr { status = Self.set(unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &device) }
        if status == noErr { status = Self.get(unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &bound) }
        if status == noErr && bound != output { status = kAudioUnitErr_InvalidPropertyValue }
        var format = Self.monoFloat(HAL.nominalRate(output)), actual = AudioStreamBasicDescription()
        if status == noErr { status = Self.set(unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Input, 0, &format) }
        if status == noErr { status = Self.get(unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Input, 0, &actual) }
        var callback = AURenderCallbackStruct(inputProc: hubRenderCallback, inputProcRefCon: Unmanaged.passUnretained(self).toOpaque())
        if status == noErr { status = Self.set(unit, kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input, 0, &callback) }
        if status == noErr { status = mapMono(unit, device: output) }
        if status == noErr { status = AudioUnitInitialize(unit) }
        guard status == noErr, actual.mSampleRate > 0 else { stopMain(); return status == noErr ? kAudioUnitErr_FormatNotSupported : status }
        clientRate = actual.mSampleRate
        outputLatencyNs = latency(device: output, unit: unit)
        mode = .listenOnly; microphoneReady = false; micUID = nil; outputUID = HAL.uid(output)
        return noErr
    }
    /// Attaches the queues the callbacks read. Only while every unit is stopped.
    func attach(original: OpaquePointer?, own: OpaquePointer?, listenSchedule: OpaquePointer?, speakSchedule: OpaquePointer?) {
        precondition(!running && !blackHoleRunning, "queues change only while the units are stopped")
        func bits(_ p: OpaquePointer?) -> UInt64 { p.map { UInt64(UInt(bitPattern: UnsafeRawPointer($0))) } ?? 0 }
        mc_store_release_u64(originalSlot, bits(original)); mc_store_release_u64(ownSlot, bits(own))
        mc_store_release_u64(listenScheduleSlot, bits(listenSchedule)); mc_store_release_u64(speakScheduleSlot, bits(speakSchedule))
    }
    func start() -> OSStatus {
        guard let unit = mainUnit else { return kAudioUnitErr_Uninitialized }
        mc_store_release_u64(listenPull, 0)
        listenFrames = 0; mc_store_release_u64(listenTakenNs, 0)
        let status = AudioOutputUnitStart(unit)
        guard status == noErr else { stopMain(); return status }
        running = true
        lastCallbackChangeNs = HostClock.ns(); lastListenCallbacks = 0; lastInputErrors = mc_load_acquire_u64(inputErrors)
        return noErr
    }
    /// The BlackHole output unit, at the device's own rate, writing the arbiter's program.
    func prepareBlackHole(device: AudioObjectID) -> OSStatus {
        stopBlackHole()
        var description = AudioComponentDescription(componentType: kAudioUnitType_Output, componentSubType: kAudioUnitSubType_HALOutput,
            componentManufacturer: kAudioUnitManufacturer_Apple, componentFlags: 0, componentFlagsMask: 0)
        guard let component = AudioComponentFindNext(nil, &description) else { return kAudioUnitErr_NoConnection }
        var status = AudioComponentInstanceNew(component, &blackHoleUnit)
        guard status == noErr, let unit = blackHoleUnit else { return status }
        var one: UInt32 = 1, zero: UInt32 = 0, id = device, bound = AudioObjectID(kAudioObjectUnknown)
        status = Self.set(unit, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Output, 0, &one)
        if status == noErr { status = Self.set(unit, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Input, 1, &zero) }
        if status == noErr { status = Self.set(unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &id) }
        if status == noErr { status = Self.get(unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &bound) }
        if status == noErr && bound != device { status = kAudioUnitErr_InvalidPropertyValue }
        var format = Self.monoFloat(HAL.nominalRate(device)), actual = AudioStreamBasicDescription()
        if status == noErr { status = Self.set(unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Input, 0, &format) }
        if status == noErr { status = Self.get(unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Input, 0, &actual) }
        var callback = AURenderCallbackStruct(inputProc: blackHoleRenderCallback, inputProcRefCon: Unmanaged.passUnretained(self).toOpaque())
        if status == noErr { status = Self.set(unit, kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input, 0, &callback) }
        if status == noErr { status = mapMono(unit, device: device) }
        if status == noErr { status = AudioUnitInitialize(unit) }
        guard status == noErr, actual.mSampleRate > 0 else { stopBlackHole(); return status == noErr ? kAudioUnitErr_FormatNotSupported : status }
        blackHoleRate = actual.mSampleRate
        blackHoleLatencyNs = latency(device: device, unit: unit)
        return noErr
    }
    func startBlackHole() -> OSStatus {
        guard let unit = blackHoleUnit else { return kAudioUnitErr_Uninitialized }
        mc_store_release_u64(speakPull, 0)
        let status = AudioOutputUnitStart(unit)
        guard status == noErr else { stopBlackHole(); return status }
        blackHoleRunning = true
        return noErr
    }
    private func mapMono(_ unit: AudioUnit, device: AudioObjectID) -> OSStatus {
        let channels = HAL.channelCount(device, input: false)
        guard channels > 0 else { return kAudioUnitErr_FormatNotSupported }
        var map = [Int32](repeating: 0, count: channels)
        return AudioUnitSetProperty(unit, kAudioOutputUnitProperty_ChannelMap, kAudioUnitScope_Output, 0, &map,
                                    UInt32(map.count * MemoryLayout<Int32>.size))
    }
    private func latency(device: AudioObjectID, unit: AudioUnit) -> UInt64 {
        var seconds: Float64 = 0
        _ = Self.get(unit, kAudioUnitProperty_Latency, kAudioUnitScope_Global, 0, &seconds)
        return UInt64(max(0, seconds + Double(HAL.outputLatencyFrames(device)) / max(1, HAL.nominalRate(device))) * 1e9)
    }

    func setListenProgram(_ program: ListenProgram) {
        let before = mc_load_acquire_u64(listenProgram)
        mc_store_release_u64(listenProgram, program.rawValue)
        // what the person hears is told in the log: the original heard over a translation can then be traced to its moment
        if before != program.rawValue { Log.shared.event("voice_listen_plays", ["program": "\(program)"]) }
    }
    func setSpeakProgram(_ program: SpeakProgram) { mc_store_release_u64(speakProgram, program.rawValue) }
    /// How loud the live voice is under the translation of this lane, from 0 to 1.
    func setLiveVolume(_ lane: VoiceLane, _ volume: Double) { (lane == .speak ? ownUnderneath : originalUnderneath).set(volume: volume) }
    func givesWay(_ lane: VoiceLane) -> VoiceGivesWay { lane == .speak ? speakGivesWay : listenGivesWay }
    /// The newest command interval the input callback has applied.
    var appliedMaskGeneration: UInt64 { mc_load_acquire_u64(maskApplied) }
    /// The most frames the headphones and BlackHole have taken in one callback on this route; 0 before the first callback.
    var listenPullFrames: UInt64 { mc_load_acquire_u64(listenPull) }
    /// What the headphones have taken since the graph started, or nil before the first callback and while the callback is writing it.
    var listenTook: HeadphonePace.Taken? {
        let ns = mc_load_acquire_u64(listenTakenNs), frames = mc_load_acquire_u64(listenTaken)
        return ns > 0 && ns == mc_load_acquire_u64(listenTakenNs) ? .init(ns: ns, frames: frames) : nil
    }
    var speakPullFrames: UInt64 { mc_load_acquire_u64(speakPull) }

    /// Off callbacks: a graph that stopped calling back, or whose input keeps failing, has failed.
    func health(now: UInt64) -> Health {
        guard running else { return .ok }
        var page = mc_lane_progress_snapshot_t()
        if mc_lane_progress_read(listenProgress, &page) == 1, page.callbacks != lastListenCallbacks {
            lastListenCallbacks = page.callbacks; lastCallbackChangeNs = now
        }
        if now > lastCallbackChangeNs && now - lastCallbackChangeNs > stallNs { return .failed(VoiceReason.vpioFailed.rawValue) }
        let errors = mc_load_acquire_u64(inputErrors)
        defer { lastInputErrors = errors }
        if microphoneReady && errors - lastInputErrors >= Self.inputErrorLimit { return .failed(VoiceReason.vpioFailed.rawValue) }
        return .ok
    }

    /// Each returns false when the unit did not confirm its stop (a callback may still have run after it).
    @discardableResult func stopMain() -> Bool {
        var stopped = true
        if let unit = mainUnit {
            stopped = AudioOutputUnitStop(unit) == noErr
            AudioUnitUninitialize(unit); AudioComponentInstanceDispose(unit)
        }
        mainUnit = nil; running = false; microphoneReady = false
        return stopped
    }
    @discardableResult func stopBlackHole() -> Bool {
        var stopped = true
        if let unit = blackHoleUnit {
            stopped = AudioOutputUnitStop(unit) == noErr
            AudioUnitUninitialize(unit); AudioComponentInstanceDispose(unit)
        }
        blackHoleUnit = nil; blackHoleRunning = false
        return stopped
    }
    @discardableResult func stop() -> Bool { let main = stopMain(); let blackHole = stopBlackHole(); return main && blackHole }

    // MARK: callback bodies (shared with the native fixtures)

    /// The native fixtures' stand-in for a prepared graph: one rate for both outputs with no unit and no device. Refused once a unit exists.
    func prepareFixture(clientRate rate: Double) -> Bool {
        guard mainUnit == nil, blackHoleUnit == nil, rate > 0 else { return false }
        clientRate = rate; blackHoleRate = rate
        return true
    }
    /// Caller samples through the same path AudioUnitRender's output takes (the native fixtures' input boundary). Not for callbacks.
    func acceptProcessedInput(_ samples: UnsafePointer<Float>, frames: UInt32, hostNs: UInt64) {
        let count = min(frames, UInt32(Self.maximumFrames))
        inputScratch.update(from: samples, count: Int(count))
        acceptProcessedInput(frames: count, hostNs: hostNs)
    }
    /// After AudioUnitRender: the command gate masks by origin time, then the same samples feed the processed source and Own.
    func acceptProcessedInput(frames: UInt32, hostNs: UInt64) {
        let origin = hostNs > inputDelaySlot.pointee ? hostNs - inputDelaySlot.pointee : 0
        let generation = mc_voice_gate_apply(commandGate, inputScratch, frames, UInt32(clientRate), origin)
        if generation > mc_load_relaxed_u64(maskApplied) { mc_store_release_u64(maskApplied, generation) }
        _ = mc_spsc_push(processedMic, inputScratch, frames, 1, origin, 0)
        _ = mc_spsc_push(ownInput, inputScratch, frames, 1, origin, 0)
    }
    /// Listen: the original queue is always consumed at the output clock; one program reaches the output, the translation with the original
    /// underneath, and only a selected schedule advances.
    func renderListen(frames: UInt32, hostNs: UInt64, data: UnsafeMutablePointer<AudioBufferList>) {
        if UInt64(frames) > mc_load_relaxed_u64(listenPull) { mc_store_release_u64(listenPull, UInt64(frames)) }
        mc_store_release_u64(listenTakenNs, 0); mc_store_release_u64(listenTaken, listenFrames); mc_store_release_u64(listenTakenNs, hostNs)
        listenFrames += UInt64(frames)
        let program = mc_load_acquire_u64(listenProgram)
        if let original = OpaquePointer(bitPattern: UInt(mc_load_acquire_u64(originalSlot))) {
            _ = mc_voice_pcm_pull(original, discardScratch, frames)
        } else { discardScratch.update(repeating: 0, count: Int(frames)) }
        let interpreted = program == ListenProgram.interpreted.rawValue
        var pulled: UInt32 = 0
        if let schedule = OpaquePointer(bitPattern: UInt(mc_load_acquire_u64(listenScheduleSlot))) {
            let moves = listenGivesWay.moves(sounds: interpreted, hostNs: hostNs)
            pulled = mc_voice_schedule_pull_selected(schedule, renderScratch, frames, moves ? 1 : 0)
            listenGivesWay.shape(renderScratch, frames: frames, rate: clientRate, sounds: interpreted, hostNs: hostNs)
        } else { renderScratch.update(repeating: 0, count: Int(frames)) }
        if interpreted { put(discardScratch, under: renderScratch, originalUnderneath, listenGivesWay, pulled: pulled, frames: frames, rate: clientRate, hostNs: hostNs) }
        else { originalUnderneath.rest(heard: program == ListenProgram.original.rawValue) }
        if program == ListenProgram.original.rawValue { copyMono(discardScratch, frames, data) }
        else if interpreted { copyMono(renderScratch, frames, data) }
        else { renderScratch.update(repeating: 0, count: Int(frames)); copyMono(renderScratch, frames, data) }
        mc_lane_progress_publish(listenProgress, hostNs)
    }
    /// BlackHole: Own, the Speak schedule with Own underneath, or nothing; the Own queue is always consumed. The written waveform is the return reference.
    func renderSpeak(frames: UInt32, hostNs: UInt64, data: UnsafeMutablePointer<AudioBufferList>) {
        if UInt64(frames) > mc_load_relaxed_u64(speakPull) { mc_store_release_u64(speakPull, UInt64(frames)) }
        let program = mc_load_acquire_u64(speakProgram)
        if let own = OpaquePointer(bitPattern: UInt(mc_load_acquire_u64(ownSlot))) {
            _ = mc_voice_pcm_pull(own, ownScratch, frames)
        } else { ownScratch.update(repeating: 0, count: Int(frames)) }
        let translated = program == SpeakProgram.translated.rawValue
        var pulled: UInt32 = 0
        if let schedule = OpaquePointer(bitPattern: UInt(mc_load_acquire_u64(speakScheduleSlot))) {
            let moves = speakGivesWay.moves(sounds: translated, hostNs: hostNs)
            pulled = mc_voice_schedule_pull_selected(schedule, speakScratch, frames, moves ? 1 : 0)
            speakGivesWay.shape(speakScratch, frames: frames, rate: blackHoleRate, sounds: translated, hostNs: hostNs)
        } else { speakScratch.update(repeating: 0, count: Int(frames)) }
        if translated {
            put(ownScratch, under: speakScratch, ownUnderneath, speakGivesWay, pulled: pulled, frames: frames, rate: blackHoleRate, hostNs: hostNs)
        } else { ownUnderneath.rest(heard: program == SpeakProgram.own.rawValue) }
        if program == SpeakProgram.own.rawValue { speakScratch.update(from: ownScratch, count: Int(frames)) }
        else if !translated { speakScratch.update(repeating: 0, count: Int(frames)) }
        copyMono(speakScratch, frames, data)
        _ = mc_spsc_push(returnReference, speakScratch, frames, 1, hostNs, 0)
        mc_lane_progress_publish(speakProgress, hostNs)
    }
    private func put(_ live: UnsafePointer<Float>, under samples: UnsafeMutablePointer<Float>, _ underneath: OriginalUnderneath, _ way: VoiceGivesWay,
                     pulled: UInt32, frames: UInt32, rate: Double, hostNs: UInt64) {
        underneath.mix(live, into: samples, frames: frames, rate: rate, sounds: pulled > 0, paused: way.paused(hostNs: hostNs), hostNs: hostNs)
    }
}

private func validOutput(_ data: UnsafeMutablePointer<AudioBufferList>?, _ frames: UInt32) -> Bool {
    guard let data, data.pointee.mNumberBuffers > 0, Int(frames) <= VoiceAudioHub.maximumFrames else { return false }
    let buffers = UnsafeMutableAudioBufferListPointer(data)
    var b = 0
    while b < buffers.count {
        let buffer = buffers[b]; b += 1
        if buffer.mData == nil || buffer.mNumberChannels == 0 || UInt64(buffer.mDataByteSize) < UInt64(frames) * UInt64(buffer.mNumberChannels) * 4 {
            return false
        }
    }
    return true
}
/// Plain index loops: a range iterator allocates in an unoptimized build, and nothing on the audio thread may allocate in any build.
private func copyMono(_ mono: UnsafePointer<Float>, _ frames: UInt32, _ data: UnsafeMutablePointer<AudioBufferList>) {
    let buffers = UnsafeMutableAudioBufferListPointer(data)
    var b = 0
    while b < buffers.count {
        let buffer = buffers[b]; b += 1
        guard let p = buffer.mData?.assumingMemoryBound(to: Float.self) else { continue }
        let channels = max(1, Int(buffer.mNumberChannels)), n = min(Int(frames), Int(buffer.mDataByteSize) / (4 * channels))
        var i = 0
        while i < n {
            var c = 0
            while c < channels { p[i * channels + c] = mono[i]; c += 1 }
            i += 1
        }
    }
}
private func hubInputCallback(_ ref: UnsafeMutableRawPointer, _ flags: UnsafeMutablePointer<AudioUnitRenderActionFlags>,
    _ time: UnsafePointer<AudioTimeStamp>, _ bus: UInt32, _ frames: UInt32, _ data: UnsafeMutablePointer<AudioBufferList>?) -> OSStatus {
    let hub = Unmanaged<VoiceAudioHub>.fromOpaque(ref).takeUnretainedValue()
    guard Int(frames) <= VoiceAudioHub.maximumFrames, let unit = hub.mainUnit, time.pointee.mFlags.contains(.hostTimeValid) else {
        mc_store_release_u64(hub.inputErrors, mc_load_relaxed_u64(hub.inputErrors) + 1)
        return kAudioUnitErr_TooManyFramesToProcess
    }
    hub.inputList.pointee.mBuffers.mDataByteSize = frames * 4
    let status = AudioUnitRender(unit, flags, time, 1, frames, hub.inputList)
    guard status == noErr else { mc_store_release_u64(hub.inputErrors, mc_load_relaxed_u64(hub.inputErrors) + 1); return status }
    hub.acceptProcessedInput(frames: frames, hostNs: HostClock.ticksToNs(time.pointee.mHostTime))
    return noErr
}
private func hubRenderCallback(_ ref: UnsafeMutableRawPointer, _ flags: UnsafeMutablePointer<AudioUnitRenderActionFlags>,
    _ time: UnsafePointer<AudioTimeStamp>, _ bus: UInt32, _ frames: UInt32, _ data: UnsafeMutablePointer<AudioBufferList>?) -> OSStatus {
    guard validOutput(data, frames), let data else { return kAudioUnitErr_InvalidParameter }
    Unmanaged<VoiceAudioHub>.fromOpaque(ref).takeUnretainedValue().renderListen(frames: frames, hostNs: HostClock.ticksToNs(time.pointee.mHostTime), data: data)
    return noErr
}
private func blackHoleRenderCallback(_ ref: UnsafeMutableRawPointer, _ flags: UnsafeMutablePointer<AudioUnitRenderActionFlags>,
    _ time: UnsafePointer<AudioTimeStamp>, _ bus: UInt32, _ frames: UInt32, _ data: UnsafeMutablePointer<AudioBufferList>?) -> OSStatus {
    guard validOutput(data, frames), let data else { return kAudioUnitErr_InvalidParameter }
    Unmanaged<VoiceAudioHub>.fromOpaque(ref).takeUnretainedValue().renderSpeak(frames: frames, hostNs: HostClock.ticksToNs(time.pointee.mHostTime), data: data)
    return noErr
}
