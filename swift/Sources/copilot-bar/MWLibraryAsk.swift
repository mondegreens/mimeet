// Ask without a call: one box on Home that answers from everything the app holds, all
// meetings, their notes, transcripts and files. `copilot ask all` finds the passages on this Mac and writes the answer through the
// one answer seam (engine/src/answer/seam.ts; Claude on the user's key today, the future model later). The answer shows its
// sources; a click opens that meeting. The last questions are kept in $MC/ask-history.jsonl.
import AppKit
import CopilotKit
import SwiftUI

struct LibrarySource: Identifiable, Hashable {
    let id: String, kind: String, meeting: String, date: String, dir: String, file: String, who: String, text: String
    init(_ p: [String: Any]) {
        id = p["id"] as? String ?? ""; kind = p["kind"] as? String ?? ""; meeting = p["meeting"] as? String ?? ""; date = p["date"] as? String ?? ""
        dir = p["dir"] as? String ?? ""; file = p["file"] as? String ?? ""; who = p["who"] as? String ?? ""; text = p["text"] as? String ?? ""
    }
    var json: [String: Any] { ["id": id, "kind": kind, "meeting": meeting, "date": date, "dir": dir, "file": file, "who": who, "text": text] }
    /// Where it came from, in one line: the meeting, its date, and the file or the speaker.
    var place: String { [meeting, date.isEmpty ? "" : Fmt.isoDay(date), file.isEmpty ? who : (file as NSString).lastPathComponent].filter { !$0.isEmpty }.joined(separator: " · ") }
    var icon: String { kind == "file" ? "doc.text" : kind == "promise" ? "checkmark.circle" : kind == "said" ? "quote.bubble" : "note.text" }
}

struct LibraryAnswer: Identifiable {
    let id = UUID()
    let question: String, answer: String, note: String, at: Date
    /// the passages the answer used, or, with no answer, the best passages found
    let sources: [LibrarySource]
}

@MainActor final class LibraryAsk: ObservableObject {
    static let shared = LibraryAsk()
    @Published var text = ""
    @Published var busy = false
    @Published var current: LibraryAnswer?
    @Published var history: [LibraryAnswer] = []
    private let file = Paths.mc + "/ask-history.jsonl"
    private let keep = 20
    /// Ask on Home gives up after this long (the search stops at 8 s, the written answer at most ~2 minutes for a full window).
    static let waitSeconds: TimeInterval = 150

    init() { history = Self.load(file) }

    func ask(_ q0: String? = nil) async {
        let q = (q0 ?? text).trimmingCharacters(in: .whitespacesAndNewlines); guard !q.isEmpty, !busy else { return }
        busy = true; defer { busy = false }
        let r = await CLI.run(["ask", "all", "--q", q, "--now-local", AppModel.nowLocal()], timeout: Self.waitSeconds)
        let passages = (r.json["passages"] as? [[String: Any]] ?? []).map(LibrarySource.init)
        let used = Set(r.json["sources"] as? [String] ?? [])
        let answer = r.json["answer"] as? String ?? ""
        let note = r.code == CLI.timedOut ? "No answer came in time. Ask again in a moment." : r.error ?? (r.json["note"] as? String ?? "")
        let shown = answer.isEmpty ? Array(passages.prefix(5)) : passages.filter { used.contains($0.id) }
        let a = LibraryAnswer(question: q, answer: answer, note: answer.isEmpty && note.isEmpty ? "Nothing in your meetings or files matches that." : note, at: Date(), sources: shown)
        current = a; if q0 == nil { text = "" }
        Log.shared.event("library_ask", ["answered": !answer.isEmpty, "passages": passages.count, "used": used.count])
        if !answer.isEmpty { history.insert(a, at: 0); history = Array(history.prefix(keep)); save() }
    }

    private func save() {
        let lines = history.map { a -> String in
            let o: [String: Any] = ["q": a.question, "answer": a.answer, "at": a.at.timeIntervalSince1970, "sources": a.sources.map(\.json)]
            return (try? JSONSerialization.data(withJSONObject: o)).flatMap { String(data: $0, encoding: .utf8) } ?? ""
        }.filter { !$0.isEmpty }
        do { try (lines.joined(separator: "\n") + "\n").write(toFile: file, atomically: true, encoding: .utf8) }
        catch { Log.shared.event("library_ask_history_failed", ["error": "\(error)"]) }
    }
    private static func load(_ file: String) -> [LibraryAnswer] {
        guard let s = try? String(contentsOfFile: file, encoding: .utf8) else { return [] }
        return s.split(separator: "\n").compactMap { l in
            guard let o = (try? JSONSerialization.jsonObject(with: Data(l.utf8))) as? [String: Any], let q = o["q"] as? String, let a = o["answer"] as? String else { return nil }
            return LibraryAnswer(question: q, answer: a, note: "", at: Date(timeIntervalSince1970: o["at"] as? Double ?? 0), sources: (o["sources"] as? [[String: Any]] ?? []).map(LibrarySource.init))
        }
    }
}

