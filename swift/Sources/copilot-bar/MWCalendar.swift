// Every meeting in the calendar prepared by itself, cheaply: the invite already says the
// title, the time, the people and the call link, so none of that needs a model; files come from Spotlight (`copilot prep find`);
// nothing here calls a paid model. Calendar changes sync into the meeting; a missing event is held outside pending until its identity returns or the person recovers it.
// The Mac's calendar is read only after the person presses "Use my calendar" (macOS asks once); tests use a file (MC_CALENDAR_FILE).
import CopilotKit
import AppKit
import EventKit
import Foundation

struct CalEvent { let id: String; let title: String; let start: Date; let end: Date; let people: [(name: String, email: String, me: Bool)]; let text: String; var revision: Date? = nil }

private struct ImportedPerson: Codable, Equatable {
    var name: String
    var org: String
    var role: String
}

private struct ImportedSetup: Codable, Equatable {
    var title: String
    var start: Date
    var lengthMin: Int
    var app: String
    var people: [ImportedPerson]
    var goal: String
}

private struct CalendarHoldManifest: Codable {
    var eventID: String
    var resumeDir: String
    var start: Date
    var written: Date
    var matters: Bool
    var imported: ImportedSetup?
    var pendingImported: ImportedSetup?
}

private enum CalendarSyncCore {
    enum MissingAction: Equatable { case park, unchanged }
    struct ImportCommit { let baseline: ImportedSetup?; let pending: ImportedSetup? }

    static func persistedDate(_ date: Date) -> Date {
        Date(timeIntervalSince1970: floor(date.timeIntervalSince1970))
    }

    static func shouldDeferMetadataUpdate(setupRunning: Bool) -> Bool { setupRunning }

    static func commitImport(previous: ImportedSetup?, desired: ImportedSetup, acknowledged: Bool) -> ImportCommit {
        acknowledged ? ImportCommit(baseline: desired, pending: nil) : ImportCommit(baseline: previous, pending: desired)
    }

    static func merge(current: ImportedSetup, previous: ImportedSetup, pending: ImportedSetup? = nil, next: ImportedSetup) -> ImportedSetup {
        var result = current
        if current.title == previous.title || current.title == pending?.title { result.title = next.title }
        if current.start == previous.start || current.start == pending?.start { result.start = next.start }
        if current.lengthMin == previous.lengthMin || current.lengthMin == pending?.lengthMin { result.lengthMin = next.lengthMin }
        if current.app == previous.app || current.app == pending?.app { result.app = next.app }
        if current.people == previous.people || current.people == pending?.people { result.people = next.people }
        if current.goal == previous.goal || current.goal == pending?.goal { result.goal = next.goal }
        return result
    }

    static func initialImport(current: ImportedSetup, next: ImportedSetup, manuallyEdited: Bool) -> ImportedSetup {
        manuallyEdited ? current : next
    }

    static func chronological(_ indices: [Int], ids: [String], starts: [Date]) -> [Int] {
        indices.sorted { left, right in
            if starts[left] != starts[right] { return starts[left] < starts[right] }
            return ids[left] < ids[right]
        }
    }

    static func uniqueIndices(ids: [String], revisions: [Date?], fingerprints: [String]) -> [Int] {
        let ordered = ids.indices.sorted { left, right in
            if ids[left] != ids[right] { return ids[left] < ids[right] }
            let l = revisions[left]?.timeIntervalSince1970 ?? -.infinity
            let r = revisions[right]?.timeIntervalSince1970 ?? -.infinity
            if l != r { return l > r }
            return fingerprints[left] < fingerprints[right]
        }
        var seen = Set<String>()
        return ordered.filter { seen.insert(ids[$0]).inserted }
    }

    static func missingAction(isFuture: Bool, isPresent: Bool, isGone: Bool, isHeld: Bool) -> MissingAction {
        isFuture && !isPresent && !isGone && !isHeld ? .park : .unchanged
    }
}

