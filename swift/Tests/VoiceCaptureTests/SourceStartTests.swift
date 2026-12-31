import CopilotKit
import Foundation
import XCTest
@testable import copilot_capture

/// Failure the person would see: they choose a language before the other side makes a sound, or while the sound changes its device, and
/// what is said next is never translated, with nothing in the window to say so. A translation begins at the sample that arrives now; with
/// no stream running that is the next one to be written, not one counted from the time of the last anchor.
final class SourceStartTests: XCTestCase {
    private var folder = ""
    private var source: ProcessedSource!
    private var ring: VoiceRingWriter!
    /// host time counts from the start of the Mac: two weeks here
    private let now: UInt64 = 1_209_600_000_000_000

    override func setUpWithError() throws {
        folder = try makeTemporaryDirectory("start")
        let pipe = ChannelPipe(channel: .remote, ring: try RingWriter(channel: .remote, dir: folder), mirror: nil, marks: try Marks(dir: folder))
        ring = try VoiceRingWriter(path: folder + "/remote.master.ring", kind: .remote, sampleRate: 48_000, ringSeconds: 2, captureEpoch: 1,
                                   sourceGeneration: 1, startNs: now, captureRate: 48_000)
        source = ProcessedSource(kind: .remote, localView: pipe)
        source.begin(ring: ring, inputRate: 48_000, upstreamDelayNs: 0, echo: nil)
    }
    override func tearDown() { try? FileManager.default.removeItem(atPath: folder) }

    private func feed(at originNs: UInt64) {
        let sound = [Float](repeating: 0.1, count: 480)
        sound.withUnsafeBufferPointer { source.accept($0.baseAddress!, count: sound.count, originNs: originNs) }
    }

    func testBeforeTheFirstSoundATranslationBeginsWithIt() {
        let cut = source.sample(atOriginNs: now)
        feed(at: now + 170_000_000)
        XCTAssertEqual(cut, 0)
        XCTAssertGreaterThan(source.lastSample, cut, "the first sound lies after the beginning of the translation")
    }

    func testAfterADeviceChangeATranslationBeginsWithTheNextSound() {
        feed(at: now)
        source.reconfigure(inputRate: 48_000, upstreamDelayNs: 0, echo: nil)
        let written = source.lastSample, cut = source.sample(atOriginNs: now + 3_000_000_000)
        feed(at: now + 3_100_000_000)
        XCTAssertEqual(cut, written)
    }

    func testWhileSoundComesTheTimeSaysTheSample() {
        feed(at: now)
        XCTAssertEqual(source.sample(atOriginNs: now + 20_000_000), 960)
    }
}
