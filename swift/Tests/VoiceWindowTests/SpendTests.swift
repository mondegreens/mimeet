// What the window says a call has cost. Failures a person meets: an hour of translation shows as a few cents, so they learn the price
// from the services' bills; the month in Settings is smaller than what was paid,
// or is empty while the engine is not running.
import SQLite3
import XCTest
@testable import copilot_bar

final class SpendTests: XCTestCase {
    private var folder = ""
    override func setUpWithError() throws {
        folder = NSTemporaryDirectory() + "mimeet-spend-" + UUID().uuidString
        try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
    }
    override func tearDown() { try? FileManager.default.removeItem(atPath: folder) }

    /// The engine writes a ledger as it does in a call, and tells its own totals.
    private func ledgerOfTheEngine() throws -> [String: Any] {
        let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().path
        let script = """
        import { SpendLedger } from '\(repo)/engine/src/models/spend.ts';
        const l = new SpendLedger('\(folder)/spend.sqlite', '\(repo)/config/prices.json');
        l.record('c1', 'after', 'claude-opus-5-5', 'claude-opus-5-5', { input_tokens: 10000, output_tokens: 1000 });
        l.recordSpeech('c1', 'deepgram', 'mic', 600);
        const use = (n, call, o) => l.recordUsage(call, { usage_id: 'u' + n, idempotency_key: 'k' + n, call_id: call, lane: 'speak', endpoint: 'x', voice_id: null, role: 'primary',
          cumulative_watermark: o.quantity, exact: true, price_version: null, ...o });
        const said = [use(1, 'c1', { provider: 'anthropic', model: 'claude-sonnet-5-5', kind: 'translation', unit: 'input_tokens', quantity: 600000 }),
          use(2, 'c1', { provider: 'elevenlabs', model: 'eleven_v4_turbo', kind: 'synthesis', unit: 'characters', quantity: 8000 }),
          use(3, 'c1', { provider: 'elevenlabs', model: 'scribe_v3_live', kind: 'recognition', unit: 'audio_seconds', quantity: 3600, exact: false }),
          use(4, 'c2', { provider: 'elevenlabs', model: 'eleven_v4_turbo', kind: 'synthesis', unit: 'characters', quantity: 1000 })];
        console.log(JSON.stringify({ said, month: l.monthToDate(), call: l.callTotal('c1'), breakdown: l.breakdown('c1') }));
        """
        let p = Process(), out = Pipe()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        p.arguments = ["node", "--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script]
        p.standardOutput = out
        try p.run()
        let data = out.fileHandleForReading.readDataToEndOfFile(); p.waitUntilExit()
        return try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? [String: Any])
    }
    private func number(_ d: [String: Any]?, _ key: String) -> Double { (d?[key] as? NSNumber)?.doubleValue ?? -1 }

    func testTheWindowSaysWhatTheEngineCounted() throws {
        let engine = try ledgerOfTheEngine(), theirs = engine["breakdown"] as? [String: Any]
        XCTAssertGreaterThan(number(engine, "call"), 1.5, "the made-up call is mostly translation")
        XCTAssertEqual(try XCTUnwrap(Spend.monthToDate(folder)), number(engine, "month"), accuracy: 1e-9)
        XCTAssertEqual(try XCTUnwrap(Spend.callTotal(folder, callId: "c1")), number(engine, "call"), accuracy: 1e-9)
        let ours = try XCTUnwrap(Spend.callBreakdown(folder, callId: "c1"))
        for key in ["total_usd", "ai_usd", "speech_usd", "estimated_usd", "unpriced", "lost"] { XCTAssertEqual(number(ours, key), number(theirs, key), accuracy: 1e-9, key) }
        // the live window reads the engine's breakdown, the saved meeting the window's own: the person reads the same lines
        XCTAssertEqual(Spend.translation(ours), Spend.translation(theirs)); XCTAssertEqual(Spend.hearing(ours), Spend.hearing(theirs))
        XCTAssertEqual(Spend.translation(ours).map(\.name), ["Translating", "Speaking"]); XCTAssertEqual(Spend.translation(ours).map(\.service), ["anthropic", "elevenlabs"])
        XCTAssertEqual(Spend.hearing(ours).map(\.service), ["elevenlabs"])
    }
    func testALedgerFromBeforeTranslationIsStillRead() throws {
        var db: OpaquePointer?
        XCTAssertEqual(sqlite3_open(folder + "/spend.sqlite", &db), SQLITE_OK)
        XCTAssertEqual(sqlite3_exec(db, """
            CREATE TABLE usage(ts INTEGER, call_id TEXT, class TEXT, model_requested TEXT, model_served TEXT, input INTEGER, cache_write_5m INTEGER, cache_write_1h INTEGER, cache_read INTEGER, output INTEGER, usd REAL, web_search INTEGER DEFAULT 0, exact INTEGER DEFAULT 1);
            CREATE TABLE speech(ts INTEGER, call_id TEXT, vendor TEXT, channel TEXT, connected_s REAL, usd REAL);
            CREATE TABLE lost(ts INTEGER, call_id TEXT, class TEXT, model TEXT, why TEXT);
            INSERT INTO usage(ts, call_id, model_served, usd) VALUES (9000000000000, 'c', 'claude-opus-5-5', 0.25); INSERT INTO speech VALUES (9000000000000, 'c', 'soniox', 'mic', 60, 0.5);
            """, nil, nil, nil), SQLITE_OK)
        sqlite3_close(db)
        XCTAssertEqual(Spend.monthToDate(folder), 0.75); XCTAssertEqual(Spend.callTotal(folder, callId: "c"), 0.75)
        XCTAssertEqual(number(Spend.callBreakdown(folder, callId: "c"), "total_usd"), 0.75)
    }
    func testNoLedgerIsNoPriceAndMakesNone() {
        defer { XCTAssertFalse(FileManager.default.fileExists(atPath: folder + "/spend.sqlite")) }
        XCTAssertNil(Spend.monthToDate(folder)); XCTAssertNil(Spend.callBreakdown(folder, callId: "c"))
    }
}
