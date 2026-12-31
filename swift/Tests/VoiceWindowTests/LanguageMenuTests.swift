// The Speak as and Listen as menus in the window. Failures a person would see: the open list flickers and shuts while the call goes on,
// and "More Languages" lies below the edge of the screen.
import AppKit
import CopilotKit
import SwiftUI
import XCTest
@testable import copilot_bar

@MainActor final class VoiceLanguageMenuTests: XCTestCase {
    private static func lane(_ lane: VoiceLane, behindMs: Int64 = 0, translating: Bool = false) -> LaneSnapshot {
        var backlog = LaneBacklog(); backlog.unrenderedMs = behindMs
        return LaneSnapshot(lane: lane, requestedTarget: nil, audibleTarget: nil, targetGeneration: 0, state: translating ? .translating : lane == .speak ? .own : .off,
                            selector: lane == .listen ? .original : nil, arbiter: lane == .speak ? .own : nil, pending: nil, cut: nil, backlog: backlog,
                            voice: LaneVoice(voiceId: "voice-1", preset: .auto, model: "model-1"), translatorModel: nil,
                            source: LaneSource(provider: "elevenlabs", ownerId: "lane", captureEpoch: 1, health: .ok),
                            faults: [], counts: LaneCounts(), timing: LaneTiming())
    }
    private static func state(uplink: UplinkStatus = .processed, behindMs: Int64 = 0) -> VoiceOutState {
        VoiceOutState(snapshot: VoiceSnapshot(callId: "call-1", captureInstance: "capture-1", stateRevision: 1, lastControlSeq: 1, recording: .on,
            worker: WorkerStatus(state: .ready, workerInstance: "worker-1", reason: nil), speak: lane(.speak, behindMs: behindMs), listen: lane(.listen),
            uplink: Uplink(status: uplink, reason: nil), headphones: Headphones(state: .present, uid: "output", routeConfidence: .observed),
            command: CommandState(held: false, commandGeneration: 0), targets: [], conferenceInputSilent: false))
    }
    private static func targets(_ tags: [String]) throws -> [TargetOption] {
        try tags.map { try VoiceWire.decode(TargetOption.self, fromObject: ["bcp47": $0, "label": $0.uppercased(), "lanes": ["speak", "listen"],
            "status": "documented", "reason": NSNull(), "manifest_date": "2026-12-20"]) }
    }
    /// The switch where a call's window has it: in the toolbar, drawn again with everything the call reports.
    private struct CallWindow: View {
        @ObservedObject var live: LiveStream
        var body: some View {
            Text(live.problem).frame(width: 700, height: 200).toolbar {
                ToolbarItemGroup(placement: .primaryAction) { if let v = live.voiceOut { VoiceOutSwitch(live: live, v: v).fixedSize() } }
            }
        }
    }
    private func popUps(_ view: NSView) -> [NSPopUpButton] { ((view as? NSPopUpButton).map { [$0] } ?? []) + view.subviews.flatMap(popUps) }
    private func settle(_ seconds: Double = 0.05) { RunLoop.main.run(until: Date().addingTimeInterval(seconds)) }
    /// Runs `body` and gives how many titles were written into items of these menus meanwhile.
    private func rewrites(in menus: [NSMenu], _ body: () -> Void) throws -> Int {
        let setter = try XCTUnwrap(class_getInstanceMethod(NSMenuItem.self, #selector(setter: NSMenuItem.title)))
        let original = method_getImplementation(setter), call = unsafeBitCast(original, to: (@convention(c) (NSMenuItem, Selector, NSString) -> Void).self)
        var count = 0
        let counting: @convention(block) (NSMenuItem, NSString) -> Void = { item, title in
            if let menu = item.menu, menus.contains(where: { $0 === menu }) { count += 1 }
            call(item, #selector(setter: NSMenuItem.title), title)
        }
        method_setImplementation(setter, imp_implementationWithBlock(counting))
        defer { method_setImplementation(setter, original) }
        body()
        return count
    }

    // catches: the menu is part of the view that follows the whole call, so every word said writes the open list again
    func testAnOpenListIsLeftAloneWhileTheCallGoesOn() throws {
        let live = LiveStream()
        live.voiceTargets = try Self.targets(["en", "fr", "ru", "yo"]); live.voiceTargetsReceived = true
        live.voiceOut = Self.state()
        let host = NSHostingView(rootView: CallWindow(live: live)); host.sceneBridgingOptions = [.toolbars]
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 900, height: 300), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = host; window.layoutIfNeeded(); settle(0.3)
        let menus = popUps(try XCTUnwrap(host.superview)).compactMap(\.menu)
        XCTAssertEqual(menus.count, 2, "the two menus")
        for menu in menus { menu.delegate?.menuWillOpen?(menu) }
        live.voiceTargets = try Self.targets(["en", "fr", "ru", "yo", "de"]); settle(0.1)
        XCTAssertTrue(menus.allSatisfy { $0.items.last?.title == "More Languages" }, "the lists are open and filled")
        let written = try rewrites(in: menus) {
            for i in 1...10 {
                live.problem = "word \(i)"
                live.voiceOut = Self.state(behindMs: Int64(i) * 100)
                settle()
            }
        }
        XCTAssertEqual(written, 0, "the open list was written again under the pointer")
        let changed = try rewrites(in: menus) { live.voiceOut = Self.state(uplink: .notBlackhole); settle(0.1) }
        XCTAssertGreaterThan(changed, 0, "what the menu lists did change")
        window.close()
    }

    // catches: the note stays when everything was said, or tells of the voice the person listens to
    func testStillPlayingIsShownWhileAnythingOfTheTranslationIsLeft() {
        XCTAssertTrue(VoiceOutSwitch.stillPlaying(Self.lane(.speak, behindMs: 700, translating: true)))
        XCTAssertFalse(VoiceOutSwitch.stillPlaying(Self.lane(.speak, behindMs: 0, translating: true)))
        XCTAssertFalse(VoiceOutSwitch.stillPlaying(Self.lane(.speak, behindMs: 700)), "Speak as is off")
        XCTAssertFalse(VoiceOutSwitch.stillPlaying(Self.lane(.listen, behindMs: 700, translating: true)))
    }

    // catches: the pill is wider than the menu under it, and a click on its end does nothing
    func testTheWholePillOpensItsMenu() throws {
        let live = LiveStream(); live.voiceTargets = try Self.targets(["en", "fr"]); live.voiceTargetsReceived = true; live.voiceOut = Self.state()
        let host = NSHostingView(rootView: VoiceOutSwitch(live: live, v: Self.state()).fixedSize()); host.frame.size = host.fittingSize
        let window = NSWindow(contentRect: host.frame, styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = host; window.layoutIfNeeded(); settle(0.3); defer { window.close() }
        let menus = popUps(host).map { $0.convert($0.bounds, to: host) }.sorted { $0.minX < $1.minX }
        XCTAssertEqual(menus.count, 2)
        let covered = menus.map(\.width).reduce(0, +)
        XCTAssertGreaterThan(covered, host.bounds.width - 16, "\(menus) of \(host.bounds)")
        XCTAssertTrue(menus.allSatisfy { $0.height >= 28 }, "\(menus)")
        for menu in menus {
            for at in [NSPoint(x: menu.midX, y: menu.midY), NSPoint(x: max(menu.minX, 0) + 12, y: menu.minY + 4), NSPoint(x: min(menu.maxX, host.bounds.maxX) - 12, y: menu.maxY - 4)] {
                XCTAssertTrue(host.hitTest(host.convert(at, to: host.superview)) is NSPopUpButton, "a click at \(at) misses the menu")
            }
        }
    }

    // catches: the first level grows past a small laptop's screen (about 34 rows), and "More Languages" is under its edge
    func testTheFirstLevelFitsASmallScreen() throws {
        XCTAssertLessThanOrEqual(LanguageMenuList.common.count, 30)
        guard case .languages(let common, let more) = LanguageMenuList.choices(try Self.targets(["en", "ru", "uk", "yo", "zu"]), lane: .speak) else { return XCTFail("no languages") }
        XCTAssertEqual(common.map(\.tag), ["en", "ru", "uk"])
        XCTAssertEqual(more.map(\.tag), ["yo", "zu"])
    }

    // catches: the menu sends the person to Settings, where nothing changes the call app's microphone
    func testAnotherMicrophoneSaysWhereToChangeIt() {
        let lines = LanguageMenuList.otherMicrophone(callApp: "Google Chrome").joined(separator: " ")
        XCTAssertTrue(lines.contains("Google Chrome") && lines.contains("BlackHole 2ch") && lines.contains("audio settings"), lines)
        XCTAssertFalse(LanguageMenuList.otherMicrophone(callApp: "").joined().hasPrefix(" "))
    }
}
