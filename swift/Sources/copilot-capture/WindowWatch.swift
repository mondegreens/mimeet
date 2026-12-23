// Force Quit ends only the window program, and gives it no chance to stop the others. Recording must not go on with no Mimeet in the
// Dock or the menu bar, so the recorder watches for the window program and, once it is gone for good, stops the call and every helper.
import CopilotKit
import Foundation

final class WindowWatch {
    private static let everyS = 2.0
    /// A window program that crashed is back within a few seconds; launchd is asked only after this long without it.
    private static let missingS = 5.0
    private let q = DispatchQueue(label: "mc.window-watch", qos: .utility)
    private var timer: DispatchSourceTimer?
    private var missingSince: UInt64?
    private let gone: () -> Void

    /// `gone` runs once, on the watch's own queue.
    init(gone: @escaping () -> Void) { self.gone = gone }
    func start() {
        let t = DispatchSource.makeTimerSource(queue: q)
        t.schedule(deadline: .now() + Self.everyS, repeating: Self.everyS, leeway: .milliseconds(500))
        t.setEventHandler { [unowned self] in self.look() }
        t.resume(); timer = t
    }
    private func look() {
        if Helpers.windowProgramRuns() { missingSince = nil; return }
        let since = missingSince ?? HostClock.ns(); missingSince = since
        guard Double(HostClock.since(since)) >= Self.missingS * 1e9, !Helpers.isKeptRunning("bar") else { return }
        timer?.cancel(); timer = nil
        gone()
    }
}
