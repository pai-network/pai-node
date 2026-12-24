// Where a device keeps its state.
import Foundation

/// Thrown by a storage when the state it is asked to save is not the next one after what it holds: another
/// instance has saved in between.
public struct StaleStateError: Error, Equatable, CustomStringConvertible, LocalizedError {
    public init() {}
    public var description: String { "The stored state was changed by another instance." }
    public var errorDescription: String? { description }
}

/// The stored file cannot be opened with the key that was given, or without one: it was sealed with another
/// key, it was changed, it is not sealed although a key was given, or it is sealed and none was given.
///
/// An app that always gives its key sees this when its data came back from a backup or from another phone and
/// the key, which stays in the old phone's Keychain, did not. The state is then lost for good. Delete the file
/// and pair again.
public struct SealedStateError: Error, Equatable, CustomStringConvertible, LocalizedError {
    public init() {}
    public var description: String { "The stored state cannot be opened with this key, or needs one." }
    public var errorDescription: String? { description }
}

/// Keeps one state: JSON text, and the number of the revision it is.
///
/// The state holds private keys: store it as you would store any credential.
public protocol DeviceStorage: Sendable {
    /// The state last saved, or nil if there is none.
    func load() async throws -> Data?

    /// Stores the state.
    ///
    /// Must be durable when it returns: relay messages are acknowledged only after it. Must throw
    /// `StaleStateError` unless `revision` is exactly one above the revision of what is stored (or nothing is
    /// stored yet). There is one live instance per stored state; this check is what keeps a second one, started
    /// by mistake, from writing an old cache back over a newer one.
    func save(_ state: Data, revision: Int) async throws
}

/// State in memory, for tests.
public actor MemoryStorage: DeviceStorage {
    private var stored: (state: Data, revision: Int)?

    public init() {}

    public func load() -> Data? { stored?.state }

    public func save(_ state: Data, revision: Int) throws {
        if let stored, revision != stored.revision + 1 { throw StaleStateError() }
        stored = (state, revision)
    }
}

/// Device state in one file.
///
/// - A save is refused unless it is the next revision after what the file holds. The check and the write happen
///   under a lock on a file beside it, so two processes that open the same file by mistake (an app and its
///   extension, for one) cannot both win. The TypeScript and Python SDKs' file storages lock in another way, so
///   a file is used by one SDK at a time.
/// - The state is written beside the old file, forced to the storage medium, and moved into place.
/// - The file is readable by its owner only, and is left out of backups: a state that came back on a second
///   phone would be a second live copy of one end point.
/// - With a `key` of 32 bytes the file is encrypted (XChaCha20-Poly1305). Without one it is not, beyond what the
///   system does for every file. A phone app gives one, and keeps it in the Keychain, never beside the file.
///   With a wrong key, without a key for a sealed file, and with a key for a file that is not sealed, `load`
///   and `save` throw `SealedStateError` and leave the file as it is. To seal a state that was kept without a
///   key, load it without one and save it with one at a new path, then delete the old file.
public final class FileStorage: DeviceStorage {
    private let file: URL
    private let key: [UInt8]?
    /// The work blocks, so it does not run on the threads Swift's tasks share.
    private let queue = DispatchQueue(label: "net.painetwork.pai-device.storage")

    public init(_ file: URL, key: [UInt8]? = nil) {
        precondition(key == nil || key?.count == 32, "The key of a sealed file is 32 bytes")
        self.file = file.absoluteURL
        self.key = key
    }

    public func load() async throws -> Data? { try await run { try self.read().map { Data($0) } } }

    public func save(_ state: Data, revision: Int) async throws { try await run { try self.write(Bytes(state), revision) } }

