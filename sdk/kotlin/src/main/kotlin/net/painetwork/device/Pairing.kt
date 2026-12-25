// Pairing objects and their checks (spec 7.3, 7.4, 8.2), as a device needs them.
package net.painetwork.device

internal const val INVITE_PREFIX: String = "pai-pair:"
private const val PAIRING_CODE_CHARS = 12
internal const val DROP_MAX_BYTES: Int = 4096

/** Something is wrong with what the person scanned or typed. The message can be shown to them. */
internal class PairingException(message: String) : Exception(message)

/** The identity fingerprint: the first 10 bytes of BLAKE2b-256 over the identity public key, as 16 characters (spec 7.1). */
internal fun fingerprint(identityPk: ByteArray): String = base32Encode(blake2b(identityPk).copyOf(10))

// ---- node certificate (spec 7.3) ----------------------------------------------------------

/**
 * Checks that a node certificate is well formed, names the user its identity key belongs to, and is signed by that
 * identity key. This does not say the identity is the right one: the caller compares the fingerprint or the key with
 * what it already trusts.
 */
internal fun verifyNodeCert(value: Any?): Boolean {
    if (!matches(SchemaName.NODE_CERT, value)) return false
    val cert = value.obj ?: return false
    val identityPk = publicKey(cert["identity_pk"]) ?: return false
    if (cert["user_id"] != "usr_${fingerprint(identityPk)}") return false
    val nodeEncPk = publicKey(cert["node_enc_pk"]) ?: return false
    if (!usableEncryptionKey(nodeEncPk) || publicKey(cert["node_sign_pk"]) == null) return false
    return verifyObject(cert, identityPk)
}

// ---- invitation -----------------------------------------------------------------------------

/** Reads a scanned `pai-pair:` string. Throws [PairingException] if it is not a valid, unexpired invitation. */
internal fun decodeInvitation(text: String, nowMs: Long): JsonObject {
    // Only plain spaces and line ends around a scanned or pasted code are ignored.
    val body = text.trim(' ', '\t', '\r', '\n')
    if (!body.startsWith(INVITE_PREFIX)) throw PairingException("This is not a PAI pairing code.")
    return checkInvitation(fromB64u(body.substring(INVITE_PREFIX.length)) ?: throw PairingException("The pairing code is damaged."), nowMs)
}

private fun checkInvitation(json: ByteArray, nowMs: Long): JsonObject {
    fun damaged() = PairingException("The pairing code is damaged.")
    val invite = try { parseJson(json).obj } catch (_: JsonException) { null }
    if (invite == null || !matches(SchemaName.PAIR_INVITE, invite)) throw damaged()
    if (invite["v"] != WIRE_VERSION) throw PairingException("This pairing code is for another version of the protocol.")
    val exp = parseTime(invite["exp"].str)
    if (exp == null || exp <= nowMs) throw PairingException("This pairing code has expired. Ask for a new one.")
    // The secret has the right length by the schema; it must also be the one encoding of 32 bytes.
    val nodeEncPk = publicKey(invite["node_enc_pk"])
    if (nodeEncPk == null || !usableEncryptionKey(nodeEncPk) || publicKey(invite["secret"]) == null) throw damaged()
    return invite
}

// ---- the 12-character pairing code and its drop (spec 7.4, 8.2) ---------------------------------

/** Reads a typed pairing code. Throws [PairingException] unless it is 12 allowed characters. */
internal fun parsePairingCode(text: String): String =
    normalizeTyped(text)?.takeIf { it.length == PAIRING_CODE_CHARS } ?: throw PairingException("A pairing code has 12 letters and digits.")

/** The three values both sides derive from a pairing code (spec 8.2). */
internal class CodeDerived(val lookupId: String, val dropKey: ByteArray, val secret: ByteArray)

/**
 * Derives the drop's address, its key and the invitation secret from a normalized code. The derivation is
 * deliberately slow (Argon2id): the relay holds the drop and its address, and with a fast hash it could try codes
 * offline or build a table for every code in advance.
 */
internal fun deriveFromCode(code: String): CodeDerived {
    if (code.length != PAIRING_CODE_CHARS || code.any { it !in CROCKFORD }) throw PairingException("A pairing code has 12 letters and digits.")
    val root = argon2id(code, utf8("PAI-DROP-SALT-01"), opsLimit = 3, memLimit = 2_097_152)
    fun tagged(tag: String, size: Int = 32) = blake2b(utf8(tag) + root, size)
    return CodeDerived(base32Encode(tagged("PAI-DROP-ID", 16)), tagged("PAI-DROP-KEY"), tagged("PAI-PAIR-SECRET")).also { root.fill(0) }
}

