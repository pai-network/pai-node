// Inbox envelopes (spec 8.3):
//
//     envelope = crypto_box_seal(sodium_pad(plaintext), recipient_encryption_key)
//
// The plaintext is padded up to the smallest of four block sizes, so a relay
// learns only which of four lengths a message has.
package net.painetwork.device

private val BLOCK_SIZES = listOf(1024, 4096, 16384, 65536)
internal val ENVELOPE_SIZES: List<Int> = BLOCK_SIZES.map { it + SEAL_BYTES }

/** The longest plaintext one envelope can carry. sodium_pad always adds at least one byte, so a block of 65,536 holds 65,535 bytes of content. */
internal const val MAX_PLAINTEXT_BYTES: Int = 65535

internal class EnvelopeException(message: String) : Exception(message)

/** Seals one inbox object, given as its JSON text, to the recipient's encryption key. */
internal fun sealEnvelope(plaintext: String, recipientEncPk: ByteArray): ByteArray {
    val bytes = utf8(plaintext)
    val block = BLOCK_SIZES.firstOrNull { bytes.size < it } ?: throw EnvelopeException("The message is too large for one envelope (${bytes.size} bytes, at most $MAX_PLAINTEXT_BYTES)")
    val padded = pad(bytes, block)
    check(padded.size == block) { "Padding produced an unexpected length" }
    try { return seal(padded, recipientEncPk) } catch (_: CryptoException) { throw EnvelopeException("The recipient key cannot be sealed to") }
}

/** Opens an envelope with the recipient's key pair and returns the JSON text. */
internal fun openEnvelope(envelope: ByteArray, keys: KeyPair): String {
    if (envelope.size !in ENVELOPE_SIZES) throw EnvelopeException("The envelope does not have one of the four allowed lengths")
    val bytes = try {
        val padded = sealOpen(envelope, keys.publicKey, keys.secretKey)
        unpad(padded, padded.size)
    } catch (_: CryptoException) {
        throw EnvelopeException("The envelope could not be opened")
    }
    return utf8OrNull(bytes) ?: throw EnvelopeException("The envelope could not be opened")
}
