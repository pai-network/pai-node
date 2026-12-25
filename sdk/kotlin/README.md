# pai-device (Kotlin)

The Device profile of PAI Protocol 0.1 for Android and the JVM: pairing with a person's home node, the encrypted inbox, and the cache with its rules. It is what a maker's phone app uses to read and propose a user's PAI memory, for the app itself or for the hardware it speaks for (a ring, glasses, earbuds). A maker's service written in Kotlin can use it too.

It behaves the same as the TypeScript reference SDK in this repository (`src/device`), message for message, and as the Python, Dart and Swift SDKs. They keep their state in the same shape.

**Read first:** [docs/INTEGRATING.md](../../docs/INTEGRATING.md) ([中文](../../docs/INTEGRATING.zh-CN.md)). It says what a product must do, explains every event, and shows how to test on your own machine. This file only covers the package.

**Status:** pre-release, not published. There is no public relay yet, so this is for building and testing an integration, not for shipping one. Its tests have been run on the JVM (macOS, Java 17) and in an emulator with Android 11. It has not yet been run on a physical Android phone.

## Install

One source tree makes two packages:

| Package | For | Needs |
|---|---|---|
| `net.painetwork:pai-device-android` | Android apps | Android 8 (API 26) or later. The app is compiled with API 34 or later |
| `net.painetwork:pai-device` | The JVM: a service, a desktop app, tests | Java 11 or later |

Both need Kotlin 2.2 or later; Android's Gradle plugin 9 brings that by itself. They depend on `kotlinx-coroutines-core`, on OkHttp for HTTP, and on libsodium through [lazysodium](https://github.com/terl/lazysodium-java) (Mozilla Public License 2.0) and JNA (Apache License 2.0 or LGPL). The native libraries work on phones with memory pages of 16 KB.

Until they are published, clone this repository and include the folder in your build. In `settings.gradle.kts`, and then in the app's `build.gradle.kts`:

```kotlin
includeBuild("path/to/pai-node/sdk/kotlin")
```

```kotlin
dependencies { implementation("net.painetwork:pai-device-android") }
```

The included build finds the Android SDK through `ANDROID_HOME`, or takes the path from your app's `local.properties` and writes it into one of its own.

An app that is shrunk with R8 needs no rules of its own: the package brings them.

## Use

```kotlin
import net.painetwork.device.*

val device = PaiDevice.open(
    storage = FileStorage(File(context.noBackupFilesDir, "pai/$userId"), KeystoreKey(context, userId).loadOrCreate()),
    profile = DeviceProfile(DeviceCategory.AI_WEARABLE, maker = "Example Rings", model = "Ring 2", name = "My ring"),
)

// 1. Pair, with what the person scanned.
device.pair(scannedText, listOf(
    AccessRequest("schedule.*", MemoryAction.READ, MemoryAction.PROPOSE),
    AccessRequest("preference.*", MemoryAction.READ),
))

// 2. Sync: when the app comes to the front, at the start of a conversation, and at least every 24 hours.
val result = device.sync()
for (event in result.events) {
    if (event is DeviceEvent.Purge) deleteFromEverythingWeKeep(event.scope) // PurgeScope.Everything, or PurgeScope.Memories(ids)
}
device.handled(result.token) // only now are the events dropped and deletions confirmed to the node

// 3. Use memory.
val textForThePrompt = device.context(limit = 20)

// 4. Propose.
val ref = device.propose(Proposal("preference.travel", "Prefers window seats."))
```

| Call | Does |
|---|---|
| `PaiDevice.open(storage, profile, ...)` | Opens the end point for one user with the state the storage holds |
| `pair(invitation, request)` or `pairWithCode(code, request, relay)` | Answers an invitation and sends the pairing request |
| `sync()` | Fetches, checks, applies and sends. Returns a `SyncResult` with `events`, `token` and `problem` (null when there is none) |
| `handled(token)` | Confirms that the product acted on the events of the result that carried this token, and on no others |
| `memories()`, `search(query, limit)`, `context(limit, categories)` | Read the cache. They do not wait for the relay or the storage, and return nothing while `cacheCurrent()` is false |
| `propose(...)`, `forget(id)` or `forgetSlot(slot)` | Send a request. The answer comes as a `Result` event |
| `status()`, `deviceId()`, `grants()` | `UNPAIRED`, `WAITING` or `PAIRED`; the id and access once paired |
| `cacheCurrent()` | Whether the cache may be used: the node was heard from, in order, within the past 7 days |
| `unpair()` | Forgets the pairing, the keys and the cache on this side. Returns what `sync()` returns; if the end point was paired, the events end with the instruction to delete everything |

