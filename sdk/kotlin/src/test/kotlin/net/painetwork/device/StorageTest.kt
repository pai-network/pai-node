// The file storage: one state per file, durable, and never overwritten by a
// stale copy.
//
// A port of sdk/swift/Tests/PaiDeviceTests/StorageTests.swift. Not ported: that
// the file is left out of backups. On Android that is decided by the folder the
// app chooses, or its manifest.
package net.painetwork.device

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import org.junit.Assume
import java.io.File
import java.nio.file.Files
import java.nio.file.attribute.PosixFilePermissions
import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

private fun state(text: String) = text.encodeToByteArray()

/** Whether the bytes are somewhere in these. */
private fun ByteArray.holds(part: ByteArray) = asList().windowed(part.size).any { it == part.asList() }

/** The class path of this test run, for a second process. It is not set on Android, where there is no `java` to start. */
internal fun classPathOrSkip(): String {
    val classPath = System.getProperty("pai.classpath")
    Assume.assumeTrue("needs the class path of the tests (pai.classpath) for a second process", classPath != null)
    return classPath!!
}

/** A second process of this Java, running the `main` of a class of these tests. */
internal fun startJava(classPath: String, main: Class<*>, arguments: List<String>, options: List<String> = emptyList()): Process =
    ProcessBuilder(listOf(File(System.getProperty("java.home"), "bin/java").path, "-Xmx128m") + options + listOf("-cp", classPath, main.name) + arguments).redirectErrorStream(true).start()

/**
 * One of several writers started by a test below, each a process of its own. Each line on standard input is
 * "<revision> <time in ms>": at that moment two threads of the process try to save that revision to the file it was
 * given, and it answers for both, "won" or "stale".
 */
internal object SaveTool {
    @JvmStatic
    fun main(args: Array<String>) = runBlocking<Unit> {
        val (path, name) = args
        fun say(text: String) {
            println(text)
            System.out.flush()
        }
        say("ready")
        while (true) {
            val (rev, at) = (readlnOrNull() ?: break).split(' ').map { it.toLong() }
            val outcomes = List(2) { thread ->
                async(Dispatchers.IO) {
                    // Spinning, not sleeping: all writers should reach the save within the same fraction of a millisecond.
                    while (System.currentTimeMillis() < at) {}
                    try {
                        FileStorage(File(path)).save(state("""{"rev":$rev,"by":"$name.$thread"}"""), rev)
                        "won"
                    } catch (_: StaleStateException) {
                        "stale"
                    } catch (e: Exception) {
                        "$e"
                    }
                }
            }
            say(outcomes.awaitAll().joinToString(","))
        }
    }
}

private class Writer(classPath: String, file: File, val name: String) {
    private val process = startJava(classPath, SaveTool::class.java, listOf(file.path, name))
    private val answers = process.inputStream.bufferedReader()
    private val orders = process.outputStream.bufferedWriter()

    fun answer(): String = answers.readLine() ?: error("Writer $name ended early.")

    /** Anything Java prints before the program runs is passed over. */
    fun awaitReady() { while (answer() != "ready") {} }

    fun save(rev: Long, atMs: Long) {
        orders.write("$rev $atMs\n")
        orders.flush()
    }

    fun stop() {
        orders.close()
        if (!process.waitFor(5, TimeUnit.SECONDS)) process.destroyForcibly()
    }
}

class StorageTest {
    private lateinit var folder: File
    private lateinit var file: File

    @BeforeTest
    fun setUp() {
        folder = Files.createTempDirectory("pai-kotlin-storage-").toFile()
        file = File(folder, "users/u1/state.json")
    }

    @AfterTest
    fun tearDown() { folder.deleteRecursively() }

    private suspend fun assertHolds(text: String, storage: FileStorage) = assertEquals(text, storage.load()?.decodeToString())

    private fun mode(file: File) = PosixFilePermissions.toString(Files.getPosixFilePermissions(file.toPath()))

    @Test
    fun makesItsFolderAndKeepsTheFilePrivate() = runBlocking<Unit> {
        val storage = FileStorage(file)
        assertNull(storage.load())
        for (rev in 1L..2L) {
            storage.save(state("""{"rev":$rev,"name":"é"}"""), rev)
            assertHolds("""{"rev":$rev,"name":"é"}""", storage)
            assertEquals("rw-------", mode(file))
            assertEquals("rwx------", mode(file.parentFile!!))
        }
        assertEquals(listOf("state.json", "state.json.lock"), file.parentFile!!.list()!!.sorted())
    }

