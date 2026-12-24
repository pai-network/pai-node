import XCTest
@testable import PaiDevice

final class KeychainKeyTests: XCTestCase {
    func testMakesOneKeyPerAccountAndKeepsIt() throws {
        let one = KeychainKey(account: "test-\(UUID().uuidString)"), other = KeychainKey(account: "test-\(UUID().uuidString)")
        defer {
            try? one.delete()
            try? other.delete()
        }
        XCTAssertNil(try one.load())
        let key: [UInt8]
        do {
            key = try one.loadOrCreate()
        } catch let error as KeychainError where error.status == errSecMissingEntitlement {
            // Only a signed app may use it. The one kept for programs without a signature is the person's own, which a test leaves alone.
            throw XCTSkip("this test program may not use the Keychain")
        }
        XCTAssertEqual(key.count, 32)
        XCTAssertEqual(try one.loadOrCreate(), key)
        XCTAssertEqual(try KeychainKey(account: one.account).load(), key)
        XCTAssertNotEqual(try other.loadOrCreate(), key)
        try one.delete()
        XCTAssertNil(try one.load())
        try one.delete()
        XCTAssertNotNil(try other.load())
    }
}
