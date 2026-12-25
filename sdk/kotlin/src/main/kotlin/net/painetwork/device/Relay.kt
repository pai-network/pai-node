// Talking to a relay (spec 8.2).
//
// The relay is not trusted: every response is read with a size cap and
// checked for shape before use, and nothing it returns is believed beyond
// "here are some bytes". What the bytes say is verified end to end by the
// caller.
package net.painetwork.device

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.Call
import okhttp3.Callback
import okhttp3.ConnectionPool
import okhttp3.Dispatcher
import okhttp3.Interceptor
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.Response
import okio.BufferedSink
import java.io.IOException
import java.net.Proxy
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * The relay refused (its HTTP status), or could not be reached, or answered with something unusable (status 0).
 *
 * @property retryAfter Seconds the relay asked the caller to wait, when it said so.
 */
public class RelayException(public val status: Int, message: String, public val retryAfter: Int? = null) : IOException(message)

private fun unreachable() = RelayException(0, "The relay could not be reached.")
private fun unusable() = RelayException(0, "The relay sent an unusable answer.")

// ---- signed requests ----------------------------------------------------------------------

internal fun relaySigningBytes(method: String, target: String, ts: Long, body: ByteArray?): ByteArray =
    utf8("PAI-RELAY/0.1\n${method.uppercase()}\n$target\n$ts\n${b64u(blake2b(body ?: ByteArray(0)))}")

/** `Authorization: PAI-Sig ts=<unix seconds>,sig=<base64url>`, signed by the inbox owner's key. */
internal fun relayAuthHeader(method: String, target: String, body: ByteArray?, signSk: ByteArray, nowMs: Long): String {
    val ts = nowMs / 1000
    return "PAI-Sig ts=$ts,sig=${signBytes(relaySigningBytes(method, target, ts, body), signSk)}"
}

// ---- relay addresses ------------------------------------------------------------------------

// A relay address as this implementation accepts it: https, a host name of plain ASCII labels, an optional port, and
// an optional path of plain segments. The spec's own pattern allows more. Anything outside this grammar would have to
// be rewritten before use (international names, numbers in other bases, "..", percent escapes), and two implementations
// that rewrite differently would disagree about which relay an address names. So such an address is refused instead.
// The other SDKs use the same expression.
private val RELAY_URL = Pattern("""^https://([A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)(?::([0-9]{1,5}))?((?:/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)*)/?$""", short = true) // 256 characters at most, see RelayAddress
private val OPAQUE = Pattern("^[A-Za-z0-9_-]{1,64}$")
private val RETRY = Pattern("^[0-9]{1,9}$")
private val INTERNAL_SUFFIX = Pattern("""(?:^|\.)(?:localhost|local|internal|lan|home|intranet|corp|test|invalid|example)$""")
private val NUMBER_LABEL = Pattern("^(?:[0-9]+|0x[0-9a-f]*)$")
private val DEV_TARGET = Pattern("""^http://(127\.0\.0\.1|localhost|\[::1\])(?::([0-9]{1,5}))?/?$""")

private class RelayAddress(url: String) {
    val host: String
    val origin: String
    val path: String

    init {
        val g = if (url.length <= 256) RELAY_URL.groups(url) else null
        if (g == null) throw RelayException(0, "A relay address is https://, a host name, and optionally a port and a plain path.")
        val port = g[2]?.toInt()
        if (port != null && port !in 1..65535) throw RelayException(0, "The relay address has a port that does not exist.")
        host = g[1]!!.lowercase() // ASCII by the pattern
        origin = "https://$host" + if (port == null || port == 443) "" else ":$port"
        path = g[3]!!
    }
}

/** Checks a relay address and returns it in one form: lower-case host, no default port, no trailing slash. Throws [RelayException] for anything else. */
public fun normalizeRelayUrl(url: String): String = RelayAddress(url).let { it.origin + it.path }

internal fun normalizedOrNull(url: String): String? = try { normalizeRelayUrl(url) } catch (_: RelayException) { null }

/**
 * Whether a relay address taken from an invitation looks like a public host.
 *
 * An invitation names its relay, and whoever answers it makes requests to that host, so it must not point into a
 * private network: hosts that are or end in a number (in any base), single-label names and internal names are refused.
 * This looks at the name only: a public name can still resolve to an internal address.
 */
