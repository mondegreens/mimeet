import XCTest
import CAtomics
import CopilotKit
@testable import copilot_capture

/// The live voice and its translation are two tones of their own, played through the hub's render callbacks, and each is measured apart in
/// every 20 ms of what the listener hears. Failures a person meets: silence while the other person speaks, because the translation is being
/// made, is paused, or its worker is gone; a live voice so loud that the translation is lost in it; a translation that stays on top of
/// somebody who cuts in; the person's own voice sent to the others without a yes.
final class LiveVoicePresenceTests: XCTestCase {
    private static let liveHz = 300.0, translatedHz = 1000.0, blocksPerWindow = 2
    private static let level: Float = 0.4
    private var fixture: HubFixture!
    private var phase = 0
    override func setUpWithError() throws { fixture = try HubFixture() }
    override func tearDown() { fixture = nil }

    private func tone(_ hz: Double, _ frames: Int, from: Int = 0) -> [Float] {
        (from..<from + frames).map { Self.level * Float(sin(2 * .pi * hz * Double($0) / 48_000)) }
    }
    private func translate(_ lane: VoiceLane, ms: Int) {
        let schedule = lane == .speak ? fixture.speakSchedule : fixture.listenSchedule
        let ticket = UInt64(mc_voice_schedule_prepare(schedule)), pcm = tone(Self.translatedHz, ms * 48)
        XCTAssertEqual(pcm.withUnsafeBufferPointer { mc_voice_schedule_push(schedule, ticket, 0, $0.baseAddress, UInt32(pcm.count)) }, 1)
        mc_voice_schedule_end(schedule, ticket)
    }
    /// How much of one tone is in a window, 1 for the tone at the level it was made.
    private func share(_ hz: Double, _ window: [Float]) -> Double {
        var re = 0.0, im = 0.0
        for (i, x) in window.enumerated() { let a = 2 * .pi * hz * Double(i) / 48_000; re += Double(x) * cos(a); im += Double(x) * sin(a) }
        return 2 * (re * re + im * im).squareRoot() / Double(window.count) / Double(Self.level)
    }
    private struct Heard { let ms: Int, live: Double, translated: Double }
    /// Both people speak all the time; what one lane's listener hears in every 20 ms.
    private func listen(_ lane: VoiceLane, ms: Int) -> [Heard] {
        (0..<ms / 20).map { index in
            var window: [Float] = []
            for _ in 0..<Self.blocksPerWindow {
                let live = tone(Self.liveHz, HubFixture.frames, from: phase); phase += HubFixture.frames
                if lane == .speak { fixture.pushOwn(live); window += fixture.renderSpeak() } else { fixture.pushOriginal(live); window += fixture.renderListen() }
            }
            return Heard(ms: (index + 1) * 20, live: share(Self.liveHz, window), translated: share(Self.translatedHz, window))
        }
    }
    private func dB(_ a: Double, over b: Double) -> Double { 20 * log10(max(a, 1e-6) / max(b, 1e-6)) }
    private func begin(_ lane: VoiceLane) {
        fixture.hub!.setLiveVolume(.speak, 0.5)
        if lane == .speak { fixture.setSpeak(.translated) } else { fixture.setListen(.interpreted) }
    }
    private func report(_ name: String, _ lane: VoiceLane, _ values: String) { print("METRIC \(name) \(lane.rawValue): \(values)") }

