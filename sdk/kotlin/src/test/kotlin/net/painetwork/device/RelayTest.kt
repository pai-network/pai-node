// The relay client against servers that misbehave. A relay is not trusted, so
// none of this may hang or crash a product.
//
// A port of sdk/swift/Tests/PaiDeviceTests/RelayTests.swift. That the system's
// proxy settings are not used, which Swift cannot test, is from
// sdk/dart/test/relay_test.dart.
package net.painetwork.device

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.InetAddress
import java.net.ProxySelector
import java.net.ServerSocket
import java.net.Socket
import java.net.URI
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

private val INBOX = "ibx_" + "0".repeat(26)
private const val FIXED_NOW = 1_796_000_000_000L

/** One accepted connection, written to without caring whether the client is still there. */
private class Connection(private val socket: Socket) {
    fun send(bytes: ByteArray): Boolean = try {
        socket.getOutputStream().write(bytes)
        true
    } catch (_: IOException) {
        false
    }

    fun send(text: String) = send(text.encodeToByteArray())

    /** Reads the request and returns its head. Its body is read too: closing a connection with something unread in it can take the answer back. */
    fun head(): String {
        val data = ByteArrayOutputStream()
        val input = socket.getInputStream()
        try {
            while (!data.toString("UTF-8").endsWith("\r\n\r\n")) data.write(input.read().also { if (it < 0) return data.toString("UTF-8") })
            val head = data.toString("UTF-8")
            repeat(Regex("(?i)content-length: ([0-9]+)").find(head)?.groupValues?.get(1)?.toInt() ?: 0) { input.read() }
        } catch (_: IOException) {}
        return data.toString("UTF-8")
    }

    /** Returns when the client has closed the connection. */
    fun awaitEnd() { try { while (socket.getInputStream().read() >= 0) {} } catch (_: IOException) {} }

    fun close() = try { socket.close() } catch (_: IOException) {}
}

/** Answers each connection, on a thread of its own, with whatever [respond] writes. With [reads] false it accepts connections and takes no further notice of them. */
private class Server(reads: Boolean = true, respond: (Connection, Server) -> Unit) {
    private val listener = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    private val connections = ConcurrentLinkedQueue<Connection>()
    val port = listener.localPort
    val requests = CopyOnWriteArrayList<String>()
    /** Opened when the test is over: what a responder that never answers waits for. */
    val closed = CountDownLatch(1)

    init {
        thread(isDaemon = true) {
            while (true) {
                val connection = Connection(try { listener.accept() } catch (_: IOException) { return@thread })
                connections.add(connection)
                if (reads) thread(isDaemon = true) {
                    requests.add(connection.head())
                    respond(connection, this)
                    connection.close()
                }
            }
        }
    }

    fun stop() {
        closed.countDown()
        listener.close()
        connections.forEach { it.close() }
    }
}

private fun http(status: Int, body: String = "", headers: List<String> = emptyList()): ByteArray =
    ((listOf("HTTP/1.1 $status X", "Content-Length: ${body.encodeToByteArray().size}", "Connection: close") + headers).joinToString("\r\n") + "\r\n\r\n" + body).encodeToByteArray()

/** Started by a test below in a process whose settings name a proxy: fetches once from the relay on the given port, and says how it went. */
internal object FetchTool {
    @JvmStatic
    fun main(args: Array<String>) = runBlocking<Unit> {
        val address = "http://127.0.0.1:${args[0]}"
        // What any other client in this process would use, so that it is sure the settings are in force.
        println("the setting is ${ProxySelector.getDefault().select(URI(address))}")
        val relay = RelayClient(RELAY_URL, devMap = mapOf(RELAY_URL to address), timeoutMs = 5000)
        println(try { "fetched ${relay.fetchMessages(INBOX, newSigningKey().secretKey, 20).size}" } catch (e: RelayException) { "failed ${e.status}" })
    }
}

class RelayTest {
    private val servers = ArrayList<Server>()
    private val key = newSigningKey()

    @AfterTest
    fun tearDown() = servers.forEach { it.stop() }

    private fun serve(reads: Boolean = true, respond: (Connection, Server) -> Unit): Server = Server(reads, respond).also { servers.add(it) }

