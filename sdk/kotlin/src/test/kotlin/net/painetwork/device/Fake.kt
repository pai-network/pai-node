// A relay in memory and a node small enough to read, for testing the device
// without a network.
//
// The node here does only what a test needs: it signs with real keys and
// builds real protocol objects, so that everything the device checks is
// exercised. A port of sdk/swift/Tests/PaiDeviceTests/Fake.swift.
package net.painetwork.device

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlin.test.assertEquals

internal const val RELAY_URL = "https://relay.pai.test"

// ---- a test's own data -------------------------------------------------------------------------

/** Shorter ways to take a test's own data apart. Something missing is a mistake in the test. */
internal operator fun Any?.get(name: String): Any? = obj?.get(name)
internal operator fun Any?.get(index: Int): Any? = list!![index]
internal val Any?.text: String get() = str!!
internal val Any?.items: List<Any?> get() = list!!
internal val Any?.long: Long get() = whole!!

/** A JSON value with every number as the double it is, and no negative zero, so that Kotlin's own `==` compares it as JSON does. */
internal fun plain(value: Any?): Any? = when (value) {
    is Number -> value.toDouble() + 0.0
    is List<*> -> value.map(::plain)
    is Map<*, *> -> value.mapValues { plain(it.value) }
    else -> value
}

/** The two are the same JSON: 2 and 2.0 are, and the order of members says nothing. */
internal fun assertJson(expected: Any?, actual: Any?, why: String? = null) = assertEquals(plain(expected), plain(actual), why)

/** What [work] returns, or null if it refused with this exception. Any other one fails the test. */
internal inline fun <reified E : Exception, T> unless(work: () -> T): T? = try {
    work()
} catch (e: Exception) {
    if (e is E) null else throw e
}

/** The message must say what is wrong. Suspend functions can be called in [work]. */
internal inline fun <reified E : Throwable> assertThrows(part: String = "", work: () -> Unit): E {
    try {
        work()
    } catch (e: Throwable) {
        if (e is E && part in e.message.orEmpty()) return e
        throw AssertionError("expected ${E::class.java.simpleName} with \"$part\", and got $e", e)
    }
    throw AssertionError("nothing was thrown; expected ${E::class.java.simpleName} with \"$part\"")
}

// ---- the relay -----------------------------------------------------------------------------------

/** Lets a test hold a call open: the call reports that it began, then waits to be released. */
internal class Gate {
    private val began = CompletableDeferred<Unit>()
    private val opened = CompletableDeferred<Unit>()

    suspend fun pass() {
        began.complete(Unit)
        opened.await()
    }
    suspend fun entered() = began.await()
    fun release() { opened.complete(Unit) }
}

/**
 * Stores envelopes per inbox. [down] makes every call fail as an unreachable relay would.
 *
 * The `...Now` functions do the work at once, for the node side of a test. The [RelayApi] functions are the same calls
 * as the device makes them. What a test looks at is replaced and never changed, because the device works on its own
 * threads.
 */
internal class FakeRelay : RelayApi {
    @Volatile var inboxes: Map<String, List<RelayMessage>> = emptyMap()
    @Volatile var drops: Map<String, ByteArray> = emptyMap()
    @Volatile var down = false
    /** Calls that fail although the relay is up: a name such as "deliver" mapped to an HTTP status (0: no answer). */
    @Volatile var failing: Map<String, Int> = emptyMap()
    /** Holds a call of the device open, by the same names: before it does anything, and "deliver_answer" after the envelope arrived. */
    @Volatile var gates: Map<String, Gate> = emptyMap()
    private var counter = 0

    /** As with the real client, a call that was cancelled does not begin, and one that is held open ends when it is cancelled. */
    private suspend fun begin(call: String) {
        currentCoroutineContext().ensureActive()
        gates[call]?.pass()
    }

    private fun check(call: String? = null) {
        if (down) throw RelayException(0, "The relay could not be reached.")
        val status = failing[call] ?: return
        throw RelayException(status, if (status == 0) "The relay could not be reached." else "The relay answered $status.")
    }

    @Synchronized
    fun createInboxNow(inboxId: String) {
        check("create_inbox")
        if (inboxId !in inboxes) inboxes += inboxId to emptyList()
    }

    @Synchronized
    fun deliverNow(inboxId: String, envelope: ByteArray): String {
        if (inboxId !in inboxes && !down) throw RelayException(404, "The relay answered 404.")
        val id = "rm_${++counter}"
        fun arrive() { inboxes += inboxId to inboxes.getValue(inboxId) + RelayMessage(id, envelope) }
        // The envelope arrives, and the answer to the sender does not.
        val lost = "deliver_lost_answer" in failing
        if (lost) arrive()
        check("deliver")
        if (lost) throw RelayException(0, "The relay could not be reached.")
        arrive()
        return id
    }

    /** Takes everything out of an inbox. Null if there is none; [keep] says whether the inbox stays. */
    @Synchronized
    fun takeNow(inboxId: String, keep: Boolean): List<RelayMessage>? {
        val held = inboxes[inboxId] ?: return null
        if (keep) inboxes += inboxId to emptyList() else inboxes -= inboxId
        return held
    }

    override suspend fun createInbox(inboxId: String, signPk: ByteArray, signSk: ByteArray) {
        begin("create_inbox")
        createInboxNow(inboxId)
    }

    override suspend fun deleteInbox(inboxId: String, signSk: ByteArray) {
        begin("delete_inbox")
        synchronized(this) {
            check()
            inboxes -= inboxId
        }
    }

    override suspend fun deliver(inboxId: String, envelope: ByteArray): String {
        begin("deliver")
        return deliverNow(inboxId, envelope).also { gates["deliver_answer"]?.pass() }
    }