    private func run<T: Sendable>(_ work: @escaping @Sendable () throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in
            queue.async { continuation.resume(with: Result(catching: work)) }
        }
    }

    // A sealed file is these bytes, a nonce of 24 bytes, and the ciphertext. The bytes are also authenticated.
    private static let sealMark = Bytes("PAI-SEALED-STATE/1\n".utf8)
    private static let nonceBytes = 24
    private static let lockWait: TimeInterval = 10

    private func encode(_ state: Bytes) throws -> Bytes {
        guard let key else { return state }
        let nonce = randomBytes(Self.nonceBytes)
        return Self.sealMark + nonce + (try aeadEncrypt(state, additionalData: Self.sealMark, nonce: nonce, key: key))
    }

    private func decode(_ bytes: Bytes) throws -> Bytes {
        let start = Self.sealMark.count + Self.nonceBytes
        let marked = bytes.count > start && bytes.starts(with: Self.sealMark)
        guard marked == (key != nil) else { throw SealedStateError() }
        guard let key else { return bytes }
        guard let state = try? aeadDecrypt(Bytes(bytes[start...]), additionalData: Self.sealMark, nonce: Bytes(bytes[Self.sealMark.count..<start]), key: key) else { throw SealedStateError() }
        return state
    }

    private func read() throws -> Bytes? {
        let data: Data
        do {
            data = try Data(contentsOf: file)
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile {
            return nil
        }
        return try decode(Bytes(data))
    }

    private func write(_ state: Bytes, _ revision: Int) throws {
        let folder = file.deletingLastPathComponent()
        let files = FileManager.default
        if !files.fileExists(atPath: folder.path) {
            try files.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        }
        let bytes = try encode(state)

        let lock = open(file.path + ".lock", O_RDWR | O_CREAT | O_CLOEXEC, 0o600)
        guard lock >= 0 else { throw Self.failure() }
        defer { close(lock) } // which also releases it
        // Tried for a while, then given up: a process that hangs while it holds the lock must not hang this one for good.
        let started = ProcessInfo.processInfo.systemUptime
        while flock(lock, LOCK_EX | LOCK_NB) != 0 {
            guard errno == EWOULDBLOCK || errno == EINTR else { throw Self.failure() }
            guard ProcessInfo.processInfo.systemUptime - started < Self.lockWait else { throw Self.failure(EWOULDBLOCK) }
            usleep(5000)
        }

        if let stored = try read() {
            guard let object = try JSONParser.parse(stored).object, let before = (object["rev"] ?? 0).int, revision == before + 1 else { throw StaleStateError() }
        }
        // A process that died while saving left its half-written copy, keys included. Nobody else is writing now.
        let name = file.lastPathComponent
        // Exactly the names made below: another user's file may begin with the whole name of this one.
        for other in try files.contentsOfDirectory(atPath: folder.path) where other.hasPrefix(name + ".") && other.hasSuffix(".tmp") && Self.isNumber(other.dropFirst(name.count + 1).dropLast(4)) {
            unlink(folder.appendingPathComponent(other).path) // files only: a folder that happens to have such a name stays
        }
        var temp = folder.appendingPathComponent("\(name).\(ProcessInfo.processInfo.processIdentifier).tmp")
        do {
            let out = open(temp.path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
            guard out >= 0 else { throw Self.failure() }
            do {
                defer { close(out) }
                try Self.writeAll(bytes, to: out)
                try Self.force(out)
            }
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try temp.setResourceValues(values)
            guard rename(temp.path, file.path) == 0 else { throw Self.failure() }
        } catch {
            unlink(temp.path)
            throw error
        }
        // The new name is in the folder, so the folder is forced to the medium too.
        let directory = open(folder.path, O_RDONLY | O_CLOEXEC)
        guard directory >= 0 else { throw Self.failure() }
        defer { close(directory) }
        try Self.force(directory)
    }

    private static func isNumber(_ text: Substring) -> Bool { !text.isEmpty && text.utf8.allSatisfy { (0x30...0x39).contains($0) } }

    private static func writeAll(_ bytes: Bytes, to out: Int32) throws {
        try bytes.withUnsafeBytes { buffer in
            var done = 0
            while done < buffer.count {
                let n = Darwin.write(out, buffer.baseAddress! + done, buffer.count - done)
                if n < 0 && errno == EINTR { continue }
                guard n > 0 else { throw failure() }
                done += n
            }
        }
    }

    /// F_FULLFSYNC, because on Apple's systems `fsync` leaves the data in the drive's own memory. A file system that does not have it gets `fsync`.
    private static func force(_ descriptor: Int32) throws {
        guard fcntl(descriptor, F_FULLFSYNC) != 0, fsync(descriptor) != 0 else { return }
        throw failure()
    }

    private static func failure(_ code: Int32 = errno) -> Error { POSIXError(POSIXErrorCode(rawValue: code) ?? .EIO) }
}
