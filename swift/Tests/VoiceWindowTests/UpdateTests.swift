// Whether a newer Mimeet is out, from the button and the daily check to what the window says. Failures the person would see: they are told
// of an older or an unfinished version, or of the same one every day; Mimeet goes online although they never allowed it, or during a
// call; a click without internet does nothing. The service is a local web server that answers like GitHub.
import CopilotKit
import Network
import XCTest
@testable import copilot_bar

/// Answers every request with one status and body, and keeps what it was asked.
private final class ReleaseServer: @unchecked Sendable {
    private let listener: NWListener, lock = NSLock()
    private var heard: [String] = []
    var requests: [String] { lock.withLock { heard } }
    var url: URL { URL(string: "http://127.0.0.1:\(listener.port!.rawValue)/latest")! }
    init(status: Int = 200, body: String, silent: Bool = false) async throws {
        listener = try NWListener(using: .tcp, on: .any)
        listener.newConnectionHandler = { [weak self] connection in
            connection.start(queue: .global())
            connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { data, _, _, _ in
                guard let self else { return }
                self.lock.withLock { self.heard.append(String(decoding: data ?? Data(), as: UTF8.self)) }
                if silent { return }
                let answer = "HTTP/1.1 \(status) Answer\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
                connection.send(content: Data(answer.utf8), completion: .contentProcessed { _ in connection.cancel() })
            }
        }
        await withCheckedContinuation { (ready: CheckedContinuation<Void, Never>) in
            listener.stateUpdateHandler = { if case .ready = $0 { ready.resume() } }
            listener.start(queue: .global())
        }
    }
    func stop() { listener.cancel() }
}

@MainActor final class UpdateTests: XCTestCase {
    private var store: UserDefaults!
    private var suite = ""
    override func setUp() async throws {
        try XCTSkipIf(ProcessInfo.processInfo.environment["MC_HOME"] == nil, "writes config.json: runs in a folder of its own")
        suite = "mimeet-updates-\(UUID().uuidString)"; store = UserDefaults(suiteName: suite)
        try FileManager.default.createDirectory(atPath: Paths.mc, withIntermediateDirectories: true)
        try Config.set("updates", "automatic", false)
    }
    override func tearDown() { store?.removePersistentDomain(forName: suite) }
    private func updates(_ url: URL, current: String = "0.1.2", timeout: TimeInterval = 5) -> Updates { Updates(current: AppVersion(current), source: url, store: store, timeout: timeout) }
    private let newer = #"{"tag_name":"v0.1.10","draft":false,"prerelease":false,"html_url":"https://example.com/not-ours"}"#

    // catches: versions are compared as text
    func testVersionsAreComparedAsNumbers() throws {
        let v = { (s: String) throws -> AppVersion in try XCTUnwrap(AppVersion(s), s) }
        XCTAssertTrue(try v("v0.1.9") < v("0.1.10")); XCTAssertFalse(try v("0.1.10") < v("v0.1.9"))
        XCTAssertEqual(try v("v1.0"), try v("1.0.0"))
        for bad in ["", "v", "0.2.0-beta", "1", "1..2", "1.2.3.4.5", "0.1.99999999999999999999", "٠.١.٢", "../../x"] { XCTAssertNil(AppVersion(bad), bad) }
    }

    func testTheButtonNamesTheNewVersionAndOpensOurOwnPage() async throws {
        let server = try await ReleaseServer(body: newer); defer { server.stop() }
        let u = updates(server.url)
        await u.check()
        XCTAssertEqual(u.answer, .newer(AppVersion("0.1.10")!))
        XCTAssertEqual(u.line, "Mimeet 0.1.10 is out. You have 0.1.2.")
        // catches: the page named in the answer is opened
        XCTAssertEqual(Updates.page.absoluteString, "https://github.com/mondegreens/mimeet/releases/latest")
        // nothing of the person or the Mac goes with the question
        let asked = try XCTUnwrap(server.requests.first).lowercased()
        XCTAssertTrue(asked.contains("user-agent: mimeet\r\n"), asked)
        for word in [NSUserName(), Host.current().localizedName ?? "", "cookie", "authorization"] where !word.isEmpty { XCTAssertFalse(asked.contains(word.lowercased()), word) }
    }

