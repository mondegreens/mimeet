// Self-test tone: the bar plays 1 kHz at −20 dBFS; capture taps the bar's own process with a muted
// tap, writes it into remote.ring between self_test marks, and judges level and frequency.
import CoreAudio
import CopilotKit
import Foundation

extension Capture {
    func runSelfTest(id: String, bar: Connection) {
        let rp = pipes[.remote]!
        // Only the bar's own process object: without it a tap would miss the tone and the tone would be audible, so fail instead.
        guard let barObj = HAL.processObject(pid: bar.peerPID) else {
            events.emit("self_test_result", ["id": id, "pass": false, "err": "bar_not_in_hal", "pid": Int(bar.peerPID)]); return
        }
        let mode: TapSource.Mode = .processes([barObj])
        let tap = TapSource(mode: mode, muted: true, pipe: rp, flags: flags, outputUID: nil)
        var buf: [Int16] = []; buf.reserveCapacity(16_000 * 4)
        wlock.lock()
        rp.selfTestTap = { p, n in buf.append(contentsOf: UnsafeBufferPointer(start: p, count: n)) }
        rp.sourceStarted(rate: 48_000, continuing: false)
        let st = tap.start()
        rp.sourceStarted(rate: tap.rate, continuing: false)
        wlock.unlock()
        guard st == noErr else {
            wlock.lock(); rp.selfTestTap = nil; wlock.unlock()
            events.emit("self_test_result", ["id": id, "pass": false, "err": "tap_start", "osstatus": Int(st)]); return
        }
        remote = tap
        let first = rings[.remote]!.writeIndex
        let ms = 2000
        bar.send("cmd", ["id": "tone-\(id)", "name": "play_tone", "args": ["hz": 1000, "dbfs": -20, "ms": ms]], src: "capture")
        ctl.asyncAfter(deadline: .now() + .milliseconds(ms + 700)) { [self] in
            wlock.lock()
            tap.stop(); remote = nil
            rp.selfTestTap = nil; rp.resetQueue(); rp.nextNs = nil
            let samples = buf
            wlock.unlock()
            let last = rings[.remote]!.writeIndex
            if last > first { marks.add(channel: .remote, type: "gap", first: first, last: last - 1, cause: "self_test", tNs: HostClock.ns()) }
            let r = Capture.judgeTone(samples, hz: 1000, dbfs: -20)
            events.emit("self_test_result", ["id": id, "tone_rms_db": r.rms, "peak_hz": r.peak, "pass": r.pass, "samples": samples.count,
                                             "first_sample": first, "last_sample": last == 0 ? 0 : last - 1, "tap": tap.tapID != 0 ? "ok" : "none"])
        }
    }
    func selfTestAck(_ m: [String: Any]) {
        if let id = m["id"] as? String, id.hasPrefix("tone-") { Log.shared.event("bar_tone_ack", ["ok": m["ok"] as? Bool ?? false]) }
    }

    /// Skips to the first non-zero sample + 200 ms, takes 1.5 s: RMS in dBFS and the peak of a 5 Hz-step Goertzel scan.
    static func judgeTone(_ s: [Int16], hz: Double, dbfs: Double) -> (rms: Double, peak: Double, pass: Bool) {
        guard let start = s.firstIndex(where: { $0 != 0 }) else { return (-200, 0, false) }
        let a = start + 3_200, n = 24_000
        guard s.count >= a + n else { return (-200, 0, false) }
        let x = s[a..<(a + n)].map { Double($0) / 32768 }
        let rms = (x.reduce(0) { $0 + $1 * $1 } / Double(n)).squareRoot()
        let rmsDb = rms > 0 ? 20 * log10(rms) : -200
        func power(_ f: Double) -> Double {
            let w = 2 * Double.pi * f / 16_000, c = 2 * cos(w)
            var s1 = 0.0, s2 = 0.0
            for v in x { let s0 = v + c * s1 - s2; s2 = s1; s1 = s0 }
            return s1 * s1 + s2 * s2 - c * s1 * s2
        }
        var best = (f: 0.0, p: -1.0)
        var f = 100.0
        while f <= 4_000 { let p = power(f); if p > best.p { best = (f, p) }; f += 5 }
        let r = (rmsDb * 10).rounded() / 10
        return (r, best.f, abs(rmsDb - dbfs) <= 3 && abs(best.f - hz) <= 20)
    }
}
