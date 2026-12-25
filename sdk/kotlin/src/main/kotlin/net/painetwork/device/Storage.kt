// Where a device keeps its state.
package net.painetwork.device

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.nio.channels.FileLock
import java.nio.channels.OverlappingFileLockException
import java.nio.file.FileSystems
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.NoSuchFileException
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.nio.file.StandardOpenOption
import java.nio.file.attribute.FileAttribute
import java.nio.file.attribute.PosixFilePermissions
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock

/** Thrown by a storage when the state it is asked to save is not the next one after what it holds: another instance has saved in between. */
public class StaleStateException : Exception("The stored state was changed by another instance.")

/**
 * The stored file cannot be opened with the key that was given, or without one: it was sealed with another key, it was
 * changed, it is not sealed although a key was given, or it is sealed and none was given.
 *
 * An app that always gives its key sees this when its data came back from a backup or from another phone and the key,
 * which stays in the old phone's Keystore, did not. The state is then lost for good. Delete the file and pair again.
 */
public class SealedStateException : Exception("The stored state cannot be opened with this key, or needs one.")

/**
 * Keeps one state: JSON text, and the number of the revision it is.
 *
 * The state holds private keys: store it as you would store any credential.
 */
public interface DeviceStorage {
    /** The state last saved, or null if there is none. */
    public suspend fun load(): ByteArray?

    /**
     * Stores the state.
     *
     * Must be durable when it returns: relay messages are acknowledged only after it. Must throw [StaleStateException]
     * unless [revision] is exactly one above the revision of what is stored (or nothing is stored yet). There is one
     * live instance per stored state; this check is what keeps a second one, started by mistake, from writing an old
     * cache back over a newer one.
     */
    public suspend fun save(state: ByteArray, revision: Long)
}

/** State in memory, for tests. */
public class MemoryStorage : DeviceStorage {
    private var stored: Pair<ByteArray, Long>? = null

    override suspend fun load(): ByteArray? = synchronized(this) { stored?.first?.copyOf() }

    override suspend fun save(state: ByteArray, revision: Long): Unit = synchronized(this) {
        stored?.let { if (revision != it.second + 1) throw StaleStateException() }
        stored = state.copyOf() to revision
    }
}

/**
 * Device state in one file.
 *
 * - A save is refused unless it is the next revision after what the file holds. The check and the write happen under a
 *   lock on a file beside it, so two processes that open the same file by mistake cannot both win. The TypeScript,
 *   Python and Swift SDKs' file storages lock in another way, so a file is used by one SDK at a time.
 * - The state is written beside the old file, forced to the storage medium, and moved into place.
 * - The file is readable by its owner only.
 * - With a [key] of 32 bytes the file is encrypted (XChaCha20-Poly1305). Without one it is not, beyond what the system
 *   does for every file. A phone app gives one, and keeps it in the Android Keystore (`KeystoreKey`), never beside the
 *   file. With a wrong key, without a key for a sealed file, and with a key for a file that is not sealed, [load] and
 *   [save] throw [SealedStateException] and leave the file as it is. To seal a state that was kept without a key, load
 *   it without one and save it with one at a new path, then delete the old file.
 *
 * On Android keep the file under `Context.noBackupFilesDir`: a state that came back from a backup on a second phone
 * would be a second live copy of one end point.
 */
public class FileStorage(file: File, key: ByteArray? = null) : DeviceStorage {
    private val file: Path = file.absoluteFile.toPath()
    private val key: ByteArray? = key?.copyOf()

    init { require(key == null || key.size == 32) { "The key of a sealed file is 32 bytes" } }

    override suspend fun load(): ByteArray? = withContext(Dispatchers.IO) { read() }

    override suspend fun save(state: ByteArray, revision: Long): Unit = withContext(Dispatchers.IO) { write(state, revision) }

    private fun encode(state: ByteArray): ByteArray {
        val key = key ?: return state
        val nonce = randomBytes(AEAD_NONCE_BYTES)
        return SEAL_MARK + nonce + aeadEncrypt(state, SEAL_MARK, nonce, key)
    }

    private fun decode(bytes: ByteArray): ByteArray {
        val start = SEAL_MARK.size + AEAD_NONCE_BYTES
        val marked = bytes.size > start && bytes.copyOf(SEAL_MARK.size).contentEquals(SEAL_MARK)
        if (marked != (key != null)) throw SealedStateException()
        val key = key ?: return bytes
        try {
            return aeadDecrypt(bytes.copyOfRange(start, bytes.size), SEAL_MARK, bytes.copyOfRange(SEAL_MARK.size, start), key)
        } catch (_: CryptoException) {
            throw SealedStateException()
        }
    }

