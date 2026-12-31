// copilot-capture: launchd agent; no network, no models.
import CopilotKit
import Foundation

if CommandLine.arguments.contains("--version") { print("copilot-capture \(buildSHA)"); exit(0) }
signal(SIGPIPE, SIG_IGN)
guard SingleInstance.claim("capture") else { try? FileHandle.standardError.write(contentsOf: Data("copilot-capture: another one already runs on this folder\n".utf8)); exit(0) }
let capture: Capture
do { capture = try Capture(); try capture.start() }
catch { try? FileHandle.standardError.write(contentsOf: Data("copilot-capture: start failed: \(error)\n".utf8)); exit(2) }

// SIGTERM/SIGINT: stop every source (never leave a tap or mic I/O running), then exit.
var sigSources: [DispatchSourceSignal] = []
for sig in [SIGTERM, SIGINT] {
    signal(sig, SIG_IGN)
    let s = DispatchSource.makeSignalSource(signal: sig, queue: capture.ctl)
    s.setEventHandler {
        capture.stopSources(tail: .cancel, fence: .captureExit); capture.zeroRingsNow(); VoiceLeftovers.removeSound(mc: Paths.mc); capture.holdWake(false); capture.setRings(.idle)
        Log.shared.event("capture_exit", ["signal": Int(sig)])
        usleep(50_000); exit(0)
    }
    s.resume(); sigSources.append(s)
}

// Only as Mimeet's own agent: a test stand or a copy started by hand has no window program to watch.
let windowWatch = WindowWatch {
    let inCall = capture.ctl.sync { capture.call.endByUser() }
    Log.shared.event("window_program_gone", ["in_call": inCall])
    Helpers.stopAll(from: "capture")
}
if Helpers.runsUnderLaunchd(as: "capture") { windowWatch.start() }
dispatchMain()
