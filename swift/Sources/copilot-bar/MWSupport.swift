// Main window support: the files the window reads and writes, config.json, the `copilot` CLI, the spend ledger.
// Everything here is plain data access; the views and the live stream live in their own files.
// Files (meetings folder from config.json, default ~/meetings):
//   pending/<slug>/        a prepared meeting (prep.json, brief.md, contract.json, sources.yaml, index.*, cards.jsonl, glossary.txt,
//                          preflight.json; setup.json is the window's own form, app-prep.json the last Prepare's step results)
//   <date>-<time>-<app>-<slug>/  one call: call.json, live/*.jsonl, after.json/after.md, pending_write.json, after-state.json
import AppKit
import CopilotKit
import Foundation
import SQLite3

enum MW {
    static var mc: String { Paths.mc }
    static var bin: String { mc + "/bin/copilot" }
    static let logsDir = NSHomeDirectory() + "/Library/Logs/MeetingCopilot"
    static func expand(_ p: String) -> String { p.hasPrefix("~") ? NSHomeDirectory() + p.dropFirst() : p }
    static func tilde(_ p: String) -> String { p.hasPrefix(NSHomeDirectory()) ? "~" + p.dropFirst(NSHomeDirectory().count) : p }
}

// ---- JSON files ----
func readJSON(_ path: String) -> [String: Any]? {
    guard let d = FileManager.default.contents(atPath: path) else { return nil }
    return (try? JSONSerialization.jsonObject(with: d)) as? [String: Any]
}
func readJSONL(_ path: String) -> [[String: Any]] {
    guard let d = FileManager.default.contents(atPath: path), let s = String(data: d, encoding: .utf8) else { return [] }
    return s.split(separator: "\n").compactMap { JSONLine.decode($0) }
}
func writeJSONAtomic(_ obj: Any, _ path: String) throws {
    let d = try JSONSerialization.data(withJSONObject: obj, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
    try Paths.atomicWrite(d, to: path)
}
func exists(_ p: String) -> Bool { FileManager.default.fileExists(atPath: p) }
func lineCount(_ p: String) -> Int {
    guard let d = FileManager.default.contents(atPath: p), let s = String(data: d, encoding: .utf8) else { return 0 }
    return s.split(separator: "\n").filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }.count
}
/// The `key: value` front-matter of brief.md, read the way the engine reads it (prep/cli.ts frontMatter).
func frontMatter(_ path: String) -> [String: String] {
    guard let t = try? String(contentsOfFile: path, encoding: .utf8), t.hasPrefix("---\n"), let end = t.range(of: "\n---", range: t.index(t.startIndex, offsetBy: 4)..<t.endIndex) else { return [:] }
    var out: [String: String] = [:]
    for l in t[t.index(t.startIndex, offsetBy: 4)..<end.lowerBound].split(separator: "\n") {
        guard let c = l.firstIndex(of: ":"), l.first.map({ $0.isLetter || $0 == "_" }) == true else { continue }
        out[String(l[..<c]).trimmingCharacters(in: .whitespaces)] = String(l[l.index(after: c)...]).trimmingCharacters(in: .whitespaces).trimmingCharacters(in: CharacterSet(charactersIn: "\"'"))
    }
    return out
}
/// Two parsers made once (ISO8601DateFormatter is thread-safe): a new one per call cost a formatter per row per redraw
private let isoFractional: ISO8601DateFormatter = { let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]; return f }()
private let isoPlain: ISO8601DateFormatter = { let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime]; return f }()
func isoDate(_ s: String?) -> Date? {
    guard let s else { return nil }
    return isoFractional.date(from: s) ?? isoPlain.date(from: s)
}
func isoString(_ d: Date) -> String { isoFractional.string(from: d) }

