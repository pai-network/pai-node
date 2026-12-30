// What a product sees: memories, grants, requests, events.
//
// The types that come from the node keep the JSON they were made from
// (`json`), so nothing the node sent is lost on the way through them.
package net.painetwork.device

/** What an end point may do with a category (spec 6.1). [id] is its name in the protocol. */
public enum class MemoryAction(public val id: String) { READ("read"), PROPOSE("propose"), FORGET("forget") }

/** How sensitive a memory is (spec 4.3), least first. [id] is its name in the protocol. */
public enum class Sensitivity(public val id: String) { LOW("low"), MEDIUM("medium"), HIGH("high"), RESTRICTED("restricted") }

/** The protocol's device categories (spec 7.4). [id] is the name in the protocol. */
public enum class DeviceCategory(public val id: String) {
    AI_GLASSES("ai_glasses"), AI_EARBUDS("ai_earbuds"), AI_WEARABLE("ai_wearable"), AI_DESK_DEVICE("ai_desk_device"),
    SMART_HOME("smart_home"), CAR("car"), PHONE("phone"), COMPUTER("computer"), OTHER("other"),
}

public enum class DeviceKind(public val id: String) {
    /** Hardware, or the app that speaks for it. */
    DEVICE("device"),
    /** A maker's cloud service. */
    CLOUD("cloud"),
}

/** What the product is, as the owner will see it before approving. */
public data class DeviceProfile(val deviceCategory: DeviceCategory, val maker: String, val model: String, val name: String, val kind: DeviceKind = DeviceKind.DEVICE)

/**
 * One line of what a product asks for when it pairs (spec 7.4).
 *
 * @property category A category path, a path followed by `.*`, or `*` (every category but the restricted ones).
 * @property maxSensitivity The ceiling asked for. Null means medium.
 */
public data class AccessRequest(val category: String, val actions: Set<MemoryAction>, val maxSensitivity: Sensitivity? = null) {
    public constructor(category: String, vararg actions: MemoryAction, maxSensitivity: Sensitivity? = null) : this(category, actions.toSet(), maxSensitivity)

    internal val json: JsonObject get() = members("category" to category, "actions" to actions.map { it.id }, "max_sensitivity" to maxSensitivity?.id)
}

/** An object of the members that have a value. */
internal fun members(vararg all: Pair<String, Any?>): LinkedHashMap<String, Any?> = LinkedHashMap<String, Any?>().apply { all.forEach { (name, value) -> if (value != null) put(name, value) } }

/** Access the owner gave (spec 6.2). */
public class Grant private constructor(
    public val json: JsonObject, public val category: String, public val actions: Set<MemoryAction>, public val maxSensitivity: Sensitivity,
    /** When the grant ends (RFC 3339), or null for no end. */
    public val expiresAt: String?,
) {
    override fun equals(other: Any?): Boolean = other is Grant && sameJson(json, other.json)
    override fun hashCode(): Int = category.hashCode()
    override fun toString(): String = "Grant($json)"

    internal companion object {
        /** Null unless the value is a grant. */
        fun of(value: Any?): Grant? {
            val json = value.obj ?: return null
            val actions = json["actions"].list?.map { name -> MemoryAction.entries.find { it.id == name } ?: return null } ?: return null
            val ceiling = Sensitivity.entries.find { it.id == json["max_sensitivity"] } ?: return null
            val expires = json["expires_at"]
            if (expires != null && expires !is String) return null
            return Grant(json, json["category"].str ?: return null, actions.toSet(), ceiling, expires)
        }

        /** Null unless all of them are grants. */
        fun list(value: Any?): List<Grant>? = value.list?.map { of(it) ?: return null }
    }
}

/**
 * One memory, as devices receive it (spec 3.7). Made from [json], the memory as the node sent it; a product that keeps
 * its own copies as text can make one the same way. Nothing is checked then.
 */
public class Memory(public val json: JsonObject) {
    /** Where a memory came from. For a device, the name is a generic category, never a model or brand. */
    public data class Source(val kind: String, val name: String)

    public val id: String get() = json["id"].str ?: ""
    public val category: String get() = json["category"].str ?: ""
    /** The slot name within the category, if the memory is in a slot. */
    public val key: String? get() = json["key"].str
    /** One statement about the user, in the user's language. */
    public val content: String get() = json["content"].str ?: ""
    /** The structured form of the statement, if it has one. */
    public val value: JsonObject? get() = json["value"].obj
    /** A BCP 47 language tag. */
    public val lang: String? get() = json["lang"].str
    public val sensitivity: Sensitivity get() = Sensitivity.entries.find { it.id == json["sensitivity"] } ?: Sensitivity.RESTRICTED
    public val source: Source get() = json["source"].obj.let { Source(it?.get("kind").str ?: "", it?.get("name").str ?: "") }
    /** Whether the user confirmed it. */
    public val confirmed: Boolean get() = json["confirmed"] == true
    public val confidence: Double? get() = json["confidence"].num
    /** Times are RFC 3339, as the node wrote them. */
    public val updatedAt: String get() = json["updated_at"].str ?: ""
    public val observedAt: String? get() = json["observed_at"].str
    public val validUntil: String? get() = json["valid_until"].str

    override fun equals(other: Any?): Boolean = other is Memory && sameJson(json, other.json)
    override fun hashCode(): Int = id.hashCode()
    override fun toString(): String = "Memory($json)"
}

