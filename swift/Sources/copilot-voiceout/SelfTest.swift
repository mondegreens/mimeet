// `copilot-voiceout selftest`: the buffer and resampler rules, without a device. Prints one JSON line per check and a summary.
import Foundation

func selfTest() -> Bool {
    var results: [(String, Bool, String)] = []
    func check(_ name: String, _ ok: Bool, _ detail: String = "") { results.append((name, ok, detail)) }
    let rate = 48_000.0, pre = Int(rate * 0.12)
    var out = [Float](repeating: 0, count: 512)
    func read(_ jb: JitterBuffer, _ n: Int) -> [Float] { var got: [Float] = []; var left = n
        while left > 0 { let k = min(512, left); out.withUnsafeMutableBufferPointer { jb.read(into: $0.baseAddress!, k) }; got += out[0..<k]; left -= k }
        return got }

    // 1. a phrase is held until 120 ms are in hand
    do {
        let jb = JitterBuffer(capacity: Int(rate * 30), prebuffer: pre)
        jb.write([Float](repeating: 0.5, count: Int(rate * 0.05)))
        let a = read(jb, 512)
        jb.write([Float](repeating: 0.5, count: Int(rate * 0.08)))
        let b = read(jb, 512)
        check("holds_until_start_buffer", a.allSatisfy { $0 == 0 } && b.allSatisfy { $0 == 0.5 }, "first read silent, second plays")
    }
    // 2. a short phrase with its end in hand plays at once, and its end is not an underrun
    do {
        let jb = JitterBuffer(capacity: Int(rate * 30), prebuffer: pre)
        jb.write([Float](repeating: 0.25, count: 1440)); jb.markEnd()
        let a = read(jb, 2048)
        check("short_phrase_plays_without_waiting", a.prefix(1440).allSatisfy { $0 == 0.25 } && a.suffix(608).allSatisfy { $0 == 0 } && jb.underruns == 0, "underruns \(jb.underruns)")
    }
    // 3. order kept across batches, no sample lost or repeated
    do {
        let jb = JitterBuffer(capacity: Int(rate * 30), prebuffer: pre)
        var ramp: [Float] = []; for i in 0..<20_000 { ramp.append(Float(i)) }
        for s in stride(from: 0, to: ramp.count, by: 777) { jb.write(Array(ramp[s..<min(s + 777, ramp.count)])) }
        jb.markEnd()
        let got = read(jb, 20_480)
        check("order_kept_across_batches", Array(got.prefix(20_000)) == ramp && jb.underruns == 0, "played \(jb.played)")
    }
    // 4. a gap inside a phrase is silence and counts as an underrun; play resumes after the start buffer refills
    do {
        let jb = JitterBuffer(capacity: Int(rate * 30), prebuffer: pre)
        jb.write([Float](repeating: 0.5, count: pre))
        _ = read(jb, pre + 512)
        let u1 = jb.underruns
        jb.write([Float](repeating: 0.5, count: 100))
        let held = read(jb, 512)
        check("gap_is_silence_and_counted", u1 == 1 && held.allSatisfy { $0 == 0 }, "underruns \(u1), small refill held")
    }
    // 5. clear drops what was queued
    do {
        let jb = JitterBuffer(capacity: Int(rate * 30), prebuffer: pre)
        jb.write([Float](repeating: 0.5, count: pre * 2)); jb.clear()
        let a = read(jb, 512)
        check("clear_drops_queue", a.allSatisfy { $0 == 0 } && jb.buffered == 0)
    }
    // 6. a full buffer drops the excess and counts it
    do {
        let jb = JitterBuffer(capacity: 1000, prebuffer: 10)
        jb.write([Float](repeating: 0.1, count: 1500))
        check("overflow_counted", jb.buffered == 1000 && jb.droppedSamples == 500)
    }
    // 7. resampler: 24 kHz → 48 kHz doubles the length, keeps a continuous ramp across batch edges
    do {
        var rs = Resampler(from: 24_000, to: 48_000)
        var all: [Float] = []
        for s in stride(from: 0, to: 2400, by: 240) { all += rs.process((s..<(s + 240)).map { Int16($0) }) }
        let diffs = zip(all.dropFirst(), all).map { $0 - $1 }
        let step = Float(1) / 32768 / 2
        check("resample_24k_to_48k", abs(all.count - 4800) <= 2 && diffs.allSatisfy { abs($0 - step) < 1e-6 }, "out \(all.count)")
    }
    // 8. resampler: 16 kHz → 48 kHz triples the length
    do {
        var rs = Resampler(from: 16_000, to: 48_000)
        var n = 0; for _ in 0..<10 { n += rs.process([Int16](repeating: 1000, count: 160)).count }
        check("resample_16k_to_48k", abs(n - 4800) <= 3, "out \(n)")
    }
    var ok = true
    for (name, pass, detail) in results { ok = ok && pass; say(["check": name, "status": pass ? "PASS" : "FAIL", "detail": detail]) }
    say(["selftest": ok ? "PASS" : "FAIL", "checks": results.count, "passed": results.filter { $0.1 }.count])
    return ok
}
