// The meeting window's live stream: `copilot attach --follow --since <seq> --epoch <epoch> --client window` as a child, its
// JSON lines: a snapshot per engine epoch, then
// messages in seq order; a gap or a new epoch takes a fresh snapshot. Page commands go down the child's stdin.
// `--client window` keeps this reader out of the engine's overlay_up (the bar's must-warn fallback stays right).
import CopilotKit
import Foundation

struct LiveCard: Identifiable {
    let id: String
    var cls = "answer", tier: String? = nil, state = "unchecked"
    var askedBy: [String: Any] = [:]
    var question = "", lead = "", text = ""
    var options: [[String: Any]] = []
    var sources: [[String: Any]] = []
    var shownAt = Date()
    var deeper: [String: Any]? = nil
    var answer = "", say = ""             // an ask card explains (answer) and may offer one line to say aloud (say)
    var filesNote = ""                    // which of the meeting's files the answer comes from
    // A stable card: text on screen is never rewritten under the person's eyes. The first lead shown is the main line;
    // a later, different lead goes below as another option; a deeper answer is added as "More"; doubt is a mark, not a swap.
    var mainLine = ""
    var laterLeads: [String] = []
    var withdrawnAt: Date? = nil, withdrawnWhy = "", replaceable = false
    var check = "", checkWhy = ""          // the independent check: ok | unbacked_about_owner | contradicts_files | likely_wrong
    var basis = ""                         // what the answer rests on: files | knowledge | mixed
    var checkBad: Set<String> = []         // the lines the check named: struck through on the card, never removed
    var seenAt = Date()                    // when this window first showed it (the fade counts from here, not from the engine)
    /// The main line holds a fact the check could not confirm: one quiet word beside it, the text is never changed.
    var unverified: Bool { !mainLine.isEmpty && (checkBad.contains(mainLine) || ["unbacked_about_owner", "contradicts_files", "likely_wrong", "unavailable"].contains(check)) }
}
struct TLine: Identifiable {
    /// the channel of a line Mimeet said itself: that the call is recorded and translated by an AI voice (engine, voice/notice.ts)
    static let notice = "notice"
    let id: String; var who: String; let channel: String; let text: String; let t: Date; var voice: Int? = nil; var label: String = ""
    /// which speech route wrote it: "cloud" (the main service), "standby" (the backup service), "local" or "gap" (this Mac)
    var source: String = ""   // voice: the speaker row it belongs to (MWSpeakers)
    /// when its words began (an older engine sends none: then when it arrived); lines are ordered and timed by it
    var start: Date? = nil
    /// who said which part of a line of the microphone, when several people share it (MWRoom)
    var parts: [RoomPart] = []
    /// the language it was said in, as the speech service names it; empty when it did not say
    var lang: String = ""
    var at: Date { start ?? t }
    /// Where a line goes in a transcript ordered by when it was said: after the last line that began no later (the person's
    /// finals can arrive 3-4 s after the other's and would otherwise land after later lines)
    static func insert(_ line: TLine, into lines: inout [TLine]) {
        var i = lines.count; while i > 0, lines[i - 1].at > line.at { i -= 1 }
        lines.insert(line, at: i)
    }
}
/// The words being said right now on one side, until their line comes
struct Speaking: Equatable { let text: String; let start: Date; let seen: Date }
/// The talk key: listening while held, then what was heard and what it became.
/// The files Ask reads in this meeting, as the engine reports them (`meeting_files`).
struct MeetingFiles: Equatable {
    var ready: [String] = [], reading: [String] = [], unreadable: [String] = []
    init() {}
    init(_ m: [String: Any]) {
        func list(_ key: String) -> [String] { (m[key] as? [Any] ?? []).map { liveText($0) }.filter { !$0.isEmpty } }
        ready = list("ready"); reading = list("reading"); unreadable = list("unreadable")
    }
    var isEmpty: Bool { ready.isEmpty && reading.isEmpty && unreadable.isEmpty }
    /// Two names, then how many more: the line stays one line.
    static func names(_ files: [String]) -> String {
        files.prefix(2).joined(separator: ", ") + (files.count > 2 ? " and \(files.count - 2) more" : "")
    }
}
struct TalkKey { var state: String; var text: String; var command: String; var at: Date }