public fun isPublicRelayHost(url: String): Boolean {
    val host = try { RelayAddress(url).host } catch (_: RelayException) { return false }
    val labels = host.split('.')
    // A host whose last label is a number is read as an IP address by the system's resolver, whatever comes before it.
    return labels.size >= 2 && !NUMBER_LABEL.matches(labels.last()) && !INTERNAL_SUFFIX.matches(host)
}

/**
 * Reads a PAI_RELAY_DEV_MAP value: "https://relay.example=http://127.0.0.1:4725", comma separated.
 *
 * It lets a relay under test run without a certificate. The protocol objects keep the https address; only the
 * connection goes to the loopback address. A target that is not plain HTTP on a loopback address is refused with an
 * [IllegalArgumentException], so this cannot be used to send traffic anywhere else unencrypted. (An Android app also
 * has to allow plain HTTP to that address, in the manifest of its debug build.)
 */
public fun parseDevMap(text: String?): Map<String, String> = (text ?: "").split(',').map { it.trim() }.filter { it.isNotEmpty() }.associate { entry ->
    val at = entry.indexOf('=')
    require(at >= 0) { "PAI_RELAY_DEV_MAP entries have the form https://relay=http://127.0.0.1:port" }
    val target = requireNotNull(DEV_TARGET.groups(entry.substring(at + 1))) { "PAI_RELAY_DEV_MAP may only point at plain HTTP on a loopback address, for example http://127.0.0.1:4725" }
    val relay = requireNotNull(normalizedOrNull(entry.substring(0, at))) { "PAI_RELAY_DEV_MAP names a relay address that is not valid" }
    relay to "http://${target[1]}${target[2]?.let { ":${it.toInt()}" } ?: ""}"
}

// ---- the client -------------------------------------------------------------------------------

/** One message as a relay hands it out. */
public class RelayMessage(public val msgId: String, public val envelope: ByteArray)

/** The requests of spec 8.2 that a device makes. Each throws [RelayException]. */
public interface RelayApi {
    public suspend fun createInbox(inboxId: String, signPk: ByteArray, signSk: ByteArray)
    public suspend fun deleteInbox(inboxId: String, signSk: ByteArray)
    /** Returns the relay's id for the message. */
    public suspend fun deliver(inboxId: String, envelope: ByteArray): String
    public suspend fun fetchMessages(inboxId: String, signSk: ByteArray, limit: Int): List<RelayMessage>
    public suspend fun ack(inboxId: String, signSk: ByteArray, msgIds: List<String>)
    /** Null if nothing is stored under this id. */
    public suspend fun getDrop(lookupId: String): ByteArray?
}

private class Answer(val status: Int, val body: ByteArray = ByteArray(0), val retryAfter: Int? = null)

/**
 * A client for the requests of spec 8.2 that a device needs.
 *
 * Every request has one deadline for the whole exchange, however slowly the relay answers. Redirects are not followed,
 * and proxy settings of the system are not used. Cancelling the coroutine ends the request.
 *
 * @param now A clock in milliseconds since 1970, for tests.
 * @param devMap For a relay under test, see [parseDevMap].
 */
public class RelayClient(url: String, private val now: () -> Long = ::systemClock, devMap: Map<String, String> = emptyMap(), private val timeoutMs: Long = 20_000) : RelayApi {
    private val address = RelayAddress(url)

    /** The relay's address as it appears in certificates and invitations. */
    public val url: String = address.origin + address.path

    // With a dev mapping the connection goes to the loopback target; paths and signatures stay the same.
    private val connectTo = devMap[this.url] ?: address.origin

    private suspend fun request(method: String, path: String, body: ByteArray? = null, signSk: ByteArray? = null, contentType: MediaType? = null, cap: Long = 1024, discard: Boolean = false): Answer {
        val target = address.path + path
        // A host name of plain labels can still be none: the library reads "xn--" and refuses what does not decode.
        val address = (connectTo + target).toHttpUrlOrNull() ?: throw unreachable()
        val request = Request.Builder().url(address).method(method, body?.let { OneShotBody(it, contentType) })
            // Left alone, the client names itself and its version.
            .header("User-Agent", "pai-device")
            .header("Accept-Encoding", "identity")
            .header("Connection", "close")
        if (signSk != null) request.header("Authorization", relayAuthHeader(method, target, body, signSk, now()))
        // Off the caller's dispatcher, so that a test's virtual clock does not end a real request.
        return withContext(Dispatchers.IO) { exchange(http.newCall(request.build()), cap, discard) }
    }