    // 1. The live voice does not depend on the translation. Mutant: silence until the first translated word
    func testALiveVoiceIsHeardFromItsFirstMomentWithNoTranslationAndNoWorker() {
        for lane in VoiceLane.allCases {
            begin(lane)
            let heard = listen(lane, ms: 3000), quietest = heard.map(\.live).min()!
            report("live voice while no translation comes", lane, "first 20 ms \(heard[0].live), quietest \(quietest)")
            XCTAssertGreaterThan(quietest, 0.24)
        }
    }
    // Mutant: the other language is loud until its translation comes, and again in every pause of it
    func testWhileATranslationIsOnTheLiveVoiceIsQuietAtOnceAndStaysSo() {
        for lane in VoiceLane.allCases {
            begin(lane)
            let first = listen(lane, ms: 1000), quietAfter = first.first { $0.live <= 0.26 }?.ms ?? .max
            translate(lane, ms: 1000)
            let rest = first.filter { $0.ms > 200 } + listen(lane, ms: 4000), loudest = rest.map(\.live).max()!
            report("live voice while a translation is on", lane, "quiet after \(quietAfter) ms, never over \(loudest) from then on")
            XCTAssertLessThanOrEqual(quietAfter, 200); XCTAssertLessThanOrEqual(loudest, 0.26)
            fixture = try! HubFixture(); phase = 0
        }
    }
    // Mutant: a translation that is switched off, or failed, leaves the other side quiet
    func testWithTheTranslationOffTheOtherSideIsInFull() {
        begin(.listen); translate(.listen, ms: 400); _ = listen(.listen, ms: 1000)
        fixture.setListen(.original)
        XCTAssertGreaterThan(listen(.listen, ms: 200).map(\.live).min()!, 0.98)
    }
    // 2. The balance follows. Mutant: the live voice stays as loud as the translation, or is gone
    func testTheTranslationLeadsWithin200MsAndTheLiveVoiceStaysAudible() {
        for lane in VoiceLane.allCases {
            begin(lane); _ = listen(lane, ms: 200)
            translate(lane, ms: 2000)
            let heard = listen(lane, ms: 2000), after = heard.first { dB($0.translated, over: $0.live) >= 12 }?.ms ?? .max
            let settled = heard.filter { $0.ms > 200 }, least = settled.map(\.live).min()!, lead = settled.map { dB($0.translated, over: $0.live) }.min()!
            report("translation leads by 12 dB", lane, "after \(after) ms, by \(lead) dB, live voice at \(least)")
            XCTAssertLessThanOrEqual(after, 200); XCTAssertGreaterThanOrEqual(lead, 12); XCTAssertGreaterThan(least, 0.1)
            let back = listen(lane, ms: 1000).first { $0.live > 0.24 }?.ms ?? .max
            report("live voice comes forward after the translation", lane, "\(back) ms")
            XCTAssertLessThanOrEqual(back, 700)
            fixture = try! HubFixture(); phase = 0
        }
    }
    // Mutant: the live voice jumps up in every pause between two phrases
    func testAShortPauseBetweenTwoPhrasesDoesNotPumpTheLiveVoice() {
        begin(.listen); translate(.listen, ms: 600); _ = listen(.listen, ms: 600)
        let pause = listen(.listen, ms: 300)
        report("live voice in a 300 ms pause", .listen, "loudest \(pause.map(\.live).max()!)")
        XCTAssertLessThan(pause.map(\.live).max()!, 0.2)
    }
    // 4. Whoever cuts in is the one who listens to this lane: what they hear gets quieter, and what they do not understand never leads.
    // Mutant: a cough makes the other language louder than its translation
    func testALoweredTranslationIsQuieterWithin200MsAndStillLeadsTheLiveVoice() {
        for lane in VoiceLane.allCases {
            begin(lane); translate(lane, ms: 2000); _ = listen(lane, ms: 400)
            fixture.hub!.givesWay(lane).lower(forMs: 1000, nowNs: fixture.hostNs)
            let heard = listen(lane, ms: 800), after = heard.first { $0.translated < 0.5 }?.ms ?? .max, lead = heard.map { dB($0.translated, over: $0.live) }.min()!
            report("translation at half after the lowering", lane, "\(after) ms, then live \(heard.last!.live) translated \(heard.last!.translated), leading by \(lead) dB at least")
            XCTAssertLessThanOrEqual(after, 200); XCTAssertGreaterThan(lead, 3, "the other language is louder than its translation"); XCTAssertGreaterThan(heard.last!.translated, 0.25)
            fixture = try! HubFixture(); phase = 0
        }
    }
    // 3. Two people speak at once and both translations pause. Mutant: both hear nothing
    func testWithBothTranslationsPausedNobodySitsInSilence() {
        for lane in VoiceLane.allCases { begin(lane); translate(lane, ms: 2000) }
        for lane in VoiceLane.allCases { _ = listen(lane, ms: 400) }
        for lane in VoiceLane.allCases { fixture.hub!.givesWay(lane).hold(forMs: 3000, nowNs: fixture.hostNs) }
        for lane in VoiceLane.allCases {
            let heard = listen(lane, ms: 1200), silentFrom = heard.first { $0.translated < 0.02 }?.ms ?? .max
            let forward = heard.first { $0.live > 0.24 }?.ms ?? .max, quietest = heard.map(\.live).min()!
            report("paused", lane, "translation silent after \(silentFrom) ms, live voice forward after \(forward) ms, never under \(quietest)")
            XCTAssertLessThanOrEqual(silentFrom, 460); XCTAssertLessThanOrEqual(forward, silentFrom + 300); XCTAssertGreaterThan(quietest, 0.1)
        }
    }
    // Mutant: the person's own voice is sent to the others before its volume is known, or a stopped lane still sends it
    func testTheOwnVoiceIsSentUnderTheTranslationOnlyAtItsVolumeAndNeverWhenStopped() {
        fixture.setSpeak(.translated)
        translate(.speak, ms: 400)
        XCTAssertLessThan(listen(.speak, ms: 1000).map(\.live).max()!, 1e-3, "sent before its volume is known")
        fixture.hub!.setLiveVolume(.speak, 0.5); fixture.setSpeak(.stopped)
        XCTAssertLessThan(listen(.speak, ms: 200).map(\.live).max()!, 1e-3, "sent while stopped")
    }
    // Mutant: the volume turned up in the middle of a call sends a burst of the person's voice in full, or turned down to nothing still sends it
    func testTheOwnVoiceComesAndGoesInTheMiddleOfATranslationWithoutABurst() {
        fixture.setSpeak(.translated); translate(.speak, ms: 2000); _ = listen(.speak, ms: 400)
        for _ in 0..<2 {
            fixture.hub!.setLiveVolume(.speak, 0.5)
            let on = listen(.speak, ms: 400)
            report("own voice turned up", .speak, "loudest \(on.map(\.live).max()!), then \(on.last!.live)")
            XCTAssertLessThanOrEqual(on.map(\.live).max()!, 0.26); XCTAssertGreaterThan(on.last!.live, 0.15)
            fixture.hub!.setLiveVolume(.speak, 0)
            XCTAssertLessThan(listen(.speak, ms: 400).map(\.live).max()!, 1e-3, "sent after it was turned down to nothing")
        }
    }
    // Mutant: the slider changes nothing until the next phrase or call, silence still lets the other language through, a turn is heard as a
    // jump, or the listener's volume changes what is sent to the others
    func testTheListenerSetsHowLoudTheOtherSideIsUnderTheTranslation() {
        begin(.listen); begin(.speak); translate(.listen, ms: 2000); _ = listen(.listen, ms: 400)
        let middle = listen(.listen, ms: 200).last!
        fixture.hub!.setLiveVolume(.listen, 0.25); let quieter = listen(.listen, ms: 400).last!
        fixture.hub!.setLiveVolume(.listen, 0); let silent = listen(.listen, ms: 400).last!
        fixture.hub!.setLiveVolume(.listen, 1); let rising = listen(.listen, ms: 400), loud = rising.last!
        report("live voice at a quarter, none and all of the slider", .listen, "\(middle.live) -> \(quieter.live), \(silent.live), \(loud.live); translation \(loud.translated)")
        XCTAssertEqual(quieter.live, middle.live / 4, accuracy: 0.01); XCTAssertLessThan(silent.live, 1e-3)
        XCTAssertEqual(loud.live, middle.live * 4, accuracy: 0.02); XCTAssertEqual(silent.translated, middle.translated, accuracy: 0.02)
        XCTAssertLessThan(zip(rising, rising.dropFirst()).map { $1.live - $0.live }.max()!, 0.1, "a jump")
        XCTAssertEqual(listen(.speak, ms: 400).last!.live, 0.25, accuracy: 0.01, "the listener's volume reached the others")
        fixture.hub!.setLiveVolume(.speak, CaptureVoiceTunables.liveVolume)
        XCTAssertEqual(listen(.speak, ms: 400).last!.live, 0.2, accuracy: 0.01, "until the person chooses, a fifth of their voice")
        fixture.setListen(.original)
        fixture.hub!.setLiveVolume(.listen, 0)
        XCTAssertGreaterThan(listen(.listen, ms: 200).map(\.live).min()!, 0.98, "with no translation they are heard in full")
    }
    // What the others hear is what the echo canceller must know. Mutant: the own voice comes back from their side as their words
    func testTheOwnVoiceIsInTheReturnReference() {
        begin(.speak)
        let sent = listen(.speak, ms: 20)
        var chunk = mc_chunk_t(), out = [Float](repeating: 0, count: 4096), reference: [Float] = []
        while out.withUnsafeMutableBufferPointer({ mc_spsc_pop(fixture.hub!.returnReference, $0.baseAddress, $0.count, &chunk) }) == 1 { reference += out.prefix(Int(chunk.frames)) }
        XCTAssertEqual(share(Self.liveHz, reference), sent[0].live, accuracy: 1e-3)
    }
    // Mutant: two loud voices together are clipped into noise beyond full scale
    func testTheSumNeverLeavesFullScale() {
        begin(.listen); fixture.startParent(on: fixture.listenSchedule, value: 0.98, frames: 24_000)
        for _ in 0..<50 { fixture.pushOriginal(fixture.constant(0.98)); XCTAssertLessThanOrEqual(fixture.renderListen().max()!, 1) }
    }
}