@MainActor final class LiveStream: ObservableObject {
    @Published var connected = false
    @Published var problem = ""
    @Published var callDir: String? = nil
    @Published var callApp = ""
    @Published var transcript: [TLine] = []
    /// the people at the microphone, when several share it
    @Published var room = Room()
    /// the words being said now, by side ("mic", "remote"): shown under the transcript until the final line replaces them
    @Published var speaking: [String: Speaking] = [:]
    @Published var cards: [String: LiveCard] = [:]
    let meters = Meters()                         // each side's loudness for the speaker rows (engine 'levels', MWSpeakers.swift)
    @Published var spend: [String: Any]? = nil   // the call's spend by model and speech service (engine 'spend', every 5 s when it changed)
    @Published var people: [[String: Any]] = []
    @Published var peopleTotal = 0
    @Published var peopleNextOffset: Int? = nil
    @Published var namesHeard: [String] = []              // names said in this call, offered when the person names a voice
    @Published var faults: [String: [String: Any]] = [:]
    var faultSince: [String: Date] = [:]
    @Published var catchUp: [String] = []
    /// Files added during the call: what the engine indexed, said under Ask for a while.
    /// What is off in a call for want of a key (the engine snapshot's `capabilities.lines`)
    @Published var capabilityLines: [String] = []
    @Published var meetingFiles = MeetingFiles()
    @Published var catchUpAt: Date? = nil
    @Published var talkKey: TalkKey? = nil
    private var activeCallID = ""
    /// The Ask field's text (kept here so the test seam can type into it), line breaks kept. No length limit for a question; only a
    /// guard against pasting a whole document by accident (40,000 characters, about ten pages).
    @Published var askDraft = ""
    /// bumped to put the cursor in the Ask box (the test seam; a click does the same)
    @Published var focusAsk = 0
    func submitAsk() { let t = askDraft.trimmingCharacters(in: .whitespacesAndNewlines); guard !t.isEmpty else { return }; send(["cmd": "ask", "text": String(t.prefix(40_000))]); askDraft = "" }
    /// The answer card's text size, 0.8–1.4 of the type scale (MWViews TS); kept in config.json window.text_scale.
    @Published var textScale: Double = min(1.4, max(0.8, Config.section("window")["text_scale"] as? Double ?? 1))
    func setTextScale(_ v: Double) {
        textScale = (min(1.4, max(0.8, v)) * 10).rounded() / 10
        do { try Config.set("window", "text_scale", textScale) } catch { Log.shared.event("window_config_failed", ["key": "window.text_scale"]) }
    }
    var onCall: ((String?) -> Void)?
    private var epoch = "", seq = 0
    var streamPosition: (epoch: String, seq: Int) { (epoch, seq) }   // for the test seam: a fed snapshot keeps the live stream in step
    private var proc: Process?, stdin: FileHandle?
    private var wanted = false, backoff = 1.0
    private var buf = Data()
    private var lastPing = Date()
    private var watchdog: Timer?