    private fun client(timeoutMs: Long = 2000, reads: Boolean = true, respond: (Connection, Server) -> Unit): Pair<RelayClient, Server> {
        val server = serve(reads, respond)
        return RelayClient(RELAY_URL, now = { FIXED_NOW }, devMap = mapOf(RELAY_URL to "http://127.0.0.1:${server.port}"), timeoutMs = timeoutMs) to server
    }

    private fun answering(raw: ByteArray): RelayClient = client { connection, _ -> connection.send(raw) }.first

    /** A port that was open a moment ago, so that nobody listens there. */
    private fun clientOfNobody(): RelayClient {
        val server = Server { _, _ -> }
        server.stop()
        return RelayClient(RELAY_URL, devMap = mapOf(RELAY_URL to "http://127.0.0.1:${server.port}"), timeoutMs = 2000)
    }

    private suspend fun fetch(relay: RelayClient, limit: Int = 20) = relay.fetchMessages(INBOX, key.secretKey, limit)

    private inline fun failure(why: String = "", work: () -> Unit): RelayException {
        try {
            work()
        } catch (e: RelayException) {
            return e
        } catch (e: Exception) {
            throw AssertionError("$e: $why", e)
        }
        throw AssertionError("nothing was thrown: $why")
    }

    private fun assertUnreachable(error: Throwable, why: String = "") {
        assertTrue(error is RelayException, "$error $why")
        assertEquals(listOf(0, "The relay could not be reached.", null), listOf(error.status, error.message, error.retryAfter), why)
    }

    private inline fun milliseconds(work: () -> Unit): Long {
        val started = System.nanoTime()
        work()
        return (System.nanoTime() - started) / 1_000_000
    }

    private suspend fun assertTimeout(relay: RelayClient, range: LongRange) {
        val took = milliseconds { assertEquals(0, failure { fetch(relay) }.status) }
        assertTrue(took in range, "$took ms")
    }

    @Test
    fun oneDeadlineForTheWholeAnswerHoweverSlowlyItTrickles() = runBlocking<Unit> {
        val (relay, _) = client(timeoutMs = 600) { connection, _ ->
            connection.send("HTTP/1.1 200 OK\r\nContent-Length: 100000\r\n\r\n")
            for (i in 0 until 200) {
                if (!connection.send(" ")) break
                Thread.sleep(100)
            }
        }
        assertTimeout(relay, 500L..2500L) // each byte did not start the clock again
    }

    @Test
    fun aServerThatAcceptsTheConnectionAndNeverAnswers() = runBlocking<Unit> {
        val (relay, server) = client(timeoutMs = 500, reads = false) { _, _ -> }
        assertTimeout(relay, 400L..2500L)
        assertEquals(emptyList(), server.requests.toList())
    }

    @Test
    fun anAnswerThatTricklesFromItsFirstByte() = runBlocking<Unit> {
        val (relay, _) = client(timeoutMs = 500) { connection, _ ->
            for (byte in "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nX-Padding: ${"p".repeat(200)}\r\n") {
                if (!connection.send("$byte")) break
                Thread.sleep(100)
            }
        }
        assertTimeout(relay, 400L..2500L)
    }

    @Test
    fun aServerThatReadsTheRequestAndSaysNothing() = runBlocking<Unit> {
        val (relay, server) = client(timeoutMs = 500) { _, server -> server.closed.await() }
        val took = milliseconds { assertEquals(0, failure { relay.getDrop("x".repeat(43)) }.status) }
        assertTrue(took < 2500, "$took ms")
        assertEquals(1, server.requests.size)
    }

    @Test
    fun nobodyListens() = runBlocking<Unit> {
        val relay = clientOfNobody()
        assertUnreachable(failure { fetch(relay) })
    }

