// From the download to a first translated call. Failures a person meets: the app they took for its translation says it writes notes; the
// call's window never says how to hear the other side in their language, or offers it in a call that needs none; a password from the
// clipboard is sent to a service as a key.
import AppKit
import AVFoundation
import CopilotKit
import SwiftUI
import XCTest
@testable import copilot_bar

@MainActor final class VoiceFirstCallTests: XCTestCase {
    override func setUpWithError() throws {
        // the settings written here are those of the test's own folder, never the person's
        try XCTSkipIf(ProcessInfo.processInfo.environment["MC_HOME"] == nil, "run through tests/engine/voice/run.mjs swift, which gives the tests a folder of their own")
        try? FileManager.default.removeItem(atPath: Config.path)
    }
    override func tearDown() { if ProcessInfo.processInfo.environment["MC_HOME"] != nil { try? FileManager.default.removeItem(atPath: Config.path) } }

    private func line(_ lang: String, _ text: String, channel: String = "remote") -> TLine {
        var line = TLine(id: UUID().uuidString, who: "Them", channel: channel, text: text, t: Date()); line.lang = lang; return line
    }
    private let german = "Guten Morgen, ich wollte noch einmal über den Vertrag sprechen."

    // ---- what is offered in a call ----
    private func habit(hears: String = "en", own: Set<String> = ["en"], speaksOnly: Bool = false, declined: Set<String> = []) -> TranslationHabit {
        TranslationHabit(hears: hears, own: own, speaksOnly: speaksOnly, declined: declined)
    }
    func testALanguageIsHeardOnlyWhenTheLinesLeaveNoDoubt() {
        XCTAssertNil(TranslationOffer.heard([line("fr", "Merci !")]), "one short word is not the language of a call")
        XCTAssertNil(TranslationOffer.heard([line("fr", "Merci beaucoup")]), "one short line could be a courtesy")
        XCTAssertEqual(TranslationOffer.heard([line("fr", "Merci beaucoup"), line("fr", "On commence ?")]), "fr")
        XCTAssertEqual(TranslationOffer.heard([line("deu", german)]), "de", "three-letter codes name the same language")
        XCTAssertEqual(TranslationOffer.heard([line("ja", "昨日の会議の件でご連絡しました。")]), "ja", "a script that writes short is heard as soon")
        XCTAssertNil(TranslationOffer.heard([line("de", german, channel: "mic")]), "the person's own words say nothing about the others")
        XCTAssertNil(TranslationOffer.heard([line("", german)]), "a service that names no language")
    }
    // catches: a call asks two things at once, and a new person has to know Listen as from Speak as to answer
    func testOneDirectionIsOfferedTheOneThePersonWants() {
        let all: (VoiceLane) -> [String] = { _ in ["en", "de", "pt-BR"] }
        XCTAssertEqual(TranslationOffer.make(theirs: "de", habit: habit(), free: all), TranslationOffer(theirs: "de", lane: .listen, language: "en"))
        XCTAssertEqual(TranslationOffer.make(theirs: "pt", habit: habit(speaksOnly: true), free: all)?.language, "pt-BR", "the voice's own name for the language")
        XCTAssertNil(TranslationOffer.make(theirs: "de", habit: habit(speaksOnly: true), free: { $0 == .listen ? ["en", "de"] : [] }), "no virtual microphone: nobody could hear the person")
        XCTAssertNil(TranslationOffer.make(theirs: "de", habit: habit(), free: { $0 == .speak ? ["en", "de"] : [] }), "Listen as is on already: Speak as waits in its menu")
        XCTAssertEqual(TranslationOffer.make(theirs: "de", habit: habit(speaksOnly: true), free: all), TranslationOffer(theirs: "de", lane: .speak, language: "de"))
        XCTAssertNil(TranslationOffer.make(theirs: "en", habit: habit(), free: all), "they speak the person's language")
        XCTAssertNil(TranslationOffer.make(theirs: "de", habit: habit(declined: ["de"]), free: all))
        XCTAssertNil(TranslationOffer.make(theirs: "de", habit: habit(), free: { _ in [] }))
    }
    func testWhatSetupAndTheLastCallLeave() throws {
        XCTAssertEqual(TranslationHabit.load(macLanguage: "uk"), habit(hears: "uk", own: ["uk"]), "nothing was asked: the Mac's language")
        try Config.set("setup", "first_call", "notes")
        XCTAssertNil(TranslationHabit.load(macLanguage: "uk"), "notes only: no offer")
        TranslationHabit.remember(.listen, "en")
        XCTAssertEqual(TranslationHabit.load(macLanguage: "uk"), habit(own: ["uk", "en"]), "a translated call says more than setup did")
        try Config.set("setup", "first_call", "be_understood"); try Config.set("voice_out", "listen_lang", "")
        XCTAssertEqual(TranslationHabit.load(macLanguage: "uk")?.speaksOnly, true)
        TranslationHabit.decline("de"); XCTAssertEqual(TranslationHabit.load()?.declined, [])
        TranslationHabit.decline("de"); XCTAssertEqual(TranslationHabit.load()?.declined, ["de"], "turned down twice, not offered again")
    }

