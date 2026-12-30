// What a device stores: the same shape as in the other SDKs, member for member.
package net.painetwork.device

/** A stored state this version does not read. */
internal class UnreadableStateException : Exception()

private fun unreadable(): Nothing = throw UnreadableStateException()

/** The parts of a node certificate a device uses. Made only from a certificate that was checked. */
internal class Cert private constructor(val json: JsonObject, val identityPk: String, val nodeSignPk: ByteArray, val nodeEncPk: ByteArray, val inbox: String, /** In its one form. */ val relay: String, val seq: Long) {
    companion object {
        fun of(value: Any?): Cert? {
            val json = value.obj ?: return null
            return Cert(
                json, json["identity_pk"].str ?: return null, publicKey(json["node_sign_pk"]) ?: return null, publicKey(json["node_enc_pk"]) ?: return null,
                json["inbox"].str ?: return null, json["relay"].str?.let(::normalizedOrNull) ?: return null, json["seq"].whole ?: return null,
            )
        }
    }
}

internal class Pairing private constructor(val invite: JsonObject, /** In its one form. */ val relay: String, val fingerprint: String, val secret: ByteArray, val requested: List<Any?>, val startedMs: Long, val requestHash: String) {
    companion object {
        fun of(invite: JsonObject?, requested: List<Any?>?, startedMs: Long?, requestHash: String?): Pairing? {
            if (invite == null) return null
            return Pairing(
                invite, invite["relay"].str?.let(::normalizedOrNull) ?: return null, invite["fp"].str ?: return null, publicKey(invite["secret"]) ?: return null,
                requested ?: return null, startedMs ?: return null, requestHash ?: return null,
            )
        }
    }
}

internal class DeviceKeys(val sign: KeyPair, val enc: KeyPair)

internal class PairedNode(val deviceId: String, val identityPk: String, var cert: Cert, var grants: List<Grant>)

internal class Queued(
    val id: String, val seq: Long, val type: String, val body: JsonObject, val json: String,
    var delivered: Boolean = false, val sentAt: String? = null, var firstSentMs: Long? = null, var lastSentMs: Long? = null, var sends: Long = 0,
) {
    val needsAnswer: Boolean get() = type == "propose" || type == "forget"
}

internal class Snapshot(val base: Long, val parts: Long, val got: MutableMap<Long, JsonObject> = java.util.TreeMap(), var lastSentAt: String? = null)

/** [sinceMs] is missing in a state stored before it was recorded. */
internal class Leaving(val seq: Long, val sinceMs: Long?)

/** An event waiting for the product. Received memories are named only: what is returned is what is cached then. */
internal sealed interface StoredEvent {
    class Upsert(val ids: List<String>) : StoredEvent
    class Plain(val event: DeviceEvent) : StoredEvent

    val isPurge: Boolean get() = this is Plain && event is DeviceEvent.Purge
    val idCount: Int get() = when (this) {
        is Upsert -> ids.size
        is Plain -> ((event as? DeviceEvent.Purge)?.scope as? PurgeScope.Memories)?.ids?.size ?: 0
    }
}

internal class DeviceState {
    var keys: DeviceKeys? = null
    var inbox: String? = null
    var pairing: Pairing? = null
    var paired: PairedNode? = null
    var downLast = 0L
    var downBuffer: List<JsonObject> = emptyList()
    var downGapSinceMs: Long? = null
    var downDropped = false
    var awaitingSnapshot = false
    var acked = 0L
    var snapshot: Snapshot? = null
    var freshMs: Long? = null
    var staleTold = false

    /** The node sent `unpaired`: the keys stay until the product has confirmed its deletions and the acknowledgement has gone out (spec 7.6). */
    var leaving: Leaving? = null
    var upSeq = 0L
    var queue: MutableList<Queued> = ArrayList()

    /** Memories by id, in the order they arrived. */
    var cache: LinkedHashMap<String, JsonObject> = LinkedHashMap()
    var cacheBytes = 0L
    var rev = 0L
    var eventsDone = 0L
    var events: MutableList<StoredEvent> = ArrayList()
    var lastResyncMs: Long? = null
    var lastContactMs: Long? = null

    /** An empty state that continues this one: the pending events, their numbering and the revision carry over. */
    fun blank(): DeviceState = DeviceState().also {
        it.events = ArrayList(events)
        it.eventsDone = eventsDone
        it.rev = rev
    }

    // ---- as JSON --------------------------------------------------------------------------------

