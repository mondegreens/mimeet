import Foundation
import XCTest
import AudioToolbox
import CAtomics
import CopilotKit
@testable import copilot_capture

struct ProgramLookupFailure: Error, CustomStringConvertible {
    let description: String
}

/// The case of a program enumeration whose name contains one of `tokens`, found by walking its raw values.
func program<P: RawRepresentable>(_ type: P.Type, anyOf tokens: [String]) throws -> P where P.RawValue == UInt64 {
    var seen: [String] = []
    for raw in 0..<32 {
        guard let candidate = P(rawValue: UInt64(raw)) else { continue }
        let name = String(describing: candidate).lowercased()
        seen.append(name)
        if tokens.contains(where: { name.contains($0) }) { return candidate }
    }
    throw ProgramLookupFailure(description: "no \(type) case is named like \(tokens); the cases are \(seen)")
}

func originalProgram() throws -> ListenProgram { try program(ListenProgram.self, anyOf: ["original"]) }
func interpretedProgram() throws -> ListenProgram { try program(ListenProgram.self, anyOf: ["interpreted", "interpret", "translated"]) }
func ownProgram() throws -> SpeakProgram { try program(SpeakProgram.self, anyOf: ["own"]) }
func translatedProgram() throws -> SpeakProgram { try program(SpeakProgram.self, anyOf: ["translated", "translate"]) }
func stoppedProgram() throws -> SpeakProgram { try program(SpeakProgram.self, anyOf: ["stopped", "stop", "silent", "off"]) }

/// One buffer list the render callbacks fill, poisoned before each callback so an unwritten sample shows.
final class RenderBuffer {
    static let poison: Float = 7

    let frames: Int
    let list: UnsafeMutablePointer<AudioBufferList>
    private let storage: UnsafeMutablePointer<Float>

    init(frames: Int) {
        self.frames = frames
        storage = UnsafeMutablePointer<Float>.allocate(capacity: frames)
        storage.initialize(repeating: RenderBuffer.poison, count: frames)
        list = UnsafeMutablePointer<AudioBufferList>.allocate(capacity: 1)
        list.initialize(to: AudioBufferList(mNumberBuffers: 1, mBuffers: AudioBuffer(
            mNumberChannels: 1, mDataByteSize: UInt32(frames * MemoryLayout<Float>.size), mData: UnsafeMutableRawPointer(storage))))
    }

    deinit {
        list.deallocate()
        storage.deallocate()
    }

    func reset() {
        storage.initialize(repeating: RenderBuffer.poison, count: frames)
    }

    var samples: [Float] { Array(UnsafeBufferPointer(start: storage, count: frames)) }
}

/// A hub whose sources are queues and schedules the test fills, driven by calling its render callbacks with caller buffers.
final class HubFixture {
    static let frames = 480
    static let blockNs: UInt64 = 10_000_000

    let listenProgress: OpaquePointer
    let speakProgress: OpaquePointer
    let original: OpaquePointer
    let own: OpaquePointer
    let listenSchedule: OpaquePointer
    let speakSchedule: OpaquePointer
    var hub: VoiceAudioHub?
    var hostNs: UInt64 = 10_000_000_000
    private let output = RenderBuffer(frames: HubFixture.frames)

    init() throws {
        listenProgress = try XCTUnwrap(mc_lane_progress_create())
        speakProgress = try XCTUnwrap(mc_lane_progress_create())
        // the bridges' destination queues, of the type the hub's callbacks pull
        original = try XCTUnwrap(mc_voice_pcm_create(UInt32(HubFixture.frames * 8), 1))
        own = try XCTUnwrap(mc_voice_pcm_create(UInt32(HubFixture.frames * 8), 1))
        listenSchedule = try XCTUnwrap(mc_voice_schedule_create(4, 96_000))
        speakSchedule = try XCTUnwrap(mc_voice_schedule_create(4, 96_000))
        let created = try VoiceAudioHub(listenProgress: listenProgress, speakProgress: speakProgress)
        XCTAssertTrue(created.prepareFixture(clientRate: 48_000))
        created.attach(original: original, own: own, listenSchedule: listenSchedule, speakSchedule: speakSchedule)
        hub = created
    }