/** Opens a fetched drop and returns its invitation. The invitation's secret must be the one the code derives. */
internal fun openDrop(body: ByteArray, derived: CodeDerived, nowMs: Long): JsonObject {
    fun none() = PairingException("No invitation was found for this code.")
    if (body.size <= AEAD_NONCE_BYTES || body.size > DROP_MAX_BYTES) throw none()
    val plain = try {
        aeadDecrypt(body.copyOfRange(AEAD_NONCE_BYTES, body.size), utf8("pai-drop/0.1${derived.lookupId}"), body.copyOf(AEAD_NONCE_BYTES), derived.dropKey)
    } catch (_: CryptoException) {
        throw none()
    }
    if (utf8OrNull(plain) == null) throw none()
    val invite = checkInvitation(plain, nowMs)
    if (invite["secret"] != b64u(derived.secret)) throw PairingException("The invitation does not belong to this code.")
    return invite
}

/**
 * Whether everything in [granted] was asked for in [requested]: the owner approves all, some or none of a request
 * (spec 6.4), never more.
 *
 * "More" is a category or an action that was not requested, or a ceiling above the requested one (spec 7.4). An
 * expiry or an auto-accept level never counts.
 */
internal fun accessWithin(granted: List<Any?>, requested: List<Any?>): Boolean = granted.all { given ->
    val g = given.obj.orEmpty()
    g["actions"].list.orEmpty().all { action ->
        requested.any { asked ->
            val r = asked.obj.orEmpty()
            action in r["actions"].list.orEmpty() && filterCovers(r["category"].str ?: "", g["category"].str ?: "") &&
                rank(g["max_sensitivity"].str ?: "medium") <= rank(r["max_sensitivity"].str ?: "medium")
        }
    }
}

// ---- request, confirmation, decline (spec 7.4) ---------------------------------------------------

/** Builds a pairing request: a MAC under the invitation secret, and a signature by the device's own key. */
internal fun buildPairRequest(fields: JsonObject, signSk: ByteArray, secret: ByteArray): JsonObject {
    if (secret.size != 32) throw CryptoException("An invitation secret is 32 bytes")
    val request = mapOf("type" to "pair_request", "v" to WIRE_VERSION) + fields
    val bytes = coveredBytes(request, "mac", "sig")
    return request + mapOf("mac" to b64u(auth(bytes, secret)), "sig" to signBytes(bytes, signSk))
}

/** What binds a confirmation or a decline to the request it answers (spec 7.4): BLAKE2b-256 over the request without mac and sig, canonicalized. */
internal fun requestHash(request: JsonObject): String = b64u(blake2b(coveredBytes(request, "mac", "sig")))

/**
 * The checks a device makes on a confirmation (spec 7.4, step 5): the identity key signed the certificate, the
 * identity is the one named in the invitation, the node key in the certificate signed the confirmation, and the
 * confirmation answers this device's own request.
 */
internal fun verifyPairConfirm(value: Any?, inviteFingerprint: String, ownRequestHash: String): Boolean {
    if (!matches(SchemaName.PAIR_CONFIRM, value)) return false
    val confirm = value.obj ?: return false
    if (confirm["v"] != WIRE_VERSION || !verifyNodeCert(confirm["node_cert"])) return false
    val cert = confirm["node_cert"].obj ?: return false
    if (fingerprint(publicKey(cert["identity_pk"]) ?: return false) != inviteFingerprint) return false
    if (!verifyObject(confirm, publicKey(cert["node_sign_pk"]) ?: return false)) return false
    return confirm["request"] == ownRequestHash
}

/** A device accepts a decline only if its MAC verifies under the invitation secret and it names the device's own request. */
internal fun verifyPairDecline(value: Any?, secret: ByteArray, ownRequestHash: String): Boolean {
    if (!matches(SchemaName.PAIR_DECLINE, value) || secret.size != 32) return false
    val decline = value.obj ?: return false
    if (decline["v"] != WIRE_VERSION || decline["request"] != ownRequestHash) return false
    val tag = decline["mac"].str?.let(::fromB64u) ?: return false
    return try { authVerify(tag, coveredBytes(decline, "mac"), secret) } catch (_: CanonicalizationException) { false }
}
