import Accelerate
import AVFoundation
import CAtomics
import CoreAudio
import CopilotKit
import XCTest
@testable import copilot_capture

/// The voice graph on this Mac's own speakers and microphone: what it plays must not come back in the microphone it hands on, or
/// Listen as on speakers would send the translation to the other side as the person's words. It makes sound, so it runs only by
/// hand: MC_SPEAKER_ECHO=<a 48 kHz mono wav of people speaking> swift test --filter SpeakerEchoTests. People may talk in the room:
/// only the part of the microphone that matches what was played counts as echo. Samples stay in memory and are never written.
final class SpeakerEchoTests: XCTestCase {
    private static let rate = 48_000.0, analysisRate = 8_000.0
    /// The canceller learns the room in the first seconds after the output starts.
    private static let learningS = 3
    private static let requiredDropDb = 25.0

    func testWhatTheSpeakersPlayIsTakenOutOfTheMicrophone() throws {
        guard let path = ProcessInfo.processInfo.environment["MC_SPEAKER_ECHO"] else { throw XCTSkip("by hand: it plays through the speakers") }
        let output = HAL.defaultDevice(input: false), mic = VoiceOutDevice.realMic(excluding: CaptureVoiceTunables().blackHoleUID)
        try XCTSkipIf(HAL.isHeadphoneClass(output), "the default output is headphones")
        let speech = try Self.samples(path)
        let cleaned = Self.echoBySecond(try cancelledMicrophone(playing: speech, mic: mic, output: output), played: speech)
        let plain = Self.echoBySecond(try plainMicrophone(playing: speech, output: output), played: speech)
        print("SPEAKER_ECHO mic=\(HAL.name(mic)) out=\(HAL.name(output))")
        print("SPEAKER_ECHO plain   \(plain.map { Int($0.rounded()) })")
        print("SPEAKER_ECHO cleaned \(cleaned.map { Int($0.rounded()) })")
        let heard = Self.median(Array(plain.dropFirst(Self.learningS))), left = Self.median(Array(cleaned.dropFirst(Self.learningS)))
        print("SPEAKER_ECHO heard=\(heard) left=\(left) worst_left=\(cleaned.dropFirst(Self.learningS).max() ?? 0)")
        XCTAssertGreaterThan(heard, -60, "the microphone did not hear the speakers, so this proves nothing")
        XCTAssertGreaterThan(heard - left, Self.requiredDropDb)
    }

    private func playing(_ pcm: [Float], prepare: (VoiceAudioHub) -> OSStatus, during: (VoiceAudioHub, TimeInterval) throws -> Void) throws {
        let playback = try PlaybackFixture(lane: .listen).playback
        let hub = try VoiceAudioHub(listenProgress: playback.lanes.listen.progress, speakProgress: playback.lanes.speak.progress)
        XCTAssertEqual(prepare(hub), noErr)
        let queue = try XCTUnwrap(mc_voice_pcm_create(UInt32(Double(pcm.count) * 2), 1))
        defer { hub.stop(); mc_voice_pcm_destroy(queue) }
        let resampled = Self.resample(pcm, from: Self.rate, to: hub.clientRate)
        XCTAssertEqual(mc_voice_pcm_push(queue, 0, resampled, UInt32(resampled.count)), 1)
        hub.attach(original: queue, own: nil, listenSchedule: nil, speakSchedule: nil)
        hub.setListenProgram(.original)
        try during(hub, Double(pcm.count) / Self.rate)
    }
    /// The microphone the voice graph hands on while it plays `pcm`, at the analysis rate.
    private func cancelledMicrophone(playing pcm: [Float], mic: AudioObjectID, output: AudioObjectID) throws -> [Float] {
        var heard: [Float] = [], rate = 0.0
        try playing(pcm, prepare: { $0.prepareVoiceProcessing(mic: mic, output: output) }, during: { hub, seconds in
            rate = hub.clientRate
            XCTAssertEqual(hub.start(), noErr)
            var scratch = [Float](repeating: 0, count: 96_000), chunk = mc_chunk_t()
            let end = Date().addingTimeInterval(seconds)
            while Date() < end {
                while scratch.withUnsafeMutableBufferPointer({ mc_spsc_pop(hub.processedMic, $0.baseAddress, $0.count, &chunk) }) == 1 {
                    heard.append(contentsOf: scratch.prefix(Int(chunk.frames)))
                }
                Thread.sleep(forTimeInterval: 0.02)
            }
        })
        return Self.resample(heard, from: rate, to: Self.analysisRate)
    }
    /// The same speech from the same speakers, heard by the microphone with no canceller.
    private func plainMicrophone(playing pcm: [Float], output: AudioObjectID) throws -> [Float] {
        let lock = NSLock()
        var heard: [Float] = [], rate = 0.0
        try playing(pcm, prepare: { $0.prepareListenOnly(output: output) }, during: { hub, seconds in
            let engine = AVAudioEngine(), input = engine.inputNode, format = input.outputFormat(forBus: 0)
            rate = format.sampleRate
            input.installTap(onBus: 0, bufferSize: 4800, format: format) { buffer, _ in
                guard let data = buffer.floatChannelData else { return }
                lock.lock(); heard.append(contentsOf: UnsafeBufferPointer(start: data[0], count: Int(buffer.frameLength))); lock.unlock()
            }
            try engine.start()
            XCTAssertEqual(hub.start(), noErr)
            Thread.sleep(forTimeInterval: seconds)
            input.removeTap(onBus: 0); engine.stop()
        })
        lock.lock(); defer { lock.unlock() }
        return Self.resample(heard, from: rate, to: Self.analysisRate)
    }

    /// For each second of the microphone, the level (dBFS) of the part that matches what was played: the best match over the delays a
    /// room and its devices can add.
    private static func echoBySecond(_ mic: [Float], played: [Float]) -> [Double] {
        let reference = resample(played, from: rate, to: analysisRate), second = Int(analysisRate), reach = second * 6 / 10
        return stride(from: 0, through: mic.count - second, by: second).map { at in
            let heard = Array(mic[at..<at + second]), first = at - reach
            let span = (first..<at + reach + second).map { $0 >= 0 && $0 < reference.count ? reference[$0] : 0 }
            var products = [Float](repeating: 0, count: 2 * reach + 1)
            vDSP_conv(span, 1, heard, 1, &products, 1, vDSP_Length(products.count), vDSP_Length(second))
            var best = 0.0
            for (lag, product) in products.enumerated() {
                let energy = span[lag..<lag + second].reduce(0.0) { $0 + Double($1 * $1) }
                if energy > 1e-3 { best = max(best, Double(product) * Double(product) / energy) }
            }
            return 10 * log10(max(best / Double(second), 1e-12))
        }
    }
    private static func median(_ values: [Double]) -> Double { values.isEmpty ? -120 : values.sorted()[values.count / 2] }
    private static func samples(_ path: String) throws -> [Float] {
        let file = try AVAudioFile(forReading: URL(fileURLWithPath: path))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)))
        try file.read(into: buffer)
        return Array(UnsafeBufferPointer(start: try XCTUnwrap(buffer.floatChannelData)[0], count: Int(buffer.frameLength)))
    }
    /// Averages over each output step when slowing down, so what lies above the new band does not fold back.
    private static func resample(_ pcm: [Float], from: Double, to: Double) -> [Float] {
        let step = from / to, width = max(1, Int(step))
        return (0..<max(0, Int(Double(pcm.count - width) / step))).map { i in
            let at = Int(Double(i) * step)
            return pcm[at..<at + width].reduce(0, +) / Float(width)
        }
    }
}
