// The key of a sealed state file, kept with the Android Keystore.
package net.painetwork.device

import android.content.Context
import android.os.UserManager
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.nio.file.Files
import java.nio.file.NoSuchFileException
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.ProviderException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** The key cannot be read or made now. That does not say it is gone. */
public class KeystoreKeyException(message: String, cause: Throwable? = null) : Exception(message, cause)

/**
 * A random key of 32 bytes for [FileStorage], one per name.
 *
 * The Android Keystore does not give its keys out, and [FileStorage] needs one it can use itself. So the key lies in a
 * file, encrypted by a second key that is in the Keystore and never leaves the phone. The file is in the app's own
 * folder that is not backed up ([Context.getNoBackupFilesDir]). The key can be read while the screen is locked, so that
 * the app can sync in the background.
 *
 * @param name Letters, digits, `_`, `-` and `.`, at most 64: for example the id the app has for its user.
 */
public class KeystoreKey(context: Context, name: String) {
    private val context: Context = context.applicationContext ?: context
    private val alias = "net.painetwork.pai-device.$name"
    private val file = File(this.context.noBackupFilesDir, "pai-device-keys/$name.key").toPath()

    init { require(Regex("[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}").matches(name)) { "The name of a key has letters, digits, _, - and . only, and at most 64 of them" } }

    /** The key, or null if there is none. Any other failure is a [KeystoreKeyException]: a key that cannot be read now is not a key that is gone. */
    public suspend fun load(): ByteArray? = locked { read() }

    /** The key. The first call makes it. */
    public suspend fun loadOrCreate(): ByteArray = locked { read() ?: make() }

    /** Deletes the key. A file sealed with it can never be opened again. */
    public suspend fun delete(): Unit = locked {
        Files.deleteIfExists(file)
        forceFolder(file.parent)
        keystore().deleteEntry(alias)
    }

    private suspend fun <T> locked(work: () -> T): T = withContext(Dispatchers.IO) {
        // Before the phone was first unlocked after a start, the app's files look as if they were not there.
        if (!context.isDeviceProtectedStorage && context.getSystemService(UserManager::class.java)?.isUserUnlocked == false) throw KeystoreKeyException("The phone was not unlocked since it started.")
        try {
            withLockBeside(file, work)
        } catch (e: GeneralSecurityException) {
            throw KeystoreKeyException("The Android Keystore failed: ${e.message}", e)
        } catch (e: ProviderException) { // how the Keystore reports that it does not work at all
            throw KeystoreKeyException("The Android Keystore failed: ${e.message}", e)
        }
    }

    private fun keystore() = KeyStore.getInstance(PROVIDER).apply { load(null) }

    private fun read(): ByteArray? {
        val sealed = try { Files.readAllBytes(file) } catch (_: NoSuchFileException) { return null }
        // Null only if the Keystore has no such key, which is so when the file came from another phone. Its key is then
        // gone for good. (`containsAlias` is not asked: it also says no when the Keystore does not answer.)
        val wrapping = keystore().getKey(alias, null) as SecretKey? ?: return null
        if (sealed.size != IV_BYTES + KEY_BYTES + TAG_BYTES) throw KeystoreKeyException("The file of the key is damaged. Delete the key, and pair again.")
        val cipher = Cipher.getInstance(CIPHER)
        cipher.init(Cipher.DECRYPT_MODE, wrapping, GCMParameterSpec(TAG_BYTES * 8, sealed, 0, IV_BYTES))
        cipher.updateAAD(utf8(alias))
        return cipher.doFinal(sealed, IV_BYTES, sealed.size - IV_BYTES)
    }

    private fun make(): ByteArray {
        // A file whose key is gone goes first: a file and a Keystore key that do not belong together would never be told apart from a damaged one.
        if (Files.deleteIfExists(file)) forceFolder(file.parent)
        val wrapping = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER).apply {
            init(
                KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setKeySize(256).setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build(),
            )
        }.generateKey()
        val key = randomBytes(KEY_BYTES)
        val cipher = Cipher.getInstance(CIPHER)
        cipher.init(Cipher.ENCRYPT_MODE, wrapping)
        cipher.updateAAD(utf8(alias))
        val sealed = cipher.iv + cipher.doFinal(key)
        check(sealed.size == IV_BYTES + KEY_BYTES + TAG_BYTES) { "The Keystore chose another kind of nonce" }
        replaceFile(file, sealed)
        return key
    }

    private companion object {
        const val PROVIDER = "AndroidKeyStore"
        const val CIPHER = "AES/GCM/NoPadding"
        const val KEY_BYTES = 32
        const val IV_BYTES = 12
        const val TAG_BYTES = 16
    }
}
