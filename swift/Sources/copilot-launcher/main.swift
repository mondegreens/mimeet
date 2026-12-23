// One small binary under two names: `copilot-engine` (the engine's launchd agent) and `copilot` (the CLI, e.g.
// `copilot attach --follow …` spawned by the window). Both run the bundled Node runtime on Resources/engine/main.mjs.
// It resolves its own real path first, so the `$MC/bin/copilot` symlink works. A Swift binary (not a script) so that it
// is signed like every other executable in Contents/MacOS.
import Darwin
import Foundation
import PDFKit

// `copilot pdf-text FILE`: a PDF's text page by page, pages separated by form feeds as pdftotext
// writes them, read with macOS's own PDFKit, so a Mac without Homebrew still reads PDFs. Handled here, before Node: it needs nothing
// else. Exit 65: not a readable PDF; 66: the PDF is locked by a password.
if CommandLine.arguments.count == 3, CommandLine.arguments[1] == "pdf-text" {
    guard let doc = PDFDocument(url: URL(fileURLWithPath: CommandLine.arguments[2])) else {
        try? FileHandle.standardError.write(contentsOf: Data("copilot: not a readable PDF\n".utf8)); exit(65)
    }
    if doc.isLocked { try? FileHandle.standardError.write(contentsOf: Data("copilot: the PDF is locked by a password\n".utf8)); exit(66) }
    let pages = (0..<doc.pageCount).map { doc.page(at: $0)?.string ?? "" }
    FileHandle.standardOutput.write(Data(pages.joined(separator: "\u{0C}").utf8)); exit(0)
}

var raw = [CChar](repeating: 0, count: Int(PATH_MAX) + 1)
var size = UInt32(raw.count)
guard _NSGetExecutablePath(&raw, &size) == 0, let resolved = realpath(raw, nil) else {
    try? FileHandle.standardError.write(contentsOf: Data("copilot: cannot resolve its own path\n".utf8)); exit(70)
}
let me = URL(fileURLWithPath: String(cString: resolved)); free(resolved)
let contents = me.deletingLastPathComponent().deletingLastPathComponent()          // …/Contents
let node = contents.appendingPathComponent("MacOS/copilot-node").path
let main = contents.appendingPathComponent("Resources/engine/main.mjs").path
for p in [node, main] where !FileManager.default.fileExists(atPath: p) {
    try? FileHandle.standardError.write(contentsOf: Data("copilot: missing \(p); reinstall Mimeet.app\n".utf8)); exit(70)
}
let args = me.lastPathComponent == "copilot-engine" ? [] : Array(CommandLine.arguments.dropFirst())
let argv = ([node, main] + args).map { strdup($0) } + [nil]
execv(node, argv)
try? FileHandle.standardError.write(contentsOf: Data("copilot: exec failed: \(String(cString: strerror(errno)))\n".utf8))
exit(71)
