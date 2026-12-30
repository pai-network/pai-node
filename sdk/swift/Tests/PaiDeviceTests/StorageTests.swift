// The file storage: one state per file, durable, and never overwritten by a
// stale copy.
//
// A port of sdk/dart/test/storage_test.dart.
import XCTest
@testable import PaiDevice

private func state(_ text: String) -> Data { Data(text.utf8) }

final class StorageTests: XCTestCase {
    private var folder: URL!
    private var file: URL!

    override func setUp() {
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("pai-swift-storage-\(UUID().uuidString)")
        file = folder.appendingPathComponent("users/u1/state.json")
    }
    override func tearDown() { try? FileManager.default.removeItem(at: folder) }

    private func assertThrows<E: Error & Equatable>(_ expected: E, _ why: String = "", line: UInt = #line, _ work: () async throws -> Void) async {
        do {
            try await work()
            XCTFail("nothing was thrown: \(why)", line: line)
        } catch {
            XCTAssertEqual(error as? E, expected, "\(error) \(why)", line: line)
        }
    }

    private func assertHolds(_ text: String, _ storage: FileStorage, line: UInt = #line) async throws {
        let held = try await storage.load()
        XCTAssertEqual(held.map { String(decoding: $0, as: UTF8.self) }, text, line: line)
    }

    private func mode(_ url: URL) throws -> Int { try XCTUnwrap(try FileManager.default.attributesOfItem(atPath: url.path)[.posixPermissions] as? Int) }

