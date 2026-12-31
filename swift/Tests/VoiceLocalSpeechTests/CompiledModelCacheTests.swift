import XCTest
@testable import copilot_localspeech

/// The disk fills up: every speech recognition stopped while it prepares its models leaves up to 600 MB behind.
final class CompiledModelCacheTests: XCTestCase {
    private var folder: URL!
    override func setUpWithError() throws {
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("compiled-models-\(UUID().uuidString)")
    }
    override func tearDownWithError() throws { try? FileManager.default.removeItem(at: folder) }

    private func compiled(_ name: String) throws -> URL {
        let bundle = folder.appendingPathComponent("25G72/7FCF/\(name)")
        try FileManager.default.createDirectory(at: bundle.appendingPathComponent("main"), withIntermediateDirectories: true)
        try Data("weights".utf8).write(to: bundle.appendingPathComponent("main/weights.bin"))
        return bundle
    }

    // Mutant: nothing is removed, or a finished model or one another process is writing is removed too
    func testOnlyUnfinishedModelsOfStoppedProgramsAreRemoved() throws {
        let finished = try compiled("475C.bundle"), left = try compiled("475C.tmp.111_39367756736.bundle")
        let another = try compiled("FC59.tmp.111_54471625664.bundle"), beingWritten = try compiled("475C.tmp.222_49736092608.bundle")
        XCTAssertEqual(CompiledModelCache.removeUnfinished(in: folder, isRunning: { $0 == 222 }), 2)
        let exists = { (url: URL) in FileManager.default.fileExists(atPath: url.path) }
        XCTAssertFalse(exists(left)); XCTAssertFalse(exists(another))
        XCTAssertTrue(exists(finished)); XCTAssertTrue(exists(beingWritten))
    }

    // Mutant: a name of another form is taken for an unfinished model
    func testNamesOfAnotherFormAreLeftAlone() {
        XCTAssertEqual(CompiledModelCache.writer(of: "475C.tmp.111_39367756736.bundle"), 111)
        for name in ["475C.bundle", "model.milhash", "475C.tmp.bundle", "475C.tmp.x_1.bundle", "475C.tmp.111.bundle", "475C.tmp.0_1.bundle", "475C.tmp.111_1"] {
            XCTAssertNil(CompiledModelCache.writer(of: name), name)
        }
    }

    func testAFolderThatIsNotThereIsNoError() {
        XCTAssertEqual(CompiledModelCache.removeUnfinished(in: folder), 0)
    }
}
