// The key of a sealed state, on a phone or an emulator.
package net.painetwork.device

import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import java.io.File
import java.security.KeyStore
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull

class KeystoreKeyTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val folder = File(context.noBackupFilesDir, "pai-device-keys")
    private val file = File(folder, "test.key")
    private val alias = "net.painetwork.pai-device.test"
    private fun key(name: String = "test") = KeystoreKey(context, name)
    private fun keystore() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    @AfterTest
    fun clean() = runBlocking {
        key().delete()
        key("other").delete()
        folder.deleteRecursively()
        Unit
    }

    @Test
    fun theFirstCallMakesTheKeyAndLaterOnesFindIt() = runBlocking<Unit> {
        assertNull(key().load())
        val made = key().loadOrCreate()
        assertEquals(32, made.size)
        assertContentEquals(made, key().loadOrCreate())
        assertContentEquals(made, key().load())
        assertFalse(made.contentEquals(key("other").loadOrCreate()))
        // The file does not hold it as it is.
        assertFalse(file.readBytes().toList().windowed(32).any { it == made.toList() })
        key().delete()
        assertNull(key().load())
        assertFalse(keystore().containsAlias(alias))
        assertFalse(made.contentEquals(key().loadOrCreate()))
    }

    @Test
    fun severalFirstCallsAtOnceGetOneKey() = runBlocking<Unit> {
        val made = List(8) { async(Dispatchers.IO) { key().loadOrCreate().toList() } }.awaitAll()
        assertEquals(1, made.toSet().size)
    }

    @Test
    fun aFileFromAnotherPhoneIsAKeyThatIsGone() = runBlocking<Unit> {
        val before = key().loadOrCreate()
        keystore().deleteEntry(alias)
        assertNull(key().load())
        val after = key().loadOrCreate()
        assertFalse(before.contentEquals(after))
        assertContentEquals(after, key().load())
    }

    @Test
    fun aDamagedFileIsNotTakenForNoKey() = runBlocking<Unit> {
        key().loadOrCreate()
        val whole = file.readBytes()
        for (bytes in listOf(whole.copyOf().also { it[20] = (it[20] + 1).toByte() }, whole.copyOf(59), ByteArray(0))) {
            file.writeBytes(bytes)
            assertFailsWith<KeystoreKeyException> { key().load() }
            assertFailsWith<KeystoreKeyException> { key().loadOrCreate() }
            assertContentEquals(bytes, file.readBytes())
        }
        file.writeBytes(whole)
        assertNotNull(key().load())
    }

    @Test
    fun aNameThatIsNoFileNameIsRefused() {
        for (name in listOf("", "../x", "a/b", ".hidden", "a b", "x".repeat(65))) assertFailsWith<IllegalArgumentException>(name) { key(name) }
    }

    @Test
    fun itOpensASealedState() = runBlocking<Unit> {
        val state = File(context.noBackupFilesDir, "pai-test/state.json")
        try {
            FileStorage(state, key().loadOrCreate()).save("""{"rev":1}""".toByteArray(), 1)
            assertEquals("""{"rev":1}""", FileStorage(state, key().load()).load()?.decodeToString())
            assertFailsWith<SealedStateException> { FileStorage(state, key("other").loadOrCreate()).load() }
        } finally {
            state.parentFile!!.deleteRecursively()
        }
    }
}