    deinit {
        hub = nil
        mc_voice_schedule_destroy(speakSchedule)
        mc_voice_schedule_destroy(listenSchedule)
        mc_voice_pcm_destroy(own)
        mc_voice_pcm_destroy(original)
        mc_lane_progress_destroy(speakProgress)
        mc_lane_progress_destroy(listenProgress)
    }

    func constant(_ value: Float, frames: Int = HubFixture.frames) -> [Float] {
        [Float](repeating: value, count: frames)
    }

    func ramp(from start: Int, count: Int = HubFixture.frames) -> [Float] {
        (0..<count).map { Float(start + $0 + 1) / 65_536 }
    }

    private var written: [OpaquePointer: UInt64] = [:]
    /// Pushes refused because a queue was full: a bridge would hold them and count an overflow.
    private(set) var refusedPushes = 0

    private func push(_ queue: OpaquePointer, _ samples: [Float]) {
        let first = written[queue, default: 0]
        let result = samples.withUnsafeBufferPointer { mc_voice_pcm_push(queue, first, $0.baseAddress, UInt32(samples.count)) }
        if result == 1 { written[queue] = first + UInt64(samples.count) } else { refusedPushes += 1 }
    }

    func pushOriginal(_ samples: [Float]) { push(original, samples) }

    func pushOwn(_ samples: [Float]) { push(own, samples) }

    /// Queues `frames` frames of one level as a single ended parent on a schedule.
    @discardableResult
    func startParent(on schedule: OpaquePointer, value: Float, frames: Int) -> UInt64 {
        let ticket = mc_voice_schedule_prepare(schedule)
        XCTAssertGreaterThanOrEqual(ticket, 0)
        let number = UInt64(max(ticket, 0))
        let pcm = [Float](repeating: value, count: frames * 4)
        pcm.withUnsafeBufferPointer { buffer in
            _ = mc_voice_schedule_push(schedule, number, 0, buffer.baseAddress, UInt32(frames))
        }
        mc_voice_schedule_end(schedule, number)
        return number
    }

    func setListen(_ program: ListenProgram) { hub!.setListenProgram(program) }

    func setSpeak(_ program: SpeakProgram) { hub!.setSpeakProgram(program) }

    /// One Listen callback with no allocation in this helper; the result is read with `lastRender`.
    func renderListenInPlace() {
        output.reset()
        hostNs += HubFixture.blockNs
        hub!.renderListen(frames: UInt32(HubFixture.frames), hostNs: hostNs, data: output.list)
    }

    func renderSpeakInPlace() {
        output.reset()
        hostNs += HubFixture.blockNs
        hub!.renderSpeak(frames: UInt32(HubFixture.frames), hostNs: hostNs, data: output.list)
    }

    var lastRender: [Float] { output.samples }

    func renderListen() -> [Float] {
        renderListenInPlace()
        return lastRender
    }

    func renderSpeak() -> [Float] {
        renderSpeakInPlace()
        return lastRender
    }
}

func assertAll(_ samples: [Float], equal value: Float, _ message: String = "", file: StaticString = #filePath, line: UInt = #line) {
    let wrong = samples.enumerated().filter { abs($0.element - value) > 1e-6 }
    XCTAssertTrue(wrong.isEmpty, "\(message) expected every sample to be \(value); first wrong: \(wrong.first.map { "\($0.offset): \($0.element)" } ?? "")",
                  file: file, line: line)
}

func assertSamples(_ actual: [Float], _ expected: [Float], _ message: String = "", file: StaticString = #filePath, line: UInt = #line) {
    XCTAssertEqual(actual.count, expected.count, "\(message) sample count", file: file, line: line)
    let wrong = zip(actual, expected).enumerated().filter { abs($0.element.0 - $0.element.1) > 1e-6 }
    XCTAssertTrue(wrong.isEmpty, "\(message) first differing sample: \(wrong.first.map { "\($0.offset): \($0.element.0) vs \($0.element.1)" } ?? "")",
                  file: file, line: line)
}