// ---- config.json (unknown keys are kept on every write) ----
/// Light or dark: System follows macOS; Light and Dark hold whatever macOS uses. Kept in config.json window.appearance;
/// every window follows the app's appearance.
enum Appearance {
    static let modes: [(id: String, label: String)] = [("system", "System"), ("light", "Light"), ("dark", "Dark")]
    static var mode: String { Config.section("window")["appearance"] as? String ?? "system" }
    @MainActor static func apply(_ m: String = mode) {
        NSApp.appearance = m == "light" ? NSAppearance(named: .aqua) : m == "dark" ? NSAppearance(named: .darkAqua) : nil
    }
    @MainActor static func set(_ m: String) {
        do { try Config.set("window", "appearance", m) } catch { Log.shared.event("window_config_failed", ["key": "window.appearance"]) }
        apply(m)
    }
}

enum Config {
    static var path: String { MW.mc + "/config.json" }
    static func load() -> [String: Any] { readJSON(path) ?? [:] }
    static func section(_ k: String) -> [String: Any] { load()[k] as? [String: Any] ?? [:] }
    static var meetingsDir: String { MW.expand(section("paths")["meetings"] as? String ?? "~/meetings") }
    static var autostart: Bool { section("capture")["autostart"] as? Bool ?? false }
    /// Keyboard shortcuts from any app (⌃⌥⌘ + a letter, ⌃⌥⌘Space to talk). Off unless the person turns them on
    /// Everything they do is on screen or happens by itself).
    /// The app is a note taker:
    /// it records, transcribes and writes the notes after the call. The engine reads the same key at each call start.
    static var liveHelp: Bool { false }
    static var globalShortcuts: Bool { section("shortcuts")["global"] as? Bool ?? false }
    /// The person's names as config.json keeps them (engine/src/owner.ts); none until Settings › Meetings sets them.
    static var names: [String] { section("owner")["names"] as? [String] ?? [] }
    static func set(_ sec: String, _ key: String, _ value: Any) throws {
        var c = load(); var s = c[sec] as? [String: Any] ?? [:]; s[key] = value; c[sec] = s
        try writeJSONAtomic(c, path)
        Log.shared.event("window_config", ["section": sec, "key": key])
    }
}

/// Restarts one of the agents so it reads config.json or the Keychain again (capture reads autostart, the engine names,
/// the meetings folder and the keys, only at start). A call in progress continues.
func kickstart(_ agent: String) {
    // the window stand runs its own agents: a restart is a request it carries out (never the installed launchd agents)
    if MWTest.enabled { let f = Paths.run + "/restart-requests"; if !exists(f) { FileManager.default.createFile(atPath: f, contents: nil) }
        if let h = FileHandle(forWritingAtPath: f) { h.seekToEndOfFile(); h.writeSafely(Data("\(agent)\n".utf8)); try? h.close() }; return }
    let p = Process(); p.executableURL = URL(fileURLWithPath: "/bin/launchctl"); p.arguments = ["kickstart", "-k", "gui/\(getuid())/\(Helpers.label(agent))"]
    do { try p.run() } catch { Log.shared.event("window_kickstart_failed", ["agent": agent, "error": "\(error)"]) }
    Log.shared.event("window_kickstart", ["agent": agent])
}