All of them are `suspend` functions and can be called from any dispatcher, the main thread included. Calls that change state run one at a time; the reads get through while one of them waits. Calls made at the same time from different coroutines may run in any order: let one return before you make the next where the order matters.

Events are the classes of `DeviceEvent`. They are the events of the guide under Kotlin names:

| In the guide | Here |
|---|---|
| `paired`, `declined`, `grants` | `Paired(deviceId, grants)`, `Declined(reason)`, `Grants(grants)` |
| `upsert` | `Upsert(memories)` |
| `purge` with `ids`, or `all` | `Purge(PurgeScope.Memories(ids), reason)`, `Purge(PurgeScope.Everything, reason)` |
| `result` | `Result(ref, outcomes)` |
| `node_moved`, `unpaired` | `NodeMoved(certSeq)`, `Unpaired` |
| `cache_stale`, `cache_current` | `CacheStale`, `CacheCurrent` |
| `unanswered` | `Unanswered(ref)` |

**A cache that is no longer current.** A cache is current for 7 days after the last message from the node that was processed in order. After that `cacheCurrent()` is false, the reads return nothing, and `sync()` reports `CacheStale` once: stop using every copy of this user's memories. `sync()` also asks the node for its whole state. When the node is heard from again, `sync()` reports `CacheCurrent`, and the memories can be read again with `memories()`.

**A request without an answer.** A proposal or a forget request is sent again after an hour, then at growing intervals, at least once a day. After 30 days without an answer it is given up, and `sync()` reports `Unanswered(ref)`: its outcome is not known.

**Removed by the owner.** When the node sends `unpaired`, the cache is emptied at once, `status()` becomes `UNPAIRED`, and `sync()` returns the instruction to delete everything, followed by `Unpaired`. The keys stay until `handled(token)`: only then is the node sent the acknowledgement that the deletions were done, and the keys and the inbox are deleted. If the relay cannot be reached at that moment, the next `sync()` sends it. `pair` can be called again at any time.

Exceptions: `DeviceException` for something the caller did that cannot be done (its message can be shown to a person), `RelayException` from `pair` when the relay cannot be reached or refuses, whatever the storage throws, and `StaleStateException`, which a storage throws and a caller never sees: the device turns it into a `DeviceException`.

JSON (`Memory.json`, `Memory.value`, `Proposal.value`) is a `Map<String, Any?>` of null, Boolean, Number, String, List and Map. Every number that was read is a `Double`. `readJson` and `writeJson` turn it from and into text, for a product that keeps its own copies.

Options of `open`:

| Option | For |
|---|---|
| `allowRelay` | A function that decides which relay addresses this end point connects to. The default accepts public `https` host names only |
| `defaultRelay` | The relay that holds pairing-code invitations, until PAI operates one |
| `devMap` | A relay under test on a loopback address: `parseDevMap("https://relay.pai.test=http://127.0.0.1:4725")`. An Android app also has to allow plain HTTP to that address, in the manifest of its debug build |
| `now` | A clock in milliseconds, for tests |
| `relayFactory` | Replaces the relay client, for tests |

## Storage

Storage is any class that implements `DeviceStorage`: `load()` and `save(state, revision)`. `save` must be durable when it returns, and must throw `StaleStateException` unless `revision` is exactly one above that of what is stored: there is one live instance per stored state, and this check is what stops a second one from writing an old cache back. The guide's section 9 explains both rules.

The state holds private keys. Three things come with the packages:

- `FileStorage(file, key)`: one file, written beside the old one, forced to the storage medium and then moved into place, with the revision checked under a file lock. With a key of 32 bytes it is encrypted (XChaCha20-Poly1305). It is readable by its owner only. The TypeScript, Python and Swift SDKs' file storages lock in another way, so a file is used by one SDK at a time.
- `KeystoreKey(context, name)`, on Android: a random key for `FileStorage`. The Android Keystore does not give its keys out, so this one lies in a file, encrypted by a key that is in the Keystore and never leaves the phone. It can be read while the screen is locked, so an app can sync in the background.
- `MemoryStorage`, for tests.