    /**
     * One deadline for the whole exchange: finding the address, connecting, sending and reading. Without it a relay
     * that sends a byte now and then could hold a request open for as long as it liked. The coroutine goes on at the
     * deadline even while the system is still looking up a name, which cannot be interrupted.
     */
    private suspend fun exchange(call: Call, cap: Long, discard: Boolean): Answer {
        val outcome = CompletableDeferred<Answer>()
        try {
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) { outcome.completeExceptionally(unreachable()) }
                override fun onResponse(call: Call, response: Response) {
                    try {
                        outcome.complete(response.use { read(it, cap, discard) })
                    } catch (e: Throwable) {
                        // Cut off, or cancelled, or an answer the library has no exception of its own for. Whatever it is,
                        // it ends here: on this thread it would end the whole app, and the caller would wait for nothing.
                        outcome.completeExceptionally(e as? RelayException ?: unreachable())
                    }
                }
            })
            return withTimeoutOrNull(timeoutMs) { outcome.await() } ?: throw unreachable()
        } finally {
            call.cancel() // closes the connection whatever state it is in, so nothing of a request outlives its deadline
        }
    }

    private fun read(response: Response, cap: Long, discard: Boolean): Answer {
        val status = response.header(STATUS)?.toInt() ?: throw unreachable()
        if (status in 200..299) {
            // Nothing in such an answer is needed: it is not read, so its size cannot matter.
            if (discard) return Answer(status)
            val source = response.body.source()
            if (source.request(cap + 1)) throw RelayException(0, "The relay sent more than it should.")
            return Answer(status, source.readByteArray())
        }
        // A relay does not redirect. One that tries is not followed, and is no use.
        if (status in REDIRECTS) throw unreachable()
        // Whole seconds only, as the spec's relay sends them. Anything else is read as no advice at all, and so is a header sent twice.
        val retry = response.headers("Retry-After").singleOrNull()?.takeIf(RETRY::matches)?.toInt() ?: 0
        return Answer(status, retryAfter = retry.takeIf { it > 0 })
    }

    private fun failure(answer: Answer) = RelayException(answer.status, "The relay answered ${answer.status}.", answer.retryAfter)

    private fun json(body: ByteArray): JsonObject = try { parseJson(body).obj } catch (_: JsonException) { null } ?: throw unusable()

    /** Creates an inbox owned by the key. Repeating the call has no further effect (spec 8.2). */
    override suspend fun createInbox(inboxId: String, signPk: ByteArray, signSk: ByteArray) {
        val answer = request("PUT", "/v1/inboxes/$inboxId", utf8(jsonText(mapOf("owner_pk" to b64u(signPk)))), signSk, JSON, discard = true)
        if (answer.status != 201 && answer.status != 204) throw failure(answer)
    }

    override suspend fun deleteInbox(inboxId: String, signSk: ByteArray) {
        val answer = request("DELETE", "/v1/inboxes/$inboxId", signSk = signSk, discard = true)
        if (answer.status != 204 && answer.status != 404) throw failure(answer)
    }

    /** Delivers one envelope. Unauthenticated: the relay does not learn who sent it. */
    override suspend fun deliver(inboxId: String, envelope: ByteArray): String {
        require(envelope.size in ENVELOPE_SIZES) { "Not an envelope" }
        val answer = request("POST", "/v1/inboxes/$inboxId/messages", envelope, contentType = BYTES)
        if (answer.status != 200 && answer.status != 201) throw failure(answer)
        return json(answer.body)["msg_id"].str?.takeIf(OPAQUE::matches) ?: throw unusable()
    }

    /** Fetches waiting messages in arrival order. Entries the relay made up badly are dropped here. */
    override suspend fun fetchMessages(inboxId: String, signSk: ByteArray, limit: Int): List<RelayMessage> {
        val count = limit.coerceIn(1, 50)
        val cap = count * ((ENVELOPE_SIZES.last() * 4L + 2) / 3 + 512) + 1024
        val answer = request("GET", "/v1/inboxes/$inboxId/messages?limit=$count", signSk = signSk, cap = cap)
        if (answer.status != 200) throw failure(answer)
        val listed = json(answer.body)["messages"].list ?: throw unusable()
        return listed.take(count).mapNotNull { raw ->
            val entry = raw.obj ?: return@mapNotNull null
            val msgId = entry["msg_id"].str?.takeIf(OPAQUE::matches) ?: return@mapNotNull null
            entry["cursor"].str?.takeIf(OPAQUE::matches) ?: return@mapNotNull null
            RelayMessage(msgId, entry["envelope"].str?.let(::fromB64u) ?: return@mapNotNull null)
        }
    }

    /** Tells the relay which messages were stored or processed. It deletes them (spec 8.2). */
    override suspend fun ack(inboxId: String, signSk: ByteArray, msgIds: List<String>) {
        for (ids in msgIds.chunked(500)) {
            val answer = request("POST", "/v1/inboxes/$inboxId/acks", utf8(jsonText(mapOf("msg_ids" to ids))), signSk, JSON, discard = true)
            if (answer.status != 200 && answer.status != 204) throw failure(answer)
        }
    }

    /** Fetches a pairing-code drop, or null if none is stored under this id. */
    override suspend fun getDrop(lookupId: String): ByteArray? {
        val answer = request("GET", "/v1/drops/$lookupId", cap = DROP_MAX_BYTES.toLong())
        if (answer.status == 404) return null
        if (answer.status != 200) throw failure(answer)
        return answer.body
    }

    /** A body the client sends at most once by itself. Sending again is decided above, where it is known what that means. */
    private class OneShotBody(private val bytes: ByteArray, private val type: MediaType?) : RequestBody() {
        override fun contentType(): MediaType? = type
        override fun contentLength(): Long = bytes.size.toLong()
        override fun isOneShot(): Boolean = true
        override fun writeTo(sink: BufferedSink) { sink.write(bytes) }
    }

    private companion object {
        val JSON = "application/json".toMediaType()
        val BYTES = "application/octet-stream".toMediaType()
        val REDIRECTS = setOf(301, 302, 303, 307, 308)
        const val STATUS = "PAI-Relay-Status"

        /**
         * Hides the status from the library, which acts on some by itself: it repeats a request answered with 503 and
         * "Retry-After: 0", and fails on a 407. What an answer means is decided here only. A header of this name that
         * the relay sent is replaced.
         */
        val plainAnswers = Interceptor { chain -> chain.proceed(chain.request()).let { it.newBuilder().code(200).header(STATUS, it.code.toString()).build() } }

        private fun relayThread(work: Runnable) = Thread(work, "pai-device relay").apply {
            isDaemon = true
            // The library reports a failure it did not expect to the call, and then throws it again on this thread, where it would end the app.
            setUncaughtExceptionHandler { _, _ -> }
        }

        /**
         * One for all relays. It keeps no cookies, no cache and no connections: a phone cuts the connections of an app
         * it puts to sleep, and a request sent on a dead one fails without having been sent. Its own time limits are
         * off, because [exchange] has one for the whole. Its threads do not keep a program running.
         */
        val http: OkHttpClient by lazy {
            OkHttpClient.Builder()
                .proxy(Proxy.NO_PROXY)
                .addNetworkInterceptor(plainAnswers)
                .followRedirects(false)
                .followSslRedirects(false)
                .retryOnConnectionFailure(false)
                .connectTimeout(0, TimeUnit.MILLISECONDS)
                .readTimeout(0, TimeUnit.MILLISECONDS)
                .writeTimeout(0, TimeUnit.MILLISECONDS)
                .connectionPool(ConnectionPool(0, 1, TimeUnit.MILLISECONDS))
                .dispatcher(Dispatcher(Executors.newCachedThreadPool(::relayThread)).apply {
                    // For a service with many end points: a relay that does not answer holds up its own requests, and not those to others.
                    maxRequests = 512
                    maxRequestsPerHost = 64
                })
                .build()
        }
    }
}