    private fun read(): ByteArray? = try { decode(Files.readAllBytes(file)) } catch (_: NoSuchFileException) { null }

    /** The number of the revision these bytes are; 0 if they do not say, null if they are no state. */
    private fun revisionOf(state: ByteArray): Long? = parseMember(utf8OrNull(state) ?: throw JsonException(), "rev")?.let { if ("rev" in it) it["rev"].whole else 0 }

    private fun write(state: ByteArray, revision: Long) {
        val bytes = encode(state)
        withLockBeside(file) {
            read()?.let { stored -> if (revisionOf(stored)?.plus(1) != revision) throw StaleStateException() }
            replaceFile(file, bytes)
        }
    }

    private companion object {
        /** A sealed file is these bytes, a nonce of 24 bytes, and the ciphertext. The bytes are also authenticated. */
        val SEAL_MARK = utf8("PAI-SEALED-STATE/1\n")
    }
}

// ---- files, written so that nothing is lost ------------------------------------------------------------

private const val LOCK_WAIT_MS = 10_000L
private val POSIX = "posix" in FileSystems.getDefault().supportedFileAttributeViews()

/** By path. Kept for as long as the process runs; there is one per stored state. */
private val turns = ConcurrentHashMap<String, ReentrantLock>()

/** What a new file or folder is allowed. Where permissions are not of this kind, those of the folder apply. */
private fun private(mode: String): Array<FileAttribute<*>> = if (POSIX) arrayOf(PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString(mode))) else emptyArray()

private fun folderOf(file: Path): Path = file.parent ?: throw IOException("$file is not a file in a folder")

/**
 * Does the work while no other thread and no other process that asks the same way does. The lock is on a file beside
 * [file], whose folder is made if there is none. It is tried for a while, then given up: a process that hangs while it
 * holds the lock must not hang this one for good.
 */
internal fun <T> withLockBeside(file: Path, work: () -> T): T {
    val folder = folderOf(file)
    if (!Files.isDirectory(folder)) Files.createDirectories(folder, *private("rwx------"))
    // One thread of this process at a time, before the lock file is opened: the system takes the lock from the whole
    // process as soon as any thread of it closes that file.
    // One turn for one file, however its path is written.
    val turn = turns.computeIfAbsent(folder.toRealPath().resolve(file.fileName).toString()) { ReentrantLock(true) }
    if (!turn.tryLock(LOCK_WAIT_MS, TimeUnit.MILLISECONDS)) throw IOException("$file is in use.")
    try {
        FileChannel.open(folder.resolve("${file.fileName}.lock"), setOf(StandardOpenOption.CREATE, StandardOpenOption.WRITE), *private("rw-------")).use { channel ->
            val started = System.nanoTime()
            var lock: FileLock? = null
            while (lock == null) {
                lock = try { channel.tryLock() } catch (_: OverlappingFileLockException) { null } // held through another copy of these classes
                if (lock != null) break
                if (System.nanoTime() - started > LOCK_WAIT_MS * 1_000_000) throw IOException("$file is in use.")
                Thread.sleep(5)
            }
            return work() // closing the channel releases the lock
        }
    } finally {
        turn.unlock()
    }
}

/** Writes the bytes beside the file, forces them to the storage medium, and moves them into its place. Called under the lock. */
internal fun replaceFile(file: Path, bytes: ByteArray) {
    val folder = folderOf(file)
    val name = file.fileName.toString()
    // A process that died while writing left its half-written copy, keys included. Nobody else is writing now.
    // Exactly the names such copies have: another user's file may begin with the whole name of this one.
    val copies = Regex(Regex.escape("$name.") + "[0-9]+" + Regex.escape(".tmp"))
    Files.newDirectoryStream(folder).use { all ->
        all.filter { copies.matches(it.fileName.toString()) && !Files.isDirectory(it, LinkOption.NOFOLLOW_LINKS) }.forEach(Files::deleteIfExists)
    }
    val copy = folder.resolve("$name.0.tmp") // one at a time, under the lock
    val out = FileChannel.open(copy, setOf(StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE), *private("rw-------"))
    try {
        out.use {
            val buffer = ByteBuffer.wrap(bytes)
            while (buffer.hasRemaining()) it.write(buffer)
            it.force(true)
        }
        Files.move(copy, file, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
    } catch (e: Exception) {
        Files.deleteIfExists(copy)
        throw e
    }
    forceFolder(folder)
}

/** Forces the names in a folder to the storage medium. Windows does not open folders. */
internal fun forceFolder(folder: Path) {
    if (POSIX) FileChannel.open(folder, StandardOpenOption.READ).use { it.force(true) }
}
