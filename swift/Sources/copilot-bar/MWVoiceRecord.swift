// Record My Voice (Settings › Translation): the person reads a short text aloud, Mimeet records it on this Mac and asks ElevenLabs,
// under the person's own key, to make a voice from it (`copilot voice-out clone`, engine voice/clone.ts). Speak as then speaks in
// that voice in every language. The recording stays in the data folder; the voice is kept by ElevenLabs in the person's account.
import AVFoundation
import CoreAudio
import CopilotKit
import SwiftUI

/// The text to read: a real meeting in about two and a half minutes. It carries what the clone must learn to say well on a call:
/// questions, agreement, polite doubt, an apology, a summary; numbers, dates, percentages and names; and nearly every English
/// sound (th, r and l, v and w, sh, ch, j, the zh of "decision", ng, consonant clusters). One flat tone gives a flat voice. ElevenLabs' Instant Voice
/// Cloning asks for at least a minute, recommends one to two and warns against more than three, so the
/// recording stops on its own after 90 s of speech; the text is longer so nobody runs out of words first.
enum VoiceScript {
    static let text = """
    Hi everyone, thanks for joining. Can you all hear me? Great. Let's get started, because we have a lot to cover \
    and only thirty minutes.

    Quick update first. Since Tuesday the fourteenth, about three thousand five hundred people have tried the new version, \
    and usage is up twelve percent. That's genuinely good news, and I'd like to thank Anna, Mark and the whole team. \
    Honestly, it's the smoothest launch we've had.

    That said, there are two things that worry me. The first is the budget. We've already spent sixty percent of it, \
    and it's only the middle of the quarter. The second is the schedule: the measurement work is behind, \
    and that decision affects everyone else's plans.

    So, my question is this: do we cut the scope, or do we move the deadline? I don't think there's a perfect answer. \
    Mark, what's your view?

    Okay, I see your point, and I partly agree. But I'm not sure we should change the date. \
    Our customers usually judge us by whether we keep our word, not by how much we ship.

    Here's what I suggest. We keep the date, we drop the two smallest features, and we check the numbers again next Thursday. \
    If things look worse by then, we'll rethink it together. Does that sound fair?

    Sorry, one more thing I nearly forgot: the vision document. Please read it before Friday, and write your comments \
    directly in it, even short ones. Rough thoughts are better than silence.

    And one risk we should name out loud: the integration with our payments partner. If it slips by even a week, \
    the whole plan shifts. Jessica, could you check with them by Wednesday and let us know? Thanks, I really appreciate it.

    Right, let me sum up. Keep the date. Drop two features. Review the budget on Thursday at nine thirty. \
    Anna owns the schedule, Mark owns the measurements, and I'll write the summary today. \
    Anything else? No? Then thank you all, and have a great rest of your week.
    """
    /// seconds of speech (pauses not counted): enough to stop by hand, and where the recording stops on its own
    static let minVoiced = 60.0, targetVoiced = 90.0
    static let maxSeconds = 180.0
    /// louder than this (average power, dB) counts as speech; a quiet room sits well below it
    static let speechDB: Float = -38
}

@MainActor final class VoiceRecorder: NSObject, ObservableObject, AVAudioRecorderDelegate {
    enum Step: Equatable { case idle, recording, recorded, sending, done, failed(String) }
    @Published var step: Step = .idle
    @Published var seconds = 0.0
    @Published var level: Float = 0
    /// seconds in which the person was speaking
    @Published var voiced = 0.0
    let microphone = MicrophoneQuestion()
    private var recorder: AVAudioRecorder?
    private var timer: Timer?
    static var file: URL { URL(fileURLWithPath: Paths.mc + "/voice/my-voice.m4a") }

    /// The microphone macOS records from now (the default input), and whether it is Bluetooth: a Bluetooth headset's microphone
    /// runs in its narrow call mode, and the clone copies that muffled sound.
    static func inputDevice() -> (name: String, bluetooth: Bool)? {
        var a = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultInputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        var dev = AudioObjectID(0); var size = UInt32(MemoryLayout<AudioObjectID>.size)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &size, &dev) == noErr, dev != 0 else { return nil }
        var na = AudioObjectPropertyAddress(mSelector: kAudioObjectPropertyName, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        var name: Unmanaged<CFString>?; var ns = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        guard AudioObjectGetPropertyData(dev, &na, 0, nil, &ns, &name) == noErr, let n = name?.takeRetainedValue() else { return nil }
        var ta = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyTransportType, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        var t: UInt32 = 0; var ts = UInt32(MemoryLayout<UInt32>.size); _ = AudioObjectGetPropertyData(dev, &ta, 0, nil, &ts, &t)
        return (n as String, t == kAudioDeviceTransportTypeBluetooth || t == kAudioDeviceTransportTypeBluetoothLE)
    }

