import XCTest
import CAtomics

/// The preallocated queues and shared pages the audio callbacks read.
final class NativeQueueTests: XCTestCase {
    private func ramp(_ count: Int, from start: Int = 0) -> [Float] {
        (0..<count).map { Float(start + $0 + 1) / 65_536 }
    }

    private func push(_ queue: OpaquePointer, _ samples: [Float], hostNs: UInt64 = 0) {
        samples.withUnsafeBufferPointer { buffer in
            _ = mc_spsc_push(queue, buffer.baseAddress, UInt32(samples.count), 1, hostNs, 0)
        }
    }

    /// The samples of the next chunk, or nothing when the queue is empty.
    private func pop(_ queue: OpaquePointer) -> [Float] {
        var destination = [Float](repeating: -7, count: 4_800)
        var chunk = mc_chunk_t()
        _ = destination.withUnsafeMutableBufferPointer { buffer in
            mc_spsc_pop(queue, buffer.baseAddress, buffer.count, &chunk)
        }
        return Array(destination.prefix { $0 != -7 })
    }

    func testAFullQueueKeepsItsOldAudioAndCountsTheOverrunInsteadOfOverwriting() throws {
        let queue = try XCTUnwrap(mc_spsc_create(960, 8))
        defer { mc_spsc_destroy(queue) }
        let first = ramp(480)
        let second = ramp(480, from: 480)
        push(queue, first)
        push(queue, second)
        push(queue, ramp(480, from: 960))
        XCTAssertGreaterThanOrEqual(mc_spsc_overruns(queue), 1)
        XCTAssertEqual(pop(queue), first)
        XCTAssertEqual(pop(queue), second)
        XCTAssertEqual(pop(queue), [])
    }

    func testAQueueThatWasFullAcceptsAudioAgainOnceItIsDrained() throws {
        let queue = try XCTUnwrap(mc_spsc_create(960, 8))
        defer { mc_spsc_destroy(queue) }
        push(queue, ramp(480))
        push(queue, ramp(480, from: 480))
        push(queue, ramp(480, from: 960))
        _ = pop(queue)
        _ = pop(queue)
        let later = ramp(480, from: 2_000)
        push(queue, later)
        XCTAssertEqual(pop(queue), later)
    }

    func testChunksComeBackInTheOrderTheyWerePushed() throws {
        let queue = try XCTUnwrap(mc_spsc_create(4_800, 32))
        defer { mc_spsc_destroy(queue) }
        let chunks = (0..<6).map { ramp(100, from: $0 * 100) }
        for chunk in chunks { push(queue, chunk) }
        for chunk in chunks { XCTAssertEqual(pop(queue), chunk) }
        XCTAssertEqual(mc_spsc_overruns(queue), 0)
    }

    private func makeSchedule() throws -> OpaquePointer {
        try XCTUnwrap(mc_voice_schedule_create(4, 96_000))
    }

    private func startParent(_ schedule: OpaquePointer, value: Float, frames: Int) -> UInt64 {
        let ticket = mc_voice_schedule_prepare(schedule)
        XCTAssertGreaterThanOrEqual(ticket, 0)
        let pcm = [Float](repeating: value, count: frames * 4)
        pcm.withUnsafeBufferPointer { buffer in
            _ = mc_voice_schedule_push(schedule, UInt64(max(ticket, 0)), 0, buffer.baseAddress, UInt32(frames))
        }
        mc_voice_schedule_end(schedule, UInt64(max(ticket, 0)))
        return UInt64(max(ticket, 0))
    }

    private func pull(_ schedule: OpaquePointer, frames: Int, selected: Int32) -> [Float] {
        var destination = [Float](repeating: -7, count: frames * 4)
        let count = destination.withUnsafeMutableBufferPointer { buffer in
            mc_voice_schedule_pull_selected(schedule, buffer.baseAddress, UInt32(frames), selected)
        }
        return Array(destination.prefix(Int(count)))
    }

    func testAScheduleThatIsNotSelectedKeepsItsAudioAndNeverAdvances() throws {
        let schedule = try makeSchedule()
        defer { mc_voice_schedule_destroy(schedule) }
        _ = startParent(schedule, value: 0.25, frames: 480)
        for _ in 0..<3 { _ = pull(schedule, frames: 160, selected: 0) }
        let heard = pull(schedule, frames: 480, selected: 1)
        XCTAssertEqual(heard.count, 480)
        XCTAssertTrue(heard.allSatisfy { $0 == 0.25 })
    }

    func testAScheduleHandsOutItsParentsInOrder() throws {
        let schedule = try makeSchedule()
        defer { mc_voice_schedule_destroy(schedule) }
        _ = startParent(schedule, value: 0.25, frames: 480)
        _ = startParent(schedule, value: 0.5, frames: 480)
        var heard: [Float] = []
        for _ in 0..<6 { heard += pull(schedule, frames: 480, selected: 1) }
        XCTAssertEqual(heard.filter { $0 == 0.25 }.count, 480)
        XCTAssertEqual(heard.filter { $0 == 0.5 }.count, 480)
        XCTAssertLessThan(heard.firstIndex(of: 0.25) ?? Int.max, heard.firstIndex(of: 0.5) ?? Int.max)
    }

