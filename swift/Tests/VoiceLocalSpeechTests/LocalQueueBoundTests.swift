import XCTest
@testable import copilot_localspeech

/// The number of requests local speech queues for the worker comes from configuration and has to be a whole number in range.
final class LocalQueueBoundTests: XCTestCase {
    private func read(_ value: Any?) -> (value: Int, invalid: Bool) {
        var config: [String: Any] = [:]
        if let value { config = ["source": ["local_queue": value]] }
        let result = LocalQueueBound.read(config)
        return (Int(result.0), result.1)
    }

    // Mutant: the default is not the documented bound
    func testWithNoKeyTheBoundIsEightAndNothingIsInvalid() {
        let result = read(nil)
        XCTAssertEqual(result.value, 8)
        XCTAssertFalse(result.invalid)
    }

    // Mutant: the range is narrower than documented
    func testWholeNumbersFromOneToSixtyFourAreTaken() {
        for number in [1, 2, 8, 32, 64] {
            let result = read(number)
            XCTAssertEqual(result.value, number)
            XCTAssertFalse(result.invalid, "\(number)")
        }
    }

    // Mutant: a value outside the range is clamped, so the queue is not the one the person configured and nothing says so
    func testAValueOutsideTheRangeKeepsTheDefaultAndIsReportedInvalid() {
        for number in [0, -1, 65, 1_000] {
            let result = read(number)
            XCTAssertEqual(result.value, 8, "\(number)")
            XCTAssertTrue(result.invalid, "\(number)")
        }
    }

    // Mutant: a fractional number is rounded and accepted
    func testAFractionalValueKeepsTheDefaultAndIsReportedInvalid() {
        let result = read(8.5)
        XCTAssertEqual(result.value, 8)
        XCTAssertTrue(result.invalid)
    }

    // Mutant: a boolean passes as the number 1
    func testABooleanKeepsTheDefaultAndIsReportedInvalid() {
        let result = read(true)
        XCTAssertEqual(result.value, 8)
        XCTAssertTrue(result.invalid)
    }

    // Mutant: a number written as text is converted
    func testAStringKeepsTheDefaultAndIsReportedInvalid() {
        let result = read("16")
        XCTAssertEqual(result.value, 8)
        XCTAssertTrue(result.invalid)
    }
}
