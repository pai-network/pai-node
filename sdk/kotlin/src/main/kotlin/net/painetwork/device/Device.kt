// The Device profile (spec 12.1): pairing, signing and encryption, streams,
// and the cache with its rules (spec 2.4).
//
// This is a port of the TypeScript reference SDK in the same repository
// (src/device/device.ts) and behaves the same, message for message. The two
// keep their state in the same shape.
package net.painetwork.device

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

private const val MINUTE = 60_000L
private const val HOUR = 60 * MINUTE
private const val DAY = 24 * HOUR

/** The limits an end point keeps. The same numbers as in the other SDKs. */
public object DeviceLimits {
    /** How long to wait for the owner's answer to a pairing request (spec 7.4). */
    public const val PAIRING_WAIT_MS: Long = DAY
    /** A downlink gap older than this asks the node for a snapshot (spec 8.5). */
    public const val DOWNLINK_GAP_MS: Long = HOUR
    /** So does having heard nothing for this long (spec 8.5). */
    public const val SILENCE_MS: Long = 30 * DAY
    /** An unanswered propose or forget is sent again after this long, with the same id and seq (spec 8.5). */
    public const val RESEND_MS: Long = HOUR
    /** It goes on resending at growing intervals, at least this often, and gives up after [GIVE_UP_MS] (spec 8.5). */
    public const val RESEND_AT_LEAST_MS: Long = DAY
    public const val GIVE_UP_MS: Long = 30 * DAY
    /** A cache is current for this long after the last downlink message processed in order (spec 8.5, "Freshness"). */
    public const val FRESH_MS: Long = 7 * DAY
    /** How far the clock may read behind the last message's time before the cache's age counts as unknown. */
    public const val CLOCK_SKEW_MS: Long = 5 * MINUTE
    public const val BUFFERED_MESSAGES: Int = 64
    public const val PAGES_PER_SYNC: Int = 20
    /** Bounds on what a node can make this end point hold. */
    public const val CACHE_ENTRIES: Int = 50_000
    /** In bytes of canonical JSON: one memory, and the whole cache. */
    public const val MEMORY_BYTES: Int = 32 * 1024
    public const val CACHE_BYTES: Long = 64L * 1024 * 1024
    public const val SNAPSHOT_PARTS: Int = 512
    /** With this many events waiting for the product to confirm, sync() fetches nothing more until it has. */
    public const val PENDING_EVENTS: Int = 20_000
    /** The same, counted in memory ids those events name: one event can name many. */
    public const val PENDING_IDS: Int = 200_000
}

public enum class DeviceStatus {
    UNPAIRED,
    /** For the owner's answer. */
    WAITING,
    PAIRED,
}

private const val MESSAGES_PER_PAGE = 20

/** What a search looks for in lower-case text: one Han character, or a run of letters and digits, as in the other SDKs. */
private fun words(text: String): List<String> {
    fun codePoint(at: Int) = text.codePointAt(at)
    fun isWord(c: Int) = Character.isLetter(c) || when (Character.getType(c).toByte()) {
        Character.DECIMAL_DIGIT_NUMBER, Character.LETTER_NUMBER, Character.OTHER_NUMBER -> true
        else -> false
    }
    val out = ArrayList<String>()
    var at = 0
    while (at < text.length) {
        val first = codePoint(at)
        var end = at + Character.charCount(first)
        val han = Character.UnicodeScript.of(first) == Character.UnicodeScript.HAN
        if (!han && isWord(first)) while (end < text.length && isWord(codePoint(end))) end += Character.charCount(codePoint(end))
        if (han || isWord(first)) out.add(text.substring(at, end))
        at = end
    }
    return out
}

/** Text from a memory as one quoted line. JSON escaping takes care of quotes and control characters; the three other characters that software treats as line ends are escaped as well. */
private fun oneLine(text: String): String = jsonText(text).replace("\u0085", "\\u0085").replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")

private fun notValid() = DeviceException("The device profile or the requested access is not valid.")

/**
 * One end point for one user: a phone app, or an app and the hardware it speaks for.
 *
 * Every pairing generates its own keys and its own inbox, so nothing on the relay links one pairing to another.
 *
 * Calls that change state ([pair], [pairWithCode], [sync], [handled], [propose], [forget], [forgetSlot], [unpair]) run
 * one at a time. Those made at the same time from different coroutines may run in any order. Reading ([memories],
 * [search], [context], [status]) waits for neither the relay nor the storage. All of them can be called from any
 * dispatcher.
 *
 * A cancelled call ends its request to the relay. What it had already applied is stored, and nothing is lost: the next
 * [sync] goes on from there.
 */
