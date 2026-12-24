// A relay in memory and a node small enough to read, for testing the device
// without a network.
//
// The node here does only what a test needs: it signs with real keys and
// builds real protocol objects, so that everything the device checks is
// exercised. A port of sdk/dart/test/fake.dart.
import Foundation
import XCTest
@testable import PaiDevice

let relayUrl = "https://relay.pai.test"

/// Something a test changes while the device reads it from its own thread.
final class Shared<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var held: T
    init(_ value: T) { held = value }
    var value: T {
        get { lock.lock(); defer { lock.unlock() }; return held }
        set { lock.lock(); held = newValue; lock.unlock() }
    }
    func change<R>(_ work: (inout T) throws -> R) rethrows -> R {
        lock.lock()
        defer { lock.unlock() }
        return try work(&held)
    }
}

/// Lets a test hold a call open: the call reports that it began, then waits to be released.
final class Gate: Sendable {
    private let began: AsyncStream<Void>, begin: AsyncStream<Void>.Continuation
    private let opened: AsyncStream<Void>, open: AsyncStream<Void>.Continuation

    init() {
        (began, begin) = AsyncStream.makeStream()
        (opened, open) = AsyncStream.makeStream()
    }

    func pass() async {
        begin.finish()
        for await _ in opened {}
    }
    func entered() async { for await _ in began {} }
    func release() { open.finish() }
}

/// Stores envelopes per inbox. `down` makes every call fail as an unreachable relay would.
///
/// The `...Now` methods do the work at once, for the node side of a test. The `RelayApi` methods are the same
/// calls as the device makes them.
final class FakeRelay: RelayApi {
    let inboxes = Shared<[String: [RelayMessage]]>([:])
    let drops = Shared<[String: Bytes]>([:])
    let down = Shared(false)
    /// Calls that fail although the relay is up: a name such as "deliver" mapped to an HTTP status (0: no answer).
    let failing = Shared<[String: Int]>([:])
    /// Holds `fetchMessages` open.
    let gate = Shared<Gate?>(nil)
    private let counter = Shared(0)

    private func check(_ call: String? = nil) throws {
        if down.value { throw RelayError.unreachable }
        guard let status = call.flatMap({ failing.value[$0] }) else { return }
        throw status == 0 ? RelayError.unreachable : RelayError(status: status, message: "The relay answered \(status).")
    }

    func createInboxNow(_ inboxId: String) throws {
        try check("create_inbox")
        inboxes.change { $0[inboxId] = $0[inboxId] ?? [] }
    }

    @discardableResult
    func deliverNow(_ inboxId: String, _ envelope: Bytes) throws -> String {
        if inboxes.value[inboxId] == nil, !down.value { throw RelayError(status: 404, message: "The relay answered 404.") }
        let id = "rm_\(counter.change { $0 += 1; return $0 })"
        func arrive() { inboxes.change { $0[inboxId]?.append(RelayMessage(msgId: id, envelope: envelope)) } }
        // The envelope arrives, and the answer to the sender does not.
        let lost = failing.value["deliver_lost_answer"] != nil
        if lost { arrive() }
        try check("deliver")
        if lost { throw RelayError.unreachable }
        arrive()
        return id
    }

    func createInbox(_ inboxId: String, signPk: [UInt8], signSk: [UInt8]) async throws { try createInboxNow(inboxId) }

    func deleteInbox(_ inboxId: String, signSk: [UInt8]) async throws {
        try check()
        inboxes.change { $0[inboxId] = nil }
    }

    func deliver(_ inboxId: String, envelope: [UInt8]) async throws -> String { try deliverNow(inboxId, envelope) }

    func fetchMessages(_ inboxId: String, signSk: [UInt8], limit: Int) async throws -> [RelayMessage] {
        await gate.value?.pass()
        try check()
        guard let held = inboxes.value[inboxId] else { throw RelayError(status: 404, message: "The relay answered 404.") }
        return Array(held.prefix(limit))
    }

    func ack(_ inboxId: String, signSk: [UInt8], msgIds: [String]) async throws {
        try check("ack")
        inboxes.change { $0[inboxId]?.removeAll { msgIds.contains($0.msgId) } }
    }

    func getDrop(_ lookupId: String) async throws -> [UInt8]? {
        try check()
        return drops.change { $0.removeValue(forKey: lookupId) }
    }
}

final class FakeNode {
    let relay: FakeRelay
    let now: () -> Int
    let identity = newSigningKey()
    var sign = newSigningKey()
    var enc = newEncryptionKey()
    var inbox = ""
    var cert = JSONObject()
    var secret = Bytes()
    var pairInbox = ""
    var certSeq = 0
    var downSeq = 0
    /// The request of the paired device.
    var device = JSONObject()
    var deviceId = "dev_01JD8JZ4M2P6Q8R0S2T4V6W8X0"

    init(_ relay: FakeRelay, now: @escaping () -> Int) throws {
        self.relay = relay
        self.now = now
        try newKeys()
    }