On Android, keep the file under `context.noBackupFilesDir`, as above. A state that came back from a backup on a second phone would be a second live copy of one end point.

When the file is there and its key is not, `open` throws `SealedStateException`. The state cannot be recovered: delete the file and pair again. A `KeystoreKeyException` is different: the key could not be read at this moment, for example because the phone was not unlocked since it started. Try again later, and delete nothing. The one exception says so in its message: when the file of the key is damaged, waiting does not help. Call `KeystoreKey.delete()`, delete the state file, and pair again.

**Size and speed.** Every save writes the whole state. A sync saves once per page of messages, once per message it sends, once at its end, and once at its start if something has run out, or if it is the first since the state was opened or since the relay answered 404. An app keeps its cache small by asking only for the categories it uses. The limits on what a node can make an end point hold are the same as in the other SDKs (50,000 memories, 64 MiB). A cache that full does not fit into the memory a phone gives an app. In an emulator with Android 11, which gives an app 192 MiB, 40,000 memories of one sentence each (12 MiB) were opened in 0.2 seconds and saved in 0.4, and the memory ran out between 12 and 24 MiB, depending on what the memories held. An app that needs more than a few thousand memories should measure it on the smallest phone it supports.

## On a phone

- Do not write a `Memory`, an event or a `SyncResult` to the log. As text they show everything they hold, the user's memories included.
- Call `sync()` when the app comes to the front and when a conversation starts. For the times between, a periodic `WorkManager` job with a network constraint can call it; Android decides when it runs. The rule that deletions arrive within a day is otherwise met the next time the app runs. A product whose hardware keeps copies of memories must delete them when its app next learns of a purge.
- Pairing by QR code: scan with ML Kit or CameraX and pass the text to `pair`. The text starts with `pai-pair:`.
- The relay is told nothing about the phone: requests carry neither the app's name nor the phone's languages. Cookies, caches and the system's proxy settings are not used.
- A request ends when its coroutine is cancelled, and the call then throws `CancellationException` as every suspend function does. Do not tie a `sync()` to a screen that may go away: start it in a scope that lives as long as the app, not in `viewModelScope`. A sync that was cut short loses nothing; the next one continues. A `propose` or `forget` that was cut short may have been queued all the same: its answer then arrives as a `Result` for an id the app was never given.

## How it is checked

```bash
npm ci && npm run build     # in the repository root, for the interoperability tests
cd sdk/kotlin
./gradlew :pai-device:test
```

This needs a JDK (17 or later) and nothing else: without an Android SDK, Gradle leaves the Android package out.

| Tests | What they check |
|---|---|
| `WireTest` | The wire layer against `vectors.json`, what the reference implementation computes for the same inputs: canonical JSON, encodings, envelopes, signatures, relay addresses, everything of a pairing, stream messages, dates, and the verdict of the reference's schema validator on 7,764 changed objects |
| `DeviceTest` | The device's rules against a small node and a relay in memory: the same tests as the other SDKs' |
| `RelayTest` | The relay client against local servers that misbehave |
| `StorageTest` | `FileStorage` |
| `KeystoreKeyTest` | `KeystoreKey`. On Android only |
| `InteropTest` | This SDK against the reference node and relay as separate processes. Needs Node.js and the built node; skipped otherwise |

The same tests on a connected phone or in a running emulator, against the node on this computer. This needs the Android SDK:

```bash
node ../tools/bench.mjs -- node android/test-on-device.mjs {PAI_BENCH_FILE}
```

`vectors.json` is written by `scripts/make-sdk-vectors.mjs` in the repository root, from the reference implementation at one protocol commit. It is never edited by hand. A test checks that it was made for the commit this package embeds.

## Where the protocol files come from

`src/main/kotlin/net/painetwork/device/ProtocolData.kt` holds the protocol's schemas as text, written by `scripts/sync-protocol.mjs` in the repository root from the same commit as the node's own copy. It is never edited by hand. `ProtocolData.COMMIT` names it.

The schemas are read by a validator written for exactly the JSON Schema keywords those files use (`Schema.kt`). A keyword it does not know makes `PaiDevice.open` fail when it loads the schemas, so a newer schema can never be half understood.

## Not in this SDK

`listen` (it fetches when asked), keeping a connection to the relay open between requests (each request connects anew), device key rotation, following a node to another relay, the Device Passport, the device bridge, and calls for Java (the functions are `suspend` functions).
