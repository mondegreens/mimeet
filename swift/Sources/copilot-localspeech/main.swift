// copilot-localspeech: launchd agent; reads capture's rings, never the network at runtime.
import CopilotKit
import Foundation

if CommandLine.arguments.contains("--version") { print("copilot-localspeech \(buildSHA)"); exit(0) }
if CommandLine.arguments.contains("--provision") {
    try? Paths.ensureDirs()
    let sem = DispatchSemaphore(value: 0)
    Task { let m = await Models.provision(); print(JSONLine.encode(m)); sem.signal() }
    sem.wait(); exit(0)
}
// loads every model once and leaves: the next start finds them compiled and is ready in under a second
if CommandLine.arguments.contains("--prepare-models") {
    if let folder = CompiledModelCache.folder { CompiledModelCache.removeUnfinished(in: folder) }
    let models = Models(), started = Date()
    models.loadAll(emit: { _, _ in })
    for channel in [Channel.remote, .mic] { _ = models.processors(for: channel, emit: { _, _ in }) }
    print(JSONLine.encode(["models": models.loadedNames, "errors": models.loadErrors, "load_s": (Date().timeIntervalSince(started) * 10).rounded() / 10]))
    exit(models.loadErrors.isEmpty ? 0 : 1)
}
signal(SIGPIPE, SIG_IGN)
guard SingleInstance.claim("localspeech") else { try? FileHandle.standardError.write(contentsOf: Data("copilot-localspeech: another one already runs on this folder\n".utf8)); exit(0) }
let service = LocalSpeech()
do { try service.start() } catch { try? FileHandle.standardError.write(contentsOf: Data("copilot-localspeech: start failed: \(error)\n".utf8)); exit(2) }
dispatchMain()