    /// A call's window as it is fed: capture's state and languages, then the engine's lines.
    private func call(uplink: UplinkStatus = .processed) throws -> LiveStream {
        AppModel.shared.voiceReady = true
        let live = LiveStream()
        live.voiceTargets = try ["en", "de", "es"].map { try VoiceWire.decode(TargetOption.self, fromObject: ["bcp47": $0, "label": $0.uppercased(), "lanes": ["speak", "listen"], "status": "documented", "reason": NSNull(), "manifest_date": "2026-12-20"]) }
        live.voiceOut = VoiceOutState(snapshot: snapshot(uplink: uplink))
        return live
    }
    private func snapshot(uplink: UplinkStatus) -> VoiceSnapshot {
        func lane(_ lane: VoiceLane) -> LaneSnapshot {
            LaneSnapshot(lane: lane, requestedTarget: nil, audibleTarget: nil, targetGeneration: 0, state: lane == .speak ? .own : .off, selector: lane == .listen ? .original : nil,
                         arbiter: lane == .speak ? .own : nil, pending: nil, cut: nil, backlog: LaneBacklog(), voice: LaneVoice(voiceId: "voice-1", preset: .auto, model: "model-1"),
                         translatorModel: nil, source: LaneSource(provider: "elevenlabs", ownerId: "lane", captureEpoch: 1, health: .ok), faults: [], counts: LaneCounts(), timing: LaneTiming())
        }
        return VoiceSnapshot(callId: "call-1", captureInstance: "capture-1", stateRevision: 1, lastControlSeq: 1, recording: .on, worker: WorkerStatus(state: .ready, workerInstance: "worker-1", reason: nil),
                             speak: lane(.speak), listen: lane(.listen), uplink: Uplink(status: uplink, reason: nil), headphones: Headphones(state: .present, uid: "output", routeConfidence: .observed),
                             command: CommandState(held: false, commandGeneration: 0), targets: [], conferenceInputSilent: false)
    }
    private func say(_ live: LiveStream, _ lang: String, _ text: String, channel: String = "remote") {
        live.handle(["type": "transcript", "seg_id": UUID().uuidString, "who": "Them", "label": "p1", "channel": channel, "text": text, "t": Date().timeIntervalSince1970 * 1000, "source": "cloud", "lang": lang])
    }
    // catches: the window forgets the language of a line, so a German call shows nothing about translation
    func testACallInAnotherLanguageIsOfferedAndOneClickEndsTheOffer() throws {
        try Config.set("voice_out", "my_language", "en")
        let live = try call(); defer { AppModel.shared.voiceReady = false }
        XCTAssertNil(live.offer)
        say(live, "de", german)
        XCTAssertEqual(live.offer, TranslationOffer(theirs: "de", lane: .listen, language: "en"))
        live.setListenLang("en")
        XCTAssertNil(live.offer, "one click answers the question, and no second one follows")
        say(live, "de", german); XCTAssertNil(live.offer, "never asked again in this call")
    }
    // the speech service names the language a moment after the words: mutant, the window reads it only with the words
    func testALanguageNamedAfterTheWordsIsHeardToo() throws {
        try Config.set("voice_out", "my_language", "en")
        let live = try call(); defer { AppModel.shared.voiceReady = false }
        live.handle(["type": "transcript", "seg_id": "line-1", "who": "Them", "label": "p1", "channel": "remote", "text": german, "t": Date().timeIntervalSince1970 * 1000, "source": "cloud", "lang": ""])
        XCTAssertNil(live.offer, "nobody has said which language it is")
        live.handle(["type": "transcript_metadata", "seg_id": "line-1", "lang": "de"])
        XCTAssertEqual(live.offer?.theirs, "de")
    }
    // catches: a person who speaks German with a German is asked, in every call, whether to translate it
    func testNothingIsOfferedInALanguageThePersonSpeaks() throws {
        try Config.set("voice_out", "my_language", "en")
        let live = try call(); defer { AppModel.shared.voiceReady = false }
        say(live, "en", "Good morning, I wanted to talk about the contract again."); XCTAssertNil(live.offer)
        say(live, "de", german); XCTAssertNotNil(live.offer)
        say(live, "de", "Ja, gern, ich habe den Vertrag schon vor mir liegen.", channel: "mic"); say(live, "de", german)
        XCTAssertNil(live.offer)
    }
    func testNotNowPutsTheOfferAwayForThisCall() throws {
        try Config.set("voice_out", "my_language", "en")
        let live = try call(); defer { AppModel.shared.voiceReady = false }
        say(live, "de", german)
        let offer = try XCTUnwrap(live.offer); live.declineOffer(offer); say(live, "de", german)
        XCTAssertNil(live.offer)
    }

