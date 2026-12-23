// Echo cancellation on capture's worker: WebRTC AEC3 (target MCAEC3) cleans the mic of what the
// speakers play. The far end is the remote channel at 16 kHz, fed before the mic in every worker pass, so it always leads the echo
// (the sound reaches the mic 20-60 ms after it was tapped). mic.ring gets the cleaned mic, mic_raw.ring the raw one; both move in
// 10 ms frames together, so their sample indices and anchors stay the same. Worker thread only; no real-time work here.
import CopilotKit
import Foundation
import MCAEC3

final class AecStage {
    static let frame = 160                     // 10 ms at 16 kHz, AEC3's frame
    private let a: OpaquePointer
    private var render = [Int16](repeating: 0, count: AecStage.frame)
    private var renderN = 0
    private(set) var renderFrames: UInt64 = 0, captureFrames: UInt64 = 0
    /// AEC3's metrics may be read only on the capture side: the worker takes them every second, status() reads the copy
    private let lock = NSLock()
    private var snapshot: [String: Any] = ["erl_db": 0.0, "erle_db": 0.0, "delay_ms": 0]

    init() { a = mc_aec_create() }
    deinit { mc_aec_destroy(a) }

    /// What the speakers play (the remote channel), any number of samples: fed to AEC3 in whole frames.
    func far(_ p: UnsafePointer<Int16>, _ n: Int) {
        var i = 0
        while i < n {
            let k = min(AecStage.frame - renderN, n - i)
            render.withUnsafeMutableBufferPointer { r in for j in 0..<k { r[renderN + j] = p[i + j] } }
            renderN += k; i += k
            if renderN == AecStage.frame {
                render.withUnsafeBufferPointer { mc_aec_render(a, $0.baseAddress) }
                renderN = 0; renderFrames += 1
            }
        }
    }
    /// A hole in the far end (a tap rebuild, a sleep): the canceller gets silence for it, at most 1 s (it keeps only recent history),
    /// so the far end and the mic stay in step.
    func farSilence(_ n: Int) {
        let k = min(n, 16_000)
        let z = [Int16](repeating: 0, count: k)
        z.withUnsafeBufferPointer { far($0.baseAddress!, k) }
    }
    /// One mic frame, cleaned in place.
    func clean(_ frame: UnsafeMutablePointer<Int16>) {
        mc_aec_capture(a, frame); captureFrames += 1
        if captureFrames % 100 == 0 {
            var erl = 0.0, erle = 0.0; var delay: Int32 = 0
            mc_aec_metrics(a, &erl, &erle, &delay)
            let r = { (x: Double) in x.isFinite ? (x * 10).rounded() / 10 : 0 }
            let m: [String: Any] = ["erl_db": r(erl), "erle_db": r(erle), "delay_ms": Int(delay), "render_frames": renderFrames, "capture_frames": captureFrames]
            lock.lock(); snapshot = m; lock.unlock()
        }
    }

    /// ERL and ERLE in dB and the delay AEC3 found (ms), as of the last second; any thread.
    func metrics() -> [String: Any] { lock.lock(); defer { lock.unlock() }; return snapshot.merging(["mode": "aec3"]) { a, _ in a } }
}

/// The Listen-as translation as a second far end: the player keeps what it played in `$MC/run/listen-played.buf`, and a second
/// canceller, after the first, takes it out of the mic. Two cancellers in a row, each with its own delay, because the call's sound
/// and the translation reach the mic over different paths (the tap's time and the player's output time differ, and Bluetooth
/// headphones add ~150 ms to one of them). Idle (no work) when the file has held nothing for the mic's time for 5 s (the player
/// writes every output cycle, silence too, so it works for as long as the player runs).
final class ListenEcho {
    private let stage = AecStage()
    private var played: PlayedBuffer?
    private var ref = [Int16](repeating: 0, count: AecStage.frame)
    private var frames: UInt64 = 0, lastPlayNs: UInt64 = 0
    private(set) var used: UInt64 = 0

    /// One mic frame (already cleaned of the call's sound) whose first sample was heard at `atNs`, cleaned in place.
    func clean(_ frame: UnsafeMutablePointer<Int16>, atNs: UInt64) {
        if frames % 100 == 0 {           // every second: a new player made a new file
            let ino = PlayedBuffer.inode()
            if ino == 0 { played = nil } else if played?.inode != ino { played = PlayedBuffer(writer: false) }
        }
        frames += 1
        guard let p = played else { return }
        let have = ref.withUnsafeMutableBufferPointer { p.read(atNs: atNs, into: $0.baseAddress!, AecStage.frame) }
        if have > 0 { lastPlayNs = atNs }
        guard lastPlayNs > 0, atNs < lastPlayNs + 5_000_000_000 else { return }
        ref.withUnsafeBufferPointer { stage.far($0.baseAddress!, AecStage.frame) }
        stage.clean(frame); used += 1
    }
    func metrics() -> [String: Any] { stage.metrics().merging(["frames_used": used, "file": played != nil]) { a, _ in a } }
}