    func start() {
        guard !wanted else { return }
        wanted = true; spawn()
        watchdog = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.checkAlive() } }
    }
    func stop() { wanted = false; watchdog?.invalidate(); watchdog = nil; proc?.terminate(); proc = nil; stdin = nil; connected = false }   // the old child's pipe is gone with it

    func send(_ cmd: [String: Any]) {
        guard let h = stdin else { problem = "Not connected to Mimeet: the command was not sent"; return }
        guard h.writeSafely(Data((JSONLine.encode(cmd) + "\n").utf8)) else {
            problem = "Not connected to Mimeet: the command was not sent"; Log.shared.event("window_cmd_failed", ["cmd": cmd["cmd"] as? String ?? ""]); return }
        Log.shared.event("window_cmd", ["cmd": cmd["cmd"] as? String ?? ""])
    }

    private func checkAlive() {
        // the engine pings every second; 8 s of silence means a stuck stream: start a new one (overlay: liveness). The new child gets
        // its own 8 s, so an engine that stays silent restarts the child once per window, not every second (which would lose the controls
        // it is holding)
        if connected && Date().timeIntervalSince(lastPing) > 8 { lastPing = Date(); restart(fresh: false) }
    }
    private func restart(fresh: Bool) { if fresh { seq = 0; epoch = "" }; let p = proc; proc = nil; stdin = nil; p?.terminate(); if wanted { spawnLater(0.05) } }
    private func spawnLater(_ s: Double) { DispatchQueue.main.asyncAfter(deadline: .now() + s) { [weak self] in MainActor.assumeIsolated { self?.spawn() } } }
    private func spawn() {
        guard wanted, proc == nil else { return }
        let p = Process(); p.executableURL = URL(fileURLWithPath: MW.bin)
        p.arguments = ["attach", "--follow", "--since", String(seq), "--epoch", epoch.isEmpty ? "none" : epoch, "--client", "window"]
        let out = Pipe(), inp = Pipe(); p.standardOutput = out; p.standardInput = inp; p.standardError = FileHandle.nullDevice
        out.fileHandleForReading.readabilityHandler = PipeReadability.handler(onData: { [weak self] d in
            // the main queue keeps the chunks in order (a Task per chunk would not promise that)
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.feed(d) } }
        })
        p.terminationHandler = { [weak self] pr in
            let code = pr.terminationStatus
            DispatchQueue.main.async { MainActor.assumeIsolated {
                guard let self, self.proc === pr else { return }
                self.proc = nil; self.stdin = nil; self.connected = false
                self.problem = code == 2 ? "Mimeet is not running in the background: open Mimeet again" : ""
                if self.wanted { self.spawnLater(self.backoff); self.backoff = min(self.backoff * 2, 5) }
            } }
        }
        do { try p.run(); proc = p; stdin = inp.fileHandleForWriting }
        catch { problem = "Mimeet is not installed (\(MW.bin))"; spawnLater(5) }
    }
    private func feed(_ d: Data) {
        buf.append(d)
        while let i = buf.firstIndex(of: 0x0A) {
            let line = buf[buf.startIndex..<i]; buf.removeSubrange(buf.startIndex...i)
            if let s = String(data: line, encoding: .utf8), let m = JSONLine.decode(Substring(s)) { handle(m) }
        }
    }
    /// Stream text is untrusted: direction overrides are stripped (they could reorder "(a guess)" around them).
    func str(_ v: Any?) -> String {
        let s = (v as? String) ?? (v as? NSNumber).map { $0.stringValue } ?? ""
        return s.replacingOccurrences(of: "[\u{202A}-\u{202E}\u{2066}-\u{2069}\u{200E}\u{200F}]", with: "", options: .regularExpression)
    }
    private func objs(_ v: Any?) -> [[String: Any]] { (v as? [Any] ?? []).compactMap { $0 as? [String: Any] } }
    private func resetCallState() {
        voiceMarks = [:]; meetingFiles = MeetingFiles(); offer = nil; offerClosed = []; habit = nil
        transcript = []; room = Room(); cards = [:]; people = []; peopleTotal = 0; peopleNextOffset = nil; namesHeard = []; spend = nil
        catchUp = []; catchUpAt = nil; talkKey = nil; meters.reset()
        voiceOut = nil; speakLang = "en"; listenLang = nil; activeCallID = "" // a call starts in the person's own voice
    }

    func handle(_ m: [String: Any]) {
        // loudness bars and who-is-who carry no seq and change no card: they skip the ordering and the card pass (ten a second)
        if m["type"] as? String == "levels" { if str(m["epoch"]) == epoch || epoch.isEmpty { meters.add(m) }; return }
        if m["type"] as? String == "speakers" { if str(m["epoch"]) == epoch || epoch.isEmpty { meters.speakers(m) }; return }
        handleOne(m)
    }
    private func handleOne(_ m: [String: Any]) {
        let type = m["type"] as? String ?? ""
        if type == "hello" { connected = true; problem = ""; backoff = 1; return }
        // the ping comes every second: an equal assignment would still redraw every observer
        if type == "ping" { lastPing = Date(); if !connected { connected = true }; if let e = m["epoch"] as? String, !epoch.isEmpty, e != epoch { restart(fresh: true) }; return }
        if type == "snapshot" { applySnapshot(m); return }
        // capture's voice state and the attach child's control results carry no engine sequence: they are applied before its gate
        if LiveStream.voiceTypes.contains(type) { handleVoice(type, m); return }
        if let s = (m["seq"] as? NSNumber)?.intValue {
            if str(m["epoch"]) != epoch { restart(fresh: true); return }      // a new engine: take its snapshot
            if s <= seq { return }                                             // a duplicate after a replay
            if s > seq + 1 { restart(fresh: true); return }                    // a lost message: resync
            seq = s
        }
        let id = str(m["hint_id"])
        switch type {
        case "call":
            let c = m["call"] as? [String: Any]
            let dir = c?["dir"] as? String
            let callID = str(c?["call_id"])
            if dir != callDir || (!callID.isEmpty && !activeCallID.isEmpty && callID != activeCallID) { resetCallState(); restoreVoiceState() }
            callDir = dir; callApp = appName(c?["app"] as? String)
            activeCallID = callID
            if let dir { backfill(dir) }
            onCall?(dir)
        case "card_show":
            if var old = cards[id], old.withdrawnAt == nil {
                let new = card(m); old.state = new.state; old.tier = new.tier ?? old.tier; old.options = new.options.isEmpty ? old.options : new.options
                if !new.lead.isEmpty { old.lead = new.lead; freeze(&old, new.lead) }
                if !new.answer.isEmpty { old.answer = new.answer }; if !new.say.isEmpty { old.say = new.say }
                cards[id] = old
            } else { cards[id] = card(m) }
        case "card_update":
            let f = str(m["field"])
            guard var c = cards[id] else { break }
            switch f {
            case "lead":
                c.lead = str(m["value"])
                freeze(&c, c.lead)
            case "question": c.question = str(m["value"])
            case "files_note": c.filesNote = str(m["value"])
            case "answer": c.answer = str(m["value"]); case "say": c.say = str(m["value"])
            case "options": c.options = m["value"] as? [[String: Any]] ?? []; case "state": c.state = str(m["value"])
            case "check": let v = m["value"] as? [String: Any] ?? [:]; c.check = str(v["verdict"]); c.checkWhy = str(v["why"]); c.checkBad = Set((v["bad"] as? [Any] ?? []).map { str($0) })
            case "basis": c.basis = str(m["value"])
            default: break }
            cards[id] = c
        case "card_state":
            let st = str(m["state"])
            if ["withdrawn", "dismissed", "failed", "no_t1"].contains(st) { cards[id] = nil } else { cards[id]?.state = st }
        case "voice_mark": noteVoiceMark(m)
        case "catch_up": catchUp = (m["bullets"] as? [Any] ?? []).map { str($0) }.filter { !$0.isEmpty }; catchUpAt = Date()
        case "meeting_files": meetingFiles = MeetingFiles(m)
        case "ptt": talkKey = TalkKey(state: str(m["state"]), text: str(m["text"]), command: str(m["command"]), at: Date())
        case "deeper":
            var d = m; d["opener"] = str(m["opener"]); d["points"] = objs(m["points"]).map { var p = $0; p["text"] = str($0["text"]); return p }
            d["answer"] = str(m["answer"]); d["say"] = str(m["say"])
            cards[id]?.deeper = d
        case "spend": spend = m
        case "people":
            people = m["people"] as? [[String: Any]] ?? []
            peopleTotal = max(people.count, (m["people_total"] as? NSNumber)?.intValue ?? (m["total"] as? NSNumber)?.intValue ?? people.count)
            peopleNextOffset = (m["people_next_offset"] as? NSNumber)?.intValue ?? (m["next_offset"] as? NSNumber)?.intValue
        case "names_heard": namesHeard = (m["names"] as? [Any] ?? []).map { str($0) }.filter { !$0.isEmpty }
        case "fault":
            let dep = str(m["dep"]), st = str(m["state"])
            if (faults[dep]?["state"] as? String) != st { faultSince[dep] = Date() }   // how long speech has been on the backup
            faults[dep] = ["state": st, "reason": str(m["reason"]), "detail": str(m["detail"])]   // detail: why a service is not carrying the side
        case "transcript":
            let segId = str(m["seg_id"])
            var line = TLine(id: segId, who: str(m["who"]), channel: str(m["channel"]), text: str(m["text"]), t: Date(timeIntervalSince1970: ((m["t"] as? NSNumber)?.doubleValue ?? Date().timeIntervalSince1970 * 1000) / 1000), voice: (m["voice"] as? NSNumber)?.intValue, label: str(m["label"]), source: str(m["source"]),
                             start: (m["start"] as? NSNumber).map { Date(timeIntervalSince1970: $0.doubleValue / 1000) })
            line.lang = str(m["lang"])
            if let i = transcript.firstIndex(where: { $0.id == segId }) { line.parts = transcript[i].parts; transcript[i] = line } else { TLine.insert(line, into: &transcript) }
            refreshOffer()
            speaking[line.channel] = nil
            if transcript.count > 3000 { transcript.removeFirst(transcript.count - 3000) }
        case "transcript_metadata":                               // a line's timing and speaker, known only after the line itself came
            if let i = transcript.firstIndex(where: { $0.id == str(m["seg_id"]) }) {
                var line = transcript[i]
                if let start = m["start"] as? NSNumber { line.start = Date(timeIntervalSince1970: start.doubleValue / 1000) }
                if !str(m["label"]).isEmpty { line.label = str(m["label"]) }
                if !str(m["who"]).isEmpty { line.who = str(m["who"]) }
                if !str(m["lang"]).isEmpty { line.lang = str(m["lang"]) }
                transcript.remove(at: i); TLine.insert(line, into: &transcript)
                refreshOffer()
            }
        case "room": room = Room(m)
        case "room_line":
            if let i = transcript.firstIndex(where: { $0.id == str(m["seg_id"]) }) { transcript[i].parts = RoomPart.list(m["parts"]) }
        case "speaking":
            let ch = str(m["channel"]), text = str(m["text"])
            if text.isEmpty { speaking[ch] = nil }
            else { speaking[ch] = Speaking(text: text, start: (m["start"] as? NSNumber).map { Date(timeIntervalSince1970: $0.doubleValue / 1000) } ?? Date(), seen: Date()) }
        case "speaker_named":                                     // a name heard later: this speaker's earlier lines get it too
            let l = str(m["label"]), n = str(m["name"])
            if !l.isEmpty, !n.isEmpty { for i in transcript.indices where transcript[i].label == l { transcript[i].who = n } }
        case "transcript_voice":                                   // a voice print reached a line after it was shown
            if let i = transcript.firstIndex(where: { $0.id == str(m["seg_id"]) }) {
                let v = (m["voice"] as? NSNumber)?.intValue; transcript[i].voice = v
                // the same person's lines that no print reached yet take its voice too: one name per voice
                let l = transcript[i].label
                if let v, l.hasPrefix("p") { for k in transcript.indices where transcript[k].label == l && transcript[k].voice == nil { transcript[k].voice = v } }
            }
        case "speaker_relinked":                                   // a voice's first lines, written before it was linked, are that person's
            relink(from: str(m["from"]), to: str(m["to"]), name: str(m["name"]))
        default: break
        }
    }
    private func card(_ m: [String: Any], fromSnapshot: Bool = false) -> LiveCard {
        var c = LiveCard(id: str(m["hint_id"]))
        c.cls = str(m["class"]).isEmpty ? "answer" : str(m["class"]); c.tier = m["tier"] as? String; c.state = str(m["state"])
        c.askedBy = m["asked_by"] as? [String: Any] ?? [:]; c.question = str(m["question"]); c.lead = str(m["lead"]); c.text = str(m["text"]); c.answer = str(m["answer"]); c.say = str(m["say"]); c.filesNote = str(m["files_note"])
        c.options = m["options"] as? [[String: Any]] ?? []; c.sources = m["sources"] as? [[String: Any]] ?? []
        if let ms = (m["shown_at"] as? NSNumber)?.doubleValue { c.shownAt = Date(timeIntervalSince1970: ms / 1000) }
        if let v = m["check"] as? [String: Any] { c.check = str(v["verdict"]); c.checkWhy = str(v["why"]); c.checkBad = Set((v["bad"] as? [Any] ?? []).map { str($0) }) }
        c.basis = str(m["basis"])
        freeze(&c, c.lead)
        return c
    }
    private func applySnapshot(_ m: [String: Any]) {
        epoch = str(m["epoch"]); seq = (m["seq"] as? NSNumber)?.intValue ?? 0; connected = true; lastPing = Date(); problem = ""
        let c = m["call"] as? [String: Any]; let dir = c?["dir"] as? String; let callID = str(c?["call_id"])
        if dir != callDir || (!callID.isEmpty && !activeCallID.isEmpty && callID != activeCallID) { resetCallState(); restoreVoiceState() }
        callDir = dir; callApp = appName(c?["app"] as? String)
        activeCallID = callID
        capabilityLines = (m["capabilities"] as? [String: Any])?["lines"] as? [String] ?? []
        // a snapshot (a resync, or a window opened mid-call) never rewrites a card on screen: the frozen main
        // line, later replies, the check's mark, the deeper answer and the pin stay; cards it no longer lists go, except the held one
        let before = cards; cards = [:]
        let snapshotRows = m["cards"] as? [[String: Any]] ?? []
        spend = m["spend"] as? [String: Any]
        for mark in m["voice_marks"] as? [[String: Any]] ?? [] { noteVoiceMark(mark) }
        for x in snapshotRows + [m["card"] as? [String: Any]].compactMap({ $0 }) {
            var k = card(x, fromSnapshot: true); guard !k.id.isEmpty else { continue }
            if let old = before[k.id] { let fresh = k
                k = old; k.state = fresh.state; if !fresh.options.isEmpty { k.options = fresh.options }; if k.check.isEmpty { k.check = fresh.check; k.checkBad = fresh.checkBad }
                if !fresh.answer.isEmpty { k.answer = fresh.answer; k.filesNote = fresh.filesNote }; if !fresh.say.isEmpty { k.say = fresh.say }
                if k.mainLine.isEmpty && !fresh.mainLine.isEmpty {
                    k.lead = fresh.lead; k.mainLine = fresh.mainLine
                } else if !fresh.lead.isEmpty && fresh.lead != k.mainLine && !k.laterLeads.contains(fresh.lead) { k.laterLeads.append(fresh.lead) }
            }
            cards[k.id] = k
        }
        people = m["people"] as? [[String: Any]] ?? []
        peopleTotal = max(people.count, (m["people_total"] as? NSNumber)?.intValue ?? people.count)
        peopleNextOffset = (m["people_next_offset"] as? NSNumber)?.intValue
        namesHeard = ((m["names_heard"] as? [String: Any])?["names"] as? [Any] ?? m["names_heard"] as? [Any] ?? []).map { str($0) }.filter { !$0.isEmpty }
        faults = m["fault_matrix"] as? [String: [String: Any]] ?? [:]
        // What a window opened mid-call needs at once (a snapshot is not news: nothing of it waits for the 20 s pace)
        // the engine keeps the last message of each kind under `live` (each exactly as sent); top-level keys are read too
        let lv = m["live"] as? [String: Any] ?? [:], pick = { (k: String) in lv[k] ?? m[k] }
        if let dir { backfill(dir) }
        room = (pick("room") as? [String: Any]).map { Room($0) } ?? Room()
        meetingFiles = (pick("meeting_files") as? [String: Any]).map { MeetingFiles($0) } ?? MeetingFiles()
        // a window opened mid-call: lines read back from the log still carry the labels they were written with
        if let r = pick("speaker_relinks") as? [String: Any], let map = r["map"] as? [String: String] {
            let names = r["names"] as? [String: String] ?? [:]
            for (from, to) in map { relink(from: from, to: to, name: names[to] ?? "") }
        }
        onCall?(dir)
    }
    /// One name per voice: the lines a voice said before it was linked to a person move to that person,
    /// with its name and its voice row.
    private func relink(from: String, to: String, name: String) {
        guard !from.isEmpty, !to.isEmpty else { return }
        let v = transcript.first(where: { $0.label == to && $0.voice != nil })?.voice
        for k in transcript.indices where transcript[k].label == from {
            transcript[k].label = to; if !name.isEmpty { transcript[k].who = name }; if transcript[k].voice == nil { transcript[k].voice = v }
        }
    }
    /// A window opened mid-call reads what was said so far from the call's own log; the stream's lines then replace these by seg_id.
    private func backfill(_ dir: String) {
        let have = Set(transcript.map(\.id)), saved = Transcript.read(dir)
        // who said a line may have been told while this window was not connected
        let parts = Dictionary(saved.filter { !$0.parts.isEmpty }.map { ($0.id, $0.parts) }) { _, new in new }
        for i in transcript.indices { if let p = parts[transcript[i].id], p != transcript[i].parts { transcript[i].parts = p } }
        let old = saved.filter { !have.contains($0.id) }
        if !old.isEmpty { transcript = (old + transcript).sorted { $0.t < $1.t } }
    }
    /// The first lead a card shows becomes its main line and is never rewritten; a different later lead becomes an option.
    private func freeze(_ c: inout LiveCard, _ lead: String) {
        guard !lead.isEmpty else { return }
        if c.replaceable { c.mainLine = lead; c.withdrawnAt = nil; c.replaceable = false; return }   // the struck prepared reply's replacement
        if c.mainLine.isEmpty { c.mainLine = lead }
        else if lead != c.mainLine && !c.laterLeads.contains(lead) { c.laterLeads.append(lead) }
    }
    /// Voice translation in this call as capture reports it (`voice_control`, through the attach child); nil outside a call.
    @Published var voiceOut: VoiceOutState? = nil
    /// The targets each lane last asked capture for, as the menus mark them.
    @Published var speakLang: String = "en"
    @Published var listenLang: String? = nil
    /// Both menus' options: the route resolver's dated snapshot, as capture publishes it.
    @Published var voiceTargets: [TargetOption] = []
    @Published var voiceTargetsReceived = false
    /// A switch sent to capture and not yet audible: lane → requested target. The menu names a target only once it is heard.
    @Published var voicePending: [VoiceLane: String] = [:]
    /// The last voice control that did not apply, in the person's words.
    @Published var voiceNotice: String? = nil
    @Published var voiceCaptureLinked = true
    /// What a transcript line says about its spoken translation: line id → mark.
    @Published var voiceMarks: [String: VoiceMark] = [:]
    /// The other side speaks another language and the person does not hear it, or is not heard in it: what one click would turn on.
    @Published var offer: TranslationOffer? = nil
    /// The directions the person has already decided on in this call: they are not offered again.
    private var offerClosed: Set<VoiceLane> = []
    /// The person's languages, read from the settings once a call and again after they choose.
    private var habit: TranslationHabit?? = nil
    var voiceStateRevision: Int = -1
    var voiceStateIdentity = ""
    private var voiceEnvelope: VoiceControlEnvelope? = nil
    private var voiceWords: VoiceReasonWords = VoiceReasonWords()
    /// Speak as: the person's own voice (Off).
    func setVoiceOwn() {
        voicePending[.speak] = nil
        closeOffer(.speak)
        send(["cmd": "voice_out", "value": "own"])
    }
    /// The live voice under a translation, from 0 to 1: the person's own under Speak as, the other side's under Listen as. Heard at once.
    func setLiveVolume(_ lane: VoiceLane, _ volume: Double) {
        guard voiceOut != nil else { return }
        send(["cmd": "voice_live_volume", "lane": lane.rawValue, "volume": volume])
    }
    func setSpeakLang(_ lang: String) {
        voicePending[.speak] = lang; voiceNotice = nil
        closeOffer(.speak)
        send(["cmd": "voice_out", "value": "english", "target_lang": lang])
    }
    /// Listen as: a target, or nil for the original audio.
    func setListenLang(_ lang: String?) {
        voicePending[.listen] = lang; voiceNotice = nil
        closeOffer(.listen)
        if let lang { send(["cmd": "voice_out_listen", "listen_lang": lang, "reverse": true]) }
        else { send(["cmd": "voice_out_listen", "reverse": false]) }
    }
    private func closeOffer(_ lane: VoiceLane) { offerClosed.insert(lane); refreshOffer() }
    func declineOffer(_ declined: TranslationOffer) {
        TranslationHabit.decline(declined.theirs); habit = nil
        offerClosed = Set(VoiceLane.allCases); refreshOffer()
    }
    /// The languages a direction can be switched to now, or none.
    private func offerable(_ lane: VoiceLane) -> [String] {
        guard let voiceOut, voiceCaptureLinked, voiceOut.snapshot.recording != .off, !offerClosed.contains(lane), voicePending[lane] == nil else { return [] }
        let state = voiceOut.lane(lane).state
        switch lane {
        case .speak: guard state == .own || state == .off, voiceOut.snapshot.uplink.status == .processed else { return [] }
        case .listen: guard state == .off, voiceOut.snapshot.headphones.state != .lost else { return [] }
        }
        return LanguageMenuList.tags(voiceTargets, lane: lane)
    }
    func refreshOffer() {
        let next = TranslationOffer.heard(transcript).flatMap { theirs -> TranslationOffer? in
            guard AppModel.shared.voiceReady, VoiceLane.allCases.contains(where: { !offerable($0).isEmpty }) else { return nil }
            if habit == nil { habit = .some(TranslationHabit.load()) }
            guard case .some(.some(var known)) = habit else { return nil }
            known.own.formUnion(TranslationOffer.spokenByPerson(transcript))
            return TranslationOffer.make(theirs: theirs, habit: known, free: offerable)
        }
        if next != offer { offer = next }
    }
    /// Plays a unit that was not said again, as a new unit; capture answers with the lane's state.
    func replayVoice(_ unit: VoiceUnsaid) {
        send(["cmd": "voice_replay", "lane": unit.lane.rawValue, "interval_id": unit.id])
    }
    /// The person's words for a reason code from the voice path; never the code itself.
    func voiceText(_ reason: String) -> String { voiceWords.text(reason) }

    /// What the attach child writes about voice translation, apart from the engine's numbered stream.
    static let voiceTypes: Set<String> = ["voice_control", "voice_control_result", "voice_link", "voice_reason_words"]
    private func handleVoice(_ type: String, _ m: [String: Any]) {
        switch type {
        case "voice_control":
            guard let envelope = try? VoiceWire.decode(VoiceControlEnvelope.self, fromObject: m) else {
                Log.shared.event("voice_snapshot_unreadable", [:]); return
            }
            applyVoice(envelope)
        case "voice_control_result":
            let lane = (m["lane"] as? String).flatMap(VoiceLane.init(rawValue:))
            if m["ok"] as? Bool == true { return }
            if let lane, let target = m["target"] as? String, voicePending[lane] == target { voicePending[lane] = nil }
            voiceNotice = voiceText(m["err"] as? String ?? "")
        case "voice_link":
            voiceCaptureLinked = m["capture"] as? String == "connected"
        case "voice_reason_words":
            voiceWords = VoiceReasonWords(m)
        default:
            break
        }
    }
    /// Capture's state wins over anything the engine says. An envelope applies only when it is newer for the same call and capture
    /// instance; another call or instance (or no call) starts afresh.
    private func applyVoice(_ envelope: VoiceControlEnvelope) {
        let identity = "\(envelope.callId ?? ""):\(envelope.captureInstance)"
        if identity != voiceStateIdentity {
            voiceStateIdentity = identity; voiceStateRevision = -1; voicePending = [:]; voiceNotice = nil
        }
        guard Int(envelope.stateRevision) > voiceStateRevision else { return }
        voiceStateRevision = Int(envelope.stateRevision)
        voiceEnvelope = envelope
        let snapshot = envelope.payload
        voiceOut = snapshot.callId == nil ? nil : VoiceOutState(snapshot: snapshot)
        voiceTargets = snapshot.targets; voiceTargetsReceived = true
        speakLang = snapshot.speak.requestedTarget ?? ""
        listenLang = snapshot.listen.requestedTarget
        for lane in VoiceLane.allCases {
            let state = lane == .speak ? snapshot.speak : snapshot.listen
            guard let pending = voicePending[lane] else { continue }
            if state.audibleTarget == pending {
                TranslationHabit.remember(lane, pending); habit = nil
                if lane == .speak { SpeakAsTip.done() }
            }
            if state.audibleTarget == pending || (state.pending == nil && state.requestedTarget != pending) { voicePending[lane] = nil }
        }
        SpeakAsTip.listened(snapshot.listen.counts)
        refreshOffer()
    }
    /// The engine's call bookkeeping reset the window's call state; capture's voice state is kept and shown again.
    private func restoreVoiceState() {
        guard let envelope = voiceEnvelope else { return }
        voiceStateRevision = -1
        applyVoice(envelope)
    }
    /// The engine's word on one phrase's spoken translation; no `mark` means the phrase is being played again.
    private func noteVoiceMark(_ m: [String: Any]) {
        let lines = (m["seg_ids"] as? [Any] ?? []).map { str($0) }, unit = VoiceUnsaid(m)
        guard let kind = VoiceMark.Kind(rawValue: str(m["mark"])) else {
            for id in lines where voiceMarks[id]?.unsaid?.id == unit?.id { voiceMarks[id] = nil }
            return
        }
        for id in lines { voiceMarks[id] = VoiceMark(kind: kind, reason: str(m["reason"]), unsaid: unit) }
    }
    /// A person's name for a card's asker or a Next item: the confirmed person, the identity guess, else "Someone".
    func name(_ a: [String: Any]) -> String {
        if (a["label"] as? String) == "owner" { return "You" }
        if let l = a["label"] as? String, let p = people.first(where: { ($0["label"] as? String) == l }) {
            if let n = p["person"] as? String, !n.isEmpty { return n }; if let n = p["chip"] as? String, !n.isEmpty { return n }
        }
        if let n = a["name"] as? String, !n.isEmpty { return n }
        if let l = a["label"] as? String, !l.isEmpty, l.range(of: #"^(speaker_|remote_|spk|p\d)"#, options: .regularExpression) == nil, !l.hasPrefix("pending:") { return l }
        return "Someone"
    }
}