    override suspend fun fetchMessages(inboxId: String, signSk: ByteArray, limit: Int): List<RelayMessage> {
        begin("fetch")
        check()
        return inboxes[inboxId]?.take(limit) ?: throw RelayException(404, "The relay answered 404.")
    }

    override suspend fun ack(inboxId: String, signSk: ByteArray, msgIds: List<String>) {
        begin("ack")
        synchronized(this) {
            check("ack")
            inboxes[inboxId]?.let { held -> inboxes += inboxId to held.filter { it.msgId !in msgIds } }
        }
    }

    @Synchronized
    private fun takeDrop(lookupId: String): ByteArray? {
        check()
        return drops[lookupId].also { drops -= lookupId }
    }
    override suspend fun getDrop(lookupId: String): ByteArray? {
        begin("drop")
        return takeDrop(lookupId)
    }
}

// ---- the node ------------------------------------------------------------------------------------

internal class FakeNode(val relay: FakeRelay, val now: () -> Long) {
    val identity = newSigningKey()
    var sign = newSigningKey()
    var enc = newEncryptionKey()
    var inbox = ""
    var cert: JsonObject = emptyMap()
    var secret = ByteArray(0)
    var pairInbox = ""
    var certSeq = 0L
    var downSeq = 0L
    /** The request of the paired device. */
    var device: JsonObject = emptyMap()
    val deviceId = "dev_01JD8JZ4M2P6Q8R0S2T4V6W8X0"

    init { newKeys() }

    /** New node keys, a new inbox and the next certificate, as after a move. */
    fun newKeys(): JsonObject {
        sign = newSigningKey()
        enc = newEncryptionKey()
        inbox = newInboxId()
        relay.createInboxNow(inbox)
        certSeq++
        downSeq = 0
        cert = signObject(
            mapOf(
                "type" to "node_cert", "v" to "0.1", "user_id" to "usr_" + fingerprint(identity.publicKey), "identity_pk" to b64u(identity.publicKey),
                "node_sign_pk" to b64u(sign.publicKey), "node_enc_pk" to b64u(enc.publicKey), "inbox" to inbox, "relay" to RELAY_URL,
                "seq" to certSeq, "issued_at" to timestamp(now()),
            ),
            identity.secretKey,
        )
        return cert
    }

    fun invite(): String {
        secret = randomBytes(32)
        pairInbox = newInboxId()
        relay.createInboxNow(pairInbox)
        val invite = mapOf(
            "type" to "pair_invite", "v" to "0.1", "relay" to RELAY_URL, "inbox" to pairInbox, "node_enc_pk" to b64u(enc.publicKey),
            "fp" to fingerprint(identity.publicKey), "secret" to b64u(secret), "exp" to timestamp(now() + 600_000),
        )
        return "pai-pair:" + b64u(utf8(jsonText(invite)))
    }

    private fun open(envelope: ByteArray): JsonObject = readJson(openEnvelope(envelope, enc))

    fun takeRequest(): JsonObject {
        val held = relay.takeNow(pairInbox, keep = false).orEmpty()
        assertEquals(1, held.size, "one pairing request was expected")
        device = open(held[0].envelope)
        return device
    }

    /** Delivers text as it stands, sealed to the device. */
    fun toDevice(text: String) { relay.deliverNow(device["inbox"].text, sealEnvelope(text, fromB64u(device["enc_pk"].text)!!)) }
    fun toDevice(value: JsonObject) = toDevice(jsonText(value))

    fun confirm(grants: List<JsonObject>, overrides: JsonObject = emptyMap()) {
        val confirm = mapOf(
            "type" to "pair_confirm", "v" to "0.1", "device_id" to deviceId, "request" to requestHash(device), "node_cert" to cert,
            "grants" to grants, "issued_at" to timestamp(now()),
        )
        toDevice(signObject(confirm + overrides, sign.secretKey))
    }

    fun message(type: String, body: JsonObject, seq: Long? = null, signSk: ByteArray? = null, to: String? = null): JsonObject =
        buildMessage(type, "node", to ?: deviceId, seq ?: ++downSeq, body, signSk ?: sign.secretKey, now())

    fun send(type: String, body: JsonObject = emptyMap(), seq: Long? = null, signSk: ByteArray? = null, to: String? = null): JsonObject =
        message(type, body, seq, signSk, to).also(::toDevice)

    fun snapshot(grants: List<JsonObject>, memories: List<JsonObject>, part: Int = 1, parts: Int = 1, seq: Long? = null) {
        send("snapshot", mapOf("part" to part, "parts" to parts, "grants" to grants, "memories" to memories), seq)
    }
    fun upsert(vararg memories: JsonObject, seq: Long? = null, signSk: ByteArray? = null, to: String? = null): JsonObject =
        send("upsert", mapOf("memories" to memories.toList()), seq, signSk, to)
    fun tombstone(vararg ids: String) { send("tombstone", mapOf("ids" to ids.toList())) }

    /** Uplink messages waiting in the node inbox, decrypted and removed. */
    fun received(): List<JsonObject> = relay.takeNow(inbox, keep = true).orEmpty().map { open(it.envelope) }
}

internal fun memory(id: String, category: String, content: String, sensitivity: String = "low", extra: JsonObject = emptyMap()): JsonObject = mapOf(
    "id" to id, "category" to category, "content" to content, "source" to mapOf("kind" to "user", "name" to "User"), "sensitivity" to sensitivity,
    "confirmed" to true, "observed_at" to "2026-12-01T00:00:00.000Z", "updated_at" to "2026-12-01T00:00:00.000Z",
) + extra
