// What a call leaves for voice translation in $MC/run, and when it goes. The sound of both sides (`voice-master`) goes with the call,
// or at the next start when a crash kept it. A call's own folder, whose journal holds what was said, goes once nothing can continue
// the call: its meeting is in the meetings folder, and deleting that must leave no second copy of the words.
import CopilotKit
import Foundation

enum VoiceLeftovers {
    /// Overwrites the sound files with zeros and removes them: both sides, and the last seconds of the translated voice. Their size
    /// stays until they are gone: a file cut short under a process that still maps it would crash that process.
    static func removeSound(mc: String) {
        let files = [("mic", VoicePaths.master(mc, .mic)), ("remote", VoicePaths.master(mc, .remote)), ("played", mc + "/run/" + PlayedLayout.name)]
        for (kind, path) in files {
            guard let file = FileHandle(forWritingAtPath: path) else { continue }
            do {
                var left = try file.seekToEnd()
                try file.seek(toOffset: 0)
                let zeros = Data(count: 1 << 20)
                while left > 0 { let n = min(left, UInt64(zeros.count)); try file.write(contentsOf: zeros.prefix(Int(n))); left -= n }
                try file.close()
            } catch { Log.shared.event("voice_sound_not_zeroed", ["kind": kind, "error": "\(error)"]) }
            if unlink(path) != 0 { Log.shared.event("voice_sound_kept", ["kind": kind, "errno": Int(errno)]) }
        }
    }
    /// Removes the folder of every call that is not in `keeping`.
    static func removeCalls(mc: String, keeping: Set<String>) {
        let run = mc + "/run", prefix = "voice-", files = FileManager.default
        for name in (try? files.contentsOfDirectory(atPath: run)) ?? [] where name.hasPrefix(prefix) {
            let callId = String(name.dropFirst(prefix.count))
            guard UUID(uuidString: callId) != nil, !keeping.contains(callId) else { continue }
            do { try files.removeItem(atPath: run + "/" + name) }
            catch { Log.shared.event("voice_call_folder_kept", ["call_id": callId, "error": "\(error)"]) }
        }
    }
}
