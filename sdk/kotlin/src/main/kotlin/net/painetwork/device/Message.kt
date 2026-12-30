// Stream messages (spec 8.4) and the ordering rule every receiver follows (spec 8.5).
package net.painetwork.device

internal const val WIRE_VERSION: String = "0.1"
internal val UPLINK_TYPES: Set<String> = setOf("propose", "forget", "ack", "resync")

/** `msg_` followed by a ULID: 48 bits of time and 80 random bits, in Crockford base32. */
internal fun newMessageId(nowMs: Long): String {
    val out = CharArray(26)
    var t = maxOf(0, nowMs) // a clock before 1970 has no ULID
    for (i in 9 downTo 0) {
        out[i] = CROCKFORD[(t % 32).toInt()]
        t /= 32
    }
    // 16 characters of 5 random bits each. 256 is a multiple of 32, so masking a random byte keeps the distribution uniform.
    randomBytes(16).forEachIndexed { i, byte -> out[10 + i] = CROCKFORD[byte.toInt() and 31] }
    return "msg_" + String(out)
}

internal fun buildMessage(type: String, from: String, to: String, seq: Long, body: JsonObject, signSk: ByteArray, nowMs: Long, id: String? = null, sentAt: String? = null): JsonObject = signObject(
    mapOf("type" to type, "v" to WIRE_VERSION, "from" to from, "to" to to, "id" to (id ?: newMessageId(nowMs)), "seq" to seq, "sent_at" to (sentAt ?: timestamp(nowMs)), "body" to body),
    signSk,
)

internal enum class StreamPlace { DUPLICATE, NEXT, AHEAD }

/** Where a message stands against a stream's position (spec 8.5): [last] is the highest seq processed in order. */
internal fun placeInStream(seq: Long, last: Long): StreamPlace = when {
    seq <= last -> StreamPlace.DUPLICATE
    seq == last + 1 -> StreamPlace.NEXT
    else -> StreamPlace.AHEAD
}