    val json: JsonObject get() = members(
        "format" to FORMAT,
        "v" to 1,
        "keys" to keys?.let { mapOf("sign_pk" to b64u(it.sign.publicKey), "sign_sk" to b64u(it.sign.secretKey), "enc_pk" to b64u(it.enc.publicKey), "enc_sk" to b64u(it.enc.secretKey)) },
        "inbox" to inbox,
        "pairing" to pairing?.let { mapOf("invite" to it.invite, "requested" to it.requested, "started_ms" to it.startedMs, "request_hash" to it.requestHash) },
        "paired" to paired?.let { p -> mapOf("device_id" to p.deviceId, "identity_pk" to p.identityPk, "cert" to p.cert.json, "grants" to p.grants.map { it.json }) },
        "down_last" to downLast,
        "down_buffer" to downBuffer,
        "down_gap_since_ms" to downGapSinceMs,
        "down_dropped" to downDropped.orNull(),
        "awaiting_snapshot" to awaitingSnapshot.orNull(),
        "acked" to acked,
        "snapshot" to snapshot?.let { s -> members("base" to s.base, "parts" to s.parts, "got" to s.got.mapKeys { it.key.toString() }, "last_sent_at" to s.lastSentAt) },
        "fresh_ms" to freshMs,
        "stale_told" to staleTold.orNull(),
        "leaving" to leaving?.let { members("seq" to it.seq, "since_ms" to it.sinceMs) },
        "up_seq" to upSeq,
        "queue" to queue.map { q ->
            members(
                "id" to q.id, "seq" to q.seq, "type" to q.type, "body" to q.body, "json" to q.json, "delivered" to q.delivered, "sent_at" to q.sentAt,
                "first_sent_ms" to q.firstSentMs, "last_sent_ms" to q.lastSentMs, "sends" to q.sends,
            )
        },
        "cache" to cache,
        "cache_bytes" to cacheBytes,
        "rev" to rev,
        "events_done" to eventsDone,
        "events" to events.map(::eventJson),
        "last_resync_ms" to lastResyncMs,
        "last_contact_ms" to lastContactMs,
    )

    companion object {
        private const val FORMAT = "pai-device-state"

        /** Reads a stored state. Null if this version does not read it. */
        fun of(json: JsonObject): DeviceState? = try { read(json) } catch (_: UnreadableStateException) { null }

        private fun read(json: JsonObject): DeviceState {
            if (json["format"] != FORMAT || json["v"].whole != 1L) unreadable()
            val state = DeviceState()
            json.part("keys")?.let { k -> state.keys = DeviceKeys(KeyPair(k.bytes("sign_pk", 32), k.bytes("sign_sk", 64)), KeyPair(k.bytes("enc_pk", 32), k.bytes("enc_sk", 32))) }
            state.inbox = json["inbox"].str
            json.part("pairing")?.let { p -> state.pairing = Pairing.of(p.part("invite"), p["requested"].list, p.number("started_ms"), p["request_hash"].str) ?: unreadable() }
            json.part("paired")?.let { p -> state.paired = PairedNode(p.text("device_id"), p.text("identity_pk"), Cert.of(p["cert"]) ?: unreadable(), Grant.list(p["grants"]) ?: unreadable()) }
            state.downLast = json.number("down_last") ?: 0
            state.downBuffer = json.parts("down_buffer")
            state.downGapSinceMs = json.number("down_gap_since_ms")
            state.downDropped = json["down_dropped"] == true
            state.awaitingSnapshot = json["awaiting_snapshot"] == true
            state.acked = json.number("acked") ?: 0
            json.part("snapshot")?.let { s ->
                val snapshot = Snapshot(s.number("base") ?: unreadable(), s.number("parts") ?: unreadable(), lastSentAt = s["last_sent_at"].str)
                (s.part("got") ?: unreadable()).forEach { (part, body) -> snapshot.got[part.toLongOrNull() ?: unreadable()] = body.obj ?: unreadable() }
                state.snapshot = snapshot
            }
            state.freshMs = json.number("fresh_ms")
            state.staleTold = json["stale_told"] == true
            json.part("leaving")?.let { state.leaving = Leaving(it.number("seq") ?: unreadable(), it.number("since_ms")) }
            state.upSeq = json.number("up_seq") ?: 0
            json.parts("queue").mapTo(state.queue) { q ->
                Queued(
                    q.text("id"), q.number("seq") ?: unreadable(), q.text("type"), q.part("body") ?: unreadable(), q.text("json"), q["delivered"] == true, q["sent_at"].str,
                    q.number("first_sent_ms"), q.number("last_sent_ms"), q.number("sends") ?: 0,
                )
            }
            json.part("cache")?.forEach { (id, memory) -> state.cache[id] = memory.obj ?: unreadable() }
            state.cacheBytes = json.number("cache_bytes") ?: 0
            state.rev = json.number("rev") ?: 0
            state.eventsDone = json.number("events_done") ?: 0
            json.parts("events").mapTo(state.events, ::readEvent)
            state.lastResyncMs = json.number("last_resync_ms")
            state.lastContactMs = json.number("last_contact_ms")
            return state
        }
    }
}

