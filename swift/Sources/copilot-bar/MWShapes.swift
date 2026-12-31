// The live window's voice translation switch (Speak as / Listen as), and the cleaning of stream text.
import AppKit
import CopilotKit
import SwiftUI

/// Stream text is untrusted: direction overrides stripped, as LiveStream.str.
func liveText(_ v: Any?) -> String {
    let s = (v as? String) ?? (v as? NSNumber).map { $0.stringValue } ?? ""
    return s.replacingOccurrences(of: "[\u{202A}-\u{202E}\u{2066}-\u{2069}\u{200E}\u{200F}]", with: "", options: .regularExpression)
}
/// The flag shown beside a language: that of the region macOS names as the language's most likely one, or a globe when it names none.
@MainActor enum LanguageFlag {
    /// The menus are drawn again on every change of the call, and the tags are the same hundred or so.
    private static var known: [String: String] = [:]
    static func of(_ tag: String) -> String {
        if let flag = known[tag] { return flag }
        let flag = flag(of: Locale.Language(identifier: Locale.Language(identifier: tag).maximalIdentifier).region?.identifier ?? "")
        known[tag] = flag
        return flag
    }
    private static func flag(of region: String) -> String {
        let letters = region.unicodeScalars.filter { ("A"..."Z").contains($0) }
        guard region.count == 2, letters.count == 2 else { return "\u{1F310}" }
        let regionalIndicatorA: UInt32 = 0x1F1E6, a: UInt32 = 0x41
        return String(String.UnicodeScalarView(letters.compactMap { UnicodeScalar($0.value - a + regionalIndicatorA) }))
    }
}

/// Voice translation: two menus in the header. Speak as: the call hears the translated voice; Off: the person's own voice goes through
/// the same virtual microphone. Listen as: the person hears the other side translated; Off: their original audio. The options are the
/// route resolver's dated snapshot as capture publishes it, and a choice is named only once capture reports it audible.
struct VoiceOutSwitch: View {
    @ObservedObject var live: LiveStream
    let v: VoiceOutState
    /// a narrow window: "Speak as" and "Listen as" stand small above each menu instead of in it, so both take less room
    var compact = false

