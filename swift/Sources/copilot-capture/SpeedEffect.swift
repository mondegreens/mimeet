// The person's explicit voice speed (`voice_out.speed` other than 1.0), applied in capture because the synthesis endpoints in use
// take no speed: a streaming AVAudioUnitTimePitch in its own manually rendered graph, on the PCM pump thread, never on a callback.
// One instance per parent: its state carries across blocks, its tail is drained at the parent's end, and a new parent starts from a
// fresh instance. Padding fed to drain the tail never becomes source.
import AVFoundation
import CopilotKit
import Foundation

final class SpeedEffect {
    /// Manual rendering block: the time-pitch unit's render quantum, framing rather than a tunable.
    static let renderChunk: AVAudioFrameCount = 512

    /// How much input the time-pitch unit takes per render. It reports no latency, yet its first render takes a whole analysis window
    /// ahead (about 3800 frames at 48 kHz) and later renders take about the chunk times the speed; the output is not delayed by it.
    /// Measured once per speed and rate on a throwaway graph, so a render never runs out of input mid-parent.
    struct Pulls: Equatable { let first: Int; let steady: Int }
    private static var measured: [String: Pulls] = [:]
    private static let measuredLock = NSLock()
    private static let probeRenders = 8

    static func pulls(speed: Double, rate: Double) throws -> Pulls {
        let key = "\(speed)/\(rate)"
        measuredLock.lock(); defer { measuredLock.unlock() }
        if let known = measured[key] { return known }
        guard let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: rate, channels: 1, interleaved: false),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: renderChunk) else { throw VoiceWireError("format_unsupported") }
        let engine = AVAudioEngine(), unit = AVAudioUnitTimePitch()
        unit.rate = Float(speed); unit.pitch = 0
        var pulled = 0
        let node = AVAudioSourceNode(format: format) { silence, _, frames, list in
            if let out = UnsafeMutableAudioBufferListPointer(list).first?.mData?.assumingMemoryBound(to: Float.self) {
                out.update(repeating: 0, count: Int(frames))
            }
            pulled += Int(frames); silence.pointee = false
            return noErr
        }
        engine.attach(node); engine.attach(unit)
        engine.connect(node, to: unit, format: format)
        engine.connect(unit, to: engine.mainMixerNode, format: format)
        defer { engine.stop() }
        do {
            try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: renderChunk)
            try engine.start()
        } catch { throw VoiceWireError("format_unsupported", "speed effect: \(error)") }
        var perRender: [Int] = []
        for _ in 0..<probeRenders {
            let before = pulled
            buffer.frameLength = 0
            guard (try? engine.renderOffline(renderChunk, to: buffer)) == .success else { throw VoiceWireError("format_unsupported", "speed effect probe") }
            perRender.append(pulled - before)
        }
        let result = Pulls(first: perRender[0], steady: perRender.dropFirst().max() ?? Int(renderChunk))
        measured[key] = result
        return result
    }

    let speed: Double
    let rate: Double
    private let engine = AVAudioEngine()
    private let timePitch = AVAudioUnitTimePitch()
    private let format: AVAudioFormat
    private let buffer: AVAudioPCMBuffer
    private let pulls: Pulls
    private var input: [Float] = []
    private var inputRead = 0
    private var draining = false
    private var rendered = false
    /// Real input frames added, real input frames the graph has consumed, and output frames produced.
    private(set) var appendedFrames: Int64 = 0
    private(set) var consumedFrames: Int64 = 0
    private var suppliedFrames: Int64 = 0
    private(set) var producedFrames: Int64 = 0
    /// Frames the graph asked for that did not exist mid-parent (rendered as silence and reported, never counted as audio).
    private(set) var underrunFrames: Int64 = 0
    /// Input frames the effect holds ahead of its output once running (its first take less a steady one).
    let latencyFrames: Int
    /// Parent frames whose output has been produced: the output is aligned with the input over the speed.
    var producedParentFrames: Int64 { min(consumedFrames, Int64((Double(producedFrames) * speed).rounded(.down))) }

    init(speed: Double, rate: Double) throws {
        self.speed = speed; self.rate = rate
        pulls = try Self.pulls(speed: speed, rate: rate)
        latencyFrames = max(0, pulls.first - pulls.steady)
        guard let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: rate, channels: 1, interleaved: false),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: Self.renderChunk) else { throw VoiceWireError("format_unsupported") }
        self.format = format; self.buffer = buffer
        timePitch.rate = Float(speed)
        timePitch.pitch = 0
        let node = AVAudioSourceNode(format: format) { [unowned self] silence, _, frames, list in
            self.supply(frames: Int(frames), list: list, silence: silence)
        }
        engine.attach(node); engine.attach(timePitch)
        engine.connect(node, to: timePitch, format: format)
        engine.connect(timePitch, to: engine.mainMixerNode, format: format)
        do {
            try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: Self.renderChunk)
            try engine.start()
        } catch { throw VoiceWireError("format_unsupported", "speed effect: \(error)") }
    }
    deinit { engine.stop() }

    /// Adds parent frames (already at the device rate) and returns every output frame the effect can produce without running dry.
    func process(_ pcm: UnsafePointer<Float>, count: Int) -> [Float] {
        input.append(contentsOf: UnsafeBufferPointer(start: pcm, count: count))
        appendedFrames += Int64(count)
        return render(final: false)
    }
    /// The parent ended: the tail is drained with internal silence and the output is cut to the length the input implies. Once
    /// drained, nothing more comes out.
    func drain() -> [Float] {
        guard !draining else { return [] }
        draining = true
        let expected = Int64((Double(appendedFrames) / speed).rounded())
        let missing = Int((Double(max(0, expected - producedFrames)) * speed).rounded(.up))
        let held = input.count - inputRead
        let tail = max(0, missing - held) + max(pulls.first, pulls.steady) + pulls.steady
        input.append(contentsOf: [Float](repeating: 0, count: tail))
        return render(final: true)
    }

    private func render(final: Bool) -> [Float] {
        var out: [Float] = []
        let expected = Int64((Double(appendedFrames) / speed).rounded())
        while input.count - inputRead >= (rendered ? pulls.steady : pulls.first) {
            if final && producedFrames >= expected { break }
            buffer.frameLength = 0
            guard (try? engine.renderOffline(Self.renderChunk, to: buffer)) == .success, let data = buffer.floatChannelData?[0] else { break }
            rendered = true
            var produced = Array(UnsafeBufferPointer(start: data, count: Int(buffer.frameLength)))
            if final { produced = Array(produced.prefix(max(0, Int(expected - producedFrames)))) }
            producedFrames += Int64(produced.count)
            out.append(contentsOf: produced)
        }
        if inputRead > 65_536 { input.removeFirst(inputRead); inputRead = 0 }
        return out
    }
    private func supply(frames: Int, list: UnsafeMutablePointer<AudioBufferList>, silence: UnsafeMutablePointer<ObjCBool>) -> OSStatus {
        guard let out = UnsafeMutableAudioBufferListPointer(list).first?.mData?.assumingMemoryBound(to: Float.self) else {
            return kAudioUnitErr_InvalidParameter
        }
        let available = min(frames, input.count - inputRead)
        for i in 0..<available { out[i] = input[inputRead + i] }
        inputRead += available
        suppliedFrames += Int64(available)
        consumedFrames = min(suppliedFrames, appendedFrames)
        if available < frames {
            for i in available..<frames { out[i] = 0 }
            if !draining { underrunFrames += Int64(frames - available) }
        }
        silence.pointee = false
        return noErr
    }
}
