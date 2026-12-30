// Signed JSON objects (spec 7.1): the signature covers the object without its
// signature members, canonicalized with RFC 8785.
package net.painetwork.device

private val SIGNATURE = Pattern("^[A-Za-z0-9_-]{86}$")
private val KEY = Pattern("^[A-Za-z0-9_-]{43}$")

/** The bytes a signature or MAC covers: the object without the named members, in canonical form. */
internal fun coveredBytes(value: JsonObject, vararg without: String): ByteArray = utf8(canonicalize(value - without.toSet()))

internal fun signBytes(bytes: ByteArray, signSk: ByteArray): String = b64u(sign(bytes, signSk))

/** True only for a well-formed signature that verifies. */
internal fun verifyBytes(bytes: ByteArray, signature: Any?, signPk: ByteArray): Boolean {
    val text = signature.str ?: return false
    if (!SIGNATURE.matches(text)) return false
    return verify(fromB64u(text) ?: return false, bytes, signPk)
}

/** Returns the object with `sig` added. The object must not carry a `sig` yet. */
internal fun signObject(value: JsonObject, signSk: ByteArray): JsonObject {
    require("sig" !in value) { "The object is already signed" }
    return value + ("sig" to signBytes(coveredBytes(value), signSk))
}

/** Verifies `sig` over the object without `sig`. */
internal fun verifyObject(value: JsonObject, signPk: ByteArray): Boolean = try {
    verifyBytes(coveredBytes(value, "sig"), value["sig"], signPk)
} catch (_: CanonicalizationException) {
    false
}

/** A 32-byte public key from its base64url form, or null if it is not one. */
internal fun publicKey(value: Any?): ByteArray? = value.str?.takeIf(KEY::matches)?.let(::fromB64u)?.takeIf { it.size == 32 }