    func testTheSameOrAnOlderVersionIsTheNewest() async throws {
        for tag in ["v0.1.2", "v0.1.1"] {
            let server = try await ReleaseServer(body: #"{"tag_name":"\#(tag)"}"#); defer { server.stop() }
            let u = updates(server.url)
            await u.check()
            XCTAssertEqual(u.line, "Mimeet 0.1.2 is the newest version.", tag)
        }
    }

    // catches: a failed check reads as "you have the newest version", or as nothing at all
    func testTheButtonSaysWhyThereIsNoAnswer() async throws {
        let refused = "GitHub did not say which version is the newest. Try again later."
        for (status, body) in [(403, newer), (404, "{}"), (200, "<html>"), (200, #"{"tag_name":7}"#), (200, #"{"tag_name":"v9.0.0","draft":true}"#), (200, #"{"tag_name":"v9.0.0","prerelease":true}"#)] {
            let server = try await ReleaseServer(status: status, body: body); defer { server.stop() }
            let u = updates(server.url)
            await u.check()
            XCTAssertEqual(u.line, refused, "\(status) \(body)")
        }
        let gone = try await ReleaseServer(body: newer), url = gone.url
        gone.stop(); try await Task.sleep(for: .milliseconds(200))
        let offline = updates(url)
        await offline.check()
        XCTAssertTrue(offline.line.hasPrefix("GitHub could not be reached."), offline.line)
        let silent = try await ReleaseServer(body: "", silent: true); defer { silent.stop() }
        let slow = updates(silent.url, timeout: 0.5), began = Date()
        await slow.check()
        XCTAssertEqual(slow.answer, .unreachable)
        XCTAssertLessThan(Date().timeIntervalSince(began), 3)
    }

    // catches: the switch is on at first, or the daily check asks without it or during a call
    func testMimeetAsksByItselfOnlyWhenAllowedAndNeverInACall() async throws {
        let server = try await ReleaseServer(body: newer); defer { server.stop() }
        var config = Config.load(); config["updates"] = nil; try writeJSONAtomic(config, Config.path)
        XCTAssertFalse(Updates.automatic)
        let u = updates(server.url)
        await u.checkIfDue(inCall: false)
        XCTAssertEqual(server.requests.count, 0)
        try Config.set("updates", "automatic", true)
        await u.checkIfDue(inCall: true)
        XCTAssertEqual(server.requests.count, 0)
        await u.checkIfDue(inCall: false)
        XCTAssertEqual(server.requests.count, 1)
        XCTAssertEqual(u.notice, AppVersion("0.1.10"))
        await u.checkIfDue(now: Date().addingTimeInterval(3600), inCall: false)
        XCTAssertEqual(server.requests.count, 1, "asked twice in a day")
    }

    // catches: the same version is told of every day
    func testAVersionThePersonAnsweredIsNotToldOfAgainAndALaterOneIs() async throws {
        try Config.set("updates", "automatic", true)
        let first = try await ReleaseServer(body: newer); defer { first.stop() }
        let u = updates(first.url)
        await u.checkIfDue(inCall: false); u.told()
        XCTAssertNil(u.notice)
        await u.checkIfDue(now: Date().addingTimeInterval(90_000), inCall: false)
        XCTAssertEqual(first.requests.count, 2); XCTAssertNil(u.notice)
        let second = try await ReleaseServer(body: #"{"tag_name":"v0.1.11"}"#); defer { second.stop() }
        let restarted = updates(second.url)
        await restarted.checkIfDue(now: Date().addingTimeInterval(200_000), inCall: false)
        XCTAssertEqual(restarted.notice, AppVersion("0.1.11"))
    }

    // catches: a daily check that failed shows an error nobody asked for, or counts as the day's check
    func testADailyCheckThatFailedSaysNothingAndIsTriedAgain() async throws {
        try Config.set("updates", "automatic", true)
        let server = try await ReleaseServer(status: 403, body: "{}"); defer { server.stop() }
        let u = updates(server.url)
        await u.checkIfDue(inCall: false)
        XCTAssertNil(u.answer); XCTAssertNil(u.notice)
        await u.checkIfDue(inCall: false)
        XCTAssertEqual(server.requests.count, 2)
    }
}
