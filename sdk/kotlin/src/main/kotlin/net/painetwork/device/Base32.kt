// Crockford base32 as the protocol uses it (spec 7.1): bits most significant
// first, the last character zero-padded, no "=" and no check character.
package net.painetwork.device

internal const val CROCKFORD: String = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

/** Encodes any number of bytes. A final partial group is padded with zero bits. */
internal fun base32Encode(bytes: ByteArray): String {
    val out = StringBuilder((bytes.size * 8 + 4) / 5)
    var buffer = 0
    var bits = 0
    for (byte in bytes) {
        buffer = buffer shl 8 or (byte.toInt() and 255)
        bits += 8
        while (bits >= 5) {
            bits -= 5
            out.append(CROCKFORD[buffer shr bits and 31])
        }
        buffer = buffer and ((1 shl bits) - 1)
    }
    if (bits > 0) out.append(CROCKFORD[buffer shl (5 - bits) and 31])
    return out.toString()
}

/**
 * Reads what a person typed (spec 7.1): case, hyphens and plain spaces are ignored, O is read as 0, I and L as 1.
 * Null if any other character is in it.
 */
internal fun normalizeTyped(text: String): String? {
    val out = StringBuilder()
    for (c in text) {
        if (c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == '-') continue
        val read = when (val upper = if (c in 'a'..'z') c - 32 else c) {
            'O' -> '0'
            'I', 'L' -> '1'
            else -> upper
        }
        if (read !in CROCKFORD) return null
        out.append(read)
    }
    return out.toString()
}

/** A new inbox id: 128 random bits as 26 characters (spec 8.1). Never derived from any identity. */
internal fun newInboxId(): String = "ibx_" + base32Encode(randomBytes(16))
