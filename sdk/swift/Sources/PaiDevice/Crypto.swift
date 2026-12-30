// The cryptographic primitives the protocol names (spec 7.1), from libsodium.
//
// Nothing here is invented: each function is one libsodium call.
import Clibsodium
import Foundation

typealias Bytes = [UInt8]

struct CryptoError: Error, CustomStringConvertible {
    let description: String
}

/// libsodium has to be started once, before anything else. Safe to call from any thread, and more than once.
private let started: Bool = sodium_init() >= 0

private func ready() {
    precondition(started, "libsodium could not be started")
}

// ---- base64url without padding (spec 7.1) --------------------------------------------------------

private let alphabet = Bytes("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".utf8)
private let sextets: [UInt8: UInt32] = Dictionary(uniqueKeysWithValues: alphabet.enumerated().map { ($1, UInt32($0)) })

func b64u(_ bytes: some Collection<UInt8>) -> String {
    var out = Bytes()
    out.reserveCapacity((bytes.count * 4 + 2) / 3)
    var buffer: UInt32 = 0
    var bits = 0
    for byte in bytes {
        buffer = buffer << 8 | UInt32(byte)
        bits += 8
        while bits >= 6 {
            bits -= 6
            out.append(alphabet[Int(buffer >> UInt32(bits) & 63)])
        }
        buffer &= (1 << UInt32(bits)) - 1
    }
    if bits > 0 { out.append(alphabet[Int(buffer << UInt32(6 - bits) & 63)]) }
    return String(decoding: out, as: UTF8.self)
}

/// Decodes base64url without padding. Refuses anything that is not the one canonical encoding of its bytes.
func fromB64u(_ text: String) throws -> Bytes {
    var out = Bytes()
    let source = text.utf8
    out.reserveCapacity(source.count * 3 / 4)
    var buffer: UInt32 = 0
    var bits = 0
    for c in source {
        guard let six = sextets[c] else { throw CryptoError(description: "Not base64url") }
        buffer = buffer << 6 | six
        bits += 6
        if bits >= 8 {
            bits -= 8
            out.append(UInt8(buffer >> UInt32(bits) & 255))
            buffer &= (1 << UInt32(bits)) - 1
        }
    }
    // What is left over must be fewer bits than a character, all of them zero.
    guard bits < 6, buffer == 0 else { throw CryptoError(description: "Not canonical base64url") }
    return out
}

// ---- hashes, MACs, random bytes ----------------------------------------------------------------------

/// Unkeyed BLAKE2b, as libsodium's crypto_generichash.
func blake2b(_ data: Bytes, size: Int = 32) -> Bytes {
    ready()
    var out = Bytes(repeating: 0, count: size)
    let result = crypto_generichash(&out, size, data, UInt64(data.count), nil, 0)
    precondition(result == 0, "BLAKE2b with an impossible size")
    return out
}

/// crypto_auth.
func auth(_ message: Bytes, key: Bytes) -> Bytes {
    ready()
    precondition(key.count == crypto_auth_keybytes())
    var out = Bytes(repeating: 0, count: crypto_auth_bytes())
    crypto_auth(&out, message, UInt64(message.count), key)
    return out
}

/// crypto_auth_verify, in constant time.
func authVerify(_ tag: Bytes, _ message: Bytes, key: Bytes) -> Bool {
    ready()
    guard tag.count == crypto_auth_bytes(), key.count == crypto_auth_keybytes() else { return false }
    return crypto_auth_verify(tag, message, UInt64(message.count), key) == 0
}

func randomBytes(_ count: Int) -> Bytes {
    ready()
    var out = Bytes(repeating: 0, count: count)
    randombytes_buf(&out, count)
    return out
}

// ---- keys, signatures, sealed boxes ---------------------------------------------------------------------

struct KeyPair: Sendable {
    let publicKey: Bytes
    let secretKey: Bytes
}

/// A new Ed25519 key pair. The secret key is the 64 bytes libsodium uses.
func newSigningKey() -> KeyPair {
    ready()
    var pk = Bytes(repeating: 0, count: crypto_sign_publickeybytes())
    var sk = Bytes(repeating: 0, count: crypto_sign_secretkeybytes())
    crypto_sign_keypair(&pk, &sk)
    return KeyPair(publicKey: pk, secretKey: sk)
}

/// A new X25519 key pair.
func newEncryptionKey() -> KeyPair {
    ready()
    var pk = Bytes(repeating: 0, count: crypto_box_publickeybytes())
    var sk = Bytes(repeating: 0, count: crypto_box_secretkeybytes())
    crypto_box_keypair(&pk, &sk)
    return KeyPair(publicKey: pk, secretKey: sk)
}

/// A detached Ed25519 signature.
func sign(_ message: Bytes, signSk: Bytes) throws -> Bytes {
    ready()
    guard signSk.count == crypto_sign_secretkeybytes() else { throw CryptoError(description: "Not a signing key") }
    var out = Bytes(repeating: 0, count: crypto_sign_bytes())
    crypto_sign_detached(&out, nil, message, UInt64(message.count), signSk)
    return out
}

