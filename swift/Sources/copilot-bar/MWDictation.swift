// The microphone buttons of the text fields on Home. With a speech key the person's words are recorded and written down by their speech
// service (`copilot voice-out hear`, engine voice/dictation.ts), in whatever language they speak; the recording is deleted at once.
// Without one the button starts the Mac's own dictation, which knows only the languages chosen for it in System Settings.
import AVFoundation
import CopilotKit
import SwiftUI

@MainActor final class Dictation: NSObject, ObservableObject, AVAudioRecorderDelegate {
    static let shared = Dictation()
    enum Step: Equatable { case idle, recording, working, failed(String) }
    @Published private(set) var step: Step = .idle
    /// the field the words go to, by its control id
    @Published private(set) var field = ""
    /// a question or the description of a meeting; the engine takes no more than 65 s
    static let maxSeconds = 60.0
    /// the longest recording, sent twice as fast as it was said, and time for the second service
    private static let answerWithin: TimeInterval = 90
    let microphone = MicrophoneQuestion()
    var hasSpeechKey: () -> Bool = { AppModel.shared.speechReady }
    var macDictation: () -> Void = { NSApp.sendAction(Selector(("startDictation:")), to: nil, from: nil) }
    var record: (URL, Double, AVAudioRecorderDelegate) throws -> AVAudioRecorder? = SentenceRecorder.start
    var hear: (URL) async -> CLIResult = { await CLI.run(["voice-out", "hear", "--file", $0.path], timeout: Dictation.answerWithin) }
    private var recorder: AVAudioRecorder?
    private var write: (String) -> Void = { _ in }
    /// counts the recordings: what comes back for one that was given up is not written
    private var attempt = 0
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("\(SentenceRecorder.folderPrefix)dictation-\(UUID().uuidString)", isDirectory: true)
    private var recording: URL { folder.appendingPathComponent("said.wav") }

    /// Starts, or finishes when this field is being dictated already.
    func press(_ pressed: String, write: @escaping (String) -> Void) {
        if pressed == field, step == .recording { recorder?.stop(); return }
        guard hasSpeechKey() else { macDictation(); return }
        discard()
        field = pressed; self.write = write
        microphone.ask { allowed in if allowed { self.begin() } else { self.step = .failed(MicrophoneQuestion.denied) } }
    }
    private func begin() {
        do {
            recorder = try record(recording, Self.maxSeconds, self)
            step = recorder == nil ? .failed(SentenceRecorder.didNotStart) : .recording
        } catch { step = .failed("The recording did not start: \(error.localizedDescription)") }
    }
    nonisolated func audioRecorderDidFinishRecording(_ recorder: AVAudioRecorder, successfully ok: Bool) {
        let ended = ObjectIdentifier(recorder)
        Task { @MainActor in
            guard self.step == .recording, self.recorder.map(ObjectIdentifier.init) == ended else { return }
            if ok { self.transcribe() } else { self.step = .failed("The recording stopped with an error. Try again.") }
        }
    }
    func transcribe() {
        step = .working
        let mine = attempt
        Task {
            let r = await hear(recording)
            guard attempt == mine else { return }
            removeRecording()
            Log.shared.event("dictated", ["ok": r.code == 0, "reason": r.json["reason"] as? String ?? ""])
            if r.code == 0, let heard = r.json["heard"] as? String { step = .idle; write(heard) }
            else { step = .failed(r.json["message"] as? String ?? "Your words did not come back. Try again in a moment.") }
        }
    }
    /// Gives up what is being recorded or written down for this field.
    func leave(_ left: String) { if left == field { discard() } }
    private func discard() {
        attempt += 1; microphone.withdraw()
        step = .idle; recorder?.stop(); recorder = nil; write = { _ in }
        removeRecording()
    }
    private func removeRecording() { try? FileManager.default.removeItem(at: folder) }
    /// What is said goes after what the field holds already.
    static func adding(_ heard: String, to text: String) -> String {
        text.isEmpty || text.last!.isWhitespace ? text + heard : "\(text) \(heard)"
    }
}

/// The microphone of a text field: it starts, finishes, and shows that the words are on their way.
struct DictateButton: View {
    @ObservedObject private var dictation = Dictation.shared
    let field: String
    @Binding var text: String
    let focus: () -> Void
    private var step: Dictation.Step { dictation.field == field ? dictation.step : .idle }
    /// The field takes the keyboard first: the Mac's own dictation writes into the field that has it.
    private static let focusSettles = 0.15
    var body: some View {
        Group {
            switch step {
            case .working: ProgressView().controlSize(.small).accessibilityLabel("Writing down what you said")
            case .recording:
                Button { press() } label: { Image(systemName: "stop.circle.fill") }
                    .buttonStyle(.borderless).foregroundStyle(.red).help("Finish dictating").accessibilityLabel("Finish dictating")
            case .idle, .failed:
                Button { press() } label: { Image(systemName: "mic") }.buttonStyle(.borderless).help("Dictate").accessibilityLabel("Dictate")
            }
        }.onDisappear { dictation.leave(field) }
    }
    private func press() {
        focus()
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.focusSettles) {
            if TestStandIns.dictated(field) { return }
            dictation.press(field) { text = Dictation.adding($0, to: text) }
        }
    }
}

/// What the person needs to know while a field is dictated, under the field.
struct DictationNote: View {
    @ObservedObject private var dictation = Dictation.shared
    let field: String
    var body: some View {
        if dictation.field == field {
            switch dictation.step {
            case .recording: Text("Listening… Click the red button when you have finished.").font(.callout).foregroundStyle(.secondary)
            case .failed(let why): Label(why, systemImage: "exclamationmark.triangle.fill").font(.callout).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            case .idle, .working: EmptyView()
            }
        }
    }
}