private fun Boolean.orNull(): Boolean? = if (this) true else null

/** An optional whole number. One that is there and is something else makes the state unreadable. */
private fun JsonObject.number(name: String): Long? = this[name]?.let { it.whole ?: unreadable() }
private fun JsonObject.text(name: String): String = this[name].str ?: unreadable()
private fun JsonObject.bytes(name: String, count: Int): ByteArray = fromB64u(text(name))?.takeIf { it.size == count } ?: unreadable()
private fun JsonObject.part(name: String): JsonObject? = this[name]?.let { it.obj ?: unreadable() }
private fun JsonObject.parts(name: String): List<JsonObject> = this[name]?.let { it.list ?: unreadable() }.orEmpty().map { it.obj ?: unreadable() }
private fun JsonObject.texts(name: String): List<String> = (this[name].list ?: unreadable()).map { it.str ?: unreadable() }

private fun readEvent(json: JsonObject): StoredEvent {
    fun grants() = Grant.list(json["grants"]) ?: unreadable()
    fun <T : Any> named(values: List<T>, id: (T) -> String): T = json.text("reason").let { reason -> values.find { id(it) == reason } } ?: unreadable()
    val event = when (json.text("type")) {
        "upsert" -> return StoredEvent.Upsert(json.texts("ids"))
        "paired" -> DeviceEvent.Paired(json.text("device_id"), grants())
        "declined" -> DeviceEvent.Declined(named(DeclineReason.entries) { it.id })
        "purge" -> DeviceEvent.Purge(if (json["ids"] == "all") PurgeScope.Everything else PurgeScope.Memories(json.texts("ids")), named(PurgeReason.entries) { it.id })
        "grants" -> DeviceEvent.Grants(grants())
        "result" -> DeviceEvent.Result(json.text("ref"), json.parts("results").map(::Outcome))
        "node_moved" -> DeviceEvent.NodeMoved(json.number("cert_seq") ?: unreadable())
        "unpaired" -> DeviceEvent.Unpaired
        "cache_stale" -> DeviceEvent.CacheStale
        "cache_current" -> DeviceEvent.CacheCurrent
        "unanswered" -> DeviceEvent.Unanswered(json.text("ref"))
        else -> unreadable()
    }
    return StoredEvent.Plain(event)
}

private fun eventJson(stored: StoredEvent): JsonObject = when (stored) {
    is StoredEvent.Upsert -> mapOf("type" to "upsert", "ids" to stored.ids)
    is StoredEvent.Plain -> when (val event = stored.event) {
        is DeviceEvent.Paired -> mapOf("type" to "paired", "device_id" to event.deviceId, "grants" to event.grants.map { it.json })
        is DeviceEvent.Declined -> mapOf("type" to "declined", "reason" to event.reason.id)
        is DeviceEvent.Upsert -> mapOf("type" to "upsert", "ids" to event.memories.map { it.id })
        is DeviceEvent.Purge -> mapOf(
            "type" to "purge",
            "ids" to when (val scope = event.scope) {
                PurgeScope.Everything -> "all"
                is PurgeScope.Memories -> scope.ids
            },
            "reason" to event.reason.id,
        )
        is DeviceEvent.Grants -> mapOf("type" to "grants", "grants" to event.grants.map { it.json })
        is DeviceEvent.Result -> mapOf("type" to "result", "ref" to event.ref, "results" to event.outcomes.map { it.json })
        is DeviceEvent.NodeMoved -> mapOf("type" to "node_moved", "cert_seq" to event.certSeq)
        DeviceEvent.Unpaired -> mapOf("type" to "unpaired")
        DeviceEvent.CacheStale -> mapOf("type" to "cache_stale")
        DeviceEvent.CacheCurrent -> mapOf("type" to "cache_current")
        is DeviceEvent.Unanswered -> mapOf("type" to "unanswered", "ref" to event.ref)
    }
}
