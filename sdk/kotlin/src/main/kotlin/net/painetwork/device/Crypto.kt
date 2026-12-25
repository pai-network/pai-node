// The cryptographic primitives the protocol names (spec 7.1), from libsodium.
//
// Nothing here is invented: each function is one libsodium call, except the
// padding, which is a few lines and is tested against libsodium's own.
package net.painetwork.device

import com.goterl.lazysodium.Sodium
import com.sun.jna.NativeLong

/** Something could not be sealed, opened, signed or read. */
internal class CryptoException(message: String) : Exception(message)

/** Loading it extracts the library file on the JVM, so it is done once, at the first use. */
private val sodium: Sodium by lazy {
    loadSodium().also { check(it.sodium_init() >= 0) { "libsodium could not be started" } }
}

internal fun utf8(text: String): ByteArray = text.toByteArray(Charsets.UTF_8)

// ---- base64url without padding (spec 7.1) --------------------------------------------------------

private const val ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
private val SEXTETS = IntArray(128) { ALPHABET.indexOf(it.toChar()) }

internal fun b64u(bytes: ByteArray): String {
    val out = StringBuilder((bytes.size * 4 + 2) / 3)
    var buffer = 0
    var bits = 0
    for (byte in bytes) {
        buffer = buffer shl 8 or (byte.toInt() and 255)
        bits += 8
        while (bits >= 6) {
            bits -= 6
            out.append(ALPHABET[buffer shr bits and 63])
        }
        buffer = buffer and ((1 shl bits) - 1)
    }
    if (bits > 0) out.append(ALPHABET[buffer shl (6 - bits) and 63])
    return out.toString()
}

/** Decodes base64url without padding. Null for anything that is not the one canonical encoding of its bytes. */
internal fun fromB64u(text: String): ByteArray? {
    val out = ByteArray(text.length * 3 / 4)
    var size = 0
    var buffer = 0
    var bits = 0
    for (c in text) {
        val six = if (c.code < 128) SEXTETS[c.code] else -1
        if (six < 0) return null
        buffer = buffer shl 6 or six
        bits += 6
        if (bits >= 8) {
            bits -= 8
            out[size++] = (buffer shr bits).toByte()
            buffer = buffer and ((1 shl bits) - 1)
        }
    }
    // What is left over must be fewer bits than a character, all of them zero.
    return if (bits < 6 && buffer == 0) out else null
}

// ---- hashes, MACs, random bytes ----------------------------------------------------------------------

/** Unkeyed BLAKE2b, as libsodium's crypto_generichash. */
internal fun blake2b(data: ByteArray, size: Int = 32): ByteArray {
    val out = ByteArray(size)
    check(sodium.crypto_generichash(out, size, data, data.size.toLong(), null, 0) == 0) { "BLAKE2b with an impossible size" }
    return out
}

private const val MAC_BYTES = 32

/** crypto_auth. */
internal fun auth(message: ByteArray, key: ByteArray): ByteArray {
    require(key.size == 32)
    val out = ByteArray(MAC_BYTES)
    sodium.crypto_auth(out, message, message.size.toLong(), key)
    return out
}

/** crypto_auth_verify, in constant time. */
internal fun authVerify(tag: ByteArray, message: ByteArray, key: ByteArray): Boolean =
    tag.size == MAC_BYTES && key.size == 32 && sodium.crypto_auth_verify(tag, message, message.size.toLong(), key) == 0

internal fun randomBytes(count: Int): ByteArray = ByteArray(count).also { sodium.randombytes_buf(it, count) }

// ---- keys, signatures, sealed boxes ---------------------------------------------------------------------

internal class KeyPair(val publicKey: ByteArray, val secretKey: ByteArray)

/** A new Ed25519 key pair. The secret key is the 64 bytes libsodium uses. */
internal fun newSigningKey(): KeyPair = KeyPair(ByteArray(32), ByteArray(64)).also { check(sodium.crypto_sign_keypair(it.publicKey, it.secretKey) == 0) }

/** A new X25519 key pair. */
internal fun newEncryptionKey(): KeyPair = KeyPair(ByteArray(32), ByteArray(32)).also { check(sodium.crypto_box_keypair(it.publicKey, it.secretKey) == 0) }

private const val SIGNATURE_BYTES = 64

/** A detached Ed25519 signature. */
internal fun sign(message: ByteArray, signSk: ByteArray): ByteArray {
    if (signSk.size != 64) throw CryptoException("Not a signing key")
    val out = ByteArray(SIGNATURE_BYTES)
    check(sodium.crypto_sign_detached(out, null, message, message.size.toLong(), signSk) == 0)
    return out
}