enum CalendarHeldDirectory {
    static func root(_ meetings: String) -> String { meetings + "/.calendar-held" }
    static func park(_ source: String, meetings: String, manifest: Data) -> String? {
        let fm = FileManager.default, held = root(meetings)
        do {
            try fm.createDirectory(atPath: held, withIntermediateDirectories: true)
            let destination = held + "/" + UUID().uuidString
            try manifest.write(to: URL(fileURLWithPath: source + "/.calendar-hold.json"), options: .atomic)
            try fm.moveItem(atPath: source, toPath: destination)
            return destination
        } catch {
            try? fm.removeItem(atPath: source + "/.calendar-hold.json")
            return nil
        }
    }
    static func restore(_ source: String, to destination: String) -> Bool {
        let fm = FileManager.default
        guard fm.fileExists(atPath: source), !fm.fileExists(atPath: destination) else { return false }
        do {
            try fm.createDirectory(atPath: (destination as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
            try fm.moveItem(atPath: source, toPath: destination)
            try? fm.removeItem(atPath: destination + "/.calendar-hold.json")
            return true
        } catch { return false }
    }
    static func count(_ meetings: String) -> Int {
        (try? FileManager.default.contentsOfDirectory(atPath: root(meetings)).filter { !$0.hasPrefix(".") }.count) ?? 0
    }
    static func manifests(_ meetings: String) -> [(path: String, data: Data)] {
        let fm = FileManager.default
        let held = root(meetings)
        return ((try? fm.contentsOfDirectory(atPath: held)) ?? []).filter { !$0.hasPrefix(".") }.compactMap { name in
            let path = held + "/" + name
            guard let data = fm.contents(atPath: path + "/.calendar-hold.json") else { return nil }
            return (path, data)
        }
    }
    static func open(_ meetings: String) { NSWorkspace.shared.open(URL(fileURLWithPath: root(meetings), isDirectory: true)) }
}

protocol CalendarSource { func events(from: Date, to: Date) -> [CalEvent] }

/// Test builds: events from a JSON file [{id,title,start,end,attendees:[{name,email,me}],location,notes,url}].
struct FileCalendar: CalendarSource {
    let path: String
    func events(from: Date, to: Date) -> [CalEvent] {
        guard let d = FileManager.default.contents(atPath: path), let a = (try? JSONSerialization.jsonObject(with: d)) as? [[String: Any]] else { return [] }
        return a.compactMap { e in
            guard let id = e["id"] as? String, let s = isoDate(e["start"] as? String), let en = isoDate(e["end"] as? String), s < to, en > from else { return nil }
            let ppl = (e["attendees"] as? [[String: Any]] ?? []).map { (name: $0["name"] as? String ?? "", email: $0["email"] as? String ?? "", me: $0["me"] as? Bool ?? false) }
            return CalEvent(id: id, title: e["title"] as? String ?? "", start: s, end: en, people: ppl,
                            text: [e["location"], e["notes"], e["url"]].compactMap { $0 as? String }.joined(separator: "\n"),
                            revision: isoDate(e["updated_at"] as? String))
        }
    }
}

/// The Mac's own calendars (EventKit), after the person's yes.
final class MacCalendar: CalendarSource {
    let store = EKEventStore()
    static var granted: Bool { EKEventStore.authorizationStatus(for: .event) == .fullAccess }
    private(set) var lastReadAt: Date?
    private(set) var sourceCount: Int?
    init() {
        if Self.granted {
            lastReadAt = UserDefaults.standard.object(forKey: "calendar.last_read") as? Date
            sourceCount = UserDefaults.standard.object(forKey: "calendar.source_count") as? Int
        }
    }
    func requestAccess() async -> Bool { (try? await store.requestFullAccessToEvents()) ?? false }
    func events(from: Date, to: Date) -> [CalEvent] {
        guard Self.granted else { return [] }
        let calendars = store.calendars(for: .event)
        let found = store.events(matching: store.predicateForEvents(withStart: from, end: to, calendars: nil))
        let readAt = Date(); lastReadAt = readAt; UserDefaults.standard.set(readAt, forKey: "calendar.last_read")
        sourceCount = calendars.count; UserDefaults.standard.set(calendars.count, forKey: "calendar.source_count")
        return found.filter { !$0.isAllDay && $0.status != .canceled }.map { e in
            let ppl = (e.attendees ?? []).map { p in (name: p.name ?? "", email: p.url.absoluteString.replacingOccurrences(of: "mailto:", with: ""), me: p.isCurrentUser) }
            // a repeating event shares one id across its occurrences (a daily standup today and tomorrow): each occurrence is its own
            // meeting, keyed by its original date, which stays when that one occurrence is moved
            let base = e.calendarItemExternalIdentifier ?? e.eventIdentifier ?? UUID().uuidString
            let id = e.hasRecurrenceRules ? base + "@" + String(Int((e.occurrenceDate ?? e.startDate).timeIntervalSince1970)) : base
            return CalEvent(id: id, title: e.title ?? "", start: e.startDate, end: e.endDate, people: ppl,
                            text: [e.location, e.notes, e.url?.absoluteString].compactMap { $0 }.joined(separator: "\n"),
                            revision: e.lastModifiedDate)
        }
    }
}

@MainActor final class CalendarPrep {
    static let shared = CalendarPrep()
    /// `gone`: its folder was removed or taken by a call. `held`: its event was absent from the bounded inventory and its folder
    /// was moved out of pending to prevent a stale scheduled prompt. The identity and original path remain for safe restoration.
    /// Optional fields keep links files written by earlier versions readable.
    private struct Link: Codable { var dir: String; var start: Date; var written: Date; var matters: Bool; var gone: Bool?; var imported: ImportedSetup?; var pendingImported: ImportedSetup?; var held: Bool?; var resumeDir: String? }
    private var links: [String: Link] = [:]
    private var running = false
    private var needsFollowup = false
    private var refreshWork: DispatchWorkItem?
    private var storeObserver: NSObjectProtocol?
    private var wakeObserver: NSObjectProtocol?
    private let macCalendar = MacCalendar()
    private let file = MW.mc + "/calendar-links.json"
    private init() {
        if let d = FileManager.default.contents(atPath: file) { let dec = JSONDecoder(); dec.dateDecodingStrategy = .iso8601; links = (try? dec.decode([String: Link].self, from: d)) ?? [:] }
        let dec = JSONDecoder(); dec.dateDecodingStrategy = .iso8601
        for held in CalendarHeldDirectory.manifests(Config.meetingsDir) {
            guard let manifest = try? dec.decode(CalendarHoldManifest.self, from: held.data) else { continue }
            links[manifest.eventID] = Link(dir: held.path, start: manifest.start, written: manifest.written, matters: manifest.matters,
                                           gone: false, imported: manifest.imported, pendingImported: manifest.pendingImported, held: true, resumeDir: manifest.resumeDir)
        }
    }
    private func save() { let enc = JSONEncoder(); enc.dateEncodingStrategy = .iso8601; if let d = try? enc.encode(links) { try? Paths.atomicWrite(d, to: file) } }
    static var enabled: Bool { ProcessInfo.processInfo.environment["MC_CALENDAR_FILE"] != nil || (UserDefaults.standard.bool(forKey: "calendar.enabled") && MacCalendar.granted) }
    var heldCount: Int { CalendarHeldDirectory.count(Config.meetingsDir) }
    var heldDirectory: String { CalendarHeldDirectory.root(Config.meetingsDir) }
    func openHeldDirectory() { CalendarHeldDirectory.open(Config.meetingsDir) }
    var healthText: String {
        if ProcessInfo.processInfo.environment["MC_CALENDAR_FILE"] != nil { return "Test calendar source active." }
        switch EKEventStore.authorizationStatus(for: .event) {
        case .notDetermined:
            return "Prepare meetings from the Calendar app. Mimeet reads it only after you click Use My Calendar."
        case .denied, .restricted, .writeOnly:
            return "Mac Calendar access is unavailable. Allow Mimeet under System Settings › Privacy & Security › Calendars, then try again."
        case .fullAccess:
            guard UserDefaults.standard.bool(forKey: "calendar.enabled") else { return "Access is granted, but calendar preparation is off." }
            let count = macCalendar.sourceCount ?? 0
            let checked = macCalendar.lastReadAt.map(Self.clockTime) ?? "not checked yet"
            return count == 0
                ? "No calendars are available from the Mac Calendar app. Add or sync an account there, then refresh."
                : "Connected to \(count) Mac Calendar calendar\(count == 1 ? "" : "s") · last checked \(checked)."
        @unknown default:
            return "Mac Calendar access could not be confirmed. Check System Settings › Privacy & Security › Calendars."
        }
    }
    var accessFeedback: String? { calendarFeedback }
    private var calendarFeedback: String?
    var source: CalendarSource? {
        if let f = ProcessInfo.processInfo.environment["MC_CALENDAR_FILE"] { return FileCalendar(path: f) }
        return Self.enabled ? macCalendar : nil
    }
    func isFromCalendar(_ dir: String) -> Bool { links.values.contains { $0.dir == dir } }

    /// A real meeting: other people, or a call link. Focus blocks and reminders are not meetings.
    static func isMeeting(_ e: CalEvent) -> Bool { e.people.contains { !$0.me } || app(e.text) != "any" }
    static func app(_ t: String) -> String {
        let s = t.lowercased()
        return s.contains("zoom.us") || s.contains("zoom") ? "zoom" : s.contains("teams.microsoft") || s.contains("teams") ? "teams" : s.contains("meet.google") ? "meet" : s.contains("slack.com") || s.contains("huddle") ? "slack" : "any"
    }
    private static let mailHosts: Set<String> = ["gmail.com", "googlemail.com", "icloud.com", "me.com", "outlook.com", "hotmail.com", "yahoo.com", "yandex.ru", "mail.ru", "proton.me", "protonmail.com"]
    static func domain(_ email: String) -> String { email.split(separator: "@").last.map { String($0).lowercased() } ?? "" }
    static func org(_ email: String) -> String {
        let d = domain(email); guard !d.isEmpty, !mailHosts.contains(d) else { return "" }
        let label = d.split(separator: ".").dropLast().last.map(String.init) ?? d
        return label.prefix(1).uppercased() + label.dropFirst()
    }
    /// It matters (ready answers are worth their cost) when someone is from outside the person's own domain, or the invite carries a real agenda.
    static func matters(_ e: CalEvent) -> Bool {
        let mine = Set(e.people.filter(\.me).map { domain($0.email) }).subtracting([""])
        let outside = e.people.contains { !$0.me && !domain($0.email).isEmpty && !mine.contains(domain($0.email)) }
        let agenda = e.text.split(whereSeparator: { $0 == " " || $0 == "\n" }).filter { !$0.contains("://") }.count >= 20
        return outside || agenda
    }

    func tick() async {
        guard let src = source else { return }
        if running { needsFollowup = true; return }
        running = true; defer { running = false }
        defer { if needsFollowup { needsFollowup = false; scheduleRefresh() } }
        let now = Date(), horizon = now.addingTimeInterval(36 * 3600)
        let raw = src.events(from: now.addingTimeInterval(-600), to: horizon).filter(Self.isMeeting)
        let unique = CalendarSyncCore.uniqueIndices(ids: raw.map(\.id), revisions: raw.map(\.revision), fingerprints: raw.map(Self.fingerprint))
        let indices = CalendarSyncCore.chronological(unique, ids: raw.map(\.id), starts: raw.map(\.start))
        let evs = indices.map { raw[$0] }
        let a = AppModel.shared
        for e in evs {
            if var l = links[e.id] {
                if l.gone == true { continue }
                if l.held == true {
                    guard let resume = l.resumeDir, CalendarHeldDirectory.restore(l.dir, to: resume) else { continue }
                    l.dir = resume; l.held = false; l.resumeDir = nil; l.written = Self.mtime(resume)
                    Log.shared.event("calendar_restored", ["event": e.id])
                }
                guard FileManager.default.fileExists(atPath: l.dir) else { l.gone = true; links[e.id] = l; continue }   // the call took it, or the person deleted it
                let sm = a.setupModel(l.dir)
                if CalendarSyncCore.shouldDeferMetadataUpdate(setupRunning: sm.running) {
                    needsFollowup = true
                    Log.shared.event("calendar_sync_deferred", ["event": e.id, "reason": "setup_save_in_progress"])
                    continue
                }
                let desired = Self.importedSetup(e)
                let current = Self.importedSetup(sm.s)
                let previous = l.imported
                if let previous {
                    let merged = CalendarSyncCore.merge(current: current, previous: previous, pending: l.pendingImported, next: desired)
                    sm.s = Self.applying(merged, to: sm.s)
                } else {
                    let manuallyEdited = Self.mtime(l.dir) > l.written.addingTimeInterval(1)
                    let initial = CalendarSyncCore.initialImport(current: current, next: desired, manuallyEdited: manuallyEdited)
                    sm.s = Self.applying(initial, to: sm.s)
                }
                let setupChanged = Self.importedSetup(sm.s) != current
                let needsSave = setupChanged || l.pendingImported != nil
                if needsSave {
                    let saved = await sm.saveQuietly()
                    guard saved else {
                        let commit = CalendarSyncCore.commitImport(previous: l.imported ?? current, desired: desired, acknowledged: false)
                        l.imported = commit.baseline; l.pendingImported = commit.pending
                        links[e.id] = l
                        save()
                        continue
                    }
                    l.written = Self.mtime(l.dir)
                }
                let oldStart = l.start
                let persistedStart = CalendarSyncCore.persistedDate(e.start)
                l.start = persistedStart; l.matters = Self.matters(e)
                let commit = CalendarSyncCore.commitImport(previous: l.imported, desired: desired, acknowledged: true)
                l.imported = commit.baseline; l.pendingImported = commit.pending
                links[e.id] = l; save()
                if setupChanged || oldStart != persistedStart { Log.shared.event("calendar_moved", ["event": e.id, "metadata_changed": setupChanged]) }
                continue
            }
            var s = Setup()
            s.title = e.title.isEmpty ? "Meeting" : e.title; s.start = e.start
            s.lengthMin = Setup.lengths.min { abs($0 - Int(e.end.timeIntervalSince(e.start) / 60)) < abs($1 - Int(e.end.timeIntervalSince(e.start) / 60)) } ?? 30
            s.app = Self.app(e.text)
            s.people = e.people.filter { !$0.me }.map { Person(name: $0.name.isEmpty ? String($0.email.split(separator: "@").first ?? "") : $0.name, org: Self.org($0.email), role: "") }
            let notes = e.text.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.first { !$0.isEmpty && !$0.contains("://") } ?? ""
            s.goal = notes.isEmpty ? s.title : String(notes.prefix(200))
            // no files: the calendar never attaches files by itself (the person adds them; a search by the event's title would send
            // files nobody chose to the cloud through Ask)
            let m = Self.matters(e)
            let sm = SetupModel(dir: nil); sm.s = s
            await sm.prepare()
            guard let dir = sm.dir else { continue }
            links[e.id] = Link(dir: dir, start: CalendarSyncCore.persistedDate(e.start), written: Self.mtime(dir), matters: m, gone: nil, imported: Self.importedSetup(s), pendingImported: nil, held: false, resumeDir: nil)
            save()
            Log.shared.event("calendar_prepared", ["event": e.id, "matters": m, "files": s.materials.count])
        }
        // Absence from a bounded calendar query is ambiguous: the event may have moved beyond the horizon, or sync may be incomplete.
        // Park the preparation outside `pending` so it cannot trigger a stale pre-call brief. Keep its files recoverable.
        let ids = Set(evs.map(\.id))
        for (id, var l) in links where CalendarSyncCore.missingAction(isFuture: l.start > now, isPresent: ids.contains(id), isGone: l.gone == true, isHeld: l.held == true) == .park {
            guard FileManager.default.fileExists(atPath: l.dir) else { l.gone = true; links[id] = l; continue }
            let manifest = CalendarHoldManifest(eventID: id, resumeDir: l.dir, start: l.start, written: l.written, matters: l.matters, imported: l.imported, pendingImported: l.pendingImported)
            let encoder = JSONEncoder(); encoder.dateEncodingStrategy = .iso8601
            guard let data = try? encoder.encode(manifest), let parked = CalendarHeldDirectory.park(l.dir, meetings: Config.meetingsDir, manifest: data) else {
                Log.shared.event("calendar_hold_failed", ["event": id])
                continue
            }
            l.resumeDir = l.dir; l.dir = parked; l.held = true; links[id] = l
            Log.shared.event("calendar_held", ["event": id])
        }
        // an event that left the calendar window in the past needs no link any more (otherwise the list only grows)
        for (id, l) in links where !ids.contains(id) && l.start <= now.addingTimeInterval(-86_400) && l.held != true { links[id] = nil }
        save(); a.refresh(force: true)
    }
    static func mtime(_ dir: String) -> Date { ((try? FileManager.default.attributesOfItem(atPath: dir + "/setup.json"))?[.modificationDate] as? Date) ?? .distantPast }

    private static func importedSetup(_ s: Setup) -> ImportedSetup {
        ImportedSetup(title: s.title, start: CalendarSyncCore.persistedDate(s.start), lengthMin: s.lengthMin, app: s.app,
                      people: s.people.map { ImportedPerson(name: $0.name, org: $0.org, role: $0.role) }, goal: s.goal)
    }
    private static func applying(_ values: ImportedSetup, to setup: Setup) -> Setup {
        var result = setup
        result.title = values.title; result.start = values.start; result.lengthMin = values.lengthMin
        result.app = values.app; result.people = values.people.map { Person(name: $0.name, org: $0.org, role: $0.role) }
        result.goal = values.goal
        return result
    }
    private static func importedSetup(_ e: CalEvent) -> ImportedSetup {
        let length = Setup.lengths.min { abs($0 - Int(e.end.timeIntervalSince(e.start) / 60)) < abs($1 - Int(e.end.timeIntervalSince(e.start) / 60)) } ?? 30
        let ppl = e.people.filter { !$0.me }.map { p in
            ImportedPerson(name: p.name.isEmpty ? String(p.email.split(separator: "@").first ?? "") : p.name, org: Self.org(p.email), role: "")
        }
        let notes = e.text.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.first { !$0.isEmpty && !$0.contains("://") } ?? ""
        return ImportedSetup(title: e.title.isEmpty ? "Meeting" : e.title, start: CalendarSyncCore.persistedDate(e.start), lengthMin: length, app: Self.app(e.text), people: ppl,
                             goal: notes.isEmpty ? (e.title.isEmpty ? "Meeting" : e.title) : String(notes.prefix(200)))
    }
    private static func fingerprint(_ e: CalEvent) -> String {
        [e.title, isoString(e.start), isoString(e.end), e.text, e.people.map { "\($0.name)|\($0.email)|\($0.me)" }.joined(separator: ";")].joined(separator: "\u{1f}")
    }

    private var timer: Timer?
    func start() {
        guard timer == nil else { return }
        storeObserver = NotificationCenter.default.addObserver(forName: .EKEventStoreChanged, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.scheduleRefresh() }
        }
        wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.scheduleRefresh() }
        }
        timer = Timer.scheduledTimer(withTimeInterval: 600, repeats: true) { _ in Task { @MainActor in await CalendarPrep.shared.tick() } }
        DispatchQueue.main.asyncAfter(deadline: .now() + 5) { Task { @MainActor in await CalendarPrep.shared.tick() } }
    }
    private func scheduleRefresh() {
        refreshWork?.cancel()
        let work = DispatchWorkItem { [weak self] in Task { @MainActor in await self?.tick() } }
        refreshWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 2, execute: work)
    }
    /// "Use my calendar": macOS asks once; on yes, every meeting from now on is prepared by itself.
    func turnOn() async -> Bool {
        let ok = await macCalendar.requestAccess()
        UserDefaults.standard.set(ok, forKey: "calendar.enabled")
        calendarFeedback = ok ? nil : "Mimeet could not access Mac Calendar. Allow it under System Settings › Privacy & Security › Calendars, then try again."
        if ok { await tick() }
        return ok
    }
    private static func clockTime(_ date: Date) -> String { let f = DateFormatter(); f.dateFormat = "HH:mm"; return f.string(from: date) }
}