/// True only for a signature that verifies.
func verify(_ signature: Bytes, _ message: Bytes, signPk: Bytes) -> Bool {
    ready()
    guard signature.count == crypto_sign_bytes(), signPk.count == crypto_sign_publickeybytes() else { return false }
    return crypto_sign_verify_detached(signature, message, UInt64(message.count), signPk) == 0
}

/// crypto_box_seal.
func seal(_ message: Bytes, encPk: Bytes) throws -> Bytes {
    ready()
    guard encPk.count == crypto_box_publickeybytes() else { throw CryptoError(description: "Not an encryption key") }
    var out = Bytes(repeating: 0, count: message.count + crypto_box_sealbytes())
    guard crypto_box_seal(&out, message, UInt64(message.count), encPk) == 0 else { throw CryptoError(description: "This key cannot be sealed to") }
    return out
}

/// crypto_box_seal_open.
func sealOpen(_ box: Bytes, encPk: Bytes, encSk: Bytes) throws -> Bytes {
    ready()
    guard box.count >= crypto_box_sealbytes(), encPk.count == crypto_box_publickeybytes(), encSk.count == crypto_box_secretkeybytes() else { throw CryptoError(description: "Not a sealed box") }
    var out = Bytes(repeating: 0, count: box.count - crypto_box_sealbytes())
    guard crypto_box_seal_open(&out, box, UInt64(box.count), encPk, encSk) == 0 else { throw CryptoError(description: "The box does not open") }
    return out
}

/// Whether a message can be sealed to this X25519 key. A key of small order (all zeros, for example) has the
/// right length but makes sealing fail, so a key taken from someone else is checked before anything depends on it.
func usableEncryptionKey(_ encPk: Bytes) -> Bool { (try? seal([0], encPk: encPk)) != nil }

// ---- padding, passwords, authenticated encryption -----------------------------------------------------------

/// sodium_pad.
func pad(_ data: Bytes, block: Int) throws -> Bytes {
    ready()
    var out = data + Bytes(repeating: 0, count: block)
    var length = 0
    guard sodium_pad(&length, &out, data.count, block, out.count) == 0 else { throw CryptoError(description: "Padding failed") }
    return Bytes(out.prefix(length))
}

/// sodium_unpad.
func unpad(_ data: Bytes, block: Int) throws -> Bytes {
    ready()
    var length = 0
    guard sodium_unpad(&length, data, data.count, block) == 0 else { throw CryptoError(description: "Not padded") }
    return Bytes(data.prefix(length))
}

/// crypto_pwhash with Argon2id (version 1.3).
func argon2id(_ password: String, salt: Bytes, opsLimit: Int, memLimit: Int, size: Int = 32) throws -> Bytes {
    ready()
    guard salt.count == crypto_pwhash_saltbytes() else { throw CryptoError(description: "A salt has 16 bytes") }
    var out = Bytes(repeating: 0, count: size)
    let bytes = password.utf8.map { CChar(bitPattern: $0) }
    let result = crypto_pwhash(&out, UInt64(size), bytes, UInt64(bytes.count), salt, UInt64(opsLimit), memLimit, crypto_pwhash_alg_argon2id13())
    guard result == 0 else { throw CryptoError(description: "Not enough memory to derive a key") }
    return out
}

/// crypto_aead_xchacha20poly1305_ietf_encrypt.
func aeadEncrypt(_ message: Bytes, additionalData: Bytes, nonce: Bytes, key: Bytes) throws -> Bytes {
    ready()
    guard nonce.count == crypto_aead_xchacha20poly1305_ietf_npubbytes(), key.count == crypto_aead_xchacha20poly1305_ietf_keybytes() else { throw CryptoError(description: "A key or nonce of the wrong length") }
    var out = Bytes(repeating: 0, count: message.count + crypto_aead_xchacha20poly1305_ietf_abytes())
    var length: UInt64 = 0
    crypto_aead_xchacha20poly1305_ietf_encrypt(&out, &length, message, UInt64(message.count), additionalData, UInt64(additionalData.count), nil, nonce, key)
    return Bytes(out.prefix(Int(length)))
}

/// crypto_aead_xchacha20poly1305_ietf_decrypt.
func aeadDecrypt(_ cipherText: Bytes, additionalData: Bytes, nonce: Bytes, key: Bytes) throws -> Bytes {
    ready()
    guard cipherText.count >= crypto_aead_xchacha20poly1305_ietf_abytes(), nonce.count == crypto_aead_xchacha20poly1305_ietf_npubbytes(), key.count == crypto_aead_xchacha20poly1305_ietf_keybytes() else { throw CryptoError(description: "Not a sealed text") }
    var out = Bytes(repeating: 0, count: cipherText.count)
    var length: UInt64 = 0
    guard crypto_aead_xchacha20poly1305_ietf_decrypt(&out, &length, nil, cipherText, UInt64(cipherText.count), additionalData, UInt64(additionalData.count), nonce, key) == 0 else { throw CryptoError(description: "The text does not verify") }
    return Bytes(out.prefix(Int(length)))
}
