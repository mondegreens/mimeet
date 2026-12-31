// macOS's permission for the microphone, for what records the person outside a call (Try the Translation, Record Your Voice, the
// microphone buttons of the text fields), and the recordings an app that quit in the middle left behind.
import AVFoundation
import CopilotKit
import Foundation

/// Asks for the microphone. macOS answers when the person does, perhaps after the sheet that asked is closed: `withdraw` makes
/// such an answer count for nothing, or Mimeet would record with no window to show it.
@MainActor final class MicrophoneQuestion {
    var status: () -> AVAuthorizationStatus = { AVCaptureDevice.authorizationStatus(for: .audio) }
    var request: (@escaping @Sendable (Bool) -> Void) -> Void = { AVCaptureDevice.requestAccess(for: .audio, completionHandler: $0) }
    private var asked = 0
    static let denied = "Mimeet may not use the microphone. Allow it in System Settings › Privacy & Security › Microphone, then try again."

    func ask(_ answer: @escaping @MainActor (Bool) -> Void) {
        asked += 1
        switch status() {
        case .authorized: answer(true)
        case .notDetermined:
            let mine = asked
            request { allowed in Task { @MainActor in if self.asked == mine { answer(allowed) } } }
        default: answer(false)
        }
    }
    func withdraw() { asked += 1 }
}

/// Records a sentence or two as the engine reads them (voice/recorded-sentence.ts), in a folder only this person can open.
@MainActor enum SentenceRecorder {
    static let folderPrefix = "mimeet-try-"
    static let didNotStart = "The recording did not start. Check the microphone and try again."
    /// nil when the microphone gave no sound
    static func start(_ file: URL, seconds: Double, delegate: AVAudioRecorderDelegate) throws -> AVAudioRecorder? {
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let recorder = try AVAudioRecorder(url: file, settings: [AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 16_000, AVNumberOfChannelsKey: 1,
                                                                 AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false])
        recorder.delegate = delegate
        return recorder.record(forDuration: seconds) ? recorder : nil
    }
}

/// A recording belongs to the sheet or the field that made it. Neither outlives the app, so what is found at the start is of no use to
/// anyone.
@MainActor enum LeftRecordings {
    static func remove(tryOuts folder: URL = FileManager.default.temporaryDirectory, voice: URL? = nil) {
        let files = FileManager.default
        let left = ((try? files.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? []).filter { $0.lastPathComponent.hasPrefix(SentenceRecorder.folderPrefix) }
        for url in left + [voice ?? VoiceRecorder.file] where files.fileExists(atPath: url.path) {
            do { try files.removeItem(at: url) } catch { Log.shared.event("left_recording_kept", ["error": "\(error)"]) }
        }
    }
}