    func testACancelledParentIsNeverPulledAndAControlWithoutCancelHearsIt() throws {
        let cancelled = try makeSchedule()
        let control = try makeSchedule()
        defer { mc_voice_schedule_destroy(cancelled); mc_voice_schedule_destroy(control) }
        let ticket = startParent(cancelled, value: 0.25, frames: 480)
        _ = startParent(control, value: 0.25, frames: 480)
        mc_voice_schedule_cancel_parent(cancelled, ticket)
        var heardAfterCancel: [Float] = []
        var heardWithoutCancel: [Float] = []
        for _ in 0..<4 {
            heardAfterCancel += pull(cancelled, frames: 480, selected: 1)
            heardWithoutCancel += pull(control, frames: 480, selected: 1)
        }
        XCTAssertTrue(heardWithoutCancel.contains(0.25))
        XCTAssertFalse(heardAfterCancel.contains(0.25))
    }

    func testCancellingTheWholeScheduleLeavesNothingToPull() throws {
        let schedule = try makeSchedule()
        defer { mc_voice_schedule_destroy(schedule) }
        _ = startParent(schedule, value: 0.25, frames: 480)
        _ = startParent(schedule, value: 0.5, frames: 480)
        mc_voice_schedule_cancel(schedule)
        var heard: [Float] = []
        for _ in 0..<4 { heard += pull(schedule, frames: 480, selected: 1) }
        XCTAssertFalse(heard.contains(0.25))
        XCTAssertFalse(heard.contains(0.5))
    }

    func testProgressPublicationsAreNeverTornWhileAnotherThreadPublishes() throws {
        let progress = try XCTUnwrap(mc_lane_progress_create())
        defer { mc_lane_progress_destroy(progress) }
        mc_lane_progress_set_epoch(progress, 9)
        mc_lane_progress_publish(progress, 1_000)
        var quiet = mc_lane_progress_snapshot_t()
        let readable = mc_lane_progress_read(progress, &quiet)
        XCTAssertEqual(quiet.callbacks, 1)
        XCTAssertEqual(quiet.last_host_ns, 1_000)
        XCTAssertEqual(quiet.output_epoch, 9)

        let finished = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
        finished.initialize(to: 0)
        defer { finished.deallocate() }
        var torn = 0
        runConcurrently({
            for count in 2...200_000 { mc_lane_progress_publish(progress, UInt64(count) * 1_000) }
            mc_store_release_u64(finished, 1)
        }, alongside: {
            while mc_load_acquire_u64(finished) == 0 {
                var snapshot = mc_lane_progress_snapshot_t()
                guard mc_lane_progress_read(progress, &snapshot) == readable else { continue }
                if snapshot.last_host_ns != snapshot.callbacks * 1_000 { torn += 1 }
            }
        })
        var last = mc_lane_progress_snapshot_t()
        XCTAssertEqual(mc_lane_progress_read(progress, &last), readable)
        XCTAssertEqual(last.callbacks, 200_000)
        XCTAssertEqual(last.last_host_ns, 200_000_000)
        XCTAssertEqual(last.output_epoch, 9)
        XCTAssertEqual(torn, 0)
    }

    private final class RaceRecord {
        var samples: [Float] = []
        var pullsStartedAfterCancel: [Int] = []
    }

    func testCancelledQueuedAudioNeverReachesThePullAfterCancelReturnsAcrossSeededRaces() throws {
        let flags = UnsafeMutablePointer<UInt64>.allocate(capacity: 2)
        flags.initialize(repeating: 0, count: 2)
        defer { flags.deallocate() }
        let cancelReturned = flags
        let pullStarted = flags + 1
        let total = 4_096
        let source = ramp(total)
        var violations: [String] = []

        for seed in 0..<1_000 {
            var random = SplitMix64(seed: UInt64(seed) &+ 1)
            let spins = Int(random.next() % 4_000)
            let queue = try XCTUnwrap(mc_voice_pcm_create(8_192, 1))
            source.withUnsafeBufferPointer { buffer in
                _ = mc_voice_pcm_push(queue, 0, buffer.baseAddress, UInt32(total))
            }
            mc_store_release_u64(cancelReturned, 0)
            mc_store_release_u64(pullStarted, 0)
            let record = RaceRecord()

            runConcurrently({
                mc_store_release_u64(pullStarted, 1)
                var block = [Float](repeating: -7, count: 8)
                for _ in 0..<700 {
                    let cancelAlreadyReturned = mc_load_acquire_u64(cancelReturned) != 0
                    let count = Int(block.withUnsafeMutableBufferPointer { buffer in
                        mc_voice_pcm_pull(queue, buffer.baseAddress, 8)
                    })
                    record.samples += block.prefix(count)
                    if cancelAlreadyReturned { record.pullsStartedAfterCancel.append(count) }
                }
            }, alongside: {
                while mc_load_acquire_u64(pullStarted) == 0 {}
                var delay: UInt64 = 0
                for _ in 0..<spins { delay &+= mc_load_relaxed_u64(pullStarted) }
                var status = mc_voice_pcm_status_t()
                mc_voice_pcm_cancel_and_status(queue, &status)
                mc_store_release_u64(cancelReturned, 1)
                _ = delay
            })

            if record.samples != Array(source.prefix(record.samples.count)) {
                violations.append("seed \(seed): pulled audio is not an unbroken prefix of what was queued")
            }
            if record.pullsStartedAfterCancel.contains(where: { $0 != 0 }) {
                violations.append("seed \(seed): audio was pulled after the cancel returned")
            }
            var after = [Float](repeating: -7, count: 8)
            let leftover = after.withUnsafeMutableBufferPointer { buffer in
                mc_voice_pcm_pull(queue, buffer.baseAddress, 8)
            }
            if leftover != 0 {
                violations.append("seed \(seed): \(leftover) frames were still queued after the cancel")
            }
            mc_voice_pcm_destroy(queue)
        }
        XCTAssertEqual(violations, [])
    }
}