    func start() {
        microphone.ask { $0 ? self.begin() : (self.step = .failed(MicrophoneQuestion.denied)) }
    }
    private func begin() {
        do {
            try FileManager.default.createDirectory(at: Self.file.deletingLastPathComponent(), withIntermediateDirectories: true)
            let settings: [String: Any] = [AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 44_100, AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 192_000]
            let r = try AVAudioRecorder(url: Self.file, settings: settings)
            r.delegate = self; r.isMeteringEnabled = true
            guard r.record(forDuration: VoiceScript.maxSeconds) else { step = .failed("The recording did not start. Check the microphone and try again."); return }
            recorder = r; seconds = 0; voiced = 0; step = .recording
            Log.shared.event("voice_record_started", [:])
            timer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in Task { @MainActor in self?.tick() } }
        } catch { step = .failed("The recording did not start: \(error.localizedDescription)") }
    }
    private func tick() {
        guard let r = recorder, r.isRecording else { return }
        r.updateMeters(); seconds = r.currentTime
        let db = r.averagePower(forChannel: 0)
        level = max(0, min(1, (db + 50) / 50))
        if db > VoiceScript.speechDB { voiced += 0.1 }
        if voiced >= VoiceScript.targetVoiced { r.stop() }   // enough for ElevenLabs: more does not help, over three minutes hurts
    }
    func stop() { recorder?.stop() }
    nonisolated func audioRecorderDidFinishRecording(_ recorder: AVAudioRecorder, successfully ok: Bool) {
        Task { @MainActor in
            self.timer?.invalidate(); self.timer = nil; self.level = 0
            Log.shared.event("voice_record_stopped", ["seconds": Int(self.seconds), "voiced": Int(self.voiced), "ok": ok])
            if !ok { self.step = .failed("The recording stopped with an error. Try again."); return }
            // three minutes ran out with too little speech: a muted or distant microphone, or a noisy room drowned it
            self.step = self.voiced >= VoiceScript.minVoiced ? .recorded
                : .failed("Mimeet heard only \(Int(self.voiced)) seconds of speech; it needs at least a minute. Check that the right microphone is chosen, sit closer to it, and try again.")
        }
    }
    func discard() { microphone.withdraw(); recorder?.stop(); timer?.invalidate(); try? FileManager.default.removeItem(at: Self.file); seconds = 0; voiced = 0; step = .idle }

    private var closed = false
    /// The sheet is gone: nobody could stop the recording or send it. One on its way to ElevenLabs is deleted when that ends.
    func close() { closed = true; if step != .sending { discard() } }

    /// Asks ElevenLabs for the voice; on success the voice id becomes Speak as's voice (applies from the next call).
    func makeVoice(name: String, saved: @escaping (String) -> Void) {
        step = .sending
        Task {
            let r = await CLI.run(["voice-out", "clone", "--file", Self.file.path, "--name", name])
            if r.code == 0, let id = r.json["voice_id"] as? String, !id.isEmpty {
                // the voice is made: the recording has done its job and is not kept on this Mac
                saved(id); try? FileManager.default.removeItem(at: Self.file); step = .done
                Log.shared.event("voice_clone_made", [:])
            } else {
                step = .failed(r.json["message"] as? String ?? r.error ?? "ElevenLabs did not make the voice. Try again in a moment.")
                Log.shared.event("voice_clone_failed", ["reason": r.json["reason"] as? String ?? "unknown"])
                if closed { discard() }
            }
        }
    }
}

private struct ScriptEndKey: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = nextValue() }
}

/// Opens the recording sheet from the Translation page (and from the window stand, `record_voice`).
@MainActor final class VoiceSheet: ObservableObject { static let shared = VoiceSheet(); @Published var open = false
    /// window stand only: the state to show (recording, recorded, done, failed), as no microphone is used there
    var demo: String? = nil }

struct RecordVoiceSheet: View {
    @Environment(\.dismiss) private var dismiss
    @StateObject private var rec = VoiceRecorder()
    @State private var consent = false
    @State private var hasKey = true
    @State private var moreBelow = true
    @State private var viewport: CGFloat = 0
    @State private var mic: (name: String, bluetooth: Bool)? = nil
    let saved: (String) -> Void

