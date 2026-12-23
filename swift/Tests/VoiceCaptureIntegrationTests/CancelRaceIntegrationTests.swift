import XCTest
import CAtomics
@testable import copilot_capture

/// A cancel that races the render callback: whatever the callback rendered before the cancel returned is fine, and
/// nothing of the cancelled parent is rendered after it.
final class CancelRaceIntegrationTests: XCTestCase {
    private final class Rendered {
        var blocks: [(startedAfterCancel: Bool, samples: [Float])] = []
    }

    private func violations(listen: Bool, seeds: Range<Int>) throws -> [String] {
        let flags = UnsafeMutablePointer<UInt64>.allocate(capacity: 2)
        flags.initialize(repeating: 0, count: 2)
        defer { flags.deallocate() }
        let cancelReturned = flags
        let renderStarted = flags + 1
        var found: [String] = []

        for seed in seeds {
            var random = SplitMix64(seed: UInt64(seed) &+ 1)
            let spins = Int(random.next() % 20_000)
            let fixture = try HubFixture()
            let schedule = listen ? fixture.listenSchedule : fixture.speakSchedule
            if listen { try fixture.setListen(interpretedProgram()) } else { try fixture.setSpeak(translatedProgram()) }
            let ticket = fixture.startParent(on: schedule, value: 0.5, frames: 48_000)
            mc_store_release_u64(cancelReturned, 0)
            mc_store_release_u64(renderStarted, 0)
            let rendered = Rendered()

            runConcurrently({
                mc_store_release_u64(renderStarted, 1)
                for _ in 0..<100 {
                    let cancelAlreadyReturned = mc_load_acquire_u64(cancelReturned) != 0
                    let samples = listen ? fixture.renderListen() : fixture.renderSpeak()
                    rendered.blocks.append((cancelAlreadyReturned, samples))
                }
            }, alongside: {
                while mc_load_acquire_u64(renderStarted) == 0 {}
                var delay: UInt64 = 0
                for _ in 0..<spins { delay &+= mc_load_relaxed_u64(renderStarted) }
                mc_voice_schedule_cancel_parent(schedule, ticket)
                mc_store_release_u64(cancelReturned, 1)
                _ = delay
            })

            for (index, block) in rendered.blocks.enumerated() {
                if block.startedAfterCancel && block.samples.contains(where: { $0 != 0 }) {
                    found.append("seed \(seed), block \(index): cancelled audio was rendered after the cancel returned")
                }
                if !block.samples.allSatisfy({ $0 == 0 || abs($0 - 0.5) < 1e-6 }) {
                    found.append("seed \(seed), block \(index): a sample is neither silence nor the parent's audio")
                }
            }
        }
        return found
    }

    func testCancelledListenAudioIsNeverRenderedAfterTheCancelReturnsAcrossSeededRaces() throws {
        XCTAssertEqual(try violations(listen: true, seeds: 0..<250), [])
    }

    func testCancelledSpeakAudioIsNeverSentToTheConferenceLineAfterTheCancelReturnsAcrossSeededRaces() throws {
        XCTAssertEqual(try violations(listen: false, seeds: 0..<250), [])
    }
}