/// The box on Home: ask, see the answer with its sources, reopen an earlier question.
struct LibraryAskBox: View {
    @ObservedObject var ask = LibraryAsk.shared
    @ObservedObject var m = AppModel.shared
    @FocusState private var focused: Bool
    /// "Earlier questions" open; its label is a button, so a click anywhere on it opens the list, not only on the triangle.
    @State private var earlierOpen = false
    var canAsk: Bool { !ask.busy && !ask.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    // The main element of Home, one large field (sparkle, the question, dictate, send), the answer under it
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 10) {
                Image(systemName: "sparkles").font(.title3).foregroundStyle(Color.accentColor).accessibilityHidden(true)
                TextField("Ask your meetings: what did we decide about pricing? What did Anna send me?", text: $ask.text, axis: .vertical)
                    .lineLimit(1...4).textFieldStyle(.plain).font(.title3).focused($focused).onSubmit { Task { await ask.ask() } }.disabled(ask.busy)
                    .help("Answers from all your meetings: what was said, the notes, the promises and the files you added").cov("home.ask")
                Button { focused = true; DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { TestStandIns.dictate("home.ask") } } label: { Image(systemName: "mic") }
                    .buttonStyle(.borderless).help("Dictate").cov("home.ask_mic")
                if ask.busy { ProgressView().controlSize(.small) }
                else {
                    Button { Task { await ask.ask() } } label: { Image(systemName: "arrow.up.circle.fill").font(.system(size: 24)) }
                        .buttonStyle(.plain).foregroundStyle(canAsk ? Color.accentColor : Color.secondary.opacity(0.5)).disabled(!canAsk)
                        .help("Ask (Return)").accessibilityLabel("Ask").cov("home.ask_send")
                }
            }
            .padding(.horizontal, 16).padding(.vertical, 12).surface(16, glass: true)
            if let a = ask.current { answerCard(a).transition(.move(edge: .top).combined(with: .opacity)) }
            if !ask.history.isEmpty {
                DisclosureGroup(isExpanded: $earlierOpen) {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(ask.history) { h in
                            Button { ask.current = h } label: {
                                // the whole row takes the click, the space between question and time too (a click
                                // there must work too)
                                HStack { Text(h.question).lineLimit(1); Spacer(); Text(Fmt.dayTime(h.at)).font(.subheadline).foregroundStyle(.secondary) }
                                    .contentShape(Rectangle())
                            }.buttonStyle(.plain).cov("home.ask_earlier_row")
                        }
                    }.padding(.top, 4)
                } label: {
                    Button { withAnimation { earlierOpen.toggle() } } label: { Text("Earlier questions") }.buttonStyle(.plain).cov("home.ask_earlier")
                }.font(.callout).cov("home.ask_history")
            }
        }.animation(.spring(duration: 0.35), value: ask.current?.id)
    }
    @ViewBuilder func answerCard(_ a: LibraryAnswer) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(a.question).font(.callout).foregroundStyle(.secondary).padding(.trailing, 48)
            if !a.answer.isEmpty { AnswerText(answer: a.answer) }
            if !a.note.isEmpty {
                if a.answer.isEmpty && a.sources.isEmpty { EmptyState(text: a.note, size: 40) } else { Text(a.note).font(.callout).foregroundStyle(.secondary) }
            }
            if !a.sources.isEmpty {
                Text(a.answer.isEmpty ? "Found" : "Sources").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                ForEach(a.sources) { s in
                    Button { if !s.dir.isEmpty { m.screen = .meeting(s.dir) } } label: {
                        HStack(alignment: .top, spacing: 6) {
                            Image(systemName: s.icon).foregroundStyle(.secondary)
                            VStack(alignment: .leading, spacing: 1) {
                                if a.answer.isEmpty { Text("“\(s.text)”").lineLimit(3).fixedSize(horizontal: false, vertical: true) }
                                Text(s.place).font(.subheadline).foregroundStyle(.secondary)
                            }
                        }.frame(maxWidth: .infinity, alignment: .leading)
                    }.buttonStyle(.plain).help("Open this meeting")
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14).surface(12)
        .overlay(alignment: .topTrailing) {
            // two separate targets, each a 24-point square, 8 points apart: icons closer than that read as one
            HStack(spacing: 8) {
                if !a.answer.isEmpty {
                    Button { copyToClipboard(a.answer) } label: { Image(systemName: "doc.on.doc").frame(width: 24, height: 24).contentShape(Rectangle()) }
                        .help("Copy the answer").accessibilityLabel("Copy the answer").cov("home.ask_copy")
                }
                Button { ask.current = nil } label: { Image(systemName: "xmark").frame(width: 24, height: 24).contentShape(Rectangle()) }
                    .help("Close").accessibilityLabel("Close the answer").cov("home.ask_clear")
            }.buttonStyle(.borderless).foregroundStyle(.secondary).padding(6)
        }
        .cov("home.ask_answer")
    }
}
