// Pairing objects and their checks (spec 7.3, 7.4, 8.2), as a device needs them.

let invitePrefix = "pai-pair:"
private let pairingCodeChars = 12
let dropMaxBytes = 4096
private let nonceBytes = 24

/// Something is wrong with what the person scanned or typed. The message can be shown to them.
struct PairingError: Error, CustomStringConvertible, Equatable {
    let description: String
    init(_ message: String) { description = message }
}

/// The identity fingerprint: the first 10 bytes of BLAKE2b-256 over the identity public key, as 16 characters (spec 7.1).
func fingerprint(of identityPk: Bytes) -> String { base32Encode(blake2b(identityPk).prefix(10)) }

// ---- node certificate (spec 7.3) ----------------------------------------------------------

/// Checks that a node certificate is well formed, names the user its identity key belongs to, and is signed by
/// that identity key. This does not say the identity is the right one: the caller compares the fingerprint or
/// the key with what it already trusts.
func verifyNodeCert(_ value: JSONValue?) -> Bool {
    guard let value, matches(.nodeCert, value), let cert = value.object, let identityPk = publicKey(from: cert["identity_pk"]),
          cert["user_id"]?.string == "usr_\(fingerprint(of: identityPk))",
          let nodeEncPk = publicKey(from: cert["node_enc_pk"]), usableEncryptionKey(nodeEncPk), publicKey(from: cert["node_sign_pk"]) != nil else { return false }
    return verifyObject(cert, signPk: identityPk)
}

// ---- invitation -----------------------------------------------------------------------------

/// Reads a scanned `pai-pair:` string. Throws `PairingError` if it is not a valid, unexpired invitation.
func decodeInvitation(_ text: String, nowMs: Int) throws -> JSONObject {
    // Only plain spaces and line ends around a scanned or pasted code are ignored. Bytes, because "\r\n" is one
    // character to Swift.
    func ignored(_ c: UInt8) -> Bool { c == 0x20 || c == 0x09 || c == 0x0D || c == 0x0A }
    var body = Bytes(text.utf8).drop(while: ignored)
    while let last = body.last, ignored(last) { body.removeLast() }
    guard body.starts(with: invitePrefix.utf8) else { throw PairingError("This is not a PAI pairing code.") }
    guard let bytes = try? fromB64u(String(decoding: body.dropFirst(invitePrefix.utf8.count), as: UTF8.self)) else { throw PairingError("The pairing code is damaged.") }
    return try checkInvitation(bytes, nowMs: nowMs)
}

private func checkInvitation(_ json: Bytes, nowMs: Int) throws -> JSONObject {
    guard let value = try? JSONParser.parse(json), matches(.pairInvite, value), let invite = value.object else { throw PairingError("The pairing code is damaged.") }
    guard invite["v"]?.string == wireVersion else { throw PairingError("This pairing code is for another version of the protocol.") }
    guard let exp = parseTime(invite["exp"]?.string), exp > nowMs else { throw PairingError("This pairing code has expired. Ask for a new one.") }
    // The secret has the right length by the schema; it must also be the one encoding of 32 bytes.
    guard let nodeEncPk = publicKey(from: invite["node_enc_pk"]), usableEncryptionKey(nodeEncPk), publicKey(from: invite["secret"]) != nil else { throw PairingError("The pairing code is damaged.") }
    return invite
}

// ---- the 12-character pairing code and its drop (spec 7.4, 8.2) ---------------------------------

/// Reads a typed pairing code. Throws `PairingError` unless it is 12 allowed characters.
func parsePairingCode(_ text: String) throws -> String {
    guard let code = normalizeTyped(text), code.utf8.count == pairingCodeChars else { throw PairingError("A pairing code has 12 letters and digits.") }
    return code
}

/// The three values both sides derive from a pairing code (spec 8.2).
struct CodeDerived: Sendable {
    let lookupId: String
    let dropKey: Bytes
    let secret: Bytes
}

/// Derives the drop's address, its key and the invitation secret from a normalized code. The derivation is
/// deliberately slow (Argon2id): the relay holds the drop and its address, and with a fast hash it could try
/// codes offline or build a table for every code in advance.
func derive(fromCode code: String) throws -> CodeDerived {
    guard code.utf8.count == pairingCodeChars, code.utf8.allSatisfy(crockford.contains) else { throw PairingError("A pairing code has 12 letters and digits.") }
    var root = try argon2id(code, salt: Bytes("PAI-DROP-SALT-01".utf8), opsLimit: 3, memLimit: 2_097_152)
    defer { for i in root.indices { root[i] = 0 } }
    func tagged(_ tag: String) -> Bytes { Bytes(tag.utf8) + root }
    return CodeDerived(lookupId: base32Encode(blake2b(tagged("PAI-DROP-ID"), size: 16)), dropKey: blake2b(tagged("PAI-DROP-KEY")), secret: blake2b(tagged("PAI-PAIR-SECRET")))
}