/// Promises onto the person's Reminders, one OK each. The due day comes from the notes, which know the day of the call; notes without
/// one leave the promise's own words ("by Friday"), and those mean a day only on the day they were said. macOS asks once. Test builds write to MC_REMINDERS_FILE instead of the real Reminders.
enum Reminders {
    struct Due: Equatable { var date: Date; var allDay: Bool }
    /// `day`: "YYYY-MM-DD" from the notes. `words`: the promise's own. `meeting`: when the call was, nil for now.
    static func due(day: String?, words: String?, meeting: Date?, now: Date = Date()) -> Due? {
        if let day {
            let parts = day.split(separator: "-").compactMap { Int($0) }
            if parts.count == 3, let date = Calendar.current.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2])) { return Due(date: date, allDay: true) }
        }
        guard Calendar.current.isDate(meeting ?? now, inSameDayAs: now), let w = words, !w.isEmpty,
              let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.date.rawValue),
              let date = detector.firstMatch(in: w, range: NSRange(w.startIndex..., in: w))?.date else { return nil }
        return Due(date: date, allDay: false)
    }
    static let noAccess = "Mimeet has no access to Reminders. Allow it in System Settings \u{203A} Privacy & Security \u{203A} Reminders."
    static let notSaved = "The reminder could not be saved. Open Reminders, then try again."
    static func key(_ dir: String, _ i: Int) -> String { "reminder.\((dir as NSString).lastPathComponent).\(i)" }
    static func added(_ dir: String, _ i: Int) -> Bool { UserDefaults.standard.bool(forKey: key(dir, i)) }
    /// Adds a promise of the notes: `action` as after.json keeps it, `call` as call.json does.
    @MainActor static func add(action: [String: Any], call: [String: Any], dir: String, index: Int) async -> String? {
        await add(action["what"] as? String ?? "", day: action["due"] as? String, words: action["when"] as? String, meeting: isoDate(call["started_at"] as? String), dir: dir, index: index)
    }
    /// Adds the promise; nil when it is in Reminders, else what happened and what to do.
    @MainActor private static func add(_ title: String, day: String?, words: String?, meeting: Date?, dir: String, index: Int) async -> String? {
        let d = due(day: day, words: words, meeting: meeting)
        // words that name no day by now still go along, as they were said
        let said = d == nil ? words.flatMap { $0.isEmpty ? nil : $0 } : nil
        if let f = ProcessInfo.processInfo.environment["MC_REMINDERS_FILE"] {
            let line = JSONLine.encode(["title": title, "due": d.map { isoString($0.date) as Any } ?? NSNull(), "all_day": d?.allDay ?? false, "said": said.map { $0 as Any } ?? NSNull()]) + "\n"
            if let h = FileHandle(forWritingAtPath: f) { h.seekToEndOfFile(); h.writeSafely(Data(line.utf8)); try? h.close() }
            else if !FileManager.default.createFile(atPath: f, contents: Data(line.utf8)) { return notSaved }   // a file that cannot be made stands for Reminders that refuse
            UserDefaults.standard.set(true, forKey: key(dir, index)); return nil
        }
        let s = EKEventStore()
        guard (try? await s.requestFullAccessToReminders()) == true else { return noAccess }
        guard let cal = s.defaultCalendarForNewReminders() else { return notSaved }
        let r = EKReminder(eventStore: s); r.title = title; r.calendar = cal; r.notes = said
        if let d { r.dueDateComponents = Calendar.current.dateComponents(d.allDay ? [.year, .month, .day] : [.year, .month, .day, .hour, .minute], from: d.date) }
        do { try s.save(r, commit: true); UserDefaults.standard.set(true, forKey: key(dir, index)); return nil } catch {
            Log.shared.event("reminder_not_saved", ["error": "\(error)"]); return notSaved
        }
    }
}