    /** An app cancels a call when its screen goes away. The request ends then, not at its deadline. */
    @Test
    fun aCancelledCallEndsItsRequest() = runBlocking<Unit> {
        val ended = CountDownLatch(1)
        val (relay, server) = client(timeoutMs = 20_000) { connection, _ ->
            connection.awaitEnd()
            ended.countDown()
        }
        val took = milliseconds {
            val call = async(Dispatchers.Default) { fetch(relay) }
            withTimeout(10_000) { while (server.requests.isEmpty()) delay(10) }
            call.cancel()
            // In Kotlin a cancelled call says that it was cancelled, and not that the relay is out of reach.
            assertThrows<CancellationException> { call.await() }
            assertTrue(ended.await(2, TimeUnit.SECONDS), "the connection is still open")
            // One that is cancelled before it began ends as well, and sends nothing.
            val early = async(Dispatchers.Default) {
                cancel()
                fetch(relay)
            }
            assertThrows<CancellationException> { early.await() }
        }
        assertTrue(took < 3000, "$took ms")
        assertEquals(1, server.requests.size)
    }

    /**
     * Whatever the request is doing when its call is cancelled, it ends, and in one of two ways: as cancelled, or as
     * "unreachable" if that came first. Nothing may be thrown on a thread of the HTTP library either: an exception nobody
     * catches ends the whole app on Android.
     */
    @Test
    fun aCallCancelledAtAnyMomentEndsItsRequest() = runBlocking<Unit> {
        val uncaught = ConcurrentLinkedQueue<Throwable>()
        val before = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { _, e -> uncaught.add(e) }
        // Not children of the test: one that fails must not take the others with it.
        val scope = CoroutineScope(Dispatchers.Default + SupervisorJob())
        try {
            // Nobody listens there, so a request costs next to nothing: what counts is how it begins.
            val relay = clientOfNobody()
            var cancelled = 0
            for (round in 0 until 3000) {
                val requests = List(4) { scope.async { fetch(relay) } }
                // The moment that matters is right after a request began. It moves through that time in small steps.
                val until = System.nanoTime() + round % 100 * 4000
                while (System.nanoTime() < until) {}
                requests.forEach { it.cancel() }
                for (request in requests) {
                    try {
                        withTimeout(10_000) { request.join() }
                        request.await()
                        throw AssertionError("nothing was thrown")
                    } catch (_: CancellationException) {
                        assertTrue(request.isCompleted, "round $round: a request did not end")
                        cancelled++
                    } catch (e: Exception) {
                        assertUnreachable(e, "round $round")
                    }
                }
            }
            assertTrue(cancelled > 1000, "only $cancelled calls were cancelled in time to show anything")
            // The client is as good as new.
            val (other, _) = client { connection, _ -> connection.send(http(200, """{"messages":[]}""")) }
            assertEquals(0, fetch(other).size)
        } finally {
            scope.cancel()
            Thread.setDefaultUncaughtExceptionHandler(before)
        }
        assertEquals(emptyList(), uncaught.toList())
    }

    /** Reading an answer must be quick for anything a relay can send. */
    @Test
    fun aLargeAnswerOfRubbishIsReadQuickly() = runBlocking<Unit> {
        for (rubbish in listOf("1", "[]", """{"a":1}""")) {
            val items = List(1_500_000 / (rubbish.length + 1)) { rubbish }.joinToString(",")
            val (relay, _) = client(timeoutMs = 20_000) { connection, _ -> connection.send(http(200, """{"messages":[$items]}""")) }
            val took = milliseconds { assertEquals(0, fetch(relay).size) }
            assertTrue(took < 10_000, "$rubbish: $took ms")
        }
    }

    @Test
    fun answersNobodyReadsMayBeOfAnySize() = runBlocking<Unit> {
        val large = "x".repeat(100_000)
        answering(http(200, large)).ack(INBOX, key.secretKey, listOf("m1"))
        answering(http(201, large)).createInbox(INBOX, key.publicKey, key.secretKey)
        answering(http(204)).createInbox(INBOX, key.publicKey, key.secretKey)
        answering(http(404, large)).deleteInbox(INBOX, key.secretKey)
    }

