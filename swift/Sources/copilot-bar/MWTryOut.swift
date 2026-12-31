// Try the Translation (setup's last page and Settings › Translation): the person says a sentence, hears it in another language and reads
// what was understood (`copilot voice-out try`, engine voice/try-out.ts). It shows before a call that the keys, the credit and the voice
// work. The recording and the sound are deleted as soon as they have been used. It stays off during a call, and a call that begins ends it:
// the others would hear the translation.
import AVFoundation
import CopilotKit
import SwiftUI

@MainActor final class TryOut: NSObject, ObservableObject, AVAudioRecorderDelegate {
    enum Step: Equatable { case idle, recording, working, done(heard: String, translated: String), failed(String) }
    @Published var step: Step = .idle
    @Published var target: String
    /// long enough for two sentences; the engine takes no more than 15 s
    static let maxSeconds = 12.0
    let microphone = MicrophoneQuestion()
    var inCall: () -> Bool = { AppModel.shared.liveDir != nil }
    private var recorder: AVAudioRecorder?
    private var player: AVAudioPlayer?
    private var watch: Task<Void, Never>?
    /// counts the tries: what comes back for an earlier one is not shown
    private var attempt = 0
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("\(SentenceRecorder.folderPrefix)\(UUID().uuidString)", isDirectory: true)
    private var recording: URL { folder.appendingPathComponent("said.wav") }
    private var sound: URL { folder.appendingPathComponent("translated.wav") }
    /// The language the person was last heard in, else one that is not their own.
    static func firstTarget(mine: String, last: String?) -> String {
        if let last, !last.isEmpty { return last }
        return CallLanguage.base(mine) == "en" ? "es" : "en"
    }
    override init() {
        let voice = Config.section("voice_out")
        target = Self.firstTarget(mine: voice["my_language"] as? String ?? CallLanguage.ofThisMac, last: voice["target_lang"] as? String)
        super.init()
    }
    func start() {
        guard !inCall() else { refuseInCall(); return }
        microphone.ask { allowed in
            if self.inCall() { self.refuseInCall() } else if allowed { self.begin() } else { self.step = .failed(MicrophoneQuestion.denied) }
        }
    }
    private func refuseInCall() { step = .failed("A call is being recorded. Try the translation after it.") }
    /// Looks for a call while something is recorded, translated or played.
    func watchForCall(every interval: Duration = .milliseconds(250)) {
        watch?.cancel()
        watch = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, self.step == .recording || self.step == .working || self.player?.isPlaying == true else { return }
                if self.inCall() { self.discard(); self.step = .failed("A call began, so this stopped. Try the translation after the call."); return }
                try? await Task.sleep(for: interval)
            }
        }
    }
    private func begin() {
        player?.stop()
        do {
            guard let started = try SentenceRecorder.start(recording, seconds: Self.maxSeconds, delegate: self) else { step = .failed(SentenceRecorder.didNotStart); return }
            recorder = started; step = .recording; watchForCall()
        } catch { step = .failed("The recording did not start: \(error.localizedDescription)") }
    }
    func stop() { recorder?.stop() }
    nonisolated func audioRecorderDidFinishRecording(_ recorder: AVAudioRecorder, successfully ok: Bool) {
        Task { @MainActor in
            guard self.step == .recording else { return }
            if ok { self.translate() } else { self.step = .failed("The recording stopped with an error. Try again.") }
        }
    }
    private func translate() {
        step = .working
        let mine = attempt
        Task {
            let r = await CLI.run(["voice-out", "try", "--file", recording.path, "--to", target, "--out", sound.path], timeout: 60)
            guard attempt == mine else { return }
            try? FileManager.default.removeItem(at: recording)
            step = Self.result(code: r.code, r.json)
            Log.shared.event("translation_tried", ["ok": r.code == 0, "reason": r.json["reason"] as? String ?? ""])
            if case .done = step { play() }
        }
    }
    static func result(code: Int32, _ answer: [String: Any]) -> Step {
        if code == 0, let heard = answer["heard"] as? String, let translated = answer["translated"] as? String { return .done(heard: heard, translated: translated) }
        return .failed(answer["message"] as? String ?? "The translation did not come. Try again in a moment.")
    }
    func play() {
        if player == nil { player = try? AVAudioPlayer(contentsOf: sound) }
        guard !inCall() else { discard(); refuseInCall(); return }
        player?.currentTime = 0; player?.play(); watchForCall()
    }
    /// Nothing the person said, and nothing made from it, stays on this Mac.
    func discard() {
        attempt += 1; microphone.withdraw(); watch?.cancel(); watch = nil
        step = .idle; recorder?.stop(); recorder = nil; player?.stop(); player = nil
        try? FileManager.default.removeItem(at: folder)
    }
    func again() { discard(); start() }
}