    func testMakesItsFolderAndKeepsTheFilePrivateAndOutOfBackups() async throws {
        let storage = FileStorage(file)
        let nothing = try await storage.load()
        XCTAssertNil(nothing)
        for rev in 1...2 {
            try await storage.save(state(#"{"rev":\#(rev),"name":"é"}"#), revision: rev)
            try await assertHolds(#"{"rev":\#(rev),"name":"é"}"#, storage)
            XCTAssertEqual(try mode(file), 0o600)
            XCTAssertEqual(try mode(file.deletingLastPathComponent()), 0o700)
            XCTAssertEqual(try URL(fileURLWithPath: file.path).resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
        }
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: file.deletingLastPathComponent().path).sorted(), ["state.json", "state.json.lock"])
    }

    func testAcceptsOnlyTheNextRevision() async throws {
        let first = FileStorage(file), second = FileStorage(file)
        try await first.save(state(#"{"rev":1}"#), revision: 1)
        try await first.save(state(#"{"rev":2}"#), revision: 2)
        for stale in [2, 1, 4, 0] {
            await assertThrows(StaleStateError(), "\(stale)") { try await second.save(state(#"{"rev":\#(stale),"old":1}"#), revision: stale) }
        }
        try await assertHolds(#"{"rev":2}"#, second)
        try await second.save(state(#"{"rev":3}"#), revision: 3)
        try await assertHolds(#"{"rev":3}"#, first)
    }

    func testOfSeveralWritersAtOnceExactlyOneWinsEachRevision() async throws {
        let file = self.file!
        try await FileStorage(file).save(state(#"{"rev":1}"#), revision: 1)
        // The lock belongs to an open file, not to a process, so writers in one process keep each other out as two processes would.
        for rev in 2..<42 {
            let winners = try await withThrowingTaskGroup(of: String?.self) { group -> [String] in
                for i in 0..<4 {
                    group.addTask {
                        let text = #"{"rev":\#(rev),"by":\#(i)}"#
                        do { try await FileStorage(file).save(state(text), revision: rev) } catch is StaleStateError { return nil }
                        return text
                    }
                }
                return try await group.reduce(into: []) { if let text = $1 { $0.append(text) } }
            }
            XCTAssertEqual(winners.count, 1, "revision \(rev)")
            try await assertHolds(winners[0], FileStorage(file))
        }
    }

    func testASaveThatFailsWhileWritingLeavesTheOldStateWhole() async throws {
        let storage = FileStorage(file)
        try await storage.save(state(#"{"rev":1,"keep":true}"#), revision: 1)
        // The file a save writes beside the state cannot be made, because a folder already has its name.
        let inTheWay = URL(fileURLWithPath: "\(file.path).\(ProcessInfo.processInfo.processIdentifier).tmp")
        try FileManager.default.createDirectory(at: inTheWay, withIntermediateDirectories: false)
        await assertThrows(POSIXError(.EEXIST)) { try await storage.save(state(#"{"rev":2}"#), revision: 2) }
        try await assertHolds(#"{"rev":1,"keep":true}"#, storage)
        try FileManager.default.removeItem(at: inTheWay)
        try await storage.save(state(#"{"rev":2}"#), revision: 2)
        try await assertHolds(#"{"rev":2}"#, storage)
    }

    func testAHalfWrittenCopyOfAProcessThatDiedIsRemoved() async throws {
        let storage = FileStorage(file)
        try await storage.save(state(#"{"rev":1}"#), revision: 1)
        let left = URL(fileURLWithPath: "\(file.path).99999.tmp")
        try state("keys").write(to: left)
        // Another user's state, whose name begins the same way: that one is being written at this moment.
        let others = URL(fileURLWithPath: "\(file.path).smith.99999.tmp")
        try state("keys").write(to: others)
        try await storage.save(state(#"{"rev":2}"#), revision: 2)
        XCTAssertFalse(FileManager.default.fileExists(atPath: left.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: others.path))
    }

    func testAStateWithoutARevisionCountsAsRevisionZero() async throws {
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try state(#"{"events":[]}"#).write(to: file)
        await assertThrows(StaleStateError()) { try await FileStorage(self.file).save(state(#"{"rev":2}"#), revision: 2) }
        try await FileStorage(file).save(state(#"{"rev":1}"#), revision: 1)
        try await assertHolds(#"{"rev":1}"#, FileStorage(file))
    }

    func testAFileThatIsNotAStateIsNotOverwritten() async throws {
        let storage = FileStorage(file)
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try state("not a state").write(to: file)
        do {
            try await storage.save(state(#"{"rev":1}"#), revision: 1)
            XCTFail("it was overwritten")
        } catch {}
        XCTAssertEqual(try Data(contentsOf: file), state("not a state"))
    }

    // ---- with a key --------------------------------------------------------------------------------

    func testASealedFileShowsNothingOfTheStateAndReadsBackWithTheKey() async throws {
        let key = randomBytes(32)
        let storage = FileStorage(file, key: key)
        let nothing = try await storage.load()
        XCTAssertNil(nothing)
        try await storage.save(state(#"{"rev":1,"content":"Prefers oat milk."}"#), revision: 1)
        let raw = try Data(contentsOf: file)
        XCTAssertNil(raw.range(of: state("oat milk")))
        XCTAssertNil(raw.range(of: state("rev")))
        try await assertHolds(#"{"rev":1,"content":"Prefers oat milk."}"#, FileStorage(file, key: key))
        // The same state is never written as the same bytes twice.
        try await storage.save(state(#"{"rev":2,"content":"Prefers oat milk."}"#), revision: 2)
        XCTAssertNotEqual(try Data(contentsOf: file)[19..<43], raw[19..<43])
        // The rule about revisions holds as it does without a key.
        await assertThrows(StaleStateError()) { try await storage.save(state(#"{"rev":2}"#), revision: 2) }
        try await assertHolds(#"{"rev":2,"content":"Prefers oat milk."}"#, storage)
    }

    func testAnotherKeyAChangedFileAndAFileThatWasNeverSealedAreRefusedAndLeftAsTheyAre() async throws {
        let key = randomBytes(32)
        try await FileStorage(file, key: key).save(state(#"{"rev":1}"#), revision: 1)
        let sealed = try Data(contentsOf: file)
        let other = FileStorage(file, key: randomBytes(32))
        await assertThrows(SealedStateError()) { _ = try await other.load() }
        await assertThrows(SealedStateError()) { try await other.save(state(#"{"rev":2}"#), revision: 2) }
        XCTAssertEqual(try Data(contentsOf: file), sealed)
        // Without a key it says so too, and does not hand out bytes that are no state.
        await assertThrows(SealedStateError()) { _ = try await FileStorage(file).load() }
        for at in [0, 20, sealed.count - 1] {
            var changed = sealed
            changed[at] ^= 1
            try changed.write(to: file)
            await assertThrows(SealedStateError(), "byte \(at) changed") { _ = try await FileStorage(file, key: key).load() }
        }
        for bytes in [Data(), sealed.prefix(30), state(#"{"rev":1}"#)] {
            try bytes.write(to: file)
            await assertThrows(SealedStateError(), "\(bytes.count) bytes") { _ = try await FileStorage(file, key: key).load() }
        }
    }
}