    @Test
    fun answersThatAreNotHttpOrNotWhatWasAskedFor() = runBlocking<Unit> {
        val answers = listOf(
            "not HTTP at all" to "SSH-2.0-OpenSSH\r\n\r\n".encodeToByteArray(),
            "a status that is not a number" to "HTTP/1.1 abc OK\r\n\r\n".encodeToByteArray(),
            "nothing" to ByteArray(0),
            "not JSON" to http(200, "<html>"),
            "JSON of the wrong shape" to http(200, "[1,2]"),
            "a list that is not one" to http(200, """{"messages":{"a":1}}"""),
            "bytes that are not text" to "HTTP/1.1 200 X\r\nContent-Length: 2\r\n\r\n".encodeToByteArray() + byteArrayOf(-1, -2),
            "a length below zero" to "HTTP/1.1 200 X\r\nContent-Length: -5\r\n\r\n{}".encodeToByteArray(),
            "a length that is no number" to "HTTP/1.1 200 X\r\nContent-Length: 99999999999999999999\r\n\r\n{}".encodeToByteArray(),
            "less than it promised" to "HTTP/1.1 200 X\r\nContent-Length: 90\r\n\r\n{\"messages\":[]}".encodeToByteArray(),
        )
        for ((why, raw) in answers) assertEquals(0, failure(why) { fetch(answering(raw)) }.status, why)
    }

    @Test
    fun aRedirectIsNotFollowed() = runBlocking<Unit> {
        val elsewhere = serve { connection, _ -> connection.send(http(200, """{"messages":[]}""")) }
        for (status in listOf(301, 302, 307, 308)) {
            val relay = answering(http(status, "", listOf("Location: http://127.0.0.1:${elsewhere.port}/v1/inboxes/$INBOX/messages")))
            assertEquals(0, failure("$status") { fetch(relay) }.status, "$status")
        }
        assertEquals(emptyList(), elsewhere.requests.toList(), "nothing was sent to where the redirect pointed")
    }

    /** The library underneath acts on some of these by itself. What an answer means is for the caller to decide. */
    @Test
    fun aRefusalOfAnyKindIsReportedWithItsStatus() = runBlocking<Unit> {
        val headers = listOf("Retry-After: 0", "PAI-Relay-Status: 200", "Proxy-Authenticate: Basic realm=\"x\"", "WWW-Authenticate: Basic realm=\"x\"")
        for (status in listOf(300, 304, 400, 401, 407, 408, 410, 421, 500, 503, 599)) {
            val (relay, server) = client { connection, _ -> connection.send(http(status, "", headers)) }
            assertEquals(status, failure("$status") { fetch(relay) }.status, "$status")
            assertEquals(1, server.requests.size, "$status: asked more than once")
        }
        assertEquals(emptyList(), fetch(answering(http(200, """{"messages":[]}""", listOf("PAI-Relay-Status: 500")))))
    }

    /** A name of plain labels passes every rule for relays and can still be one the library will not read. */
    @Test
    fun aHostNameThatDoesNotDecodeIsARelayThatCannotBeReached() = runBlocking<Unit> {
        for (host in listOf("xn--0.com", "xn--a-0.example.com")) assertUnreachable(failure(host) { fetch(RelayClient("https://$host", timeoutMs = 2000)) }, host)
    }

    @Test
    fun noMoreIsReadThanAnAnswerCanHold() = runBlocking<Unit> {
        assertEquals(0, failure { answering(http(200, "x".repeat(100_000))).getDrop("x".repeat(43)) }.status)
        assertEquals(0, failure { answering(http(201, """{"msg_id":"${"a".repeat(5000)}"}""")).deliver(INBOX, ByteArray(1072)) }.status)
        // One of the right size is read, so it is the size that was refused.
        assertContentEquals("x".repeat(DROP_MAX_BYTES).encodeToByteArray(), answering(http(200, "x".repeat(DROP_MAX_BYTES))).getDrop("x".repeat(43)))
        assertEquals("a".repeat(64), answering(http(201, """{"msg_id":"${"a".repeat(64)}"}""")).deliver(INBOX, ByteArray(1072)))
    }

    @Test
    fun anAnswerNestedAbsurdlyDeepDoesNoHarm() = runBlocking<Unit> {
        val deep = "[".repeat(50000) + "]".repeat(50000)
        assertEquals(0, failure { fetch(answering(http(200, """{"messages":$deep}"""))) }.status)
    }