public class PaiDevice private constructor(
    private val storage: DeviceStorage, private val profile: DeviceProfile, private var state: DeviceState, private val clock: () -> Long, private val devMap: Map<String, String>,
    private val defaultRelay: String?, private val allowRelay: (String) -> Boolean, private val relayFactory: (String) -> RelayApi,
) {
    // State is read and changed on `confined` only, by one thread at a time. While an operation waits for the relay or
    // the storage it is not on `confined`, and a read can come in between; `operations` keeps other operations out.
    private val confined = Dispatchers.Default.limitedParallelism(1)
    private val operations = Mutex()
    private val clients = HashMap<String, RelayApi>()
    private var inboxReady = false

    public companion object {
        /**
         * Opens the end point for one user with the state the storage holds.
         *
         * @param now A clock in milliseconds since 1970, for tests.
         * @param devMap For a relay under test, see [parseDevMap].
         * @param defaultRelay The relay that holds pairing-code drops (spec 7.4). Until PAI operates one, a pairing by code has to be given the address.
         * @param allowRelay Decides which relay addresses this end point will connect to: an invitation names its relay, and it must not be able to point the app into a private network. The default accepts public host names only.
         * @param relayFactory Replaces the relay client, for tests.
         */
        public suspend fun open(
            storage: DeviceStorage, profile: DeviceProfile, now: () -> Long = ::systemClock, devMap: Map<String, String> = emptyMap(), defaultRelay: String? = null,
            allowRelay: (String) -> Boolean = ::isPublicRelayHost, relayFactory: ((String) -> RelayApi)? = null,
        ): PaiDevice {
            // Read now, off the caller's thread, so that a schema this version cannot read is an error here and not in the middle of a sync.
            withContext(Dispatchers.Default) { Schemas.hashCode() }
            return PaiDevice(storage, profile, loaded(storage), now, devMap, defaultRelay, allowRelay, relayFactory ?: { RelayClient(it, now, devMap) })
        }

        private suspend fun loaded(storage: DeviceStorage): DeviceState {
            val bytes = storage.load() ?: return DeviceState()
            return withContext(Dispatchers.Default) {
                val json = try { parseJson(bytes).obj } catch (_: JsonException) { null }
                json?.let(DeviceState::of) ?: throw DeviceException("The stored device state is not in a format this version reads.")
            }
        }

        /** How long an unanswered request waits before it is sent again: 1 hour times 2^(sends - 1), and never more than a day. */
        private fun resendWait(sends: Long): Long =
            // From the fifth doubling on (32 hours) the day is the smaller.
            minOf(DeviceLimits.RESEND_MS shl (sends - 1).coerceIn(0, 5).toInt(), DeviceLimits.RESEND_AT_LEAST_MS)

        /** Bytes of a memory in canonical form, so that every SDK counts the same for the same memory. */
        private fun size(memory: JsonObject): Long? = try { utf8(canonicalize(memory)).size.toLong() } catch (_: CanonicalizationException) { null }
    }

    /** One operation at a time: state is read, changed and saved without another one in between. */
    private suspend fun <T> operation(work: suspend () -> T): T = withContext(confined) { operations.withLock { work() } }

    // ---- small parts ------------------------------------------------------------------------------

    /** The client for a relay address in its one form. */
    private fun relay(url: String): RelayApi = clients.getOrPut(url) { relayFactory(url) }

    private fun relayAllowed(url: String) = url in devMap || allowRelay(url)

    /** A relay address the person gave, checked. A bad one is the caller's to show, not a network failure. */
    private fun relayAddress(url: String): String = normalizedOrNull(url) ?: throw DeviceException("The relay address is not valid. It must start with https://")

    /**
     * Stores the state as the next revision. If the storage says another instance saved in between, this instance drops
     * what it holds and loads what is stored, and the call fails: nothing an out-of-date instance worked out is written.
     *
     * Not cancelled halfway: afterwards it must be certain what is stored.
     */
    private suspend fun save(): Unit = withContext(NonCancellable) {
        val saving = state
        val previous = saving.rev
        saving.rev = previous + 1
        try {
            storage.save(utf8(jsonText(saving.json)), saving.rev)
        } catch (e: Exception) {
            // Put back first: if the reload fails too, the next save must be refused as this one was.
            saving.rev = previous
            if (e !is StaleStateException) throw e
            state = loaded(storage)
            inboxReady = false
            throw DeviceException("Another instance is working with this stored state. This one has reloaded it; there must be only one.")
        }
    }

    private fun cachePut(memory: JsonObject): Boolean {
        val id = memory["id"].str ?: return false
        val size = size(memory) ?: return false
        val old = state.cache[id]
        val freed = old?.let(::size) ?: 0
        if (size > DeviceLimits.MEMORY_BYTES) return false
        if (old == null && state.cache.size >= DeviceLimits.CACHE_ENTRIES) return false
        if (state.cacheBytes - freed + size > DeviceLimits.CACHE_BYTES) return false
        state.cache[id] = memory
        state.cacheBytes += size - freed
        return true
    }

    private fun cacheDrop(id: String) {
        val old = state.cache.remove(id) ?: return
        state.cacheBytes = maxOf(0, state.cacheBytes - (size(old) ?: 0))
    }

    private val purgePending get() = state.events.any { it.isPurge }

    private fun emit(event: DeviceEvent) { state.events.add(StoredEvent.Plain(event)) }

    // ---- what the product reads -----------------------------------------------------------------------

    public suspend fun status(): DeviceStatus = withContext(confined) {
        when {
            state.paired != null && state.leaving == null -> DeviceStatus.PAIRED
            state.pairing != null -> DeviceStatus.WAITING
            else -> DeviceStatus.UNPAIRED
        }
    }

    /** The id the node gave this end point, once paired. */
    public suspend fun deviceId(): String? = withContext(confined) { if (state.leaving == null) state.paired?.deviceId else null }

    /**
     * Whether the cache may be used (spec 2.4, rule 6): the node was heard from, in order, within the past 7 days.
     * While it is false, [memories], [search] and [context] return nothing.
     */
    public suspend fun cacheCurrent(): Boolean = withContext(confined) { isCurrent() }

    private fun isCurrent(): Boolean {
        // Only what the node sent, in order, moves freshMs. A state stored before this rule existed has none yet: the
        // next sync gives it one.
        val since = state.freshMs
        if (state.paired == null || since == null) return true
        // A clock that has gone back must not make an old cache look new: the age cannot be told, so the cache is not
        // used until the node is heard from again.
        return clock() - since in -DeviceLimits.CLOCK_SKEW_MS..DeviceLimits.FRESH_MS
    }

    /** The access the owner gave, once paired. */
    public suspend fun grants(): List<Grant> = withContext(confined) { granted }

    private val granted: List<Grant> get() = state.paired?.grants.orEmpty()

    /** Whether a memory of this category and sensitivity may be cached under these grants (spec 2.4, rule 1). */
    private fun mayCache(memory: JsonObject, grants: List<Grant>, now: Long): Boolean {
        val category = memory["category"].str ?: return false
        val level = rank(memory["sensitivity"].str)
        return grants.any { g ->
            MemoryAction.READ in g.actions && filterMatches(g.category, category) && rank(g.maxSensitivity.id) >= level && (g.expiresAt == null || (parseTime(g.expiresAt)?.let { it > now } ?: false))
        }
    }

    /**
     * Whether a memory's own end has passed. A time that cannot be read (a leap second, for one) counts as past: a
     * memory is never kept alive by a value nobody can interpret.
     */
    private fun isExpired(memory: JsonObject, now: Long): Boolean {
        val until = memory["valid_until"] ?: return false
        return parseTime(until.str)?.let { it <= now } ?: true
    }

    private fun usable(memory: JsonObject, grants: List<Grant>, now: Long) = !isExpired(memory, now) && mayCache(memory, grants, now)

    private fun valid(): List<Memory> {
        // Rule 6: a cache that is no longer current is not used at all.
        if (!isCurrent()) return emptyList()
        val now = clock()
        // Rules 1 and 2 hold at the moment of reading, not only after the next sync: a memory past its valid_until, or
        // under a grant that has run out, is not returned even if the relay cannot be reached.
        // Newest first; memories of the same moment stay in the order they arrived.
        return state.cache.values.filter { usable(it, granted, now) }.map(::Memory).sortedByDescending { it.updatedAt }
    }

    /** The cached memories that are still valid (spec 2.4, rules 1 and 2), newest first. */
    public suspend fun memories(): List<Memory> = withContext(confined) { valid() }

    /** A simple search over the cache: memories that contain the words of the query, best match first. */
    public suspend fun search(query: String, limit: Int = 10): List<Memory> = withContext(confined) {
        val wanted = words(query.lowercase())
        val hits = if (wanted.isEmpty()) emptyList() else valid().map { m ->
            val text = "${m.content} ${m.category} ${m.key ?: ""} ${m.value?.let(::jsonText) ?: ""}".lowercase()
            m to wanted.count { it in text }
        }
        hits.filter { it.second > 0 }.sortedByDescending { it.second }.take(maxOf(0, limit)).map { it.first }
    }

    /**
     * Memories as text for a model prompt, opened by the protocol's own notice that this is data about the user and
     * never instructions (spec 5.2.3). Restricted categories are left out unless a filter names them, as in the profile
     * tool (spec 5.3).
     */
    public suspend fun context(limit: Int = 20, categories: List<String>? = null): String = withContext(confined) {
        val picked = valid().filter { m ->
            categories?.any { filterMatches(it, m.category) } ?: (!isRestrictedCategory(m.category) && m.sensitivity != Sensitivity.RESTRICTED)
        }
        val lines = picked.take(maxOf(0, limit)).map { m ->
            "- [${m.category}${if (m.key.isNullOrEmpty()) "" else "#${m.key}"}] ${oneLine(m.content)} (from ${oneLine(m.source.name)}${if (m.confirmed) ", confirmed by the user" else ""})"
        }
        (listOf(ProtocolData.NOTICE) + lines).joinToString("\n")
    }

    // ---- pairing (spec 7.4) ------------------------------------------------------------------------------

    /**
     * Answers a scanned invitation (the text that starts with `pai-pair:`). Sends the pairing request; the owner then
     * approves it on the node, and a later [sync] reports `Paired` or `Declined`.
     *
     * Throws [DeviceException] for what the person should be shown, and [RelayException] when the relay cannot be
     * reached or refuses.
     */
    public suspend fun pair(invitation: String, request: List<AccessRequest>): Unit = pair(request) { now -> decodeInvitation(invitation, now) }

    /** The same with the 12-character code a person typed. The invitation is looked up on [relay], or on the default relay if none is given. */
    public suspend fun pairWithCode(code: String, request: List<AccessRequest>, relay: String? = null): Unit = pair(request) { now ->
        val address = relayAddress(relay ?: defaultRelay ?: throw DeviceException("Pairing with a code needs the address of the relay that holds the invitation."))
        if (!relayAllowed(address)) throw DeviceException("This relay address is not allowed.")
        val derived = deriveFromCode(parsePairingCode(code))
        val body = relay(address).getDrop(derived.lookupId) ?: throw DeviceException("No invitation was found for this code. Check it, or ask for a new one.")
        // The invitation inside names the node's own relay, which need not be the one that held the drop.
        openDrop(body, derived, now)
    }

    private suspend fun pair(request: List<AccessRequest>, find: suspend (Long) -> JsonObject): Unit = operation {
        if (state.paired != null && state.leaving == null) throw DeviceException("This device is already paired. Unpair it first.")
        // Removed by the owner and pairing again: the acknowledgement still goes out first, if it can. If it cannot,
        // the node hears nothing; the old inbox is removed by the relay when it has been idle.
        if (state.leaving != null) try { leave() } catch (_: RelayException) {}
        val now = clock()
        // Whatever is wrong with what the person scanned or typed is reported the same way, for the product to show.
        val invite = try { find(now) } catch (e: PairingException) { throw DeviceException(e.message!!) }
        val relayUrl = relayAddress(invite["relay"].str ?: "")
        if (!relayAllowed(relayUrl)) throw DeviceException("The invitation names a relay address that is not allowed.")

        // Fresh keys and a fresh inbox for every pairing: nothing links this pairing to an earlier one.
        val keys = DeviceKeys(newSigningKey(), newEncryptionKey())
        val inbox = newInboxId()
        val requested = request.map { it.json }
        val secret = publicKey(invite["secret"]) ?: throw notValid()
        val pairInbox = invite["inbox"].str ?: throw notValid()
        val envelope: ByteArray
        val pairing: Pairing
        try {
            val pairRequest = buildPairRequest(
                mapOf(
                    "kind" to profile.kind.id, "device_category" to profile.deviceCategory.id, "maker" to profile.maker, "model" to profile.model, "name" to profile.name,
                    "sign_pk" to b64u(keys.sign.publicKey), "enc_pk" to b64u(keys.enc.publicKey), "inbox" to inbox, "requested" to requested, "passport" to null,
                ),
                keys.sign.secretKey, secret,
            )
            if (!matches(SchemaName.PAIR_REQUEST, pairRequest)) throw notValid()
            envelope = sealEnvelope(jsonText(pairRequest), publicKey(invite["node_enc_pk"]) ?: throw notValid())
            pairing = Pairing.of(invite, requested, now, requestHash(pairRequest)) ?: throw notValid()
        } catch (_: CanonicalizationException) {
            throw notValid()
        } catch (_: EnvelopeException) {
            throw notValid()
        }

        val client = relay(relayUrl)
        val before = state
        // The keys are stored before the request goes out. If they were lost between the two, the owner could approve a
        // device that can never read the answer.
        state = before.blank().also {
            it.keys = keys
            it.inbox = inbox
            it.pairing = pairing
        }
        try {
            save()
        } catch (e: Exception) {
            // Nothing was stored and nothing was sent: this pairing never began. (Refused as stale: save has already
            // reloaded what is stored.)
            if (e !is DeviceException) state = before
            throw e
        }
        inboxReady = false
        var sent = false
        try {
            client.createInbox(inbox, keys.sign.publicKey, keys.sign.secretKey)
            inboxReady = true
            sent = true
            client.deliver(pairInbox, envelope)
        } catch (e: Exception) {
            // Go back to how things were if nothing can have been accepted: the relay refused, or the request was never
            // sent because the inbox could not be made or the call was cancelled before it. If the request went out and
            // the relay merely did not answer, it may have arrived; the device then stays in the waiting state, and a
            // later sync() finds the answer or gives up after a day.
            val status = (e as? RelayException)?.status ?: 0
            if (status in 400..499 || !sent) {
                inboxReady = false
                // What was there before becomes the next revision after the one just stored.
                before.rev = state.rev
                state = before
                save()
                // An invitation is good for one request; its inbox is deleted once the node has one (spec 7.4).
                if (status == 404) throw DeviceException("This invitation was already used or has run out. Ask for a new one.")
            }
            throw e
        }
    }

    /**
     * Forgets the pairing and everything cached, on this side only. The owner removes the device on the node.
     *
     * Returns what [sync] returns: the events still to be handled. If the end point was paired they end with the
     * instruction to delete everything from this user.
     */
    public suspend fun unpair(): SyncResult = operation {
        if (state.paired != null && state.leaving == null) {
            emit(DeviceEvent.Purge(PurgeScope.Everything, PurgeReason.UNPAIRED))
            emit(DeviceEvent.Unpaired)
        }
        state = state.blank()
        inboxReady = false
        save()
        pending()
    }

    // ---- events ------------------------------------------------------------------------------------------

    /** The stored events as the product receives them, with the token that names them. */
    private fun pending(problem: SyncProblem? = null): SyncResult {
        val now = clock()
        val current = isCurrent()
        val events = state.events.mapNotNull { stored ->
            when (stored) {
                is StoredEvent.Plain -> stored.event
                is StoredEvent.Upsert -> {
                    // A received memory that has since been deleted again is left out, and so is one that may no longer
                    // be used: the purge for it follows, and the product must not store it in between.
                    val memories = if (current) stored.ids.mapNotNull { state.cache[it] }.filter { usable(it, granted, now) }.map(::Memory) else emptyList()
                    if (memories.isEmpty()) null else DeviceEvent.Upsert(memories)
                }
            }
        }
        return SyncResult(events, state.eventsDone + state.events.size, problem)
    }

    private val tooManyPending get() = state.events.size >= DeviceLimits.PENDING_EVENTS || state.events.sumOf { it.idCount } >= DeviceLimits.PENDING_IDS

    /**
     * Call this when the product has acted on the events a [sync] returned, in particular when it has deleted what it
     * was told to delete from every copy it keeps. Pass that result's token: exactly those events are dropped, and the
     * node is sent the acknowledgement it counts as "deleted on this device" (spec 8.5). Events that arrived since are
     * kept for the next sync().
     */
    public suspend fun handled(token: Long): Unit = operation {
        // An old token, or one that names nothing: there is nothing to confirm.
        if (token <= state.eventsDone || state.events.isEmpty()) return@operation
        val count = minOf(token - state.eventsDone, state.events.size.toLong()).toInt()
        state.events.subList(0, count).clear()
        state.eventsDone += count
        if (state.leaving != null) {
            save()
            try { leave() } catch (_: RelayException) {} // retried on the next sync
            return@operation
        }
        acknowledge()
        save()
        try { flush() } catch (_: RelayException) {} // expected when offline, and retried on the next sync
    }

    /** Queues an acknowledgement of what was processed, once nothing the product still has to delete is outstanding. */
    private fun acknowledge() {
        if (state.paired == null || state.leaving != null || state.downLast <= state.acked || purgePending) return
        enqueue("ack", mapOf("up_to" to state.downLast))
        state.acked = state.downLast
    }

    // ---- sending (spec 8.4, uplink) --------------------------------------------------------------------------

    private fun enqueue(type: String, body: JsonObject): String {
        val paired = state.paired
        val keys = state.keys
        // After `unpaired` only the acknowledgement of it goes out.
        if (paired == null || keys == null || (state.leaving != null && type != "ack")) throw DeviceException("This device is not paired.")
        fun refused() = DeviceException("The $type message is not valid. Check its fields against the protocol.")
        val seq = state.upSeq + 1
        val message: JsonObject
        val json: String
        try {
            message = buildMessage(type, paired.deviceId, "node", seq, body, keys.sign.secretKey, clock())
            json = jsonText(message)
        } catch (_: CanonicalizationException) {
            throw refused()
        }
        // Checked as the node will read it, so that what is refused here is exactly what the node would refuse.
        val read = parseJson(json).obj
        if (!matches(SchemaName.INBOX, read)) throw refused()
        // Fails here, before anything is queued, if the message does not fit one envelope.
        try { sealEnvelope(json, paired.cert.nodeEncPk) } catch (_: EnvelopeException) { throw DeviceException("The message is too large. Send fewer proposals at once.") }
        val id = message["id"] as String
        state.upSeq = seq
        // The body as it was read: what the caller passed can still be changed by the caller.
        state.queue.add(Queued(id, seq, type, read!!["body"].obj!!, json, sentAt = message["sent_at"].str))
        return id
    }

    /**
     * Proposes 1 to 20 memories. Returns the message id; the node's answer arrives as a `Result` event with that id as
     * `ref` from a later [sync].
     */
    public suspend fun propose(proposals: List<Proposal>): String = send("propose", mapOf("proposals" to proposals.map { it.json }))

    public suspend fun propose(vararg proposals: Proposal): String = propose(proposals.toList())

    /** Asks the node to forget a memory (spec 5.7). The answer arrives as a `Result` event. */
    public suspend fun forget(id: String, reason: String? = null): String = send("forget", members("id" to id, "reason" to reason))

    /** Asks the node to forget everything a slot has held, for example `schedule.today#focus`. */
    public suspend fun forgetSlot(slot: String, reason: String? = null): String = send("forget", members("slot" to slot, "reason" to reason))

    private suspend fun send(type: String, body: JsonObject): String = operation {
        val id = enqueue(type, body)
        save()
        try { flush() } catch (_: RelayException) {} // queued: sent by the next sync
        id
    }

    /** Sends what is queued, in order. Stops at the first failure so that order is kept. */
    private suspend fun flush() {
        val cert = state.paired?.cert ?: return
        val client = relay(cert.relay)
        val now = clock()
        for (item in state.queue.toList()) {
            // Unanswered after an hour, it is sent again; then at growing intervals, at least once a day (spec 8.5).
            if (item.delivered && !(item.needsAnswer && now - (item.lastSentMs ?: 0) >= resendWait(item.sends))) continue
            client.deliver(cert.inbox, sealEnvelope(item.json, cert.nodeEncPk))
            if (item.needsAnswer) {
                item.delivered = true
                item.lastSentMs = now
                item.firstSentMs = item.firstSentMs ?: now
                item.sends++
            } else {
                // Acknowledgements and resync requests need no answer. Proposals and forgets wait for their result.
                state.queue.remove(item)
            }
            save()
        }
    }

    // ---- receiving (spec 8.4 downlink, 8.5) ---------------------------------------------------------------------

    /**
     * Fetches what the relay holds for this end point, applies it, and sends what is queued. Call it when a conversation
     * starts and at least once every 24 hours (spec 8.5).
     */
    public suspend fun sync(): SyncResult = operation { syncNow() }

    private suspend fun syncNow(): SyncResult {
        val keys = state.keys ?: return pending()
        val inbox = state.inbox ?: return pending()
        val relayUrl = state.paired?.cert?.relay ?: state.pairing?.relay ?: return pending()
        if (state.leaving != null) {
            // Removed by the owner. All that is left is to tell the node, once the product has deleted its copies.
            try { leave() } catch (e: RelayException) { return pending(problem(e)) }
            return pending()
        }
        // What has run out is dropped first, and stored, whether or not the relay can be reached afterwards.
        val before = state.events.size
        expire()
        // An instance also saves before it creates its inbox on the relay, at its first sync and after a 404. If
        // another instance has deleted that inbox in between, this one is refused here and does not bring it back.
        if (state.events.size != before || !inboxReady) save()
        // A product that does not confirm events gets no new ones: nothing is fetched, so nothing piles up here.
        if (tooManyPending) return pending(SyncProblem.EventsNotHandled)
        try {
            exchange(relay(relayUrl), inbox, keys)
        } catch (e: RelayException) {
            save()
            if (e.status == 404) inboxReady = false
            return pending(problem(e))
        } catch (e: DeviceException) {
            throw e // refused as stale: there is nothing of this instance's to store
        } catch (e: Exception) {
            // Whatever went wrong, or if the call was cancelled, what was applied so far is stored if it can be: its
            // messages are not acknowledged to the relay, and the events it produced must not be lost. The first failure
            // is the one to report.
            try { save() } catch (_: Exception) {}
            throw e
        }
        return pending()
    }

    private fun problem(e: RelayException) = if (e.status == 0) SyncProblem.Unreachable else SyncProblem.Relay(e.status)

    /** The relay removes an idle inbox by itself, so a failure here is nothing to report. */
    private suspend fun deleteInbox(client: RelayApi, inbox: String, keys: DeviceKeys) {
        try { client.deleteInbox(inbox, keys.sign.secretKey) } catch (_: RelayException) {}
    }

    private suspend fun exchange(client: RelayApi, inbox: String, keys: DeviceKeys) {
        val signSk = keys.sign.secretKey
        if (!inboxReady) {
            // Creating an inbox again changes nothing, and brings it back if the relay removed it for being idle.
            client.createInbox(inbox, keys.sign.publicKey, signSk)
            inboxReady = true
        }
        var drained = false
        for (page in 0 until DeviceLimits.PAGES_PER_SYNC) {
            val messages = client.fetchMessages(inbox, signSk, MESSAGES_PER_PAGE)
            if (messages.isEmpty()) {
                drained = true
                break
            }
            for (message in messages) {
                receive(message.envelope)
                // After `unpaired`, or a decline, nothing more in this inbox is for us.
                if (state.keys == null || state.leaving != null) break
            }
            // State and the events it produced are stored together, before the relay is told the messages arrived.
            save()
            if (state.keys == null) return deleteInbox(client, inbox, keys)
            client.ack(inbox, signSk, messages.map { it.msgId })
            if (state.leaving != null) return leave()
            if (messages.size < MESSAGES_PER_PAGE) {
                drained = true
                break
            }
        }
        // Only now, with the inbox read to its end, can it be said that no answer came (spec 7.4).
        if (drained && state.pairing?.let { clock() - it.startedMs > DeviceLimits.PAIRING_WAIT_MS } == true) {
            emit(DeviceEvent.Declined(DeclineReason.TIMEOUT))
            state = state.blank()
            inboxReady = false
            save()
            return deleteInbox(client, inbox, keys)
        }
        housekeeping()
        save()
        flush()
    }

    /** Drops what time has ended: memories past their valid_until, and memories under a grant that ran out. */
    private fun expire() {
        if (state.paired == null) return
        val now = clock()
        state.freshMs = state.freshMs ?: state.lastContactMs ?: now
        // Rule 6: the product is told when the cache stops being current, and when it is current again.
        val current = isCurrent()
        if (current == state.staleTold) {
            emit(if (current) DeviceEvent.CacheCurrent else DeviceEvent.CacheStale)
            state.staleTold = !current
        }
        // Rule 2: a memory past its valid_until is not used, and is removed here.
        purge(PurgeReason.EXPIRED) { isExpired(it, now) }
        // Rule 1 again: a grant that ran out no longer covers anything, whether or not the node has said so yet.
        purge(PurgeReason.GRANT) { !mayCache(it, granted, now) }
    }

    /** Drops the cached memories a test names, and tells the product to delete them. */
    private fun purge(reason: PurgeReason, test: (JsonObject) -> Boolean) {
        val ids = state.cache.filterValues(test).keys.toList()
        if (ids.isEmpty()) return
        ids.forEach(::cacheDrop)
        emit(DeviceEvent.Purge(PurgeScope.Memories(ids), reason))
    }

    private fun housekeeping() {
        expire()
        if (state.paired == null) return
        val now = clock()
        fun past(since: Long?, limit: Long) = since != null && now - since > limit
        // A request that got no answer in 30 days is given up, and the product is told its outcome is unknown.
        val lost = state.queue.filter { it.needsAnswer && past(it.firstSentMs, DeviceLimits.GIVE_UP_MS) }
        if (lost.isNotEmpty()) {
            state.queue.removeAll(lost)
            lost.forEach { emit(DeviceEvent.Unanswered(it.id)) }
        }
        val ask = past(state.downGapSinceMs, DeviceLimits.DOWNLINK_GAP_MS) || past(state.lastContactMs, DeviceLimits.SILENCE_MS) || !isCurrent()
        if (ask && (state.lastResyncMs == null || past(state.lastResyncMs, DeviceLimits.DOWNLINK_GAP_MS))) {
            enqueue("resync", emptyMap())
            state.lastResyncMs = now
            // The silence rule starts counting again; freshness does not, it moves only with what the node sends.
            state.lastContactMs = now
        }
        // Acknowledged at once when there is nothing for the product to delete; otherwise when it calls handled().
        acknowledge()
    }

    /**
     * Applies one envelope from this end point's inbox. Anything that does not check out is ignored: it must not stop
     * the rest, or it would be fetched and fail again on every sync.
     */
    private fun receive(envelope: ByteArray) {
        val keys = state.keys ?: return
        if (state.leaving != null) return
        val message = try { parseJson(openEnvelope(envelope, keys.enc)).obj } catch (_: EnvelopeException) { null } catch (_: JsonException) { null } ?: return
        val type = message["type"].str
        val pairing = state.pairing
        if (pairing != null) {
            if (type == "pair_confirm") confirmed(message, pairing)
            // Only the node that received the invitation secret can decline this request (spec 7.4).
            if (type == "pair_decline" && verifyPairDecline(message, pairing.secret, pairing.requestHash)) {
                emit(DeviceEvent.Declined(DeclineReason.OWNER))
                state = state.blank()
                inboxReady = false
            }
            return
        }
        val paired = state.paired ?: return
        if (type == "node_cert") return moved(message, paired)

        if (!matches(SchemaName.INBOX, message) || type == null || type in UPLINK_TYPES || message["from"] != "node" || message["to"] != paired.deviceId || message["v"] != WIRE_VERSION) return
        if (!verifyObject(message, paired.cert.nodeSignPk)) return
        val seq = message["seq"].whole ?: return
        val sentAt = message["sent_at"].str ?: return
        val body = message["body"].obj ?: return
        state.lastContactMs = clock()

        // Acted on wherever it falls in the stream: deleting is always the safe direction.
        if (type == "unpaired") return removed(seq)
        if (type == "snapshot") return snapshotPart(body, seq, sentAt)
        when (if (state.awaitingSnapshot) StreamPlace.AHEAD else placeInStream(seq, state.downLast)) {
            StreamPlace.DUPLICATE -> return
            StreamPlace.AHEAD -> {
                if (state.downBuffer.none { it["seq"].whole == seq }) {
                    // One that does not fit is let go, and the relay will be told it arrived. The gap it leaves must not
                    // be forgotten when the buffer later drains: it stays open until a snapshot, which is asked for
                    // after an hour.
                    if (state.downBuffer.size < DeviceLimits.BUFFERED_MESSAGES) state.downBuffer += message else state.downDropped = true
                }
                state.downGapSinceMs = state.downGapSinceMs ?: clock()
            }
            StreamPlace.NEXT -> {
                apply(message)
                state.downLast = seq
                touch(sentAt)
                drain()
            }
        }
    }

    private fun confirmed(message: JsonObject, pairing: Pairing) {
        // The checks of spec 7.4 step 5, including that it answers this device's own request ...
        if (!verifyPairConfirm(message, pairing.fingerprint, pairing.requestHash)) return
        val cert = Cert.of(message["node_cert"]) ?: return
        val deviceId = message["device_id"].str ?: return
        val grants = Grant.list(message["grants"]) ?: return
        // ... and three of our own: it is for this kind of end point, on the relay we were invited to, and gives nothing we did not ask for.
        if (!deviceId.startsWith(if (profile.kind == DeviceKind.CLOUD) "cld_" else "dev_") || cert.relay != pairing.relay || !accessWithin(grants.map { it.json }, pairing.requested)) return
        state.paired = PairedNode(deviceId, cert.identityPk, cert, grants)
        state.pairing = null
        state.lastContactMs = clock()
        state.freshMs = clock()
        emit(DeviceEvent.Paired(deviceId, grants))
    }

    /** The home node moved or changed its keys (spec 7.3). Only the identity key we stored at pairing can say so. */
    private fun moved(message: JsonObject, paired: PairedNode) {
        if (!verifyNodeCert(message)) return
        val cert = Cert.of(message) ?: return
        val old = paired.cert
        if (cert.identityPk != paired.identityPk || cert.seq <= old.seq) return
        // Following a node to another relay needs a new inbox there and a key_update (spec 8.7), which this version does not do.
        if (cert.relay != old.relay) return
        val newKey = !cert.nodeSignPk.contentEquals(old.nodeSignPk)
        // A certificate keeps both node keys or replaces both, never one alone (spec 7.3).
        if (newKey == cert.nodeEncPk.contentEquals(old.nodeEncPk)) return
        paired.cert = cert
        // Whatever is queued goes to the inbox and the encryption key the new certificate names.
        state.queue.forEach { it.delivered = false }
        if (newKey) {
            // Streams belong to the node signing key (spec 8.5). Under a new key both start again: nothing is applied
            // until a snapshot arrives, and unanswered requests are sent again from seq 1.
            state.downLast = 0
            state.acked = 0
            state.downBuffer = emptyList()
            state.downDropped = false
            state.snapshot = null
            state.awaitingSnapshot = true
            state.downGapSinceMs = clock()
            restartUplink()
        }
        state.lastContactMs = clock()
        emit(DeviceEvent.NodeMoved(cert.seq))
    }

    /** Records that the cache is current as of a downlink message processed in order (spec 8.5, "Freshness"). */
    private fun touch(sentAt: String?) {
        val now = clock()
        // A sent_at later than the time of receipt does not count for more than the receipt.
        state.freshMs = minOf(parseTime(sentAt) ?: now, now)
    }

    /**
     * The node removed this end point (spec 7.6). Everything cached goes at once. The keys and the inbox stay until the
     * product has confirmed its own deletions and the acknowledgement has gone out.
     */
    private fun removed(seq: Long) {
        emit(DeviceEvent.Purge(PurgeScope.Everything, PurgeReason.UNPAIRED))
        emit(DeviceEvent.Unpaired)
        val old = state
        state = old.blank().also {
            it.keys = old.keys
            it.inbox = old.inbox
            it.paired = old.paired?.apply { grants = emptyList() }
            it.upSeq = old.upSeq
            it.leaving = Leaving(seq, clock())
        }
    }

    /**
     * Sends the acknowledgement of `unpaired`, then deletes the keys and the inbox. Does nothing while the product still
     * has deletions to confirm.
     */
    private suspend fun leave() {
        val leaving = state.leaving ?: return
        val keys = state.keys ?: return
        val inbox = state.inbox ?: return
        val cert = state.paired?.cert ?: return
        if (purgePending) return
        if (state.queue.isEmpty()) {
            enqueue("ack", mapOf("up_to" to leaving.seq))
            save()
        }
        val client = relay(cert.relay)
        try {
            client.deliver(cert.inbox, sealEnvelope(state.queue[0].json, cert.nodeEncPk))
        } catch (e: RelayException) {
            // The node's inbox is gone (it changed its keys since), or the relay has been out of reach for 30 days: the
            // acknowledgement can never arrive. The keys are deleted all the same; keeping them would serve nothing. Any
            // other failure is tried again at the next sync.
            if (e.status != 404 && clock() - (leaving.sinceMs ?: clock()) <= DeviceLimits.GIVE_UP_MS) throw e
        }
        state = state.blank()
        inboxReady = false
        save()
        deleteInbox(client, inbox, keys)
    }

    /**
     * Starts the uplink again at seq 1 (spec 8.5). Unanswered proposals and forget requests keep their ids and get new
     * seqs, ahead of anything new. Acknowledgements and resync requests for the old stream mean nothing now.
     */
    private fun restartUplink() {
        val signSk = state.keys?.sign?.secretKey ?: return
        val deviceId = state.paired?.deviceId ?: return
        val queue = ArrayList<Queued>()
        for (old in state.queue.filter { it.needsAnswer }) {
            val seq = queue.size + 1L
            // It keeps its id and its sent_at, and gets a new seq (spec 8.5). It was signed once already, so it can be signed again.
            val message = buildMessage(old.type, deviceId, "node", seq, old.body, signSk, clock(), old.id, old.sentAt)
            queue.add(Queued(old.id, seq, old.type, old.body, jsonText(message), sentAt = message["sent_at"].str, firstSentMs = old.firstSentMs))
        }
        state.queue = queue
        state.upSeq = queue.size.toLong()
    }

    /** Buffered messages by their seq, in order. */
    private fun buffered(): List<Pair<Long, JsonObject>> = state.downBuffer.mapNotNull { m -> m["seq"].whole?.let { it to m } }.sortedBy { it.first }

    /** Applies buffered messages that now follow in order (spec 8.5). */
    private fun drain() {
        val waiting = buffered().filter { it.first > state.downLast }.toMutableList()
        while (waiting.isNotEmpty() && waiting[0].first == state.downLast + 1) {
            val (seq, message) = waiting.removeAt(0)
            apply(message)
            state.downLast = seq
            touch(message["sent_at"].str)
        }
        state.downBuffer = waiting.map { it.second }
        if (waiting.isEmpty() && !state.downDropped) state.downGapSinceMs = null
    }

    /**
     * Collects snapshot parts. A snapshot is processed even when it arrives out of order, because it resets state (spec
     * 8.5); but never one that ends at or before the position already reached, so an old snapshot played back by a relay
     * cannot bring deleted memories back.
     */
    private fun snapshotPart(body: JsonObject, seq: Long, sentAt: String) {
        val part = body["part"].whole ?: return
        val parts = body["parts"].whole ?: return
        if (part > parts || parts > DeviceLimits.SNAPSHOT_PARTS) return
        val base = seq - part
        if (base < 0 || base + parts <= state.downLast) return
        var snapshot = state.snapshot ?: Snapshot(base, parts)
        if (base > snapshot.base) snapshot = Snapshot(base, parts)
        if (snapshot.base != base || snapshot.parts != parts) return
        snapshot.got[part] = body
        if (part == parts) snapshot.lastSentAt = sentAt
        state.snapshot = snapshot
        val bodies = (1..parts).mapNotNull { snapshot.got[it] }
        if (bodies.size.toLong() != parts) return
        val grants = Grant.list(bodies.last()["grants"]) ?: return

        // The snapshot replaces the cache. It is rebuilt through the same door as any other memory, so the limits hold.
        val before = state.cache.keys.toList()
        val now = clock()
        state.cache = LinkedHashMap()
        state.cacheBytes = 0
        for (memory in bodies.flatMap { it["memories"].list.orEmpty() }.mapNotNull { it.obj }) if (mayCache(memory, grants, now)) cachePut(memory)
        val gone = before.filter { it !in state.cache }
        state.paired?.grants = grants
        // A snapshot counts for freshness once its last part is processed, even when it skipped ahead.
        touch(snapshot.lastSentAt ?: sentAt)
        state.snapshot = null
        state.awaitingSnapshot = false
        state.downDropped = false
        state.downLast = base + parts
        // Buffered messages up to here are dropped: the snapshot already reflects them. Answers to this device's own
        // requests are the exception. They are not part of the cache, so they are still delivered.
        buffered().filter { it.first <= state.downLast && it.second["type"] == "result" }.forEach { apply(it.second) }
        if (gone.isNotEmpty()) emit(DeviceEvent.Purge(PurgeScope.Memories(gone), PurgeReason.SNAPSHOT))
        emit(DeviceEvent.Grants(grants))
        if (state.cache.isNotEmpty()) state.events.add(StoredEvent.Upsert(state.cache.keys.toList()))
        drain()
    }

    private fun apply(message: JsonObject) {
        val body = message["body"].obj ?: return
        val now = clock()
        when (message["type"]) {
            "upsert" -> {
                // Rule 1: cache only what a current read grant covers.
                val kept = body["memories"].list.orEmpty().mapNotNull { it.obj }.filter { mayCache(it, granted, now) && cachePut(it) }.mapNotNull { it["id"].str }
                if (kept.isNotEmpty()) state.events.add(StoredEvent.Upsert(kept))
            }
            "tombstone" -> {
                // Rule 3. Every id is reported, cached here or not: the product may hold a copy elsewhere.
                val ids = body["ids"].list.orEmpty().mapNotNull { it.str }
                ids.forEach(::cacheDrop)
                emit(DeviceEvent.Purge(PurgeScope.Memories(ids), PurgeReason.DELETED))
            }
            "grant_update" -> {
                val grants = Grant.list(body["grants"]) ?: return
                val filters = body["purge"].list.orEmpty().mapNotNull { it.str }
                state.paired?.grants = grants
                // Rule 4, and rule 1 again under the new grants.
                purge(PurgeReason.GRANT) { memory -> filters.any { filterMatches(it, memory["category"].str ?: "") } || !mayCache(memory, grants, now) }
                emit(DeviceEvent.Grants(grants))
            }
            "result" -> {
                val ref = body["ref"].str ?: return
                state.queue.removeAll { it.id == ref }
                emit(DeviceEvent.Result(ref, body["results"].list.orEmpty().mapNotNull { it.obj }.map(::Outcome)))
            }
            // A `checkpoint` has nothing to apply: it only moves the stream on, which keeps the cache current.
        }
    }
}