// ---- the copilot CLI: one JSON object on stdout and an exit code (0 done, 1 refused something, 2 wrong use) ----
struct CLIResult { let code: Int32; let json: [String: Any]; let stderrTail: String
    var refused: [String] { (json["refused"] as? [[String: Any]] ?? []).map { "\($0["item"] as? String ?? ""): \($0["reason"] as? String ?? "")" } }
    var error: String? { json["error"] as? String }
}
enum CLI {
    /// `timeout`: the child is stopped after this many seconds and the result has code `timedOut` (nil: it may run as long as it takes).
    static func run(_ args: [String], stdin: String? = nil, timeout: TimeInterval? = nil) async -> CLIResult {
        await withCheckedContinuation { cont in
            DispatchQueue.global(qos: .userInitiated).async { cont.resume(returning: runSync(args, stdin: stdin, timeout: timeout)) }
        }
    }
    /// The code of a result whose child was stopped at its timeout.
    static let timedOut: Int32 = -2
    static func runSync(_ args: [String], stdin: String?, timeout: TimeInterval? = nil) -> CLIResult {
        let t0 = Date()
        let p = Process(); p.executableURL = URL(fileURLWithPath: MW.bin); p.arguments = args
        let out = Pipe(), err = Pipe(), inp = Pipe(); p.standardOutput = out; p.standardError = err; p.standardInput = inp
        // stderr drains on its own handler, so a chatty child never blocks on a full pipe while stdout is read
        let errLock = NSLock(); var errData = Data()
        err.fileHandleForReading.readabilityHandler = PipeReadability.handler(onData: { d in
            errLock.lock(); errData.append(d); if errData.count > 8192 { errData = errData.suffix(4096) }; errLock.unlock()
        })
        do { try p.run() } catch {
            err.fileHandleForReading.readabilityHandler = nil
            return CLIResult(code: -1, json: ["error": "Mimeet is not installed here (\(MW.bin)): move Mimeet to Applications and open it again"], stderrTail: "")
        }
        // past its timeout the child is stopped: its stdout closes, so the read below returns
        let stopped = NSLock(); var didStop = false
        if let t = timeout { DispatchQueue.global().asyncAfter(deadline: .now() + t) { if p.isRunning { stopped.lock(); didStop = true; stopped.unlock(); p.terminate() } } }
        if let s = stdin { inp.fileHandleForWriting.writeSafely(Data(s.utf8)) }   // a child that exits early must not crash the app
        try? inp.fileHandleForWriting.close()
        let data = out.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit(); err.fileHandleForReading.readabilityHandler = nil
        stopped.lock(); let wasStopped = didStop; stopped.unlock()
        if wasStopped {
            Log.shared.event("window_cli", ["cmd": args.prefix(2).joined(separator: " "), "code": Int(timedOut), "ms": Int(Date().timeIntervalSince(t0) * 1000)])
            return CLIResult(code: timedOut, json: [:], stderrTail: "")
        }
        let text = String(data: data, encoding: .utf8) ?? ""
        let last = text.split(separator: "\n").last.map(String.init) ?? ""
        let json = JSONLine.decode(Substring(last)) ?? ["error": text.isEmpty ? "Mimeet did not answer. Try again." : String(text.prefix(300))]
        errLock.lock(); let tail = String(data: errData.suffix(600), encoding: .utf8) ?? ""; errLock.unlock()
        Log.shared.event("window_cli", ["cmd": args.prefix(2).joined(separator: " "), "code": Int(p.terminationStatus), "ms": Int(Date().timeIntervalSince(t0) * 1000)])
        return CLIResult(code: p.terminationStatus, json: json, stderrTail: tail)
    }
}

// ---- spend (spend.sqlite: the engine's ledger; SpendLedger.monthToDate / callTotal / breakdown) ----
enum Spend {
    /// Every table of the ledger that holds charges, as the engine sums them. A ledger written before translation had its own
    /// tables lacks the last two.
    private static let charged = ["usage", "speech", "voice_units", "voice_usage"]
    /// The charges of the voice tables that voice translation adds; the others are for hearing speech, which every call needs.
    private static let translationParts = ["translation": "Translating", "serialization": "Translating", "synthesis": "Speaking"]