    @Test
    fun retryAfterIsASmallWholeNumberOrNothing() = runBlocking<Unit> {
        val cases = listOf("30" to 30, "0" to null, "-5" to null, "1e9" to null, "abc" to null, "٣٠" to null, "9999999999" to null, " 7 " to 7, "" to null, "Wed, 21 Oct 2026 07:28:00 GMT" to null)
        for ((sent, expected) in cases) {
            val error = failure(sent) { fetch(answering(http(429, "", if (sent.isEmpty()) emptyList() else listOf("Retry-After: $sent")))) }
            assertEquals(429, error.status, sent)
            assertEquals(expected, error.retryAfter, sent)
        }
        // Sent twice, it says nothing that can be relied on, and the refusal is still the refusal it was.
        for (status in listOf(429, 404)) {
            val error = failure { fetch(answering(http(status, "", listOf("Retry-After: 5", "Retry-After: 9")))) }
            assertEquals(status, error.status)
            assertNull(error.retryAfter)
        }
    }

    @Test
    fun entriesARelayMadeUpBadlyAreDroppedOneByOne() = runBlocking<Unit> {
        val good = b64u(ByteArray(1072))
        val relay = answering(
            http(
                200,
                """{"messages":[{"msg_id":"m1","cursor":"c1","envelope":"$good"},{"msg_id":"m2","envelope":"$good"},{"msg_id":"bad id","cursor":"c","envelope":"$good"},""" +
                    """{"msg_id":"m4","cursor":"c4","envelope":"not base64!"},7,{"msg_id":5,"cursor":"c","envelope":"$good"}]}""",
            ),
        )
        val messages = fetch(relay)
        assertEquals(listOf("m1"), messages.map { it.msgId })
        assertContentEquals(ByteArray(1072), messages.single().envelope)
    }

    @Test
    fun requestsAreSignedForThePathUnderTheRelayPrefix() = runBlocking<Unit> {
        val server = serve { connection, _ -> connection.send(http(200, """{"messages":[]}""")) }
        val under = "$RELAY_URL/pai"
        val relay = RelayClient(under, now = { FIXED_NOW }, devMap = mapOf(under to "http://127.0.0.1:${server.port}"))
        assertEquals(0, fetch(relay, limit = 5).size)
        val head = server.requests[0].split("\r\n")
        val target = "/pai/v1/inboxes/$INBOX/messages?limit=5"
        assertEquals("GET $target HTTP/1.1", head[0])
        val line = head.first { it.lowercase().startsWith("authorization:") }
        val (ts, sig) = line.substringAfter("ts=").split(",sig=")
        assertEquals("1796000000", ts)
        assertTrue(verify(fromB64u(sig)!!, relaySigningBytes("GET", target, 1_796_000_000, null), key.publicKey))
        // The relay is told nothing about the phone, its owner's languages or the app.
        val headers = head.drop(1).filter { it.isNotEmpty() && it != line }.map { it.lowercase() }.toSet()
        assertEquals(setOf("host: 127.0.0.1:${server.port}", "accept-encoding: identity", "user-agent: pai-device", "connection: close"), headers)
    }

    /** The settings are read once and for the whole process, so the fetch is made by a second one that is started with them. */
    @Test(timeout = 60_000)
    fun proxySettingsOfTheSystemAreNotUsed() = runBlocking<Unit> {
        val classPath = classPathOrSkip()
        val proxy = serve { connection, _ -> connection.send(http(200, """{"messages":[]}""")) }
        val relay = serve { connection, _ -> connection.send(http(200, """{"messages":[]}""")) }
        // Without the empty list, Java would leave out the loopback address by itself.
        val options = listOf("http", "https").flatMap { listOf("-D$it.proxyHost=127.0.0.1", "-D$it.proxyPort=${proxy.port}") } + "-Dhttp.nonProxyHosts="
        val process = startJava(classPath, FetchTool::class.java, listOf("${relay.port}"), options)
        val said = process.inputStream.bufferedReader().use { it.readText() }
        assertTrue(Regex("the setting is .*HTTP @ .*127\\.0\\.0\\.1.*:${proxy.port}").containsMatchIn(said), said)
        assertTrue("fetched 0" in said.lines(), said)
        assertEquals(emptyList(), proxy.requests.toList())
        assertEquals(1, relay.requests.size)
    }
}