    @Test
    fun acceptsOnlyTheNextRevision() = runBlocking<Unit> {
        val first = FileStorage(file)
        val second = FileStorage(file)
        first.save(state("""{"rev":1}"""), 1)
        first.save(state("""{"rev":2}"""), 2)
        for (stale in listOf(2L, 1L, 4L, 0L)) assertFailsWith<StaleStateException>("$stale") { second.save(state("""{"rev":$stale,"old":1}"""), stale) }
        assertHolds("""{"rev":2}""", second)
        second.save(state("""{"rev":3}"""), 3)
        assertHolds("""{"rev":3}""", first)
    }

    /** Several writers of one process, on threads of their own. Two of them name the file in another way. */
    @Test
    fun ofSeveralWritersAtOnceExactlyOneWinsEachRevision() = runBlocking<Unit> {
        FileStorage(file).save(state("""{"rev":1}"""), 1)
        val same = File(folder, "users/../users/u1/state.json")
        for (rev in 2L until 42L) {
            val winners = List(4) { i ->
                async(Dispatchers.IO) {
                    val text = """{"rev":$rev,"by":$i}"""
                    unless<StaleStateException, _> {
                        FileStorage(if (i < 2) file else same).save(state(text), rev)
                        text
                    }
                }
            }.awaitAll().filterNotNull()
            assertEquals(1, winners.size, "revision $rev")
            assertHolds(winners[0], FileStorage(file))
        }
    }

    /**
     * The lock is there for processes, so here the writers are processes. Each is told the moment to save. Each has two
     * threads that do: the system gives a lock to a process, and takes it away when any of its threads closes the file.
     */
    @Test(timeout = 90_000)
    fun ofSeveralProcessesAtOnceExactlyOneWinsEachRevision() = runBlocking<Unit> {
        val classPath = classPathOrSkip()
        FileStorage(file).save(state("""{"rev":1,"by":"start"}"""), 1)
        val writers = ArrayList<Writer>()
        try {
            repeat(4) { writers.add(Writer(classPath, file, "w$it")) }
            writers.forEach { it.awaitReady() }
            for (rev in 2L until 42L) {
                val at = System.currentTimeMillis() + 20
                writers.forEach { it.save(rev, at) }
                val outcomes = writers.flatMap { writer -> writer.answer().split(',').mapIndexed { thread, outcome -> "${writer.name}.$thread" to outcome } }
                assertTrue(outcomes.size == 8 && outcomes.all { it.second == "won" || it.second == "stale" }, "revision $rev: $outcomes")
                val winners = outcomes.filter { it.second == "won" }
                assertEquals(1, winners.size, "revision $rev: $outcomes")
                assertHolds("""{"rev":$rev,"by":"${winners[0].first}"}""", FileStorage(file))
            }
        } finally {
            writers.forEach { it.stop() }
        }
    }

    @Test
    fun aSaveThatFailsWhileWritingLeavesTheOldStateWhole() = runBlocking<Unit> {
        val storage = FileStorage(file)
        storage.save(state("""{"rev":1,"keep":true}"""), 1)
        // The file a save writes beside the state cannot be made, because a folder already has its name.
        val inTheWay = File("$file.0.tmp")
        assertTrue(inTheWay.mkdir())
        assertFailsWith<java.nio.file.FileAlreadyExistsException> { storage.save(state("""{"rev":2}"""), 2) }
        assertHolds("""{"rev":1,"keep":true}""", storage)
        assertTrue(inTheWay.delete())
        storage.save(state("""{"rev":2}"""), 2)
        assertHolds("""{"rev":2}""", storage)
    }

    @Test
    fun aHalfWrittenCopyOfAProcessThatDiedIsRemoved() = runBlocking<Unit> {
        val storage = FileStorage(file)
        storage.save(state("""{"rev":1}"""), 1)
        // The second is what this SDK leaves, the first what another version of it might.
        val left = listOf(File("$file.99999.tmp"), File("$file.0.tmp"))
        left.forEach { it.writeText("keys") }
        // Another user's state, whose name begins the same way: that one is being written at this moment.
        val others = File("$file.smith.99999.tmp")
        others.writeText("keys")
        storage.save(state("""{"rev":2}"""), 2)
        left.forEach { assertFalse(it.exists(), it.name) }
        assertTrue(others.exists())
    }

    @Test
    fun aStateWithoutARevisionCountsAsRevisionZero() = runBlocking<Unit> {
        file.parentFile!!.mkdirs()
        file.writeText("""{"events":[]}""")
        assertFailsWith<StaleStateException> { FileStorage(file).save(state("""{"rev":2}"""), 2) }
        FileStorage(file).save(state("""{"rev":1}"""), 1)
        assertHolds("""{"rev":1}""", FileStorage(file))
    }

