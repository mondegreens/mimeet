// People in one room at the person's microphone (engine, people/room.ts). The engine says whose voice each part of a line is and keeps
// what the person said about the voices in the meeting folder (room.json), so a call that goes on and a finished meeting read the same
// way here: "You" for the person's voice, a name once one is given, "Speaker 2" until then, "Someone" for words nobody could tell apart.
import SwiftUI

/// One piece of a line: who, what, and the colour of their name.
struct Spoken: Equatable {
    let who: String; let text: String; let color: Color
}
struct RoomPart: Equatable {
    let voice: String; let text: String
    static func list(_ v: Any?) -> [RoomPart] {
        (v as? [[String: Any]] ?? []).compactMap { p in (p["voice"] as? String).flatMap { voice in (p["text"] as? String).map { RoomPart(voice: voice, text: $0) } } }
    }
}
struct Room: Equatable {
    /// several voices were heard, so the microphone's lines are read by voice
    var on = false
    /// the person said which voice is theirs, or named one
    var settled = false
    /// why voices cannot be told apart now, in the engine's words; empty while they can
    var note = ""
    private var voices: [String] = [], owner: [String] = [], names: [String: String] = [:], labels: [String: String] = [:]
    static let someone = "Someone"

    init() {}
    init(_ m: [String: Any]) {
        on = m["on"] as? Bool ?? false; settled = m["settled"] as? Bool ?? false; note = liveText(m["note"])
        voices = m["voices"] as? [String] ?? []; owner = m["owner"] as? [String] ?? []
        names = m["names"] as? [String: String] ?? [:]; labels = m["labels"] as? [String: String] ?? [:]
    }
    /// A finished meeting's room; an empty one when everybody was on a call.
    static func read(_ dir: String) -> Room { readJSON(dir + "/room.json").map { Room($0) } ?? Room() }

    /// The voices with a number; an empty place in the list is a number no longer in use.
    var people: [String] { voices.filter { !$0.isEmpty } }
    func isYou(_ voice: String) -> Bool { owner.contains(voice) }
    func hasName(_ voice: String) -> Bool { names[voice] != nil }
    func person(_ raw: String) -> (name: String, color: Color) {
        // a label told before its voice was known is the voice it was linked to later
        let voice = raw.hasPrefix("pending:") ? labels[String(raw.dropFirst("pending:".count))] ?? raw : raw
        if isYou(voice) { return ("You", Look.you) }
        guard let i = voices.firstIndex(of: voice) else { return (names[voice] ?? Room.someone, .secondary) }
        return (names[voice] ?? "Speaker \(i + 1)", SpeakerRows.colors[i % SpeakerRows.colors.count])
    }
    /// A line of the microphone as the room reads it; nil when the line is not the room's.
    func spoken(_ line: TLine) -> [Spoken]? {
        guard on, line.channel == "mic" else { return nil }
        guard !line.parts.isEmpty else { return [Spoken(who: Room.someone, text: line.text, color: .secondary)] }
        var out: [Spoken] = []
        for part in line.parts {
            let p = person(part.voice)
            if let last = out.last, last.who == p.name { out[out.count - 1] = Spoken(who: last.who, text: last.text + " " + part.text, color: last.color) }
            else { out.append(Spoken(who: p.name, text: part.text, color: p.color)) }
        }
        return out
    }
}

/// What the person can say about a voice of the room: it is theirs, or whose it is. Sent with the call, so it also works after the end.
struct RoomVoiceMenu: View {
    let room: Room; let voice: String; let callID: String
    /// people of the meeting and names heard, offered before typing one
    let names: [String]
    let send: ([String: Any]) -> Void
    var body: some View {
        let person = room.person(voice)
        HStack(spacing: 6) {
            Circle().fill(person.color).frame(width: 6, height: 6)
            Menu {
                if room.isYou(voice) { Button("This Is Not Me") { pick(["value": "not_me"]) }.cov("room.not_me") }
                else { Button("This Is Me") { pick(["value": "me"]) }.cov("room.me") }
                if !names.isEmpty { Divider() }
                ForEach(names, id: \.self) { n in Button(n) { pick(["choice": n]) } }
                Divider()
                Button("Name…") { if let typed = SpeakerRows.askName(current: person.name) { pick(["choice": typed]) } }.cov("room.name_free")
            } label: { Text(person.name).font(.callout) }
                .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
                .help("Who is this? Say if it is you, pick a name, or type one.")
        }.cov("room.voice")
    }
    private func pick(_ choice: [String: Any]) { send(RoomPick.command(callID: callID, voice: voice, choice)) }
}
enum RoomPick {
    static func command(callID: String, voice: String, _ choice: [String: Any]) -> [String: Any] {
        ["cmd": "room_voice", "call_id": callID, "chip_id": voice].merging(choice) { _, new in new }
    }
    static func onlyMe(callID: String) -> [String: Any] { ["cmd": "room_voice", "call_id": callID, "value": "only_me"] }
}

/// Asked once, when a second voice is heard at the microphone: which one is the person. Until then no line is written as theirs.
struct RoomQuestion: View {
    let room: Room; let callID: String
    let send: ([String: Any]) -> Void
    /// more voices than this are picked from their names above the transcript
    private static let buttons = 4
    var body: some View {
        HStack {
            Label("Several people are talking at your microphone. Which one is you?", systemImage: "person.2.wave.2").fixedSize(horizontal: false, vertical: true)
            Spacer()
            ForEach(room.people.prefix(Self.buttons), id: \.self) { voice in
                Button(room.person(voice).name) { send(RoomPick.command(callID: callID, voice: voice, ["value": "me"])) }.controlSize(.small).cov("room.which_is_me")
            }
            Button("Only Me") { send(RoomPick.onlyMe(callID: callID)) }.controlSize(.small)
                .help("Everything at your microphone is written as you").cov("room.only_me")
        }.strip().cov("room.question")
    }
}

/// The people of a finished meeting in one room, above its transcript: a name given here reaches the transcript, the notes and Ask.
struct RoomPeople: View {
    let room: Room; let callID: String; let names: [String]
    let send: ([String: Any]) -> Void
    var body: some View {
        HStack(spacing: 14) {
            ForEach(room.people, id: \.self) { RoomVoiceMenu(room: room, voice: $0, callID: callID, names: names, send: send) }
            Spacer()
            if !room.settled { Button("Only Me") { send(RoomPick.onlyMe(callID: callID)) }.controlSize(.small).help("Everything at your microphone is written as you").cov("room.only_me_after") }
        }.cov("done.room_people")
    }
}
