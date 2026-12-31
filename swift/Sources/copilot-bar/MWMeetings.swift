// The meetings the window lists (pending setups, the live call, past calls), the New meeting form and its Prepare, and
// the after-call actions (promises ticked off, people notes kept). Every write goes through the copilot CLI except the
// window's own files: setup.json, app-prep.json (pending) and after-state.json, pending_write.json (call folder).
import CopilotKit
import Foundation

struct Person: Codable, Hashable, Identifiable {
    var id = UUID()
    var name = "", org = "", role = ""
    enum CodingKeys: String, CodingKey { case name, org, role }
    init(name: String = "", org: String = "", role: String = "") { self.name = name; self.org = org; self.role = role }
    init(from d: Decoder) throws { let c = try d.container(keyedBy: CodingKeys.self)
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""; org = try c.decodeIfPresent(String.self, forKey: .org) ?? ""; role = try c.decodeIfPresent(String.self, forKey: .role) ?? "" }
}

/// The New meeting form, saved as setup.json in the pending folder (copied into the call folder when the call starts).
struct Setup: Codable, Equatable {
    var title = ""
    var start = Date()
    var lengthMin = 60
    var app = "any"   // a fixed default app would make a call in Teams or Meet match nothing
    var people: [Person] = []
    var goal = ""
    var materials: [String] = []
    enum CodingKeys: String, CodingKey { case title, start, lengthMin, app, people, goal, materials }
    init() {}
    // every field may be missing: a setup.json written by an older version (or by hand) keeps what it has instead of being
    // dropped whole, which would turn its title into the folder slug and lose its goal and people
    init(from d: Decoder) throws {
        let c = try d.container(keyedBy: CodingKeys.self)
        title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? nil ?? ""
        start = (try? c.decodeIfPresent(Date.self, forKey: .start)) ?? nil ?? Date()
        lengthMin = (try? c.decodeIfPresent(Int.self, forKey: .lengthMin)) ?? nil ?? 60
        app = (try? c.decodeIfPresent(String.self, forKey: .app)) ?? nil ?? "any"
        people = (try? c.decodeIfPresent([Person].self, forKey: .people)) ?? nil ?? []
        goal = (try? c.decodeIfPresent(String.self, forKey: .goal)) ?? nil ?? ""
        materials = (try? c.decodeIfPresent([String].self, forKey: .materials)) ?? nil ?? []
    }
    static let lengths = [15, 30, 45, 60, 90, 120]
    /// The window of minutes around the start in which a call is matched to this meeting (window_min).
    var windowMin: Int { 30 }
}

/// A calendar preparation owns the canonical form for a newly created folder. A Home refresh can see
/// `prep.json` before `setup.json` exists and cache a fallback form; only that untouched placeholder
/// may be replaced by the preparation's complete model.
enum SetupCachePolicy {
    static func mayAdoptPreparedModel(existingHadSetupFile: Bool, existingRunning: Bool, existingDirty: Bool) -> Bool {
        !existingHadSetupFile && !existingRunning && !existingDirty
    }
}

enum ItemKind: Hashable { case pending, live, past }
enum Dot: Hashable { case ready, draft, live, past }
struct MeetingItem: Identifiable, Hashable {
    let id: String              // the folder path
    let kind: ItemKind
    let title: String, sub: String, dot: Dot
    let start: Date?
    let slug: String
    var spendUSD: Double? = nil
    var spendState: String? = nil
    var spendUnsure: Bool = false
    /// A past call that still asks something of the person: notes being written, a promise of the person's not ticked, people notes to confirm,
    /// or it ended in the last day. Only these stay in the sidebar's Past; the rest leave it and stay findable by asking.
    var needsYou: Bool = false
}