    // ---- setup ----
    func testSetupKeepsTheAnswerAndTheLanguage() throws {
        let model = FirstRunModel.shared; model.wish = .beUnderstood; model.language = "uk"; model.left(.welcome)
        XCTAssertEqual(FirstWish.saved, .beUnderstood); XCTAssertEqual(TranslationHabit.load(macLanguage: "en")?.own, ["uk"])
        XCTAssertEqual(model.servicesFirst, ["elevenlabs", "anthropic", "pokee"], "what translation needs, then what answers Ask")
        model.wish = .notes; XCTAssertEqual(model.servicesFirst.first, "anthropic", "the one that writes the notes")
    }
    func testTheLastPageNamesWhatIsStillMissing() {
        XCTAssertEqual(FirstRunView.translationStep(wish: .understand, keys: false, virtualMic: true), .keys)
        XCTAssertEqual(FirstRunView.translationStep(wish: .understand, keys: true, virtualMic: false), .ready, "listening needs no virtual microphone")
        XCTAssertEqual(FirstRunView.translationStep(wish: .beUnderstood, keys: true, virtualMic: false), .virtualMic)
        XCTAssertEqual(FirstRunView.translationStep(wish: .beUnderstood, keys: true, virtualMic: true), .chooseMic)
    }
    func testTheNameOfTheAccountIsAProposal() {
        XCTAssertEqual(FirstRunModel.givenName(account: "Alex Example"), "Alex")
        XCTAssertEqual(FirstRunModel.givenName(account: "Alex"), "Alex")
        XCTAssertEqual(FirstRunModel.givenName(account: "  "), "")
    }

