// Signed JSON objects (spec 7.1): the signature covers the object without its
// signature members, canonicalized with RFC 8785.

private let signaturePattern = Pattern(known: "^[A-Za-z0-9_-]{86}$")
private let keyPattern = Pattern(known: "^[A-Za-z0-9_-]{43}$")

/// The bytes a signature or MAC covers: the object without the named members, in canonical form.
func coveredBytes(_ object: JSONObject, without names: [String]) throws -> Bytes {
    var rest = object
    for name in names { rest[name] = nil }
    return Bytes(try canonicalize(.object(rest)).utf8)
}

func signBytes(_ bytes: Bytes, signSk: Bytes) throws -> String { b64u(try sign(bytes, signSk: signSk)) }

/// True only for a well-formed signature that verifies.
func verifyBytes(_ bytes: Bytes, signature: JSONValue?, signPk: Bytes) -> Bool {
    guard let text = signature?.string, signaturePattern.matches(text), signPk.count == 32, let raw = try? fromB64u(text) else { return false }
    return verify(raw, bytes, signPk: signPk)
}

/// Returns the object with `sig` added. The object must not carry a `sig` yet.
func signObject(_ object: JSONObject, signSk: Bytes) throws -> JSONObject {
    guard object["sig"] == nil else { throw CryptoError(description: "The object is already signed") }
    var signed = object
    signed["sig"] = .string(try signBytes(try coveredBytes(object, without: ["sig"]), signSk: signSk))
    return signed
}

/// Verifies `sig` over the object without `sig`.
func verifyObject(_ object: JSONObject, signPk: Bytes) -> Bool {
    guard let bytes = try? coveredBytes(object, without: ["sig"]) else { return false }
    return verifyBytes(bytes, signature: object["sig"], signPk: signPk)
}

/// A 32-byte public key from its base64url form, or nil if it is not one.
func publicKey(from value: JSONValue?) -> Bytes? {
    guard let text = value?.string, keyPattern.matches(text), let bytes = try? fromB64u(text), bytes.count == 32 else { return nil }
    return bytes
}
