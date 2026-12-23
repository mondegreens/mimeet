import XCTest
import CAtomics
@testable import copilot_capture

private typealias MallocLogger = @convention(c) (UInt32, UInt, UInt, UInt, UInt, UInt32) -> Void

private var windowOpen = false
private var windowThread: pthread_t?
private var windowCount = 0

private let countingLogger: MallocLogger = { _, _, _, _, _, _ in
    if windowOpen, let thread = windowThread, pthread_equal(pthread_self(), thread) != 0 { windowCount += 1 }
}

private func loggerSlot() -> UnsafeMutablePointer<MallocLogger?>? {
    guard let handle = dlopen(nil, RTLD_NOW), let symbol = dlsym(handle, "malloc_logger") else { return nil }
    return symbol.assumingMemoryBound(to: MallocLogger?.self)
}

/// Counts the allocations this thread makes while `body` runs.
private func allocations(during body: () -> Void) throws -> Int {
    let slot = try XCTUnwrap(loggerSlot(), "the allocator does not expose its logging hook")
    let previous = slot.pointee
    windowCount = 0
    windowThread = pthread_self()
    slot.pointee = countingLogger
    windowOpen = true
    body()
    windowOpen = false
    slot.pointee = previous
    return windowCount
}

/// The render callbacks work on preallocated queues only: no allocation on the audio thread.
final class CallbackAllocationTests: XCTestCase {
    func testTheCounterSeesAnAllocationSoAZeroBelowMeansSomething() throws {
        let count = try allocations {
            let memory = UnsafeMutableRawPointer.allocate(byteCount: 4_096, alignment: 16)
            memory.deallocate()
        }
        XCTAssertGreaterThan(count, 0)
    }

    private func steadyStateAllocations(configure: (HubFixture) throws -> Void, render: (HubFixture) -> Void) throws -> Int {
        let fixture = try HubFixture()
        try configure(fixture)
        fixture.startParent(on: fixture.listenSchedule, value: 0.5, frames: 48_000)
        fixture.startParent(on: fixture.speakSchedule, value: 0.75, frames: 48_000)
        let level = fixture.constant(0.25)
        for _ in 0..<20 {
            fixture.pushOriginal(level)
            fixture.pushOwn(level)
            render(fixture)
        }
        var total = 0
        for _ in 0..<200 {
            fixture.pushOriginal(level)
            fixture.pushOwn(level)
            total += try allocations { render(fixture) }
        }
        return total
    }

    func testListenRendersTheOriginalWithoutAllocating() throws {
        let total = try steadyStateAllocations(configure: { try $0.setListen(originalProgram()) },
                                               render: { $0.renderListenInPlace() })
        XCTAssertEqual(total, 0)
    }

    func testListenRendersTheInterpretedProgramWithoutAllocating() throws {
        let total = try steadyStateAllocations(configure: { try $0.setListen(interpretedProgram()) },
                                               render: { $0.renderListenInPlace() })
        XCTAssertEqual(total, 0)
    }

    func testTheConferenceLineRendersOwnWithoutAllocating() throws {
        let total = try steadyStateAllocations(configure: { try $0.setSpeak(ownProgram()) },
                                               render: { $0.renderSpeakInPlace() })
        XCTAssertEqual(total, 0)
    }

    func testTheConferenceLineRendersTheTranslationWithoutAllocating() throws {
        let total = try steadyStateAllocations(configure: { try $0.setSpeak(translatedProgram()) },
                                               render: { $0.renderSpeakInPlace() })
        XCTAssertEqual(total, 0)
    }
}
