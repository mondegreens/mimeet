import XCTest
@testable import copilot_bar

final class OpenedCallsTests: XCTestCase {
    /// catches: every start of the recorder brings the window in front of the call app, and the person cannot get back to their call
    func testTheWindowOpensByItselfOnceForACall() {
        var opened = OpenedCalls()
        XCTAssertTrue(opened.isFirst("a"))
        XCTAssertFalse(opened.isFirst("a"))
        XCTAssertTrue(opened.isFirst("b"))
    }
}
