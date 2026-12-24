# PaiDevice (Swift)

The Device profile of PAI Protocol 0.1 for iOS and macOS: pairing with a person's home node, the encrypted inbox, and the cache with its rules. It is what a maker's phone app uses to read and propose a user's PAI memory, for the app itself or for the hardware it speaks for (a ring, glasses, earbuds).

It behaves the same as the TypeScript reference SDK in this repository (`src/device`), message for message, and as the Python and Dart SDKs. They keep their state in the same shape.

**Read first:** [docs/INTEGRATING.md](../../docs/INTEGRATING.md) ([中文](../../docs/INTEGRATING.zh-CN.md)). It says what a product must do, explains every event, and shows how to test on your own machine. This file only covers the package.

**Status:** pre-release, not published. There is no public relay yet, so this is for building and testing an integration, not for shipping one. Its tests have been run on macOS and in the iOS Simulator (iOS 27.2). It has not yet been run on a physical iPhone.

## Install

iOS 15 or macOS 12, or later. It has been built with Swift 6.4 (Xcode 27.2). One dependency: libsodium, as the binary framework that [`swift-sodium`](https://github.com/jedisct1/swift-sodium) publishes; only its C interface is used.

The package lives in a folder of a larger repository, and the Swift Package Manager cannot fetch a package from a folder of a Git repository. Until it is published on its own, clone this repository and add the folder: in Xcode with **File › Add Package Dependencies… › Add Local…**, or in a `Package.swift`:

```swift
.package(path: "path/to/pai-node/sdk/swift")   // then .product(name: "PaiDevice", package: "swift")
```

## Use

```swift
import PaiDevice

let folder = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
let device = try await PaiDevice.open(
    storage: FileStorage(folder.appendingPathComponent("pai/\(userId)"), key: try KeychainKey(account: userId).loadOrCreate()),
    profile: DeviceProfile(deviceCategory: .aiWearable, maker: "Example Rings", model: "Ring 2", name: "My ring")
)

// 1. Pair, with what the person scanned.
try await device.pair(invitation: scannedText, request: [
    AccessRequest("schedule.*", [.read, .propose]),
    AccessRequest("preference.*", [.read]),
])

// 2. Sync: when the app comes to the front, at the start of a conversation, and at least every 24 hours.
let result = try await device.sync()
for event in result.events {
    if case let .purge(scope, _) = event { try await deleteFromEverythingWeKeep(scope) } // .everything, or .memories(ids:)
}
try await device.handled(result.token) // only now are the events dropped and deletions confirmed to the node

// 3. Use memory.
let textForThePrompt = await device.context(limit: 20)

// 4. Propose.
let ref = try await device.propose([Proposal(category: "preference.travel", content: "Prefers window seats.")])
```

| Call | Does |
|---|---|
| `PaiDevice.open(storage:profile:...)` | Opens the end point for one user with the state the storage holds |
| `pair(invitation:request:)` or `pair(code:relay:request:)` | Answers an invitation and sends the pairing request |
| `sync()` | Fetches, checks, applies and sends. Returns a `SyncResult` with `events`, `token` and `problem` (nil when there is none) |
| `handled(token)` | Confirms that the product acted on the events of the result that carried this token, and on no others |
| `memories()`, `search(_:limit:)`, `context(limit:categories:)` | Read the cache. They do not wait for the relay or the storage, and return nothing while `cacheCurrent` is false |
| `propose(_:)`, `forget(id:)` or `forget(slot:)` | Send a request. The answer comes as a `.result` event |
| `status`, `deviceId`, `grants` | `.unpaired`, `.waiting` or `.paired`; the id and access once paired |
| `cacheCurrent` | Whether the cache may be used: the node was heard from, in order, within the past 7 days |
| `unpair()` | Forgets the pairing, the keys and the cache on this side. Returns what `sync()` returns; if the end point was paired, the events end with the instruction to delete everything |

`PaiDevice` is an actor. Calls that change state (`pair`, `sync`, `handled`, `propose`, `forget`, `unpair`) run one at a time; the reads get through while one of them waits. Calls made at the same time from different tasks may run in any order: await one before you make the next where the order matters.

Events are the cases of `DeviceEvent`. They are the events of the guide under Swift names:

| In the guide | Here |
|---|---|
| `paired`, `declined`, `grants` | `.paired(deviceId:grants:)`, `.declined(reason)`, `.grants(list)` |
| `upsert` | `.upsert(memories)` |
| `purge` with `ids`, or `all` | `.purge(.memories(ids:), reason:)`, `.purge(.everything, reason:)` |
| `result` | `.result(ref:outcomes:)` |
| `node_moved`, `unpaired` | `.nodeMoved(certSeq:)`, `.unpaired` |
| `cache_stale`, `cache_current` | `.cacheStale`, `.cacheCurrent` |
| `unanswered` | `.unanswered(ref:)` |

**A cache that is no longer current.** A cache is current for 7 days after the last message from the node that was processed in order. After that `cacheCurrent` is false, the reads return nothing, and `sync()` reports `.cacheStale` once: stop using every copy of this user's memories. `sync()` also asks the node for its whole state. When the node is heard from again, `sync()` reports `.cacheCurrent`, and the memories can be read again with `memories()`.

**A request without an answer.** A proposal or a forget request is sent again after an hour, then at growing intervals, at least once a day. After 30 days without an answer it is given up, and `sync()` reports `.unanswered(ref:)`: its outcome is not known.

**Removed by the owner.** When the node sends `unpaired`, the cache is emptied at once, `status` becomes `.unpaired`, and `sync()` returns the instruction to delete everything, followed by `.unpaired`. The keys stay until `handled(token)`: only then is the node sent the acknowledgement that the deletions were done, and the keys and the inbox are deleted. If the relay cannot be reached at that moment, the next `sync()` sends it. `pair` can be called again at any time.

`search` lower-cases text with Swift's rules. They differ from JavaScript's in one place, the Greek capital sigma at the end of a word, so a query with one can match in one SDK and not in another.

Errors: `DeviceError` for something the caller did that cannot be done (its message can be shown to a person), `RelayError` from `pair` when the relay cannot be reached or refuses, whatever error the storage throws, and `StaleStateError`, which a storage throws and a caller never sees: the device turns it into a `DeviceError`.

Options of `open`:

| Option | For |
|---|---|
| `allowRelay` | A function that decides which relay addresses this end point connects to. The default accepts public `https` host names only |
| `defaultRelay` | The relay that holds pairing-code invitations, until PAI operates one |
| `devMap` | A relay under test on a loopback address: `try parseDevMap("https://relay.pai.test=http://127.0.0.1:4725")` |
| `now` | A clock in milliseconds, for tests |
| `relayFactory` | Replaces the relay client, for tests |

## Storage

Storage is any type that implements `DeviceStorage`: `load()` and `save(_:revision:)`. `save` must be durable when it returns, and must throw `StaleStateError` unless `revision` is exactly one above that of what is stored: there is one live instance per stored state, and this check is what stops a second one from writing an old cache back. The guide's section 9 explains both rules.

The state holds private keys. Three things come with the package:

- `FileStorage(url, key:)`: one file, written beside the old one, forced to the storage medium and then moved into place, with the revision checked under a file lock. With a key of 32 bytes it is encrypted (XChaCha20-Poly1305). It is readable by its owner only and left out of backups. Another SDK's file storage locks in another way, so a file is used by one SDK at a time.
- `KeychainKey(account:)`: a random key for `FileStorage`, kept in the Keychain. It can be read once the phone was unlocked after a start, so an app can sync in the background, and it never leaves the phone. On a Mac it needs a signed app.
- `MemoryStorage`, for tests.

When the file is there and its key is not, `open` throws `SealedStateError`. This happens when an app's files came to a new phone without its Keychain. The state cannot be recovered: delete the file and pair again. A `KeychainError` is different: the key could not be read at this moment, for example because the phone was not unlocked since it started. Try again later, and delete nothing.

**Size and speed.** Every save writes the whole state. A sync saves once per page of messages, once per message it sends, once at its end, and once at its start if something has run out, or if it is the first since the state was opened or since the relay answered 404. An app keeps its cache small by asking only for the categories it uses. The limits on what a node can make an end point hold are the same as in the other SDKs (50,000 memories, 64 MiB).

## On a phone

- Call `sync()` when the app comes to the front and when a conversation starts. An app that the system has suspended cannot sync; the rule that deletions arrive within a day is then met the next time the app runs. A product whose hardware keeps copies of memories must delete them when its app next learns of a purge.
- Pairing by QR code: scan with `DataScannerViewController` or `AVCaptureMetadataOutput` and pass the text to `pair`. The text starts with `pai-pair:`.
- The relay is told nothing about the phone: requests carry neither the app's name nor the phone's languages, which the system would otherwise add. Cookies, caches and the system's proxy settings are not used.
- A request ends when its task is cancelled. Do not tie a `sync()` to a view that may go away: `Task { try await device.sync() }` outlives the view, `.task { }` does not. A sync that was cut short loses nothing; the next one continues.

## How it is checked

```bash
npm ci && npm run build     # in the repository root, for the interoperability tests
cd sdk/swift
swift test
```

| Tests | What they check |
|---|---|
| `WireTests` | The wire layer against `vectors.json`, what the reference implementation computes for the same inputs: canonical JSON, encodings, envelopes, signatures, relay addresses, everything of a pairing, stream messages, dates, and the verdict of the reference's schema validator on 7,361 changed objects |
| `DeviceTests` | The device's rules against a small node and a relay in memory: the same tests as the other SDKs' |
| `RelayTests` | The relay client against local servers that misbehave |
| `StorageTests`, `KeychainKeyTests` | `FileStorage`; `KeychainKey`, which is skipped where the test program may not use the Keychain |
| `InteropTests` | This SDK against the reference node and relay as separate processes. Needs Node.js and the built node; skipped otherwise |

The same tests in the iOS Simulator, which cannot start the node itself:

```bash
node ../tools/bench.mjs -- xcodebuild test -scheme PaiDevice -destination 'platform=iOS Simulator,name=iPhone 18 Pro'
```

`vectors.json` is written by `scripts/make-sdk-vectors.mjs` in the repository root, from the reference implementation at one protocol commit. It is never edited by hand. A test checks that it was made for the commit this package embeds.

## Where the protocol files come from

`Sources/PaiDevice/ProtocolData.swift` holds the protocol's schemas as text, written by `scripts/sync-protocol.mjs` in the repository root from the same commit as the node's own copy. It is never edited by hand. `ProtocolData.commit` names it.

The schemas are read by a validator written for exactly the JSON Schema keywords those files use (`Schema.swift`). A keyword it does not know stops the program when `PaiDevice.open` loads the schemas, so a newer schema can never be half understood.

## Not in this SDK

`listen` (it fetches when asked), keeping a connection to the relay open between requests (each request connects anew), device key rotation, following a node to another relay, the Device Passport, the device bridge, and sharing one state between an app and its extension. Linux is not supported.