    private static func open(_ meetings: String) -> OpaquePointer? {
        var db: OpaquePointer?
        // Once the engine has closed the ledger, only a connection that may write beside it can open it; this one changes nothing in it
        // and makes no ledger where there is none.
        guard sqlite3_open_v2(meetings + "/spend.sqlite", &db, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK,
              sqlite3_exec(db, "PRAGMA query_only=1", nil, nil, nil) == SQLITE_OK else { sqlite3_close(db); return nil }
        sqlite3_busy_timeout(db, 500)
        return db
    }
    private static func text(_ value: String) -> (OpaquePointer?) -> Void {
        { sqlite3_bind_text($0, 1, value, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self)) }
    }
    private static func rows(_ db: OpaquePointer?, _ sql: String, bind: (OpaquePointer?) -> Void = { _ in }) -> [[String: Any]]? {
        var st: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &st, nil) == SQLITE_OK else { sqlite3_finalize(st); return nil }
        defer { sqlite3_finalize(st) }
        bind(st)
        var result: [[String: Any]] = []
        while true {
            let step = sqlite3_step(st)
            if step == SQLITE_DONE { return result }
            guard step == SQLITE_ROW else { return nil }
            var row: [String: Any] = [:]
            for i in 0..<sqlite3_column_count(st) {
                let key = String(cString: sqlite3_column_name(st, i))
                switch sqlite3_column_type(st, i) {
                case SQLITE_INTEGER: row[key] = Int(sqlite3_column_int64(st, i))
                case SQLITE_FLOAT: row[key] = sqlite3_column_double(st, i)
                case SQLITE_TEXT: row[key] = String(cString: sqlite3_column_text(st, i))
                default: row[key] = NSNull()
                }
            }
            result.append(row)
        }
    }
    private static func tables(_ db: OpaquePointer?) -> [String]? {
        guard let there = rows(db, "SELECT name FROM sqlite_master WHERE type='table'")?.compactMap({ $0["name"] as? String }) else { return nil }
        return charged.filter(there.contains)
    }
    private static func sum(_ meetings: String, where condition: String, bind: (OpaquePointer?) -> Void) -> Double? {
        guard let db = open(meetings) else { return nil }
        defer { sqlite3_close(db) }
        guard let tables = tables(db), !tables.isEmpty else { return nil }
        let each = tables.map { "SELECT usd FROM \($0) WHERE \(condition)" }.joined(separator: " UNION ALL ")
        return number(rows(db, "SELECT COALESCE(SUM(usd),0) usd FROM (\(each))", bind: bind)?.first?["usd"])
    }
    private static func number(_ value: Any?) -> Double? { (value as? NSNumber)?.doubleValue }
    /// Everything paid since the first of this month (UTC), as the engine counts it.
    static func monthToDate(_ meetings: String, now: Date = Date()) -> Double? {
        var cal = Calendar(identifier: .gregorian); cal.timeZone = TimeZone(identifier: "UTC")!
        let start = Int64(cal.date(from: cal.dateComponents([.year, .month], from: now))!.timeIntervalSince1970 * 1000)
        return sum(meetings, where: "ts >= ?1") { sqlite3_bind_int64($0, 1, start) }
    }
    static func callTotal(_ meetings: String, callId: String) -> Double? { sum(meetings, where: "call_id = ?1", bind: text(callId)) }
    /// A completed call can accrue note-generation charges after its saved snapshot. Read all sections in one snapshot.
    static func callBreakdown(_ meetings: String, callId: String) -> [String: Any]? {
        guard let db = open(meetings) else { return nil }
        defer { sqlite3_close(db) }
        guard sqlite3_exec(db, "BEGIN", nil, nil, nil) == SQLITE_OK else { return nil }
        defer { sqlite3_exec(db, "ROLLBACK", nil, nil, nil) }
        guard let tables = tables(db) else { return nil }
        let voiceTables = tables.filter { $0.hasPrefix("voice_") }.map { "SELECT provider, model, kind, exact, usd FROM \($0) WHERE call_id=?1" }.joined(separator: " UNION ALL ")
        let bind = text(callId)
        guard let models = rows(db, "SELECT model_served model, COALESCE(SUM(usd),0) usd, COUNT(*) requests, SUM(input) input, SUM(output) output, SUM(cache_read) cache_read, SUM(cache_write_5m + cache_write_1h) cache_write FROM usage WHERE call_id=?1 GROUP BY model_served ORDER BY usd DESC", bind: bind),
              let speech = rows(db, "SELECT vendor, COALESCE(SUM(usd),0) usd, SUM(connected_s) seconds FROM speech WHERE call_id=?1 GROUP BY vendor ORDER BY usd DESC", bind: bind),
              let voice = voiceTables.isEmpty ? [] : rows(db, "SELECT provider, model, kind, COALESCE(SUM(usd),0) usd, SUM(CASE WHEN exact=0 THEN usd ELSE 0 END) estimated, SUM(usd IS NULL) unpriced FROM (\(voiceTables)) GROUP BY provider, model, kind ORDER BY usd DESC", bind: bind),
              let flags = rows(db, "SELECT COALESCE(SUM(CASE WHEN exact=0 THEN usd ELSE 0 END),0) estimated_usd, COALESCE(SUM(web_search),0) web_searches, (SELECT COUNT(*) FROM lost WHERE call_id=?1) lost, (SELECT COUNT(*) FROM usage WHERE call_id=?1 AND usd IS NULL) + (SELECT COUNT(*) FROM speech WHERE call_id=?1 AND usd IS NULL) unpriced FROM usage WHERE call_id=?1", bind: bind)?.first else { return nil }
        func total(_ rows: [[String: Any]], _ key: String = "usd") -> Double { rows.reduce(0) { $0 + (number($1[key]) ?? 0) } }
        let ai = total(models), stt = total(speech) + total(voice)
        return flags.merging(["total_usd": ai + stt, "ai_usd": ai, "speech_usd": stt, "models": models, "speech": speech, "voice": voice,
                              "estimated_usd": (number(flags["estimated_usd"]) ?? 0) + total(voice, "estimated"),
                              "unpriced": Int((number(flags["unpriced"]) ?? 0) + total(voice, "unpriced"))]) { _, new in new }
    }
    /// One line of a breakdown's voice rows (the engine's or the window's): what was paid to a service, and for what.
    struct Part: Equatable { let name: String; let service: String; let usd: Double }
    static func translation(_ breakdown: [String: Any]?) -> [Part] { parts(breakdown) { translationParts[$0] }.sorted { ($1.name, $1.usd) < ($0.name, $0.usd) } }
    static func hearing(_ breakdown: [String: Any]?) -> [Part] { parts(breakdown) { translationParts[$0] == nil ? "Hearing" : nil }.sorted { $0.usd > $1.usd } }
    private static func parts(_ breakdown: [String: Any]?, name: (String) -> String?) -> [Part] {
        var usd: [String: [String: Double]] = [:]
        for row in breakdown?["voice"] as? [[String: Any]] ?? [] {
            guard let part = name(row["kind"] as? String ?? "") else { continue }
            usd[part, default: [:]][row["provider"] as? String ?? "?", default: 0] += number(row["usd"]) ?? 0
        }
        return usd.flatMap { part, services in services.map { Part(name: part, service: $0.key, usd: $0.value) } }
    }
}