/// A call's transcript from live/transcript.jsonl: the finals the call used (after.ts reads the same ones).
enum Transcript {
    static func read(_ dir: String) -> [TLine] {
        let rows = readJSONL(dir + "/live/transcript.jsonl")
        // a remote line's voice (engine, people/voices.ts) and, once the call ended, that voice's name (voices.json)
        var voice: [String: Int] = [:]
        for x in rows where x["kind"] as? String == "voice" { if let s = x["seg_id"] as? String, let v = (x["voice"] as? NSNumber)?.intValue { voice[s] = v } }
        var parts: [String: [RoomPart]] = [:]
        for x in rows where x["kind"] as? String == "room" { if let s = x["seg_id"] as? String { parts[s] = RoomPart.list(x["parts"]) } }
        let named = (readJSON(dir + "/voices.json")?["lines"] as? [String: String]) ?? [:]
        // what Mimeet told the other side has one line; its last row says whether they heard it
        var lastNotice: [String: Int] = [:]
        for (i, x) in rows.enumerated() where x["kind"] as? String == "notice" { if let s = x["seg_id"] as? String { lastNotice[s] = i } }
        return rows.enumerated().compactMap { i, x -> TLine? in
            let isNotice = x["kind"] as? String == "notice"
            guard isNotice ? lastNotice[x["seg_id"] as? String ?? ""] == i : x["kind"] as? String == "final", (x["used"] as? Bool) != false, let text = x["text"] as? String, !text.isEmpty else { return nil }
            let ch = x["channel"] as? String ?? ""
            let id = x["seg_id"] as? String ?? UUID().uuidString
            var who = x["who"] as? String ?? ""
            if ch == "mic" { who = "You" } else if let n = named[id] { who = n } else if who.isEmpty || who == "Remote" || who.range(of: #"^(speaker_|spk|remote)"#, options: .regularExpression) != nil { who = "Them" }
            let t = Date(timeIntervalSince1970: ((x["t_ms"] as? NSNumber)?.doubleValue ?? 0) / 1000)
            let start = (x["start_ms"] as? NSNumber).map { Date(timeIntervalSince1970: $0.doubleValue / 1000) }
            return TLine(id: id, who: who, channel: ch, text: text, t: t, voice: ch == "mic" ? nil : voice[id], source: x["source"] as? String ?? "", start: start, parts: ch == "mic" ? parts[id] ?? [] : [], lang: x["lang"] as? String ?? "")
        }.enumerated().sorted { ($0.element.at, $0.offset) < ($1.element.at, $1.offset) }.map(\.element)   // in the order it was said
    }
}

/// Voice translation in one call as capture reports it.
struct VoiceOutState: Equatable {
    let snapshot: VoiceSnapshot
    /// "on" during a call; the header shows the menus only then.
    var state: String { snapshot.callId == nil ? "stopped" : "on" }
    var speakLang: String { snapshot.speak.audibleTarget ?? "" }
    var listenLang: String? { snapshot.listen.audibleTarget }
    func lane(_ lane: VoiceLane) -> LaneSnapshot { lane == .speak ? snapshot.speak : snapshot.listen }
}

/// A unit translation produced but did not say (main forwards it from the voice worker), played again from its line.
struct VoiceUnsaid: Identifiable, Equatable {
    let id: String
    let lane: VoiceLane
    let reason: String
    /// The notice on this line, to be said again.
    init(notice line: TLine) { id = String(line.id.trimmingPrefix("final:")); lane = .speak; reason = "" }
    init?(_ m: [String: Any]) {
        guard let id = m["admission_id"] as? String, !id.isEmpty, let lane = (m["lane"] as? String).flatMap(VoiceLane.init(rawValue:)) else { return nil }
        self.id = id; self.lane = lane; reason = m["reason"] as? String ?? ""
    }
}

/// What a transcript line says about its spoken translation.
struct VoiceMark: Equatable {
    enum Kind: String { case notHeard = "not_heard", cutShort = "cut_short", maybeHeard = "maybe_heard", numbers, names }
    let kind: Kind
    let reason: String
    /// what Play Again plays; nil when the translation was spoken
    let unsaid: VoiceUnsaid?
    var label: String {
        switch kind {
        case .notHeard: "translation not heard"
        case .cutShort: "translation cut short"
        case .maybeHeard: "translation may not have been heard"
        case .numbers: "check the number"
        case .names: "check the name"
        }
    }
}

/// The words for voice reasons, sent once by the attach child from the engine's one capability table.
struct VoiceReasonWords {
    private var words: [String: String] = [:]
    private var prefixes: [String: String] = [:]
    private var fallback = "Translation hit a problem on this side. Your call audio continues."
    init() {}
    init(_ m: [String: Any]) {
        words = m["words"] as? [String: String] ?? [:]
        prefixes = m["prefixes"] as? [String: String] ?? [:]
        if let f = m["fallback"] as? String, !f.isEmpty { fallback = f }
    }
    func text(_ reason: String) -> String {
        if let w = words[reason] { return w }
        let prefix = reason.split(separator: ":", maxSplits: 1).first.map(String.init) ?? ""
        return prefixes[prefix] ?? fallback
    }
}