struct TryOutSheet: View {
    @Environment(\.dismiss) private var dismiss
    @StateObject private var model: TryOut
    @State private var languages = SpokenLanguage.common
    init(model: @autoclosure @escaping @MainActor () -> TryOut) { _model = StateObject(wrappedValue: model()) }
    private var busy: Bool { model.step == .recording || model.step == .working }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            VStack(alignment: .leading, spacing: 6) {
                Look.heading("Try the Translation", 20, classic: .title2.bold())
                Text("Say a sentence in your language and hear it in another one. It costs what a few seconds of a translated call cost.")
                    .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 8) { Text("Hear it in").accessibilityHidden(true); Picker("Hear it in", selection: $model.target) {
                if !languages.contains(where: { $0.tag == model.target }) { Text(CallLanguage.name(model.target)).tag(model.target) }
                ForEach(languages) { Text($0.name).tag($0.tag) }
            }.labelsHidden().fixedSize().disabled(busy).cov("tryout.language") }
            result.frame(maxWidth: .infinity, minHeight: 96, alignment: .leading)
            HStack {
                Text("The recording is deleted right after.").font(.subheadline).foregroundStyle(.secondary)
                Spacer()
                Button(busy ? "Cancel" : "Done") { dismiss() }.keyboardShortcut(.cancelAction).cov("tryout.done")
                action
            }
        }
        .padding(24).frame(width: 520)
        .task { languages = await SpokenLanguage.all() }
        .onDisappear { model.discard() }
    }
    @ViewBuilder private var result: some View {
        switch model.step {
        case .idle: Label("Click Record and speak.", systemImage: "mic").foregroundStyle(.secondary)
        case .recording: Label("Listening… Click Stop when you have finished.", systemImage: "waveform").foregroundStyle(.red)
        case .working: HStack(spacing: 8) { ProgressView().controlSize(.small); Text("Translating…").foregroundStyle(.secondary) }
        case .failed(let why): Label(why, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
        case .done(let heard, let translated):
            VStack(alignment: .leading, spacing: 10) {
                said("Mimeet heard", heard); said("The other side hears", translated)
            }
        }
    }
    private func said(_ title: String, _ text: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).font(.subheadline).foregroundStyle(.secondary)
            Text(text).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
        }
    }
    @ViewBuilder private var action: some View {
        switch model.step {
        case .recording: Button("Stop") { model.stop() }.mainButton().cov("tryout.stop")
        case .done:
            Button("Play Again") { model.play() }.cov("tryout.play")
            Button("Record Again") { model.again() }.cov("tryout.again")
        default: Button("Record") { model.again() }.mainButton().disabled(busy).cov("tryout.record")
        }
    }
}

/// The button that opens it, wherever translation can be tried.
struct TryOutButton: View {
    @State private var open = false
    var body: some View {
        Button("Try the Translation…") { open = true }.cov("tryout.open").sheet(isPresented: $open) { TryOutSheet(model: TryOut()).looked() }
    }
}