    /// New node keys, a new inbox and the next certificate, as after a move.
    @discardableResult
    func newKeys() throws -> JSONObject {
        sign = newSigningKey()
        enc = newEncryptionKey()
        inbox = newInboxId()
        try relay.createInboxNow(inbox)
        certSeq += 1
        downSeq = 0
        cert = try signObject([
            "type": "node_cert", "v": "0.1", "user_id": .string("usr_" + fingerprint(of: identity.publicKey)), "identity_pk": .string(b64u(identity.publicKey)),
            "node_sign_pk": .string(b64u(sign.publicKey)), "node_enc_pk": .string(b64u(enc.publicKey)), "inbox": .string(inbox), "relay": .string(relayUrl),
            "seq": JSONValue(certSeq), "issued_at": .string(timestamp(now())),
        ], signSk: identity.secretKey)
        return cert
    }

    func invite() throws -> String {
        secret = randomBytes(32)
        pairInbox = newInboxId()
        try relay.createInboxNow(pairInbox)
        let invite: JSONObject = [
            "type": "pair_invite", "v": "0.1", "relay": .string(relayUrl), "inbox": .string(pairInbox), "node_enc_pk": .string(b64u(enc.publicKey)),
            "fp": .string(fingerprint(of: identity.publicKey)), "secret": .string(b64u(secret)), "exp": .string(timestamp(now() + 600_000)),
        ]
        return "pai-pair:" + b64u(Bytes(try invite.text().utf8))
    }

    private func open(_ envelope: Bytes) throws -> JSONObject { try JSONObject(text: try openEnvelope(envelope, encPk: enc.publicKey, encSk: enc.secretKey)) }

    @discardableResult
    func takeRequest() throws -> JSONObject {
        let held = relay.inboxes.change { $0.removeValue(forKey: pairInbox) } ?? []
        XCTAssertEqual(held.count, 1, "one pairing request was expected")
        device = try open(held[0].envelope)
        return device
    }

    /// Delivers text as it stands, sealed to the device.
    func toDevice(text: String) throws { try relay.deliverNow(device["inbox"]!.text, try sealEnvelope(text, to: try fromB64u(device["enc_pk"]!.text))) }
    func toDevice(_ object: JSONObject) throws { try toDevice(text: try object.text()) }

    func confirm(_ grants: [JSONValue], _ overrides: JSONObject = [:]) throws {
        let confirm: JSONObject = [
            "type": "pair_confirm", "v": "0.1", "device_id": .string(deviceId), "request": .string(try requestHash(device)), "node_cert": .object(cert),
            "grants": .array(grants), "issued_at": .string(timestamp(now())),
        ]
        try toDevice(try signObject(confirm.merging(overrides), signSk: sign.secretKey))
    }

    func message(_ type: String, _ body: JSONObject, seq: Int? = nil, signSk: Bytes? = nil, to: String? = nil) throws -> JSONObject {
        if seq == nil { downSeq += 1 }
        return try buildMessage(type: type, from: "node", to: to ?? deviceId, seq: seq ?? downSeq, body: body, signSk: signSk ?? sign.secretKey, nowMs: now())
    }

    @discardableResult
    func send(_ type: String, _ body: JSONObject, seq: Int? = nil, signSk: Bytes? = nil, to: String? = nil) throws -> JSONObject {
        let sent = try message(type, body, seq: seq, signSk: signSk, to: to)
        try toDevice(sent)
        return sent
    }

    func snapshot(_ grants: [JSONValue], _ memories: [JSONObject], part: Int = 1, parts: Int = 1, seq: Int? = nil) throws {
        try send("snapshot", ["part": JSONValue(part), "parts": JSONValue(parts), "grants": .array(grants), "memories": .array(memories.map { .object($0) })], seq: seq)
    }
    @discardableResult
    func upsert(_ memories: JSONObject..., seq: Int? = nil, signSk: Bytes? = nil, to: String? = nil) throws -> JSONObject {
        try send("upsert", ["memories": .array(memories.map { .object($0) })], seq: seq, signSk: signSk, to: to)
    }
    func tombstone(_ ids: String...) throws { try send("tombstone", ["ids": .array(ids.map { .string($0) })]) }

    /// Uplink messages waiting in the node inbox, decrypted and removed.
    func received() throws -> [JSONObject] {
        let held = relay.inboxes.change { all in
            let held = all[inbox] ?? []
            all[inbox] = []
            return held
        }
        return try held.map { try open($0.envelope) }
    }
}

func memory(_ id: String, _ category: String, _ content: String, sensitivity: String = "low", _ extra: JSONObject = [:]) -> JSONObject {
    let base: JSONObject = [
        "id": .string(id), "category": .string(category), "content": .string(content), "source": ["kind": "user", "name": "User"], "sensitivity": .string(sensitivity),
        "confirmed": true, "observed_at": "2026-12-01T00:00:00.000Z", "updated_at": "2026-12-01T00:00:00.000Z",
    ]
    return base.merging(extra)
}