// ---- names for call apps (capture's bundle ids) and the window's app choices ----
func appName(_ bundle: String?) -> String {
    guard let b = bundle?.lowercased(), !b.isEmpty else { return "" }
    if b == "manual" { return "This Mac" }   // a meeting started by hand with Start now (capture CallMachine.manualApp)
    if b.contains("zoom") { return "Zoom" }; if b.contains("teams") { return "Teams" }; if b.contains("slack") { return "Slack" }
    if b.contains("chrome") { return "Chrome" }; if b.contains("safari") { return "Safari" }; if b.contains("edge") { return "Edge" }
    if b.contains("firefox") { return "Firefox" }; if b.hasPrefix("app.zen-browser") { return "Zen" }; if b.contains("brave") { return "Brave" }
    if b.contains("vivaldi") { return "Vivaldi" }; if b.contains("opera") { return "Opera" }; if b.hasPrefix("company.thebrowser.dia") { return "Dia" }
    if b.hasPrefix("company.thebrowser.browser") { return "Arc" }
    if b.contains("facetime") { return "FaceTime" }; if b.contains("webex") || b.contains("spark") { return "Webex" }; if b.contains("telegram") { return "Telegram" }
    if b.contains("whatsapp") { return "WhatsApp" }; if b.contains("discord") { return "Discord" }; if b.contains("signal") { return "Signal" }   // "browser" alone would give one browser another's name
    return b.split(separator: ".").last.map { $0.capitalized } ?? b
}
/// The window's "In" choices. `match` is brief.md's call_app (a case-insensitive part of the bundle id); Google Meet
/// runs in any browser, so it matches any app, like "Any app".
struct CallApp: Hashable, Identifiable { let id: String; let label: String; let match: String?
    static let all = [CallApp(id: "zoom", label: "Zoom", match: "zoom"), CallApp(id: "teams", label: "Teams", match: "teams"),
                      CallApp(id: "meet", label: "Google Meet (any browser)", match: nil), CallApp(id: "slack", label: "Slack", match: "slack"),
                      CallApp(id: "any", label: "Any app", match: nil)]
    static func by(_ id: String) -> CallApp { all.first { $0.id == id } ?? all[4] }
    static func from(callApp: String?) -> String { guard let c = callApp?.lowercased(), !c.isEmpty else { return "any" }; return all.first { $0.match == c }?.id ?? "any" }
}