/// Opens a fetched drop and returns its invitation. The invitation's secret must be the one the code derives.
func openDrop(_ body: Bytes, _ derived: CodeDerived, nowMs: Int) throws -> JSONObject {
    guard body.count > nonceBytes, body.count <= dropMaxBytes,
          let plain = try? aeadDecrypt(Bytes(body.dropFirst(nonceBytes)), additionalData: Bytes("pai-drop/0.1\(derived.lookupId)".utf8), nonce: Bytes(body.prefix(nonceBytes)), key: derived.dropKey),
          String(validatingUTF8Bytes: plain) != nil else { throw PairingError("No invitation was found for this code.") }
    let invite = try checkInvitation(plain, nowMs: nowMs)
    guard invite["secret"]?.string == b64u(derived.secret) else { throw PairingError("The invitation does not belong to this code.") }
    return invite
}

/// Whether everything in `granted` was asked for in `requested`: the owner approves all, some or none of a
/// request (spec 6.4), never more.
///
/// "More" is a category or an action that was not requested, or a ceiling above the requested one (spec 7.4).
/// An expiry or an auto-accept level never counts.
func accessWithin(_ granted: [JSONValue], _ requested: [JSONValue]) -> Bool {
    granted.allSatisfy { g in
        (g.object?["actions"]?.array ?? []).allSatisfy { action in
            requested.contains { r in
                (r.object?["actions"]?.array ?? []).contains(action)
                    && filterCovers(r.object?["category"]?.string ?? "", g.object?["category"]?.string ?? "")
                    && rank(g.object?["max_sensitivity"]?.string ?? "medium") <= rank(r.object?["max_sensitivity"]?.string ?? "medium")
            }
        }
    }
}

// ---- request, confirmation, decline (spec 7.4) ---------------------------------------------------

private let requestUnsigned = ["mac", "sig"]

/// Builds a pairing request: a MAC under the invitation secret, and a signature by the device's own key.
func buildPairRequest(_ fields: JSONObject, signSk: Bytes, secret: Bytes) throws -> JSONObject {
    guard secret.count == 32 else { throw CryptoError(description: "An invitation secret is 32 bytes") }
    var request: JSONObject = ["type": "pair_request", "v": .string(wireVersion)]
    request = request.merging(fields)
    let bytes = try coveredBytes(request, without: requestUnsigned)
    request["mac"] = .string(b64u(auth(bytes, key: secret)))
    request["sig"] = .string(try signBytes(bytes, signSk: signSk))
    return request
}

/// What binds a confirmation or a decline to the request it answers (spec 7.4): BLAKE2b-256 over the request
/// without mac and sig, canonicalized.
func requestHash(_ request: JSONObject) throws -> String { b64u(blake2b(try coveredBytes(request, without: requestUnsigned))) }

/// The checks a device makes on a confirmation (spec 7.4, step 5): the identity key signed the certificate, the
/// identity is the one named in the invitation, the node key in the certificate signed the confirmation, and
/// the confirmation answers this device's own request.
func verifyPairConfirm(_ value: JSONValue, inviteFingerprint: String, ownRequestHash: String) -> Bool {
    guard matches(.pairConfirm, value), let confirm = value.object, confirm["v"]?.string == wireVersion, verifyNodeCert(confirm["node_cert"]),
          let cert = confirm["node_cert"]?.object, let identityPk = publicKey(from: cert["identity_pk"]), fingerprint(of: identityPk) == inviteFingerprint,
          let nodeSignPk = publicKey(from: cert["node_sign_pk"]), verifyObject(confirm, signPk: nodeSignPk) else { return false }
    return confirm["request"]?.string == ownRequestHash
}

/// A device accepts a decline only if its MAC verifies under the invitation secret and it names the device's own request.
func verifyPairDecline(_ value: JSONValue, secret: Bytes, ownRequestHash: String) -> Bool {
    guard matches(.pairDecline, value), secret.count == 32, let decline = value.object, decline["v"]?.string == wireVersion, decline["request"]?.string == ownRequestHash,
          let mac = decline["mac"]?.string, let tag = try? fromB64u(mac), let covered = try? coveredBytes(decline, without: ["mac"]) else { return false }
    return authVerify(tag, covered, key: secret)
}