    private var snapshot: VoiceSnapshot { v.snapshot }
    private func label(_ tag: String?) -> String {
        guard let tag, !tag.isEmpty else { return "" }
        return "\(LanguageFlag.of(tag)) \(live.voiceTargets.first { $0.bcp47 == tag }?.label ?? tag)"
    }
    /// Why a lane cannot be switched now (its device) and what to do, or nil.
    private func blocked(_ lane: VoiceLane) -> LanguageMenuList.Choices? {
        let because = { (line: String) in LanguageMenuList.Choices.blocked([line], settings: false) }
        if !live.voiceCaptureLinked { return because(live.voiceText("capture_unavailable")) }
        if snapshot.recording == .off { return because("Recording is off, so translation is off.") }
        switch lane {
        case .speak:
            switch snapshot.uplink.status {
            case .processed: return nil
            case .notBlackhole: return .blocked(LanguageMenuList.otherMicrophone(callApp: live.callApp), settings: false)
            case .unavailable: return .blocked([live.voiceText(snapshot.uplink.reason ?? "uplink_unavailable")], settings: true)
            }
        case .listen:
            return snapshot.headphones.state == .lost ? because("Listen as is paused: your Mac has no sound output now. Speak as continues.") : nil
        }
    }
    /// What a lane plays now, as its menu names it.
    private func current(_ lane: VoiceLane) -> String {
        let state = v.lane(lane)
        if let pending = live.voicePending[lane] { return "\(label(pending))…" }
        switch state.state {
        case .own, .off: return lane == .speak ? "Your Voice" : "Original"
        case .preparing: return "\(label(state.requestedTarget))…"
        case .suspended: return "\(label(state.audibleTarget ?? state.requestedTarget)) (paused)"
        case .translating, .recovering, .faulted: return label(state.audibleTarget ?? state.requestedTarget)
        }
    }
    /// The others still hear the translation of what the person said: an answer that has not come yet is no silence of theirs.
    static func stillPlaying(_ state: LaneSnapshot) -> Bool {
        state.lane == .speak && state.state == .translating && state.backlog.unsynthesizedMs + state.backlog.unrenderedMs > 0
    }
    private func seconds(_ ms: Int64) -> String { String(format: "%.1f s", Double(ms) / 1000) }
    /// One lane's state in plain words for the help text: target, voice, backlog, counts, timing, recognition and faults.
    private func laneDetail(_ lane: VoiceLane) -> [String] {
        let state = v.lane(lane), name = lane == .speak ? "Speak as" : "Listen as"
        guard state.state != .own && state.state != .off else { return ["\(name): off."] }
        var lines = ["\(name): \(current(lane))."]
        if state.requestedTarget != nil, state.requestedTarget != state.audibleTarget, let requested = state.requestedTarget {
            lines.append("Switching to \(label(requested)); \(label(state.audibleTarget).isEmpty ? "nothing" : label(state.audibleTarget)) plays until then.")
        }
        switch state.voice.preset {
        case .ownClone: lines.append("Voice: your own voice.")
        case .higher: lines.append("Voice: higher stock voice.")
        case .lower: lines.append("Voice: lower stock voice.")
        case .auto: lines.append("Voice: stock voice chosen by pitch.")
        }
        let behind = state.backlog.unsynthesizedMs + state.backlog.unrenderedMs
        if Self.stillPlaying(state) { lines.append("The others still hear your translation.") }
        if state.backlog.delayed || behind > 0 { lines.append("Behind the speaker by \(seconds(behind)).") }
        let c = state.counts
        if c.said + c.unsaid + c.uncertain + c.cancelledByPerson > 0 {
            lines.append("\(c.said) said, \(c.unsaid) not said, \(c.uncertain) uncertain, \(c.cancelledByPerson) stopped by you.")
        }
        if let first = state.timing.firstPcmMs { lines.append("Last phrase: first sound ready after \(seconds(first))" + (state.timing.firstRenderMs.map { ", playing after \(seconds($0))." } ?? ".")) }
        switch state.source.health {
        case .ok: break
        case .degraded: lines.append("Speech recognition is struggling; translation may lag.")
        case .gap: lines.append(live.voiceText("source_gap"))
        case .down: lines.append(live.voiceText("recognizer_down"))
        }
        lines += state.faults.prefix(3).map { live.voiceText($0.reason) }
        return lines
    }
    /// Faults that stand whatever the lanes do (a setting capture could not use): shown even while both lanes are off.
    private var standing: [String] {
        let reasons = Set((snapshot.speak.faults + snapshot.listen.faults).map(\.reason)).filter { $0 == "config_value_invalid" }
        return reasons.sorted().map { live.voiceText($0) }
    }
    private var detail: String {
        var lines = laneDetail(.speak) + laneDetail(.listen) + standing
        switch snapshot.worker.state {
        case .restarting, .starting: lines.append("Translation is starting.")
        case .stopped where snapshot.worker.reason != nil: lines.append(live.voiceText(snapshot.worker.reason ?? ""))
        default: break
        }
        if snapshot.conferenceInputSilent { lines.append(Self.silentMicrophone(recording: snapshot.recording)) }
        if let notice = live.voiceNotice { lines.append(notice) }
        return lines.joined(separator: "\n")
    }
    /// Why the others hear nothing from the person, and what to do.
    static func silentMicrophone(recording: RecordingState) -> String {
        recording == .off ? "Recording is off: your call app\u{2019}s microphone (BlackHole 2ch) is now silent."
            : "The others cannot hear you: your voice does not reach BlackHole 2ch now. Choose your own microphone in the call app\u{2019}s audio settings."
    }
    private var alarm: Bool {
        let active = { (lane: VoiceLane) in v.lane(lane).state != .own && v.lane(lane).state != .off }
        return live.voiceNotice != nil || !live.voiceCaptureLinked || snapshot.conferenceInputSilent || !standing.isEmpty
            || VoiceLane.allCases.contains { active($0) && (!v.lane($0).faults.isEmpty || v.lane($0).state == .faulted || blocked($0) != nil) }
    }
    private func list(_ lane: VoiceLane) -> LanguageMenuList {
        let saved = v.lane(lane).requestedTarget.flatMap { tag in live.voiceTargets.contains { $0.bcp47 == tag } ? nil : tag }
        return LanguageMenuList(choices: blocked(lane) ?? (live.voiceTargetsReceived ? LanguageMenuList.choices(live.voiceTargets, lane: lane) : .waiting),
                                unsupported: saved.map { "\($0): \(live.voiceText("target_unsupported"))" })
    }
    /// What a menu does is always written: an icon with "Original" beside it tells a newcomer nothing.
    @ViewBuilder private func named(_ words: String, @ViewBuilder menu: () -> some View) -> some View {
        if compact && !Look.isMimeet {
            VStack(alignment: .leading, spacing: 0) {
                Text(words).font(.caption2).padding(.leading, 3).accessibilityHidden(true)
                menu()
            }
        } else { menu() }
    }
    var body: some View {
        let speaking = v.lane(.speak).state != .own && v.lane(.speak).state != .off
        let listening = v.lane(.listen).state != .off
        HStack(spacing: 6) {
            if alarm { Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.red) }
            named("Speak as") { LanguageMenu(lane: .speak, icon: speaking ? "waveform" : "mic", label: compact ? current(.speak) : "Speak as: \(current(.speak))",
                         list: list(.speak), note: Self.stillPlaying(v.lane(.speak)) ? "Still playing" : nil) { tag in if let tag { live.setSpeakLang(tag) } else { live.setVoiceOwn() } }.equatable() }
            if speaking { LiveVoiceVolume(lane: .speak, compact: compact) { live.setLiveVolume(.speak, $0) }.equatable() }
            named("Listen as") { LanguageMenu(lane: .listen, icon: listening ? "ear" : "speaker.wave.2", label: compact ? current(.listen) : "Listen as: \(current(.listen))",
                         list: list(.listen)) { live.setListenLang($0) }.equatable() }
            if listening { LiveVoiceVolume(lane: .listen, compact: compact) { live.setLiveVolume(.listen, $0) }.equatable() }
        // no fixed size here: inside the call header's ViewThatFits a fixed-size menu never settles on one candidate, and the window
        // spins at full CPU; the toolbar, which has no such measuring, fixes its size where it places the switch
        }.foregroundStyle(alarm ? AnyShapeStyle(Color.red) : AnyShapeStyle(.secondary))
            .help(detail).accessibilityLabel(detail).cov("live.voice_out")
    }
}