// ---- formatting ----
enum Fmt {
    static func usd(_ v: Double) -> String { v == 0 ? "$0" : v < 0.001 ? "<$0.001" : String(format: v < 10 ? "$%.3f" : "$%.2f", v) }
    /// "2027-03-24" → "24 Mar" (a date from the person's record, as a person writes it)
    static func isoDay(_ s: String) -> String { let i = DateFormatter(); i.dateFormat = "yyyy-MM-dd"; guard let d = i.date(from: String(s.prefix(10))) else { return s }; let o = DateFormatter(); o.dateFormat = "d MMM"; return o.string(from: d) }
    static func clock(_ s: Int) -> String { let s = max(0, s); return s >= 3600 ? String(format: "%d:%02d:%02d", s / 3600, s / 60 % 60, s % 60) : String(format: "%d:%02d", s / 60, s % 60) }
    static func minutes(_ s: Int) -> String { s < 60 ? "\(s) s" : "\(Int((Double(s) / 60).rounded())) min" }
    static func dayTime(_ d: Date) -> String {
        let cal = Calendar.current; let t = DateFormatter(); t.dateFormat = "HH:mm"
        if cal.isDateInToday(d) { return "Today \(t.string(from: d))" }
        if cal.isDateInTomorrow(d) { return "Tomorrow \(t.string(from: d))" }
        if cal.isDateInYesterday(d) { return "Yesterday \(t.string(from: d))" }
        let f = DateFormatter(); f.dateFormat = "d MMM HH:mm"; return f.string(from: d)
    }
    static func day(_ d: Date) -> String { let f = DateFormatter(); f.dateFormat = "d MMM"; return f.string(from: d) }
    static func longDay(_ d: Date) -> String { let f = DateFormatter(); f.dateFormat = "EEEE, d MMMM"; return f.string(from: d) }
    static func until(_ d: Date, now: Date = Date()) -> String {
        let sec = d.timeIntervalSince(now)
        if sec < -60 { return "started \(Int(-sec / 60)) min ago" }
        if sec < 60 { return "starting now" }
        let m = Int((sec / 60).rounded(.up)); if m < 60 { return "in \(m) min" }
        let h = m / 60, r = m % 60; return h < 24 ? "in \(h) h\(r > 0 ? " \(r) min" : "")" : "on \(day(d))"
    }
    static func usd(_ v: Double?) -> String { guard let v else { return "–" }; return String(format: "$%.2f", v) }
}
