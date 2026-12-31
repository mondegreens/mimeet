// The way to a translated call: what the person said in setup they want first, the languages of their last translated call, and the one
// click that turns translation on when the other side speaks another language.
import CopilotKit
import SwiftUI

/// What the person wants of Mimeet first (setup's welcome page, config.json `setup.first_call`).
enum FirstWish: String, CaseIterable {
    case understand, beUnderstood = "be_understood", notes
    var translates: Bool { self != .notes }
    static var saved: FirstWish? { (Config.section("setup")["first_call"] as? String).flatMap(FirstWish.init(rawValue:)) }
}

/// Languages as the person's settings and the services name them.
enum CallLanguage {
    /// One code for one language: no script or region, and one form where services use two.
    static func base(_ tag: String) -> String {
        let code = tag.lowercased().split(whereSeparator: { $0 == "-" || $0 == "_" }).first.map(String.init) ?? ""
        let short = Locale.LanguageCode(code).identifier(.alpha2) ?? code
        return ["nb": "no", "nn": "no", "fil": "tl"][short] ?? short
    }
    /// The language the person's Mac speaks to them.
    static var ofThisMac: String { base(Locale.preferredLanguages.first ?? "en") }
    static func name(_ tag: String, in targets: [TargetOption] = []) -> String {
        targets.first { $0.bcp47 == tag }?.label ?? Locale(identifier: "en").localizedString(forIdentifier: tag) ?? tag
    }
}

/// What is known about the person's languages before anyone speaks: from setup, and from the last call they translated.
struct TranslationHabit: Equatable {
    /// the language Listen as is offered in
    var hears: String
    /// what the person speaks and understands: nothing is offered for it
    var own: Set<String>
    /// the person understands the others and only wants to be understood
    var speaksOnly = false
    /// languages for which the offer was turned down twice
    var declined: Set<String> = []

    static let declinesToStop = 2
    /// nil: the person wants notes only and has never translated a call.
    static func load(macLanguage: String = CallLanguage.ofThisMac) -> TranslationHabit? {
        let voice = Config.section("voice_out"), wish = FirstWish.saved
        let last = { (key: String) in (voice[key] as? String).flatMap { $0.isEmpty ? nil : $0 } }
        if wish == .notes, last("listen_lang") == nil, last("target_lang") == nil { return nil }
        let mine = last("my_language") ?? macLanguage, hears = last("listen_lang") ?? mine
        let turnedDown = (voice["offer_declined"] as? [String: Int] ?? [:]).filter { $0.value >= declinesToStop }
        return TranslationHabit(hears: hears, own: [CallLanguage.base(mine), CallLanguage.base(hears)],
                                speaksOnly: wish == .beUnderstood && last("listen_lang") == nil, declined: Set(turnedDown.keys))
    }
    /// A language the person turned on and heard: the next call offers it.
    static func remember(_ lane: VoiceLane, _ tag: String) {
        let key = lane == .speak ? "target_lang" : "listen_lang"
        guard Config.section("voice_out")[key] as? String != tag else { return }
        do { try Config.set("voice_out", key, tag) } catch { Log.shared.event("window_config_failed", ["key": "voice_out.\(key)"]) }
    }
    static func decline(_ language: String) {
        var all = Config.section("voice_out")["offer_declined"] as? [String: Int] ?? [:]
        all[language, default: 0] += 1
        do { try Config.set("voice_out", "offer_declined", all) } catch { Log.shared.event("window_config_failed", ["key": "voice_out.offer_declined"]) }
    }
}

/// Translation offered in a call: the other side speaks a language that is not the person's. It only offers: Speak as begins with a
/// spoken notice and both cost money, so a click turns them on. One question at a time: to hear the others or, for a person who chose
/// to be understood, to be heard by them. The other direction stays in the menus.
struct TranslationOffer: Equatable {
    /// what the other side speaks
    let theirs: String
    let lane: VoiceLane
    /// the language that lane is turned on in
    let language: String

    /// A line shorter than this ("okay", "merci") says little about the language of a call; one longer than `sure` is enough alone.
    /// Counted in UTF-8 bytes, which a script that writes a word in one or two signs needs more of for each.
    static let telling = 12, sure = 40
    /// Languages the person has spoken in this call: they need no translation from them, whatever their settings say.
    static func spokenByPerson(_ lines: [TLine]) -> Set<String> {
        var bytes: [String: Int] = [:]
        for line in lines where line.channel == "mic" && !line.lang.isEmpty && line.text.utf8.count >= telling { bytes[CallLanguage.base(line.lang), default: 0] += line.text.utf8.count }
        return Set(bytes.filter { $0.value >= sure }.keys)
    }
    /// The language the other side speaks now, once their lines leave no doubt.
    static func heard(_ lines: [TLine]) -> String? {
        let theirs = lines.suffix(40).filter { $0.channel != "mic" && $0.channel != TLine.notice && !$0.lang.isEmpty && $0.text.utf8.count >= telling }
        guard let last = theirs.last else { return nil }
        let language = CallLanguage.base(last.lang)
        if last.text.utf8.count >= sure { return language }
        return theirs.count >= 2 && CallLanguage.base(theirs[theirs.count - 2].lang) == language ? language : nil
    }
    /// `free`: the languages a lane can be switched to now; empty when it is on already or its device is missing.
    static func make(theirs: String, habit: TranslationHabit, free: (VoiceLane) -> [String]) -> TranslationOffer? {
        guard !habit.own.contains(theirs), !habit.declined.contains(theirs) else { return nil }
        let lane: VoiceLane = habit.speaksOnly ? .speak : .listen, wanted = habit.speaksOnly ? theirs : habit.hears, all = free(lane)
        let tag = all.contains(wanted) ? wanted : all.first { CallLanguage.base($0) == CallLanguage.base(wanted) }
        return tag.map { TranslationOffer(theirs: theirs, lane: lane, language: $0) }
    }
}

/// The offer in the call's window: one question, a button that does it and Not Now.
struct TranslationOfferBar: View {
    @ObservedObject var live: LiveStream
    let offer: TranslationOffer
    private func name(_ tag: String) -> String { CallLanguage.name(tag, in: live.voiceTargets) }
    var question: String {
        let ask = offer.lane == .listen ? "Hear them in" : "Let them hear you in"
        return "They speak \(name(offer.theirs)). \(ask) \(name(offer.language))?"
    }
    var body: some View {
        HStack {
            Label(question, systemImage: "character.bubble")
            Spacer()
            switch offer.lane {
            case .listen: Button("Listen as \(name(offer.language))") { live.setListenLang(offer.language) }.cov("live.offer_listen")
            case .speak: Button("Speak as \(name(offer.language))") { live.setSpeakLang(offer.language) }.cov("live.offer_speak")
            }
            Button("Not Now") { live.declineOffer(offer) }.cov("live.offer_not_now")
        }.strip().cov("live.offer")
    }
}

/// Speak as needs a virtual microphone, so Home speaks of it only after Listen as has worked in a call.
enum SpeakAsTip {
    /// phrases heard with none lost before a call counts as one that worked
    static let phrasesHeard: Int64 = 5
    private static let key = "tip.speak_as:" + Paths.mc
    static var due: Bool { UserDefaults.standard.string(forKey: key) == "due" }
    static func listened(_ counts: LaneCounts) {
        guard counts.said >= phrasesHeard, counts.unsaid + counts.uncertain == 0, UserDefaults.standard.string(forKey: key) == nil else { return }
        UserDefaults.standard.set("due", forKey: key)
    }
    static func done() { UserDefaults.standard.set("done", forKey: key) }
}