    @Test
    fun aRevisionInsideTheStateIsNotTheStates() = runBlocking<Unit> {
        file.parentFile!!.mkdirs()
        file.writeText("""{"cache":{"rev":8,"m":{"rev":9}},"rev":3,"events":[{"rev":7}]}""")
        for (wrong in listOf(1L, 3L, 8L, 9L, 10L)) assertFailsWith<StaleStateException>("$wrong") { FileStorage(file).save(state("""{"rev":$wrong}"""), wrong) }
        FileStorage(file).save(state("""{"rev":4}"""), 4)
    }

    @Test
    fun aFileThatIsNotAStateIsNotOverwritten() = runBlocking<Unit> {
        file.parentFile!!.mkdirs()
        for (text in listOf("not a state", "", "[]", """{"rev":"1"}""")) {
            file.writeText(text)
            assertFailsWith<Exception>(text) { FileStorage(file).save(state("""{"rev":1}"""), 1) }
            assertEquals(text, file.readText())
        }
    }

    // ---- with a key --------------------------------------------------------------------------------

    @Test
    fun aSealedFileShowsNothingOfTheStateAndReadsBackWithTheKey() = runBlocking<Unit> {
        val key = randomBytes(32)
        val storage = FileStorage(file, key)
        assertNull(storage.load())
        storage.save(state("""{"rev":1,"content":"Prefers oat milk."}"""), 1)
        val raw = file.readBytes()
        assertFalse(raw.holds(state("oat milk")))
        assertFalse(raw.holds(state("rev")))
        assertHolds("""{"rev":1,"content":"Prefers oat milk."}""", FileStorage(file, key))
        // The same state is never written as the same bytes twice.
        storage.save(state("""{"rev":2,"content":"Prefers oat milk."}"""), 2)
        assertFalse(file.readBytes().copyOfRange(19, 43).contentEquals(raw.copyOfRange(19, 43)))
        // The rule about revisions holds as it does without a key.
        assertFailsWith<StaleStateException> { storage.save(state("""{"rev":2}"""), 2) }
        assertHolds("""{"rev":2,"content":"Prefers oat milk."}""", storage)
    }

    @Test
    fun anotherKeyAChangedFileAndAFileThatWasNeverSealedAreRefusedAndLeftAsTheyAre() = runBlocking<Unit> {
        val key = randomBytes(32)
        FileStorage(file, key).save(state("""{"rev":1}"""), 1)
        val sealed = file.readBytes()
        val other = FileStorage(file, randomBytes(32))
        assertFailsWith<SealedStateException> { other.load() }
        assertFailsWith<SealedStateException> { other.save(state("""{"rev":2}"""), 2) }
        assertContentEquals(sealed, file.readBytes())
        // Without a key it says so too, and does not hand out bytes that are no state.
        assertFailsWith<SealedStateException> { FileStorage(file).load() }
        assertFailsWith<SealedStateException> { FileStorage(file).save(state("""{"rev":2}"""), 2) }
        assertContentEquals(sealed, file.readBytes())
        for (at in listOf(0, 20, sealed.size - 1)) {
            file.writeBytes(sealed.copyOf().also { it[at] = (it[at].toInt() xor 1).toByte() })
            assertFailsWith<SealedStateException>("byte $at changed") { FileStorage(file, key).load() }
        }
        for (bytes in listOf(ByteArray(0), sealed.copyOf(30), state("""{"rev":1}"""))) {
            file.writeBytes(bytes)
            assertFailsWith<SealedStateException>("${bytes.size} bytes") { FileStorage(file, key).load() }
        }
        for (size in listOf(0, 16, 31, 33)) assertFailsWith<IllegalArgumentException>("$size bytes") { FileStorage(file, ByteArray(size)) }
    }

    // ---- particular to Kotlin -------------------------------------------------------------------------

    /** An array can be changed by whoever holds it. An app does well to wipe its key once it has given it. */
    @Test
    fun whatTheCallerDoesWithItsArraysAfterwardsChangesNothing() = runBlocking<Unit> {
        val key = randomBytes(32)
        val given = key.copyOf()
        val storage = FileStorage(file, given)
        given.fill(0)
        storage.save(state("""{"rev":1}"""), 1)
        assertHolds("""{"rev":1}""", FileStorage(file, key))

        val memory = MemoryStorage()
        val bytes = state("""{"rev":1}""")
        memory.save(bytes, 1)
        bytes.fill(0)
        memory.load()!!.fill(0)
        assertEquals("""{"rev":1}""", memory.load()?.decodeToString())
    }
}