/**
 * A memory a product proposes (spec 5.4). The node, and through it the owner, decides what becomes of it.
 *
 * @property content One short third-person statement about the user, in the user's language, at most 500 characters.
 * @property value The structured form. Required for the protocol's registered slots.
 * @property validUntil When this stops being true. RFC 3339 with an offset.
 * @property confidence The product's own estimate, from 0 to 1.
 * @property observedAt When this was observed, if earlier than now. RFC 3339 with an offset.
 * @property derivedFrom Ids of memories this one was inferred from.
 * @property replaces Id of the memory this one corrects or updates.
 */
public data class Proposal(
    val category: String, val content: String, val key: String? = null, val value: JsonObject? = null, val lang: String? = null, val validUntil: String? = null,
    val confidence: Double? = null, val observedAt: String? = null, val derivedFrom: List<String>? = null, val replaces: String? = null,
) {
    internal val json: JsonObject get() = members(
        "category" to category, "content" to content, "key" to key, "value" to value, "lang" to lang, "valid_until" to validUntil,
        "confidence" to confidence, "observed_at" to observedAt, "derived_from" to derivedFrom, "replaces" to replaces,
    )
}

/** What became of one proposal, or of one memory a product asked to forget (spec 5.4, 5.7). [json] is the answer as the node sent it. */
public class Outcome internal constructor(public val json: JsonObject) {
    /** The memory's id. Null for an error. */
    public val id: String? get() = json["id"].str
    /**
     * For a proposal `accepted`, `pending`, `quarantined`, `superseded` or `rejected`; for a forget request
     * `forgotten`, `pending` or `kept`. Null for an error.
     */
    public val status: String? get() = json["status"].str
    public val reasons: List<String> get() = json["reasons"].list.orEmpty().filterIsInstance<String>()
    /** One line that can be shown to the user. */
    public val message: String get() = (json["error"].obj ?: json)["message"].str ?: ""
    /** The protocol's error code, if the node could not do what was asked. */
    public val errorCode: String? get() = json["error"].obj?.get("code").str

    override fun equals(other: Any?): Boolean = other is Outcome && sameJson(json, other.json)
    override fun hashCode(): Int = id.hashCode()
    override fun toString(): String = "Outcome($json)"
}

/** Which memories a product must delete. */
public sealed interface PurgeScope {
    /** Everything from this user. */
    public data object Everything : PurgeScope
    public data class Memories(val ids: List<String>) : PurgeScope
}

public enum class PurgeReason(internal val id: String) {
    /** Forgotten, or replaced by a newer version. */
    DELETED("deleted"),
    /** A grant was withdrawn, narrowed or ran out. */
    GRANT("grant"),
    /** The memory's own end has passed. */
    EXPIRED("expired"),
    /** The node sent the whole state again, and this was no longer in it. */
    SNAPSHOT("snapshot"),
    /** The pairing ended. */
    UNPAIRED("unpaired"),
}

public enum class DeclineReason(internal val id: String) {
    /** The owner said no, or did not answer in time. */
    OWNER("owner"),
    /** A day has passed without any answer. */
    TIMEOUT("timeout"),
}

/** Something the product has to act on. `docs/INTEGRATING.md`, section 6, says what to do for each. */
public sealed interface DeviceEvent {
    public data class Paired(val deviceId: String, val grants: List<Grant>) : DeviceEvent
    public data class Declined(val reason: DeclineReason) : DeviceEvent
    /** New or changed memories. */
    public data class Upsert(val memories: List<Memory>) : DeviceEvent
    /** Delete these from every copy the product keeps. */
    public data class Purge(val scope: PurgeScope, val reason: PurgeReason) : DeviceEvent
    public data class Grants(val grants: List<Grant>) : DeviceEvent
    /** The answer to the request `propose` or `forget` returned this id for. */
    public data class Result(val ref: String, val outcomes: List<Outcome>) : DeviceEvent
    /** The home node moved to another computer. The SDK followed it. */
    public data class NodeMoved(val certSeq: Long) : DeviceEvent
    /** The owner removed this end point, or `unpair` was called. */
    public data object Unpaired : DeviceEvent
    /** Nothing was heard from the node for 7 days: no copy of this user's memories may be used until [CacheCurrent]. */
    public data object CacheStale : DeviceEvent
    public data object CacheCurrent : DeviceEvent
    /** A request got no answer in 30 days. Its outcome is not known. */
    public data class Unanswered(val ref: String) : DeviceEvent
}

/** Why a sync could not finish. Nothing is lost: call `sync` again later. As text, the same words as in the other SDKs. */
public sealed interface SyncProblem {
    /** The relay could not be reached, answered too slowly, or sent something unusable. */
    public data object Unreachable : SyncProblem { override fun toString(): String = "unreachable" }
    /** The relay answered with this HTTP status. */
    public data class Relay(val status: Int) : SyncProblem { override fun toString(): String = "relay_$status" }
    /** Too much is waiting for `handled`. Nothing new is fetched until the product confirms it. */
    public data object EventsNotHandled : SyncProblem { override fun toString(): String = "events_not_handled" }
}

/**
 * What [PaiDevice.sync] and [PaiDevice.unpair] return.
 *
 * @property events Everything the product has not confirmed yet, oldest first, including events from earlier calls.
 *   Act on them, then call [PaiDevice.handled] with [token]: only then are they dropped, and only then does the node
 *   hear that deletions were done.
 * @property token Names exactly these events.
 * @property problem Set when the sync could not finish.
 */
public data class SyncResult(val events: List<DeviceEvent>, val token: Long, val problem: SyncProblem? = null)

/** Something the caller did cannot be done. The message can be shown to a person. */
public class DeviceException(message: String) : Exception(message)
