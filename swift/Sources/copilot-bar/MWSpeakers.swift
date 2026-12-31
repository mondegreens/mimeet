// Who is talking, live: a waveform per person, each in its own colour. The engine sends each
// side's loudness about ten times a second (engine `levels`, speech/levels.ts: one bar per 100 ms, 0..1, with the ring sample
// it starts at) and, for the other side, who spoke when (engine `speakers`, people/voices.ts: voice prints on each 1.5 s of
// speech, names from introductions or the person's pick). "You" is the microphone, a separate recording, so it never mixes up. A
// person's bars appear about 1.9 s into their turn; until then the speech shows on a grey "…", then moves over.
// Without voice prints (local speech down) the other side is one name, "Them". Both messages go to this window only, are never
// replayed, and live in their own object, so ten updates a second redraw these rows and not the transcript or the answer card.
import SwiftUI

/// Who the voices are: their order and names. Changes only when a voice is added or named, so the transcript can follow it
/// (each line's name and colour) without redrawing ten times a second with the bars.
@MainActor final class VoiceNames: ObservableObject {
    @Published private(set) var persons: [Int] = []
    @Published private(set) var names: [Int: String] = [:]
    @Published private(set) var aliases: [Int: Int] = [:]        // a voice the person merged into another (same name picked)
    func set(persons p: [Int], names n: [Int: String], aliases a: [Int: Int] = [:]) { if p != persons { persons = p }; if n != names { names = n }; if a != aliases { aliases = a } }
    /// A voice's name ("Speaker 2" until known) and its row's colour; nil for a voice the rows do not know.
    func label(_ p: Int) -> (name: String, color: Color)? {
        let p = aliases[p] ?? p
        guard let i = persons.firstIndex(of: p) else { return nil }
        return (names[p] ?? "Speaker \(i + 1)", SpeakerRows.colors[i % SpeakerRows.colors.count])
    }
}

@MainActor final class Meters: ObservableObject {
    static let span = 40                       // 4 s of 100 ms bars
    static let speech = 0.22                   // capture's speech floor, −45 dBFS on the engine's scale
    struct Span { let p: Int; let a: Int; let b: Int }
    @Published private(set) var mic: [Double] = []
    @Published private(set) var remote: [(s: Int, v: Double)] = []
    @Published private(set) var spans: [Span] = []
    let voices = VoiceNames()
    var persons: [Int] { voices.persons }
    var names: [Int: String] { voices.names }
    private(set) var lastAt: Date?
    private(set) var updates = 0, speakerUpdates = 0
    func add(_ m: [String: Any]) {
        func bars(_ k: String) -> [(s: Int, v: Double)] {
            (m[k] as? [[String: Any]] ?? []).compactMap { b in
                guard let v = (b["v"] as? NSNumber)?.doubleValue else { return nil }
                return (s: (b["s"] as? NSNumber)?.intValue ?? 0, v: min(1, max(0, v)))
            }
        }
        let a = bars("mic"), b = bars("remote")
        if !a.isEmpty { micHeld = Array((micHeld + a.map(\.v)).suffix(Meters.span)) }
        if !b.isEmpty { remoteHeld = Array((remoteHeld + b).suffix(Meters.span)) }
        lastAt = Date(); updates += 1
        // the rows redraw at most five times a second (the engine sends ten): the eye sees no difference, the window does half the work
        if Date().timeIntervalSince(shownAt) >= 0.2 { mic = micHeld; remote = remoteHeld; shownAt = Date() }
    }
    private var micHeld: [Double] = [], remoteHeld: [(s: Int, v: Double)] = [], shownAt = Date.distantPast
    func speakers(_ m: [String: Any]) {
        spans = (m["spans"] as? [[String: Any]] ?? []).compactMap { x in
            guard let p = (x["p"] as? NSNumber)?.intValue, let a = (x["a"] as? NSNumber)?.intValue, let b = (x["b"] as? NSNumber)?.intValue else { return nil }
            return Span(p: p, a: a, b: b)
        }
        voices.set(persons: (m["persons"] as? [NSNumber] ?? []).map(\.intValue),
                   names: Dictionary(uniqueKeysWithValues: (m["names"] as? [String: Any] ?? [:]).compactMap { k, v in Int(k).flatMap { i in (v as? String).map { (i, $0) } } }),
                   aliases: Dictionary(uniqueKeysWithValues: (m["aliases"] as? [String: Any] ?? [:]).compactMap { k, v in Int(k).flatMap { i in (v as? NSNumber).map { (i, $0.intValue) } } }))
        speakerUpdates += 1
    }
    func reset() { mic = []; remote = []; micHeld = []; remoteHeld = []; shownAt = .distantPast; spans = []; voices.set(persons: [], names: [:]); lastAt = nil; updates = 0; speakerUpdates = 0 }
    /// Whose voice a remote bar is (by its middle sample), or nil while no voice print has reached it.
    func person(at s: Int) -> Int? { let x = s + 800; return spans.last { $0.a <= x && x < $0.b }?.p }
    /// The other side's bars for one person (nil: the bars no print has reached yet), quiet bars kept as a flat line.
    func remoteBars(for p: Int?) -> [Double] { remote.map { b in person(at: b.s) == p ? b.v : 0 } }
    /// For the test seam: bars held and how many of them are speech, per row.
    var summary: [String: Any] {
        var per: [String: Int] = [:]
        for p in persons { per[names[p] ?? "Speaker \(p)"] = remoteBars(for: p).filter { $0 > Meters.speech }.count }
        return ["updates": updates, "speaker_updates": speakerUpdates, "mic_bars": mic.count, "remote_bars": remote.count,
                "mic_speech": mic.filter { $0 > Meters.speech }.count, "remote_speech": remote.filter { $0.v > Meters.speech }.count,
                "persons": persons.count, "names": names.values.sorted(), "person_speech": per,
                "unsure_speech": remoteBars(for: nil).filter { $0 > Meters.speech }.count]
    }
}