    var body: some View {
        VStack(spacing: 0) {
            header.padding(.top, 28).padding(.horizontal, 32)
            script.padding(.horizontal, 28).padding(.top, 18)
            recorder.padding(.top, 18).padding(.horizontal, 32)
            Spacer(minLength: 12)
            footer
        }
        .frame(width: 600, height: 620)
        .task { hasKey = await Task.detached { Keys.stored("elevenlabs") }.value }   // a Keychain lookup, off the main thread
        .task { while !Task.isCancelled { mic = VoiceRecorder.inputDevice(); try? await Task.sleep(for: .seconds(2)) } }   // follows a change of input
        .onAppear {
            guard MWTest.enabled, let d = VoiceSheet.shared.demo else { return }
            switch d {
            case "recording": rec.step = .recording; rec.seconds = 47; rec.voiced = 41; rec.level = 0.6
            case "recorded": rec.step = .recorded; rec.seconds = 112; rec.voiced = 90; consent = true
            case "done": rec.step = .done; rec.seconds = 112; rec.voiced = 90
            case "failed": rec.step = .failed("Your ElevenLabs plan does not include voice cloning; elevenlabs.io/pricing lists the plans that do. Until then translation uses a stock voice.")
            default: break
            }
        }
        .animation(.smooth(duration: 0.25), value: rec.step)
        .onDisappear { rec.close() }
    }

    // ---- the parts, top to bottom ----

    private var header: some View {
        VStack(spacing: 8) {
            Image(systemName: "waveform").font(.system(size: 22, weight: .semibold)).foregroundStyle(Look.onButton)
                .frame(width: 48, height: 48).background(Circle().fill(Look.button.gradient))
            Look.heading("Record Your Voice", 22, classic: .system(size: 24, weight: .bold))
            Text("Read the text aloud the way you speak in a meeting. Mimeet stops on its own when it has enough, in about two minutes.")
                .font(.body).foregroundStyle(.secondary).multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
        }
    }

