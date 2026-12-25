// The key of a sealed state, on a phone or an emulator.
package net.painetwork.device

import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.security.Key
import java.security.KeyStore
import java.security.KeyStoreSpi
import java.security.Provider
import java.security.Security
import java.security.cert.Certificate
import java.util.Date
import java.util.Enumeration
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull

/**
 * Stands before the phone's own Keystore. While it is [silent] it says there is no such key, as Android 11's does when
 * the service behind it cannot be reached.
 */
private object Silencer {
    @Volatile var silent = false
    lateinit var real: KeyStore

    class Spi : KeyStoreSpi() {
        override fun engineGetKey(alias: String, password: CharArray?): Key? = if (silent) null else real.getKey(alias, password)
        override fun engineDeleteEntry(alias: String) = real.deleteEntry(alias)
        override fun engineContainsAlias(alias: String) = !silent && real.containsAlias(alias)
        override fun engineGetCertificateChain(alias: String): Array<Certificate>? = real.getCertificateChain(alias)
        override fun engineGetCertificate(alias: String): Certificate? = real.getCertificate(alias)
        override fun engineGetCreationDate(alias: String): Date? = real.getCreationDate(alias)
        override fun engineSetKeyEntry(alias: String, key: Key, password: CharArray?, chain: Array<Certificate>?) = real.setKeyEntry(alias, key, password, chain)
        override fun engineSetKeyEntry(alias: String, key: ByteArray, chain: Array<Certificate>?) = real.setKeyEntry(alias, key, chain)
        override fun engineSetCertificateEntry(alias: String, certificate: Certificate) = real.setCertificateEntry(alias, certificate)
        override fun engineAliases(): Enumeration<String> = real.aliases()
        override fun engineSize() = real.size()
        override fun engineIsKeyEntry(alias: String) = real.isKeyEntry(alias)
        override fun engineIsCertificateEntry(alias: String) = real.isCertificateEntry(alias)
        override fun engineGetCertificateAlias(certificate: Certificate): String? = real.getCertificateAlias(certificate)
        override fun engineStore(stream: OutputStream?, password: CharArray?) {}
        override fun engineLoad(stream: InputStream?, password: CharArray?) {}
    }

    class Front : Provider("Silencer", 1.0, "") { init { put("KeyStore.AndroidKeyStore", Spi::class.java.name) } }
}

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
    fun aKeystoreThatDoesNotAnswerIsNotTakenForNoKey() = runBlocking<Unit> {
        val before = key().loadOrCreate()
        val whole = file.readBytes()
        Silencer.real = keystore()
        Security.insertProviderAt(Silencer.Front(), 1)
        try {
            assertEquals("Silencer", keystore().provider.name, "the test's own Keystore is not asked")
            Silencer.silent = true
            assertFailsWith<KeystoreKeyException> { key().loadOrCreate() }
            assertFailsWith<KeystoreKeyException> { key().load() }
            assertContentEquals(whole, file.readBytes())
            Silencer.silent = false
            assertContentEquals(before, key().loadOrCreate())
        } finally {
            Silencer.silent = false
            Security.removeProvider("Silencer")
        }
        assertContentEquals(before, key().loadOrCreate())
        assertEquals(listOf(alias), keystore().aliases().toList().filter { it.startsWith(alias) }, "a key made for the check was left")
    }

    @Test
    fun aDamagedFileIsNotTakenForNoKey() = runBlocking<Unit> {
        key().loadOrCreate()
        val whole = file.readBytes()
        for (bytes in listOf(whole.copyOf().also { it[20] = (it[20] + 1).toByte() }, whole.copyOf(59), ByteArray(0))) {
            file.writeBytes(bytes)
            assertContains(assertFailsWith<KeystoreKeyException> { key().load() }.message!!, "is damaged")
            assertContains(assertFailsWith<KeystoreKeyException> { key().loadOrCreate() }.message!!, "is damaged")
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