/** True only for a signature that verifies. */
internal fun verify(signature: ByteArray, message: ByteArray, signPk: ByteArray): Boolean =
    signature.size == SIGNATURE_BYTES && signPk.size == 32 && sodium.crypto_sign_verify_detached(signature, message, message.size.toLong(), signPk) == 0

/** What crypto_box_seal adds to a message. */
internal const val SEAL_BYTES: Int = 48

/** crypto_box_seal. */
internal fun seal(message: ByteArray, encPk: ByteArray): ByteArray {
    if (encPk.size != 32) throw CryptoException("Not an encryption key")
    val out = ByteArray(message.size + SEAL_BYTES)
    if (sodium.crypto_box_seal(out, message, message.size.toLong(), encPk) != 0) throw CryptoException("This key cannot be sealed to")
    return out
}

/** crypto_box_seal_open. */
internal fun sealOpen(box: ByteArray, encPk: ByteArray, encSk: ByteArray): ByteArray {
    if (box.size < SEAL_BYTES || encPk.size != 32 || encSk.size != 32) throw CryptoException("Not a sealed box")
    val out = ByteArray(box.size - SEAL_BYTES)
    if (sodium.crypto_box_seal_open(out, box, box.size.toLong(), encPk, encSk) != 0) throw CryptoException("The box does not open")
    return out
}

/**
 * Whether a message can be sealed to this X25519 key. A key of small order (all zeros, for example) has the right
 * length but makes sealing fail, so a key taken from someone else is checked before anything depends on it.
 */
internal fun usableEncryptionKey(encPk: ByteArray): Boolean = try {
    seal(ByteArray(1), encPk)
    true
} catch (_: CryptoException) {
    false
}

// ---- padding, passwords, authenticated encryption -----------------------------------------------------------

/**
 * What sodium_pad does: a byte 0x80, then zeros up to the next multiple of the block size.
 *
 * Written here because the library's Java interface gives sodium_pad and sodium_unpad an int to write a size_t into.
 */
internal fun pad(data: ByteArray, block: Int): ByteArray = data.copyOf((data.size / block + 1) * block).also { it[data.size] = 0x80.toByte() }

/** What sodium_unpad does. Like it, this takes the same time whatever the last block holds. */
internal fun unpad(data: ByteArray, block: Int): ByteArray {
    if (block <= 0 || data.size < block) throw CryptoException("Not padded")
    var seen = 0 // all ones once a byte that is not zero was met, from the end
    var length = 0
    var valid = 0
    for (i in data.size - 1 downTo data.size - block) {
        val c = data[i].toInt() and 255
        val isMark = ((c xor 0x80) - 1) shr 31 // all ones for 0x80, else zero
        val first = isMark and seen.inv()
        length = length or (first and i)
        valid = valid or first
        seen = seen or ((-c) shr 31)
    }
    if (valid == 0) throw CryptoException("Not padded")
    return data.copyOf(length)
}

/** crypto_pwhash with Argon2id (version 1.3). */
internal fun argon2id(password: String, salt: ByteArray, opsLimit: Long, memLimit: Long, size: Int = 32): ByteArray {
    if (salt.size != 16) throw CryptoException("A salt has 16 bytes")
    val out = ByteArray(size)
    val bytes = utf8(password)
    val argon2id13 = 2
    if (sodium.crypto_pwhash(out, size.toLong(), bytes, bytes.size.toLong(), salt, opsLimit, NativeLong(memLimit), argon2id13) != 0) throw CryptoException("Not enough memory to derive a key")
    return out
}

internal const val AEAD_NONCE_BYTES: Int = 24
private const val AEAD_TAG_BYTES = 16

/** crypto_aead_xchacha20poly1305_ietf_encrypt. */
internal fun aeadEncrypt(message: ByteArray, additionalData: ByteArray, nonce: ByteArray, key: ByteArray): ByteArray {
    if (nonce.size != AEAD_NONCE_BYTES || key.size != 32) throw CryptoException("A key or nonce of the wrong length")
    val out = ByteArray(message.size + AEAD_TAG_BYTES)
    check(sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(out, null, message, message.size.toLong(), additionalData, additionalData.size.toLong(), null, nonce, key) == 0)
    return out
}

/** crypto_aead_xchacha20poly1305_ietf_decrypt. */
internal fun aeadDecrypt(cipherText: ByteArray, additionalData: ByteArray, nonce: ByteArray, key: ByteArray): ByteArray {
    if (cipherText.size < AEAD_TAG_BYTES || nonce.size != AEAD_NONCE_BYTES || key.size != 32) throw CryptoException("Not a sealed text")
    val out = ByteArray(cipherText.size - AEAD_TAG_BYTES)
    if (sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(out, null, null, cipherText, cipherText.size.toLong(), additionalData, additionalData.size.toLong(), nonce, key) != 0) throw CryptoException("The text does not verify")
    return out
}