    private var script: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    Text(VoiceScript.text).font(.system(size: 17)).lineSpacing(6).textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(20).padding(.bottom, 24)
                    // where the text ends: once it is in view, the "more below" hint goes away
                    Color.clear.frame(height: 1).id("end").background(GeometryReader { g in
                        Color.clear.preference(key: ScriptEndKey.self, value: g.frame(in: .named("script")).minY)
                    })
                }
            }
            .coordinateSpace(name: "script")
            // the text itself fades out toward the bottom while more is below, so the hint sits on a clear area, not on a line
            .mask(LinearGradient(stops: [.init(color: .black, location: 0), .init(color: .black, location: moreBelow ? 0.62 : 1),
                                         .init(color: .black.opacity(moreBelow ? 0 : 1), location: 1)], startPoint: .top, endPoint: .bottom))
            .background(GeometryReader { g in Color.clear.onAppear { viewport = g.size.height }.onChange(of: g.size.height) { _, h in viewport = h } })
            .onPreferenceChange(ScriptEndKey.self) { y in moreBelow = y > viewport + 4 }
            .overlay(alignment: .bottom) {
                if moreBelow {
                    ZStack(alignment: .bottom) {
                        Button { withAnimation(.smooth) { proxy.scrollTo("end", anchor: .bottom) } } label: {
                            Label("Scroll for more", systemImage: "chevron.down").font(.subheadline.weight(.medium))
                                .padding(.horizontal, 12).padding(.vertical, 6)
                                .background(Capsule().fill(.regularMaterial)).overlay(Capsule().stroke(Color.primary.opacity(0.1)))
                        }.buttonStyle(.plain).padding(.bottom, 10).cov("settings.voice_out.scroll_more")
                    }.transition(.opacity)
                }
            }
            .animation(.smooth(duration: 0.2), value: moreBelow)
        }
        .frame(maxHeight: .infinity)
        .surface(14)
        .opacity(rec.step == .done ? 0.45 : 1)
    }

    /// The round button in the middle: record, stop (with how much is collected as a ring around it), or the result.
    private var recorder: some View {
        VStack(spacing: 10) {
            ZStack {
                Circle().stroke(Color.secondary.opacity(0.18), lineWidth: 4)
                Circle().trim(from: 0, to: ringValue).stroke(ringColor, style: StrokeStyle(lineWidth: 4, lineCap: .round))
                    .rotationEffect(.degrees(-90)).animation(.linear(duration: 0.1), value: ringValue)
                bigButton
            }.frame(width: 76, height: 76)
            if rec.step == .idle || rec.step == .recording, let mic {
                Label(mic.bluetooth ? "\(mic.name) is Bluetooth: it makes a muffled voice. Choose your Mac's microphone in System Settings › Sound › Input."
                                    : "Microphone: \(mic.name)", systemImage: mic.bluetooth ? "exclamationmark.triangle.fill" : "mic")
                    .font(.subheadline).foregroundStyle(mic.bluetooth ? Color.orange : Color.secondary)
                    .multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
            }
            Text(statusText).font(.callout.weight(.medium)).foregroundStyle(statusColor)
                .multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            if rec.step == .recorded || rec.step == .sending || isFailedAfterRecording {
                Toggle(isOn: $consent) { Text("This is my own voice, and ElevenLabs may make a voice from it in my account") }
                    .toggleStyle(.checkbox).font(.subheadline).disabled(rec.step == .sending)
            }
        }.frame(maxWidth: .infinity)
    }

    @ViewBuilder private var bigButton: some View {
        switch rec.step {
        case .idle, .failed:
            Button { if isFailedAfterRecording { return }; rec.discard(); rec.start() } label: {
                Image(systemName: "mic.fill").font(.system(size: 24, weight: .semibold)).foregroundStyle(.white)
                    .frame(width: 62, height: 62).background(Circle().fill(Color.red.gradient))
            }.buttonStyle(.plain).disabled(!hasKey || isFailedAfterRecording).help("Start recording").cov("settings.voice_out.record")
        case .recording:
            Button { rec.stop() } label: {
                RoundedRectangle(cornerRadius: 6).fill(.white).frame(width: 20, height: 20)
                    .frame(width: 62, height: 62).background(Circle().fill(Color.red.gradient))
                    .scaleEffect(1 + CGFloat(rec.level) * 0.06)
            }.buttonStyle(.plain).disabled(rec.voiced < VoiceScript.minVoiced).help("Stop (after at least a minute of speech)")
        case .recorded, .sending:
            Image(systemName: "checkmark").font(.system(size: 26, weight: .bold)).foregroundStyle(.white)
                .frame(width: 62, height: 62).background(Circle().fill(Color.green.gradient))
        case .done:
            Image(systemName: "person.wave.2.fill").font(.system(size: 24, weight: .semibold)).foregroundStyle(.white)
                .frame(width: 62, height: 62).background(Circle().fill(Color.green.gradient))
        }
    }

    private var footer: some View {
        HStack(spacing: 10) {
            Label("Sent to ElevenLabs only when you click Make My Voice, then deleted here", systemImage: "lock.fill").font(.subheadline).foregroundStyle(.secondary)
            Spacer()
            if rec.step == .recorded || isFailedAfterRecording {
                Button("Record Again") { consent = false; rec.discard(); rec.start() }
            }
            if rec.step == .done {
                Button("Done") { dismiss() }.keyboardShortcut(.defaultAction).mainButton()
            } else {
                Button("Cancel") { rec.discard(); dismiss() }.keyboardShortcut(.cancelAction).disabled(rec.step == .sending)
                Button(rec.step == .sending ? "Making Your Voice…" : "Make My Voice") { rec.makeVoice(name: "My voice (Mimeet)", saved: saved) }
                    .keyboardShortcut(.defaultAction).mainButton()
                    .disabled(!(rec.step == .recorded || isFailedAfterRecording) || !consent || !hasKey).cov("settings.voice_out.make_voice")
            }
        }
        .controlSize(.large)
        .padding(.horizontal, 24).padding(.vertical, 16)
        .background(.bar)
        .overlay(alignment: .top) { Divider() }
    }

    // ---- state shown ----

    private var ringValue: CGFloat {
        switch rec.step {
        case .recording: return CGFloat(min(1, rec.voiced / VoiceScript.targetVoiced))
        case .recorded, .sending, .done: return 1
        default: return 0
        }
    }
    private var ringColor: Color { rec.step == .recording ? .red : .green }
    private var statusText: String {
        switch rec.step {
        case .idle: return hasKey ? "Click to start, then read at your usual pace" : "Needs an ElevenLabs key: add it in Settings › Keys"
        case .recording: return rec.voiced < VoiceScript.minVoiced ? "Listening… keep reading" : "Almost there… keep reading"
        case .recorded: return "Recorded \(time(rec.seconds)). Check the box, then Make My Voice."
        case .sending: return "ElevenLabs is making your voice…"
        case .done: return "Your voice is ready. Translation speaks with it from your next call."
        case .failed(let why): return why
        }
    }
    private var statusColor: Color {
        if case .failed = rec.step { return .red }
        return rec.step == .done ? .green : .secondary
    }
    private var isFailedAfterRecording: Bool {
        if case .failed = rec.step { return FileManager.default.fileExists(atPath: VoiceRecorder.file.path) && rec.voiced >= VoiceScript.minVoiced }
        return false
    }
    private func time(_ s: Double) -> String { String(format: "%d:%02d", Int(s) / 60, Int(s) % 60) }
}
