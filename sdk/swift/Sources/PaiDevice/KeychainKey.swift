// The key of a sealed state file, kept in the Keychain.
import Foundation
import Security

/// The Keychain refused. `status` is the system's code, for example `errSecInteractionNotAllowed` before the phone was first unlocked.
public struct KeychainError: Error, Equatable, CustomStringConvertible, LocalizedError {
    public let status: OSStatus
    public var description: String { "The Keychain answered \(status): \(SecCopyErrorMessageString(status, nil) as String? ?? "unknown")" }
    public var errorDescription: String? { description }
}

/// A random key of 32 bytes for `FileStorage`, one per account name.
///
/// It can be read once the phone has been unlocked after a start, so that the app can sync in the background. It
/// never leaves the phone: it is in no backup and is not moved to a new one.
public struct KeychainKey: Sendable {
    public let service: String
    public let account: String

    public init(account: String, service: String = "net.painetwork.pai-device") {
        self.account = account
        self.service = service
    }

    private var item: [CFString: Any] {
        [kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccount: account, kSecUseDataProtectionKeychain: true]
    }

    /// The key, or nil if there is none. Any other failure is thrown: a key that cannot be read now is not a key that is gone.
    public func load() throws -> [UInt8]? {
        var found: CFTypeRef?
        let status = SecItemCopyMatching(item.merging([kSecReturnData: true]) { $1 } as CFDictionary, &found)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = found as? Data else { throw KeychainError(status: status) }
        return [UInt8](data)
    }

    /// The key. The first call makes it.
    public func loadOrCreate() throws -> [UInt8] {
        if let key = try load() { return key }
        let key = randomBytes(32)
        let status = SecItemAdd(item.merging([kSecValueData: Data(key), kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]) { $1 } as CFDictionary, nil)
        // Another process made it in between: that one counts.
        if status == errSecDuplicateItem, let key = try load() { return key }
        guard status == errSecSuccess else { throw KeychainError(status: status) }
        return key
    }

    /// Deletes the key. A file sealed with it can never be opened again.
    public func delete() throws {
        let status = SecItemDelete(item as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw KeychainError(status: status) }
    }
}