    // ---- a pasted key ----
    /// The key services, as far as a check goes: a refused key, a good one, and a count of what was sent out.
    private final class Services: URLProtocol {
        nonisolated(unsafe) static var asked: [String] = []
        override class func canInit(with request: URLRequest) -> Bool { ["api.anthropic.com", "api.elevenlabs.io"].contains(request.url?.host ?? "") }
        override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
        override func startLoading() {
            let key = request.value(forHTTPHeaderField: "x-api-key") ?? request.value(forHTTPHeaderField: "xi-api-key") ?? ""; Self.asked.append(key)
            client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: key.contains("good") ? 200 : 401, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data("{}".utf8)); client?.urlProtocolDidFinishLoading(self)
        }
        override func stopLoading() {}
    }
    private func paste(_ k: String, _ text: String) -> Keys.Pasted? {
        var result: Keys.Pasted?; let done = expectation(description: "pasted")
        Keys.accept(k, text) { result = $0; done.fulfill() }
        wait(for: [done], timeout: 10); return result
    }
    // mutants: a password from the clipboard, or another service's key, is sent out; a refused key is stored; a good one is not
    func testAPastedKeyIsCheckedThenStoredAndNothingElseLeavesTheMac() throws {
        let keychain = try XCTUnwrap(ProcessInfo.processInfo.environment["MC_KEYCHAIN"]); try XCTSkipIf(FileManager.default.fileExists(atPath: keychain))
        func security(_ args: [String]) throws { let p = Process(); p.executableURL = URL(fileURLWithPath: "/usr/bin/security"); p.arguments = args; try p.run(); p.waitUntilExit() }
        try security(["create-keychain", "-p", "test", keychain]); defer { try? security(["delete-keychain", keychain]) }
        URLProtocol.registerClass(Services.self); defer { URLProtocol.unregisterClass(Services.self) }
        Services.asked = []
        for (k, text) in [("elevenlabs", "hunter2"), ("elevenlabs", "a sentence copied from a page"), ("elevenlabs", "sk-ant-good-0123456789"), ("anthropic", "good-elevenlabs-0123456789"), ("anthropic", "")] {
            guard case .refused = paste(k, text) else { XCTFail("\(text) was taken for a \(k) key"); continue }
        }
        // the same text typed into a field: Check Keys and Save and Use ask through `check`
        for (k, text) in [("elevenlabs", "a sentence copied from a page"), ("anthropic", "good-elevenlabs-0123456789")] {
            let done = expectation(description: "checked")
            Keys.check(k, text) { XCTAssertEqual($0.ok, false); XCTAssertNotNil($0.note, "the row says why"); done.fulfill() }
            wait(for: [done], timeout: 10)
        }
        XCTAssertEqual(Services.asked, [], "none of them left this Mac")
        XCTAssertEqual(paste("elevenlabs", "wrong-key-0123456789"), .checked(Keys.judge("elevenlabs", code: 401, body: "{}"), stored: false))
        XCTAssertFalse(Keys.stored("elevenlabs"))
        XCTAssertEqual(paste("anthropic", " sk-ant-good-0123456789\n"), .checked(Keys.Checked(text: "works", ok: true), stored: true))
        XCTAssertEqual(Keys.read("anthropic"), "sk-ant-good-0123456789")
    }

    // ---- trying it before a call ----
    func testATryOutSpeaksAnotherLanguageThanThePersons() {
        XCTAssertEqual(TryOut.firstTarget(mine: "de", last: nil), "en"); XCTAssertEqual(TryOut.firstTarget(mine: "en-GB", last: nil), "es")
        XCTAssertEqual(TryOut.firstTarget(mine: "en", last: "pt-BR"), "pt-BR", "the language of the last translated call")
    }
    func testATryOutSaysWhatWentWrongInTheEnginesWords() {
        XCTAssertEqual(TryOut.result(code: 0, ["heard": "Hello.", "translated": "Hallo."]), .done(heard: "Hello.", translated: "Hallo."))
        XCTAssertEqual(TryOut.result(code: 1, ["reason": "nothing_heard", "message": "Mimeet heard no words."]), .failed("Mimeet heard no words."))
        guard case .failed(let why) = TryOut.result(code: CLI.timedOut, [:]) else { return XCTFail("no answer is a failure") }
        XCTAssertFalse(why.isEmpty)
    }
    func testNothingOfATryOutStaysOnThisMac() throws {
        let model = TryOut(), folder = model.folder
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try Data("sound".utf8).write(to: folder.appendingPathComponent("said.wav"))
        model.discard()
        XCTAssertFalse(FileManager.default.fileExists(atPath: folder.path)); XCTAssertEqual(model.step, .idle)
    }

    // catches: a call begins while the person tries the translation, and the others hear it spoken
    func testACallThatBeginsEndsATryOut() async throws {
        for step in [TryOut.Step.recording, .working] {
            let model = TryOut(); var call = false; model.inCall = { call }
            try FileManager.default.createDirectory(at: model.folder, withIntermediateDirectories: true)
            model.step = step; model.watchForCall(every: .milliseconds(10))
            try await Task.sleep(for: .milliseconds(60)); XCTAssertEqual(model.step, step, "no call, nothing stops")
            call = true; try await Task.sleep(for: .milliseconds(200))
            guard case .failed = model.step else { return XCTFail("a try-out went on into the call: \(model.step)") }
            XCTAssertFalse(FileManager.default.fileExists(atPath: model.folder.path), "what was said is deleted")
        }
        let model = TryOut(); model.inCall = { true }; model.step = .done(heard: "Hello.", translated: "Hallo."); model.play()
        guard case .failed = model.step else { return XCTFail("Play Again spoke into a call") }
    }
    // catches: the sheet is closed while macOS asks for the microphone, and the answer still starts a recording nobody sees.
    // The answer given here is a refusal, which shows as well that it was used: no test opens the microphone.
    func testAnAnswerAboutTheMicrophoneAfterTheSheetClosedIsNotUsed() async throws {
        var answer: (@Sendable (Bool) -> Void)?
        func ask(_ question: MicrophoneQuestion) { question.status = { .notDetermined }; question.request = { answer = $0 } }
        let tryOut = TryOut(); tryOut.inCall = { false }; ask(tryOut.microphone)
        tryOut.start(); answer?(false); try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(tryOut.step, .failed(MicrophoneQuestion.denied), "an answer while the sheet is open is used")
        tryOut.discard(); tryOut.start(); tryOut.discard(); answer?(false); try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(tryOut.step, .idle)
        let voice = VoiceRecorder(); ask(voice.microphone)
        voice.start(); voice.discard(); answer?(false); try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(voice.step, .idle)
    }
    /// Dictation whose microphone is allowed and never opened, and whose service answers with this.
    @MainActor private func dictation(key: Bool = true, _ json: [String: Any], code: Int32 = 0) -> Dictation {
        let d = Dictation(); d.hasSpeechKey = { key }; d.microphone.status = { .authorized }
        d.record = { file, _, delegate in
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true); try Data("sound".utf8).write(to: file)
            let recorder = try AVAudioRecorder(url: file.deletingLastPathComponent().appendingPathComponent("unused.wav"), settings: [AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 16_000, AVNumberOfChannelsKey: 1])
            recorder.delegate = delegate; return recorder
        }
        d.hear = { _ in CLIResult(code: code, json: json, stderrTail: "") }
        return d
    }
    // mutants: with a speech key the button still starts the Mac's dictation, which writes only the languages set for it; without one it records
    // for a service that is not there
    @MainActor func testTheMicrophoneOfAFieldUsesTheSpeechServiceWhenThereIsAKey() {
        for key in [true, false] {
            let d = dictation(key: key, [:]); var mac = 0; d.macDictation = { mac += 1 }
            d.press("home.ask") { _ in }
            XCTAssertEqual(mac, key ? 0 : 1); XCTAssertEqual(d.step, key ? .recording : .idle)
            d.leave("home.ask")
        }
    }
    // mutants: the words replace what the field holds; the recording stays on this Mac; a failure is silent
    @MainActor func testWhatIsDictatedGoesAfterTheTextAndItsRecordingIsDeleted() async throws {
        var text = "Ask Anna:"
        let d = dictation(["ok": true, "heard": "Когда печатаем меню?"])
        d.press("home.ask") { text = Dictation.adding($0, to: text) }
        d.transcribe(); try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(text, "Ask Anna: Когда печатаем меню?"); XCTAssertEqual(d.step, .idle)
        XCTAssertFalse(FileManager.default.fileExists(atPath: d.folder.path))
        let refused = dictation(["ok": false, "message": "ElevenLabs did not answer. Check the connection and try again."], code: 1)
        refused.press("home.ask") { text = $0 }
        refused.transcribe(); try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(refused.step, .failed("ElevenLabs did not answer. Check the connection and try again.")); XCTAssertEqual(text, "Ask Anna: Когда печатаем меню?")
        XCTAssertFalse(FileManager.default.fileExists(atPath: refused.folder.path))
    }
    // catches: the person has left the page or pressed the other field's microphone, and the old words still arrive
    @MainActor func testWordsOfADictationThatWasLeftAreNotWritten() async throws {
        var asked = "", planned = ""
        let d = dictation(["ok": true, "heard": "late"])
        d.press("home.ask") { asked = $0 }; d.transcribe(); d.leave("home.ask")
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(asked, "")
        d.press("home.ask") { asked = $0 }; d.press("home.say") { planned = $0 }
        XCTAssertEqual(d.field, "home.say"); XCTAssertEqual(d.step, .recording)
        d.transcribe(); try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual([asked, planned], ["", "late"])
    }
    // catches: Mimeet quits in the middle, and what the person said stays on this Mac for good
    func testRecordingsLeftByAnAppThatQuitAreRemovedAtTheNextStart() throws {
        let files = FileManager.default, place = files.temporaryDirectory.appendingPathComponent("left-\(UUID().uuidString)", isDirectory: true)
        defer { try? files.removeItem(at: place) }
        let left = place.appendingPathComponent("\(SentenceRecorder.folderPrefix)1", isDirectory: true), other = place.appendingPathComponent("another-app", isDirectory: true)
        for folder in [left, other] { try files.createDirectory(at: folder, withIntermediateDirectories: true); try Data("sound".utf8).write(to: folder.appendingPathComponent("said.wav")) }
        let voice = place.appendingPathComponent("my-voice.m4a"); try Data("sound".utf8).write(to: voice)
        LeftRecordings.remove(tryOuts: place, voice: voice)
        XCTAssertEqual(try files.contentsOfDirectory(atPath: place.path), ["another-app"])
    }

    // catches: Classic, chosen in Settings, is gone at the next start; or a look this version does not know leaves the windows without one
    @MainActor func testTheLookIsMimeetsUntilThePersonChoosesClassicAndStays() throws {
        defer { LookStore.shared.choose(.mimeet) }
        try Config.set("window", "look", NSNull()); XCTAssertEqual(Look.saved, .mimeet)
        LookStore.shared.choose(.classic)
        XCTAssertEqual(Look.saved, .classic, "read again at the next start"); XCTAssertFalse(Look.isMimeet)
        XCTAssertEqual(Config.section("window")["look"] as? String, "classic")
        try Config.set("window", "look", "a look of a later version"); XCTAssertEqual(Look.saved, .mimeet)
    }

    // catches: the list keeps its own highlight, and in the window in front its blue shows in the corners of the chosen row
    @MainActor func testTheChosenRowIsTheSameInTheWindowInFront() throws {
        let host = NSHostingView(rootView: SidebarView().frame(width: 220, height: 200).looked(ground: false)); host.frame = NSRect(x: 0, y: 0, width: 220, height: 200)
        let window = NSWindow(contentRect: host.frame, styleMask: [.titled], backing: .buffered, defer: false); window.isReleasedWhenClosed = false
        AppModel.shared.screen = .home; defer { AppModel.shared.screen = nil; window.close() }
        window.contentView = host; window.layoutIfNeeded(); RunLoop.main.run(until: Date().addingTimeInterval(0.4))
        func rows(_ view: NSView) -> [NSTableRowView] { ((view as? NSTableRowView).map { [$0] } ?? []) + view.subviews.flatMap(rows) }
        let chosen = try XCTUnwrap(rows(host).first { $0.isSelected }, "the row of Home is chosen")
        func picture(inFront: Bool) throws -> Data {
            chosen.isEmphasized = inFront; chosen.needsDisplay = true; RunLoop.main.run(until: Date().addingTimeInterval(0.1))
            let rep = try XCTUnwrap(chosen.bitmapImageRepForCachingDisplay(in: chosen.bounds)); chosen.cacheDisplay(in: chosen.bounds, to: rep)
            return try XCTUnwrap(rep.representation(using: .png, properties: [:]))
        }
        XCTAssertEqual(try picture(inFront: false), try picture(inFront: true))
    }

    // mutants: a button in its card's own shade, lost in it; or framed with a hard line
    @MainActor func testAButtonIsToldFromItsGroundWithoutAHardLine() throws {
        func light(_ c: NSColor) -> Double {
            let linear = [c.redComponent, c.greenComponent, c.blueComponent].map { Double($0 <= 0.03928 ? $0 / 12.92 : pow(($0 + 0.055) / 1.055, 2.4)) }
            return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
        }
        func contrast(_ a: Double, _ b: Double) -> Double { (max(a, b) + 0.05) / (min(a, b) + 0.05) }
        /// The lightness of each pixel down a line from above the control into it, left of its words.
        func crossing(_ control: some View, onCard: Bool, _ theme: NSAppearance.Name) throws -> [Double] {
            let host = NSHostingView(rootView: control.environment(\.onCard, onCard).frame(width: 200, height: 80).background(onCard ? Look.card : Look.page).looked(ground: false))
            host.frame = NSRect(x: 0, y: 0, width: 200, height: 80); host.appearance = NSAppearance(named: theme)
            let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false); window.isReleasedWhenClosed = false
            window.appearance = NSAppearance(named: theme); window.contentView = host; window.layoutIfNeeded(); RunLoop.main.run(until: Date().addingTimeInterval(0.1))
            defer { window.close() }
            let picture = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds)); host.cacheDisplay(in: host.bounds, to: picture)
            let scale = picture.pixelsWide / 200
            return try (0..<(80 * scale)).map { light(try XCTUnwrap(picture.colorAt(x: 40 * scale, y: $0)?.usingColorSpace(.sRGB))) }
        }
        for theme in [NSAppearance.Name.aqua, .darkAqua] {
            for onCard in [false, true] {
                let button = Button { } label: { Color.clear.frame(width: 120) }.buttonStyle(SiteButton())
                let field = Color.clear.frame(width: 140, height: 28).controlGround(10)
                for (name, line) in [("a button", try crossing(button, onCard: onCard, theme)), ("a field", try crossing(field, onCard: onCard, theme))] {
                    let most = contrast(try XCTUnwrap(line.max()), try XCTUnwrap(line.min()))
                    XCTAssertTrue((1.17...1.6).contains(most), "\(most) for \(name) on \(onCard ? "a card" : "the page"), \(theme.rawValue)")
                }
            }
        }
    }

    // mutants: a window of one size; a page wider than the narrowest window, so its controls are cut at the edge
    @MainActor func testSettingsCanBeResizedAndNoControlIsCutAtTheNarrowestWidth() throws {
        let window = SettingsWindow.shared.make(); defer { window.setFrameAutosaveName(""); window.orderOut(nil) }
        XCTAssertTrue(window.styleMask.contains(.resizable))
        window.setContentSize(NSSize(width: 100, height: 100)); window.layoutIfNeeded()
        let narrowest = window.contentView?.frame.width ?? 0
        XCTAssertGreaterThan(narrowest, 700)
        for page in SettingsPages.all {
            let nav = SettingsNav(); nav.tab = page.tab
            let width = narrowest - 200, host = NSHostingView(rootView: SettingsDetail(nav: nav, pages: SettingsPages.all).frame(width: width, height: 1400).looked())
            let off = NSWindow(contentRect: NSRect(x: 0, y: 0, width: width, height: 1400), styleMask: [.borderless], backing: .buffered, defer: false)
            off.isReleasedWhenClosed = false; off.contentView = host; off.layoutIfNeeded(); RunLoop.main.run(until: Date().addingTimeInterval(0.2)); defer { off.close() }
            func controls(_ view: NSView) -> [NSView] { (view is NSControl ? [view] : []) + view.subviews.flatMap(controls) }
            let all = controls(host)
            for control in all { let frame = control.convert(control.bounds, to: host); XCTAssertTrue(frame.minX >= 0 && frame.maxX <= width, "\(page.title): \(control) at \(frame) of \(width)") }
            if page.tab != .about { XCTAssertFalse(all.isEmpty, page.title) }
        }
    }

    // mutants: a window taller than a laptop's screen; one that hides the end of a page on a large screen
    @MainActor func testSettingsOpenInsideTheScreenAndShowAWholePageWhereItFits() {
        let laptop = NSSize(width: 1512, height: 859), large = SettingsWindow.opening(in: NSSize(width: 2560, height: 1440)), bar: CGFloat = 52
        XCTAssertLessThan(SettingsWindow.opening(in: laptop).height, laptop.height)
        func scrolls(_ view: NSView) -> [NSScrollView] { ((view as? NSScrollView).map { [$0] } ?? []) + view.subviews.flatMap(scrolls) }
        for page in SettingsPages.all {
            let nav = SettingsNav(); nav.tab = page.tab
            let size = NSSize(width: large.width - 200, height: 400), host = NSHostingView(rootView: SettingsDetail(nav: nav, pages: SettingsPages.all).frame(width: size.width, height: size.height).looked())
            let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false; window.contentView = host; window.layoutIfNeeded(); RunLoop.main.run(until: Date().addingTimeInterval(0.2)); defer { window.close() }
            let tallest = scrolls(host).compactMap { $0.documentView?.frame.height }.max() ?? 0
            XCTAssertGreaterThan(tallest, 200, page.title); XCTAssertLessThanOrEqual(tallest + bar, large.height, page.title)
        }
    }

    /// Pictures of the setup pages, drawn in a window that never comes on screen: `MC_RENDER_DIR` names the folder.
    func testDrawSetup() throws {
        guard let dir = ProcessInfo.processInfo.environment["MC_RENDER_DIR"] else { throw XCTSkip("no folder for pictures") }
        let model = FirstRunModel.shared; model.language = "en"; model.names = "Alex"; model.mic = "authorized"; model.checkState = "pass"
        defer { LookStore.shared.choose(.mimeet) }
        let wanted = ProcessInfo.processInfo.environment["MC_RENDER_LOOKS"] ?? "mimeet classic"
        for kind in Look.allCases where wanted.contains(kind.rawValue) { LookStore.shared.choose(kind); for look in ["light", "dark"] {
            func draw(_ name: String, _ step: FirstRunStep, _ wish: FirstWish, _ set: () -> Void = {}) throws {
                model.step = step; model.wish = wish; set()
                try picture(name, FirstRunView(close: {}), NSSize(width: FirstRunView.width, height: FirstRunWindow.height))
            }
            func picture(_ name: String, _ view: some View, _ size: NSSize) throws {
                let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.titled], backing: .buffered, defer: false)
                window.isReleasedWhenClosed = false; window.appearance = NSAppearance(named: look == "dark" ? .darkAqua : .aqua)
                let host = NSHostingView(rootView: view.frame(width: size.width, height: size.height).looked().background(Color(nsColor: .windowBackgroundColor))); window.contentView = host
                window.layoutIfNeeded(); RunLoop.main.run(until: Date().addingTimeInterval(0.3))
                let rep = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds)); host.cacheDisplay(in: host.bounds, to: rep)
                try XCTUnwrap(rep.representation(using: .png, properties: [:])).write(to: URL(fileURLWithPath: "\(dir)/\(kind.rawValue)-\(look)-\(name).png"))
                window.close()
            }
            try draw("1-welcome", .welcome, .understand); try draw("1-welcome-notes", .welcome, .notes); try draw("2-name", .name, .understand)
            try draw("3-keys", .keys, .understand); try draw("3-keys-notes", .keys, .notes)
            try draw("5-done-ready", .done, .understand) { model.translationKeys = true; model.notesCome = true }
            try draw("5-done-mic", .done, .beUnderstood) { model.virtualMic = false }
            try draw("5-done-nokeys", .done, .understand) { model.translationKeys = false; model.notesCome = false }
            func tried(_ name: String, _ step: TryOut.Step) throws {
                let model = TryOut(); model.target = "de"; model.step = step
                try picture(name, TryOutSheet(model: model), NSSize(width: 520, height: 320))
            }
            try tried("7-try", .idle); try tried("7-try-recording", .recording)
            try tried("7-try-done", .done(heard: "Good morning, how are you today?", translated: "Guten Morgen, wie geht es Ihnen heute?"))
            try tried("7-try-failed", .failed("Mimeet heard no words. Check that the right microphone is chosen, then say a sentence."))
            let live = try call(), state = try XCTUnwrap(live.voiceOut); defer { AppModel.shared.voiceReady = false }
            live.voiceTargets = try [("en", "English"), ("de", "German")].map { try VoiceWire.decode(TargetOption.self, fromObject: ["bcp47": $0.0, "label": $0.1, "lanes": ["speak", "listen"], "status": "documented", "reason": NSNull(), "manifest_date": "2026-12-20"]) }
            try picture("6-call", VStack(spacing: 14) {
                TranslationOfferBar(live: live, offer: TranslationOffer(theirs: "de", lane: .listen, language: "en"))
                TranslationOfferBar(live: live, offer: TranslationOffer(theirs: "de", lane: .speak, language: "de"))
                VoiceOutSwitch(live: live, v: state, compact: true).fixedSize()
                VoiceOutSwitch(live: live, v: state).fixedSize()
                SpeakAsTipView().padding(.horizontal, 20)
            }, NSSize(width: 760, height: 330))
            let question = RecordAskModel(); question.app = "Zoom"
            try picture("7-record", RecordAskView(model: question, record: {}, notNow: {}).padding(20), NSSize(width: 420, height: 230))
            try picture("9-shortcuts", ShortcutsView(), NSSize(width: 560, height: 620))
        } }
    }

    /// Pictures of every page of Settings in each look, light and dark.
    func testDrawSettings() throws {
        guard let dir = ProcessInfo.processInfo.environment["MC_RENDER_DIR"] else { throw XCTSkip("no folder for pictures") }
        defer { LookStore.shared.choose(.mimeet) }
        for look in Look.allCases { for theme in ["light", "dark"] { for page in SettingsPages.all {
            LookStore.shared.choose(look)
            let nav = SettingsNav(); nav.tab = page.tab
            let size = NSSize(width: 900, height: 640), window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.titled], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false; window.appearance = NSAppearance(named: theme == "dark" ? .darkAqua : .aqua)
            let view = HStack(spacing: 0) { SettingsList(nav: nav, pages: SettingsPages.all).frame(width: 200); SettingsDetail(nav: nav, pages: SettingsPages.all).padding(.top, 28) }
            let host = NSHostingView(rootView: view.frame(width: size.width, height: size.height).looked().background(Color(nsColor: .windowBackgroundColor))); window.contentView = host
            window.layoutIfNeeded(); RunLoop.main.run(until: Date().addingTimeInterval(0.2))
            let rep = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds)); host.cacheDisplay(in: host.bounds, to: rep)
            try XCTUnwrap(rep.representation(using: .png, properties: [:])).write(to: URL(fileURLWithPath: "\(dir)/\(look.rawValue)-\(theme)-8-settings-\(page.title).png")); window.close()
        } } }
    }

    /// Pictures of the main window in each look, light and dark, with a made-up call; the window never comes on screen.
    func testDrawLooks() throws {
        guard let dir = ProcessInfo.processInfo.environment["MC_RENDER_DIR"] else { throw XCTSkip("no folder for pictures") }
        let meetings = MW.mc + "/look-meetings", files = FileManager.default; try? files.removeItem(atPath: meetings); defer { try? files.removeItem(atPath: meetings) }
        try Config.set("paths", "meetings", meetings); try Config.set("owner", "names", ["alex"]); try Config.set("capture", "autostart", true)
        func write(_ name: String, _ file: String, _ object: [String: Any]) throws -> String {
            let folder = meetings + "/" + name; try files.createDirectory(atPath: folder, withIntermediateDirectories: true)
            try JSONSerialization.data(withJSONObject: object).write(to: URL(fileURLWithPath: folder + "/" + file)); return folder
        }
        func meeting(_ name: String, _ title: String, ago: Double, minutes: Int, app: String = "us.zoom.xos") throws -> String {
            _ = try write(name, "setup.json", ["title": title]); return try write(name, "call.json", ["call_id": name, "started_at": isoString(Date().addingTimeInterval(-ago)), "duration_s": minutes * 60, "app": app, "slug": name])
        }
        _ = try meeting("a-1", "Print shop, spring order", ago: 90000, minutes: 18); _ = try meeting("a-2", "Landlord, new lease", ago: 180000, minutes: 24)
        for name in ["a-1", "a-2"] { _ = try write(name, "after.json", ["summary": "They agreed on the dates.", "actions": [], "people": []]) }
        let noted = try meeting("a-3", "Menu for the opening", ago: 7200, minutes: 12)
        _ = try write("a-3", "after.json", ["summary": "They love the menu for the opening. It goes to print on Friday, and the final file is needed before that.", "decisions": ["The menu is printed on Friday"],
            "actions": [["who": "alex", "what": "send the final file", "when": "tomorrow"], ["who": "Yuki", "what": "print the menu", "when": "Friday"]], "open_loops": [["text": "When is the opening?"]], "people": []])
        let now = try meeting("a-4", "Call in Zoom", ago: 21, minutes: 0)
        let m = AppModel.shared, live = m.live, kept = live.voiceOut
        defer { live.callDir = nil; live.voiceOut = kept; m.voiceReady = false; m.screen = nil; LookStore.shared.choose(.mimeet) }
        live.voiceTargets = try [("en", "English"), ("ja", "Japanese")].map { try VoiceWire.decode(TargetOption.self, fromObject: ["bcp47": $0.0, "label": $0.1, "lanes": ["speak", "listen"], "status": "documented", "reason": NSNull(), "manifest_date": "2026-12-20"]) }
        var state = snapshot(uplink: .processed)
        state.speak.state = .translating; state.speak.audibleTarget = "ja"; state.speak.requestedTarget = "ja"
        state.listen.state = .translating; state.listen.audibleTarget = "en"; state.listen.requestedTarget = "en"
        let start = Date().addingTimeInterval(-21).timeIntervalSince1970
        func line(_ channel: String, _ at: Double, _ text: String) {
            live.handle(["type": "transcript", "seg_id": UUID().uuidString, "who": channel == "mic" ? "You" : "Remote", "channel": channel, "text": text, "t": (start + at) * 1000, "start": (start + at) * 1000, "source": "cloud"])
        }
        let wanted = ProcessInfo.processInfo.environment["MC_RENDER_LOOKS"] ?? "mimeet classic"
        for look in Look.allCases where wanted.contains(look.rawValue) { for theme in ["light", "dark"] {
            LookStore.shared.choose(look)
            func picture(_ name: String, _ view: some View, _ size: NSSize) throws {
                let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
                window.isReleasedWhenClosed = false; window.appearance = NSAppearance(named: theme == "dark" ? .darkAqua : .aqua)
                window.contentViewController = NSHostingController(rootView: view); window.setContentSize(size)
                window.layoutIfNeeded(); RunLoop.main.run(until: Date().addingTimeInterval(0.5))
                let whole = try XCTUnwrap(window.contentView?.superview), rep = try XCTUnwrap(whole.bitmapImageRepForCachingDisplay(in: whole.bounds)); whole.cacheDisplay(in: whole.bounds, to: rep)
                let page = NSImage(size: whole.bounds.size); page.lockFocus()
                window.effectiveAppearance.performAsCurrentDrawingAppearance { NSColor.windowBackgroundColor.setFill(); whole.bounds.fill() }
                rep.draw(in: whole.bounds); page.unlockFocus()
                try XCTUnwrap(NSBitmapImageRep(data: try XCTUnwrap(page.tiffRepresentation))?.representation(using: .png, properties: [:])).write(to: URL(fileURLWithPath: "\(dir)/\(look.rawValue)-\(theme)-\(name).png"))
                window.close()
            }
            let size = NSSize(width: 1100, height: 700)
            // placed side by side here: the Mac draws a split view's sidebar only on a screen
            func drawn() -> some View { HStack(spacing: 0) { SidebarView().sidebarGround().frame(width: 250); RootView(follows: false).page }.looked(ground: false) }
            live.callDir = nil; live.voiceOut = nil; m.items = Meetings.scan(liveDir: nil); m.screen = .home; try picture("home", drawn(), size)
            let dictated = Dictation.shared, kept = (dictated.hasSpeechKey, dictated.record, dictated.microphone.status), silent = dictation([:])
            dictated.hasSpeechKey = { true }; dictated.record = silent.record; dictated.microphone.status = { .authorized }
            dictated.press("home.ask") { _ in }; try picture("home-dictating", drawn(), size); dictated.leave("home.ask")
            (dictated.hasSpeechKey, dictated.record, dictated.microphone.status) = kept
            m.screen = .meeting(noted); try picture("notes", drawn(), size)
            live.callDir = now; live.callApp = "Zoom"; live.voiceOut = VoiceOutState(snapshot: state); live.connected = true; live.transcript = []
            line("remote", 2, "オープン用のメニュー、すごくいいです！"); line("mic", 6, "That makes my day! When do we print it?")
            line("remote", 11, "金曜日です！最終データを送ってもらえますか？"); line("mic", 17, "You\u{2019}ll have it tomorrow. Good luck with the opening!")
            m.items = Meetings.scan(liveDir: now); m.captureState = "capturing"; m.captureFresh = true; m.screen = .meeting(now); try picture("call", drawn(), size)
        } }
    }
}