enum Meetings {
    static func pendingDir(_ slug: String) -> String { Config.meetingsDir + "/pending/" + slug }
    static func humanSlug(_ s: String) -> String {
        let t = s.replacingOccurrences(of: #"^\d{4}-\d{2}-\d{2}-"#, with: "", options: .regularExpression).replacingOccurrences(of: "-", with: " ")
        return t.isEmpty ? s : t.prefix(1).uppercased() + t.dropFirst()
    }
    /// A meeting's title: the window's form, the brief, prep init's title, else the slug in words.
    static func title(_ dir: String, slug: String, app: String? = nil) -> String {
        if let s = loadSetup(dir), !s.title.isEmpty { return s.title }
        if let t = frontMatter(dir + "/brief.md")["title"], !t.isEmpty { return t }
        if let t = readJSON(dir + "/prep.json")?["title"] as? String, !t.isEmpty { return t }
        if slug == "default" || slug.isEmpty { return "Call\(app.map { $0.isEmpty ? "" : " in \($0)" } ?? "")" }
        return humanSlug(slug)
    }
    static func loadSetup(_ dir: String) -> Setup? {
        guard let d = FileManager.default.contents(atPath: dir + "/setup.json") else { return nil }
        let dec = JSONDecoder(); dec.dateDecodingStrategy = .iso8601
        return try? dec.decode(Setup.self, from: d)
    }
    /// A setup the skill wrote (no setup.json): read back from prep.json, brief.md, sources.yaml and contract.json.
    static func setupFor(_ dir: String) -> Setup {
        if let s = loadSetup(dir) { return s }
        var s = Setup(); let fm = frontMatter(dir + "/brief.md"); let prep = readJSON(dir + "/prep.json") ?? [:]
        s.title = title(dir, slug: (dir as NSString).lastPathComponent)
        s.start = isoDate(fm["expected_start"] ?? prep["expected_start"] as? String) ?? Date()
        s.lengthMin = Int(fm["duration_min"] ?? "") ?? 60
        s.app = CallApp.from(callApp: fm["call_app"] ?? prep["call_app"] as? String)
        s.goal = fm["goal"] ?? ""
        // counterparts: [{name: Anna, org: Fund, role: Director}] (the skill's one-line form)
        if let cp = fm["counterparts"] {
            for m in cp.components(separatedBy: "}") where m.contains("name:") {
                func field(_ k: String) -> String { guard let r = m.range(of: "\(k):") else { return "" }; return String(m[r.upperBound...].split(separator: ",").first ?? "").trimmingCharacters(in: .whitespaces) }
                s.people.append(Person(name: field("name"), org: field("org"), role: field("role")))
            }
        }
        s.materials = ((readJSON(dir + "/sources.yaml")?["paths"] as? [[String: Any]]) ?? []).compactMap { $0["path"] as? String }.map(MW.expand)
        return s
    }

    @MainActor private static var pastCache: [String: (mtime: Date, notes: Bool, spendFiles: String, item: MeetingItem)] = [:]
    /// What a recent past call still asks of the person (see MeetingItem.needsYou). Calls older than 30 days never do, so the 2-second
    /// refresh reads nothing more for an old archive.
    static func needsYou(_ dir: String, started: Date?, writing: Bool) -> Bool {
        guard let started, Date().timeIntervalSince(started) < 30 * 86_400 else { return false }
        if writing || Date().timeIntervalSince(started) < 86_400 { return true }
        if case .proposals = PeopleNotes.state(dir) { return true }
        let acts = readJSON(dir + "/after.json")?["actions"] as? [[String: Any]] ?? [], done = ticks(dir)
        return acts.enumerated().contains { i, a in !done.contains(i) && Config.names.contains { $0.lowercased() == ((a["who"] as? String) ?? "").lowercased() } }
    }
    @MainActor private static var needsCache: [String: (key: String, needs: Bool)] = [:]
    @MainActor private static func needsYouCached(_ dir: String, started: Date?, writing: Bool) -> Bool {
        guard let started, Date().timeIntervalSince(started) < 30 * 86_400 else { return false }
        let m = { (f: String) in ((try? FileManager.default.attributesOfItem(atPath: dir + "/" + f)[.modificationDate] as? Date) ?? nil).map { "\($0.timeIntervalSince1970)" } ?? "-" }
        let key = [m("after.json"), m("after-state.json"), m("pending_write.json"), "\(writing)", "\(Date().timeIntervalSince(started) < 86_400)"].joined(separator: "|")
        if let c = needsCache[dir], c.key == key { return c.needs }
        let n = needsYou(dir, started: started, writing: writing); needsCache[dir] = (key, n); return n
    }
    /// Current ledger total takes precedence over the saved snapshot: after-processing calls can add model usage
    /// after the live call's last spend.json write. All reads remain SQLite read-only.
    static func spendUSD(_ dir: String, callId: String) -> Double? {
        if !callId.isEmpty, let current = Spend.callTotal(Config.meetingsDir, callId: callId) { return current }
        return (readJSON(dir + "/after-status.json")?["total_usd"] as? NSNumber)?.doubleValue
            ?? (readJSON(dir + "/spend.json")?["total_usd"] as? NSNumber)?.doubleValue
            ?? (readJSON(dir + "/live/counters.json")?["spend_usd"] as? NSNumber)?.doubleValue
    }
    static func spendBreakdown(_ dir: String) -> [String: Any]? {
        let saved = readJSON(dir + "/spend.json")
        guard let callId = readJSON(dir + "/call.json")?["call_id"] as? String,
              let current = Spend.callBreakdown(Config.meetingsDir, callId: callId) else { return saved }
        return (saved ?? [:]).merging(current) { _, new in new }
    }
    static func afterStatus(_ dir: String) -> [String: Any]? { readJSON(dir + "/after-status.json") }
    static let notesNeedKey = "notes need an Anthropic key"
    /// How a finished call's notes stand, in the words of the meeting list; Home says the same. A call in which nothing was said has none, and
    /// notes that wait for a key are neither being written nor tried again.
    static func notesNow(_ dir: String, callId: String) -> [String] {
        let ready = exists(dir + "/after.json") || exists(dir + "/after.md")
        let heard = ((try? FileManager.default.attributesOfItem(atPath: dir + "/live/transcript.jsonl")[.size]) as? NSNumber)?.intValue ?? 0
        if !ready && heard == 0 { return ["not recorded"] }
        let status = afterStatus(dir), queued = callId.isEmpty ? nil : readJSON(MW.mc + "/run/after-queue/\(callId).json")
        let now: String?
        switch status?["state"] as? String {
        case "running": now = "notes processing"
        case "waiting_retry": now = "notes will be tried again"
        case "failed": now = "notes failed"
        case "paused": now = "notes paused"
        default: now = !ready && queued != nil ? "writing notes" : nil
        }
        let waitsForKey = ["notes processing", "notes will be tried again", "writing notes"].contains(now) && ((status ?? queued)?["last_error"] as? String ?? "").contains("no Claude key")
        return (ready ? ["notes ready"] : []) + (now.map { [waitsForKey ? notesNeedKey : $0] } ?? [])
    }
    private static func spendFileSignature(_ dir: String, callId: String) -> String {
        let queuePath = callId.isEmpty ? "" : MW.mc + "/run/after-queue/\(callId).json"
        return [dir + "/spend.json", dir + "/after-status.json", dir + "/after.json", queuePath, Config.meetingsDir + "/spend.sqlite", Config.meetingsDir + "/spend.sqlite-wal"].map { p in
            ((try? FileManager.default.attributesOfItem(atPath: p)[.modificationDate] as? Date) ?? nil).map { String($0.timeIntervalSince1970) } ?? "-"
        }.joined(separator: "|")
    }
    /// Everything in the meetings folder, newest calls first; the live call is the one whose folder the engine names.
    @MainActor static func scan(liveDir: String?) -> [MeetingItem] {
        let root = Config.meetingsDir; let fm = FileManager.default
        var out: [MeetingItem] = []
        for slug in ((try? fm.contentsOfDirectory(atPath: root + "/pending")) ?? []).sorted() where !slug.hasPrefix(".") {
            let dir = root + "/pending/" + slug
            guard exists(dir + "/prep.json") || exists(dir + "/setup.json") else { continue }
            let s = setupFor(dir); let pf = readJSON(dir + "/preflight.json")
            let ready = (pf?["ok"] as? Bool) == true
            let app = CallApp.by(s.app).match.map { appName($0) } ?? "any app"
            out.append(MeetingItem(id: dir, kind: .pending, title: s.title, sub: "\(Fmt.dayTime(s.start)) · \(app) · \(ready ? "ready" : "draft")", dot: ready ? .ready : .draft, start: s.start, slug: slug))
        }
        for name in ((try? fm.contentsOfDirectory(atPath: root)) ?? []).sorted(by: >) where name != "pending" && !name.hasPrefix(".") {
            let dir = root + "/" + name
            // a past call is read again only when its call.json, its notes or its notes job changed (the list refreshes every 2 s)
            let mtime = (try? fm.attributesOfItem(atPath: dir + "/call.json")[.modificationDate] as? Date) ?? nil
            guard let mtime else { continue }
            let notes = exists(dir + "/after.json") || exists(dir + "/after.md")
            let cj = readJSON(dir + "/call.json") ?? [:]
            let callId = cj["call_id"] as? String ?? ""
            let spendFiles = spendFileSignature(dir, callId: callId)
            if dir != liveDir, let c = pastCache[dir], c.mtime == mtime, c.notes == notes, c.spendFiles == spendFiles,
               notes || !( ["running", "waiting_retry", "paused", "failed"].contains(c.item.spendState ?? "") || c.item.sub.contains("writing notes") || c.item.sub.contains(notesNeedKey)) {
                var it = c.item; it.needsYou = needsYouCached(dir, started: it.start, writing: ["running", "waiting_retry", "paused", "failed"].contains(it.spendState ?? "") || it.sub.contains("writing notes")); out.append(it); continue }
            let started = isoDate(cj["started_at"] as? String); let app = appName(cj["app"] as? String); let slug = cj["slug"] as? String ?? ""
            let t = title(dir, slug: slug, app: app)
            if dir == liveDir {
                let el = started.map { Int(Date().timeIntervalSince($0)) } ?? 0
                out.append(MeetingItem(id: dir, kind: .live, title: t, sub: "Recording · \(app) · \(Fmt.clock(el))", dot: .live, start: started, slug: slug)); continue
            }
            var parts = [started.map(Fmt.day) ?? name.prefix(10).description]
            if let d = cj["duration_s"] as? Int { parts.append(Fmt.minutes(d)) } else if let d = cj["duration_s"] as? Double { parts.append(Fmt.minutes(Int(d))) }
            parts += notesNow(dir, callId: callId)
            let afterState = (afterStatus(dir)?["state"] as? String) ?? ""
            let writingAfter = afterState == "running" || afterState == "waiting_retry"
            let total = spendUSD(dir, callId: callId)
            let savedSpend = spendBreakdown(dir) ?? [:]
            let spendUnsure = ["estimated_usd", "lost", "unpriced"].contains { ((savedSpend[$0] as? NSNumber)?.doubleValue ?? 0) > 0 }
            var item = MeetingItem(id: dir, kind: .past, title: t, sub: parts.joined(separator: " · "), dot: .past, start: started, slug: slug,
                                   spendUSD: total, spendState: afterState.isEmpty ? nil : afterState, spendUnsure: spendUnsure)
            pastCache[dir] = (mtime, notes, spendFiles, item); item.needsYou = needsYouCached(dir, started: started, writing: writingAfter || ["paused", "failed"].contains(afterState) || parts.contains("writing notes")); out.append(item)
        }
        return out
    }

    // ---- New meeting: what Prepare writes ----
    /// brief.md: the front-matter the engine matches on and reads (goal, counterparts for names), and a short body.
    static func brief(_ s: Setup, slug: String) -> String {
        let clean = { (x: String) in x.replacingOccurrences(of: #"[,{}\[\]\n:]"#, with: " ", options: .regularExpression).trimmingCharacters(in: .whitespaces) }
        let people = s.people.filter { !$0.name.trimmingCharacters(in: .whitespaces).isEmpty }
        let cp = people.map { p in "{" + (["name: \(clean(p.name))"] + (p.org.isEmpty ? [] : ["org: \(clean(p.org))"]) + (p.role.isEmpty ? [] : ["role: \(clean(p.role))"])).joined(separator: ", ") + "}" }.joined(separator: ", ")
        var fm = ["slug: \(slug)", "title: \(clean(s.title))", "goal: \(s.goal.replacingOccurrences(of: "\n", with: " ").trimmingCharacters(in: .whitespaces))",
                  "expected_start: \(isoString(s.start))", "window_min: \(s.windowMin)", "duration_min: \(s.lengthMin)"]
        // "any" is written, not left out: `prep put brief` fills a missing call_app from the first save, which would silently keep a
        // meeting on the old app after a switch to Any app; the engine's matching reads "any" as no app limit
        fm.append("call_app: \(CallApp.by(s.app).match ?? "any")")
        if !people.isEmpty { fm.append("counterparts: [\(cp)]") }
        let who = people.map { p in [p.name, p.org, p.role].filter { !$0.isEmpty }.joined(separator: ", ") }.map { "- \($0)" }.joined(separator: "\n")
        return "---\n" + fm.joined(separator: "\n") + "\n---\n# \(s.title)\n\n\(s.goal)\n" + (who.isEmpty ? "" : "\nPeople:\n\(who)\n")
    }
    /// contract.json without watch rules: this build shows no warnings during the call.
    static func contract(_ s: Setup) -> [String: Any] {
        ["v": 1, "goal": s.goal.isEmpty ? s.title : s.goal, "agenda": [] as [Any], "watch": [] as [Any], "do": [] as [Any], "show": [] as [Any]]
    }
    /// Names the speech services should spell right: the people, their organisations, then the title's words.
    static func glossary(_ s: Setup) -> String {
        var t: [String] = []
        for p in s.people { for x in [p.name, p.org] { let v = x.trimmingCharacters(in: .whitespaces); if !v.isEmpty && !t.contains(v) { t.append(v) } } }
        for w in s.title.split(separator: " ").map(String.init) where w.count > 2 && w.first?.isUppercase == true && !t.contains(w) { t.append(w) }
        return t.joined(separator: "\n") + "\n"
    }

    // ---- after the call ----
    /// after-state.json holds two lists: `done`, the notes' actions ticked on the meeting page, and `loops_done`, the open loops
    /// ticked in Owed to You on Home. A write keeps the other list.
    static func ticks(_ dir: String, _ list: String = "done") -> Set<Int> { Set((readJSON(dir + "/after-state.json")?[list] as? [Int]) ?? []) }
    static func setTick(_ dir: String, _ i: Int, _ on: Bool, list: String = "done") {
        var state = readJSON(dir + "/after-state.json") ?? [:]
        var t = Set((state[list] as? [Int]) ?? []); if on { t.insert(i) } else { t.remove(i) }
        state[list] = t.sorted()
        do { try writeJSONAtomic(state, dir + "/after-state.json") } catch { Log.shared.event("window_tick_failed", ["error": "\(error)"]) }
        Log.shared.event("window_tick", ["action": i, "done": on, "list": list])
    }
}

/// People notes the after-call job proposed (pending_write.json), each one tickable.
struct PeopleProposal: Identifiable {
    struct Item: Identifiable { let id: String; let text: String; let kind: String?   // kind: nil for a note, else the pref kind
        var label: String { kind.map { "\($0 == "format" ? "format" : $0): \(text)" } ?? text } }
    let id: String; let ref: String; let items: [Item]
}
/// One note saved after a call (pending_write.confirmed.json "applied"), with whether the person took it back.
struct SavedNote: Identifiable { let id: Int; let ref: String; let text: String; let kind: String; let undone: Bool }
enum PeopleNotes {
    // notes save by themselves after a call, each with Undo; .kept is a call saved before that
    enum State { case none, proposals([PeopleProposal]), saved([SavedNote]), kept(String), declined }
    static func state(_ dir: String) -> State {
        if let pw = readJSON(dir + "/pending_write.json") {
            let ps = (pw["persons"] as? [[String: Any]] ?? []).enumerated().map { (i, p) -> PeopleProposal in
                let notes = (p["notes_proposed"] as? [String] ?? []).enumerated().map { PeopleProposal.Item(id: "\(i)-n\($0.offset)", text: $0.element, kind: nil) }
                let prefs = (p["prefs"] as? [[String: Any]] ?? []).enumerated().map { PeopleProposal.Item(id: "\(i)-p\($0.offset)", text: $0.element["text"] as? String ?? "", kind: $0.element["kind"] as? String) }
                return PeopleProposal(id: "\(i)", ref: p["ref"] as? String ?? "Someone", items: notes + prefs)
            }.filter { !$0.items.isEmpty }
            return ps.isEmpty ? .none : .proposals(ps)
        }
        if let c = readJSON(dir + "/pending_write.confirmed.json") {
            if let ap = c["applied"] as? [[String: Any]] {
                let undone = Set(c["undone"] as? [Int] ?? [])
                return .saved(ap.enumerated().filter { ($0.element["kind"] as? String) != "loop" }.map { SavedNote(id: $0.offset, ref: $0.element["ref"] as? String ?? "", text: $0.element["text"] as? String ?? "", kind: $0.element["kind"] as? String ?? "note", undone: undone.contains($0.offset)) })
            }
            let ps = c["persons"] as? [[String: Any]] ?? []
            let n = ps.reduce(0) { $0 + ($1["notes_proposed"] as? [String] ?? []).count + ($1["prefs"] as? [Any] ?? []).count }
            return .kept("Kept \(n) note\(n == 1 ? "" : "s") about \(ps.compactMap { $0["ref"] as? String }.joined(separator: ", ")).")
        }
        if exists(dir + "/pending_write.declined.json") { return .declined }
        return .none
    }
    /// Saves every proposed note by itself (the same Keep as before, everything ticked), except about a voice with no name yet
    /// ("Speaker 2"): a note about nobody in particular helps no later meeting.
    static func autoKeep(_ dir: String) async -> String? {
        guard case .proposals(let ps) = state(dir) else { return nil }
        let named = ps.filter { $0.ref.range(of: #"^(speaker|remote|unknown)\b"#, options: [.regularExpression, .caseInsensitive]) == nil }
        Log.shared.event("people_auto_keep", ["dir": dir, "people": named.count, "skipped": ps.count - named.count])
        return await keep(dir, ticked: Set(named.flatMap { $0.items.map(\.id) }))
    }
    /// Undo: takes back one saved note (its own row in the people store) and rewrites that person's card.
    static func undo(_ dir: String, _ n: Int) async -> String? {
        let r = await CLI.run(["after", "undo", "--call", dir, "--n", String(n)])
        Log.shared.event("people_undo", ["n": n, "ok": r.code == 0])
        return r.code == 0 ? nil : (r.error ?? r.refused.first ?? "Mimeet could not undo it (\(r.code)). Try again.")
    }
    /// Keeps only the ticked notes and preferences: the full proposal is saved once as pending_write.all.json, a person with
    /// nothing ticked is left out (their style point and open loops too: nothing about them is kept), then `after confirm`.
    static func keep(_ dir: String, ticked: Set<String>) async -> String {
        guard let pw = readJSON(dir + "/pending_write.json") else { return "Nothing to keep: the proposals are gone." }
        if !exists(dir + "/pending_write.all.json") { try? FileManager.default.copyItem(atPath: dir + "/pending_write.json", toPath: dir + "/pending_write.all.json") }
        var kept: [[String: Any]] = []
        for (i, p) in (pw["persons"] as? [[String: Any]] ?? []).enumerated() {
            var q = p
            q["notes_proposed"] = (p["notes_proposed"] as? [String] ?? []).enumerated().filter { ticked.contains("\(i)-n\($0.offset)") }.map { $0.element }
            q["prefs"] = (p["prefs"] as? [[String: Any]] ?? []).enumerated().filter { ticked.contains("\(i)-p\($0.offset)") }.map { $0.element }
            if !((q["notes_proposed"] as? [Any])?.isEmpty ?? true) || !((q["prefs"] as? [Any])?.isEmpty ?? true) { kept.append(q) }
        }
        Log.shared.event("window_people_keep", ["persons": kept.count, "ticked": ticked.count])
        if kept.isEmpty {
            do { try FileManager.default.moveItem(atPath: dir + "/pending_write.json", toPath: dir + "/pending_write.declined.json") } catch { return "Could not update the meeting folder: \(error.localizedDescription)" }
            return "Nothing kept."
        }
        var out = pw; out["persons"] = kept
        do { try writeJSONAtomic(out, dir + "/pending_write.json") } catch { return "Could not update the meeting folder: \(error.localizedDescription)" }
        let r = await CLI.run(["after", "confirm", "--call", dir])
        if r.code == 0 { let n = (r.json["kept"] as? [[String: Any]] ?? []).count; return "Kept, for \(n) \(n == 1 ? "person" : "people")." }
        return "Not kept: \(r.error ?? r.refused.first ?? "Mimeet could not save it (\(r.code)). Try again.")"
    }
}