/// One quiet line of names, so the rows do not pull attention from the text. Motion in the corner
/// of the eye pulls attention, its onset most of all (Abrams & Christ 2003), and Apple's guidelines say not to animate what
/// happens all the time. So: no scrolling waveform, no coloured backgrounds; whoever is speaking gets three small bars beside
/// the name (eased, never flickering) and a slightly stronger name; everyone else is still. Colour lives in a small dot that
/// matches the transcript. With Reduce Motion on, the bars stand still at a fixed height while the person speaks.
struct SpeakerRows: View {
    @ObservedObject var meters: Meters
    let now: Date
    /// The meeting's people (its setup), offered when the person names a voice.
    let choices: [String]
    /// Names said in the call so far (engine names_heard), offered beside the prepared people.
    var namesHeard: [String] = []
    /// Several people at the person's microphone, and the call they are in (MWRoom).
    var room = Room()
    var callID = ""
    let send: ([String: Any]) -> Void
    static var colors: [Color] { Look.people }
    var body: some View {
        // no bars for 2 s (recording off, a stalled engine): everyone reads as quiet instead of a frozen picture
        let stale = meters.lastAt.map { now.timeIntervalSince($0) > 2 } ?? true
        let unsure = stale ? [] : meters.remoteBars(for: nil)
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 14) {
                chip(Text(room.on ? "Microphone" : "You"), color: room.on ? .gray : Look.youChip, bars: stale ? [] : meters.mic, help: room.note.isEmpty ? "Your microphone" : room.note).cov("live.speaker_you")
                if room.on {
                    ForEach(room.people, id: \.self) { RoomVoiceMenu(room: room, voice: $0, callID: callID, names: nameOptions, send: send) }
                    if !room.note.isEmpty { Text(room.note).font(.callout).foregroundStyle(TS.caution).cov("live.room_note", text: room.note) }
                }
                if meters.persons.isEmpty {
                    // nobody is on the other side of a meeting in one room
                    if !room.on {
                    chip(Text("Them"), color: Look.themChip, bars: unsure, help: "The call's sound").cov("live.speaker_them")
                    }
                } else {
                    ForEach(Array(meters.persons.enumerated()), id: \.element) { i, p in
                        let name = meters.names[p]
                        chip(nameLabel(p, name: name ?? "Speaker \(i + 1)"), color: SpeakerRows.colors[i % SpeakerRows.colors.count],
                             bars: stale ? [] : meters.remoteBars(for: p), help: name == nil ? "Name not known yet" : "On the call").cov("live.speaker_person")
                    }
                    // speech no voice print has reached yet: a grey "…" that fades in and out where it always sits (no jump in the line)
                    let busy = unsure.suffix(3).contains { $0 > Meters.speech }
                    chip(Text("…"), color: .gray, bars: unsure, help: "Someone on the call; working out who").opacity(busy ? 1 : 0)
                        .animation(.easeInOut(duration: 0.4), value: busy).cov(busy ? "live.speaker_unsure" : "live.speaker_unsure_idle")
                }
            }.padding(.horizontal, 8).padding(.vertical, 4)
        }
    }
    /// A voice's name, and a menu to name it from the meeting's people and the names heard, or by typing one (the engine keeps
    /// the pick for the rest of the call). Always a menu: in a quick meeting nobody is prepared, and the voice still needs a name.
    @ViewBuilder private func nameLabel(_ p: Int, name: String) -> some View {
        let options = nameOptions
        Menu {
            ForEach(options, id: \.self) { n in Button(n) { send(["cmd": "speaker_name", "chip_id": "voice:\(p)", "choice": n]) } }
            if !options.isEmpty { Divider() }
            Button("Name…") {
                if let typed = SpeakerRows.askName(current: name) { send(["cmd": "speaker_name", "chip_id": "voice:\(p)", "choice": typed]) }
            }.cov("live.speaker_name_free")
        } label: { Text(name) }.menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize().help("Who is this? Pick their name, or type one. The same name on two voices makes them one person.")
    }
    /// Prepared people first, then names heard in the call, no name twice (case aside).
    private var nameOptions: [String] {
        var seen = Set<String>(), out: [String] = []
        for n in choices + namesHeard { let t = n.trimmingCharacters(in: .whitespacesAndNewlines); if !t.isEmpty && seen.insert(t.lowercased()).inserted { out.append(t) } }
        return out
    }
    /// A small text entry for a name; nil when cancelled or empty.
    @MainActor static func askName(current: String) -> String? {
        let a = NSAlert()
        a.messageText = "Who is this?"
        a.informativeText = "Type the name. The same name on two voices makes them one person."
        let f = NSTextField(frame: NSRect(x: 0, y: 0, width: 240, height: 24))
        f.placeholderString = "Name"
        a.accessoryView = f
        a.addButton(withTitle: "Save"); a.addButton(withTitle: "Cancel")
        a.window.initialFirstResponder = f
        guard a.runModal() == .alertFirstButtonReturn else { return nil }
        let t = f.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? nil : t
    }
    private func chip(_ name: some View, color: Color, bars: [Double], help: String) -> some View {
        // the level of the last 0.3 s: a single bar of noise does not light a name, a pause of one bar does not drop it
        let recent = bars.suffix(3)
        let talking = recent.filter { $0 > Meters.speech }.count >= 2
        let level = talking ? recent.reduce(0, +) / Double(max(1, recent.count)) : 0
        return HStack(spacing: 6) {
            Circle().fill(color).frame(width: 6, height: 6)
            name.font(Look.isMimeet ? .callout.weight(.semibold) : .callout).foregroundStyle(talking || Look.isMimeet ? Look.ink : Color.secondary).lineLimit(1)
            SpeakingBars(level: level, color: color).frame(width: 13, height: 12)
        }
        .help(help)
        .accessibilityElement(children: .combine).accessibilityValue(talking ? "speaking" : "quiet")
    }
}

/// Three small bars that rise with the voice and settle to dots when quiet (the shape Google Meet uses), eased so that
/// ten updates a second read as one smooth movement.
struct SpeakingBars: View {
    let level: Double; let color: Color
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var body: some View {
        let on = level > 0
        HStack(alignment: .center, spacing: 2) {
            ForEach(0..<3, id: \.self) { i in
                let w = [0.6, 1.0, 0.75][i]
                let h = on ? (reduceMotion ? 8 : 3 + 9 * min(1, level * 1.3) * w) : 3
                Capsule().fill(on ? color : Color.secondary.opacity(0.25)).frame(width: 3, height: h)
            }
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.25), value: level)
    }
}
