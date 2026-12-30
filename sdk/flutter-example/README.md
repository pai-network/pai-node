# PAI phone example (Flutter)

A small app on the [Dart SDK](../dart/README.md). It does what a maker's phone app has to do with a person's PAI memory:

- pair with a home node, by scanning its QR code or typing its code;
- show the memories the person let it read, and keep a copy of its own next to the SDK's;
- suggest a memory, and show what the node decided;
- ask the node to forget a memory, and delete its own copies when it is told to;
- sync when it comes to the front, and carry on after days without a connection.

It is there to be read and tried. It is not an app for the store, and there is no public relay yet.

## What to copy into your own app

| File | What it shows |
|---|---|
| `lib/phone_storage.dart` | Where the state lives on a phone: a file sealed with a key, the key in the Keychain or the Android Keystore, both left out of backups, and what to do when the file and the key no longer belong together |
| `lib/controller.dart` | When to sync, and the order that matters: act on the events, store the result, then call `handled` |
| `lib/own_copy.dart` | A copy of memories outside the SDK: deleting from it when a `purge` arrives, what to do when a save fails, and asking the SDK whether a memory may still be used |
| `lib/scan_page.dart` | Scanning the QR code |
| `ios/Runner/AppDelegate.swift` | Leaving the folder out of iCloud and computer backups |
| `android/app/src/main/AndroidManifest.xml`, `res/xml/data_extraction_rules.xml` | The same on Android |

## Run it in the iOS Simulator

You need Flutter 3.47, Xcode and Node.js 24. In the repository root:

```bash
npm ci && npm run build
```

Start a simulator, for example with `open -a Simulator`, and see its name with `flutter devices`.

### The automatic tests

`sdk/tools/bench.mjs` starts a node and a relay in a new temporary folder, runs a command, and deletes the folder. The real node on your computer (`~/.pai-node`) is never touched. In `sdk/flutter-example`, end to end:

```bash
node ../tools/bench.mjs -- flutter test integration_test/app_test.dart -d "iPhone 18 Pro" "--dart-define-from-file={PAI_BENCH_FILE}"
```

`integration_test/crypto_test.dart` runs the same way and checks that libsodium, as it is built into the app, computes what the reference implementation computes.

In an Android emulator the same tests need one step more: `adb reverse tcp:<port> tcp:<port>` for the two ports in the settings file, before `flutter test`, so that the emulator's own loopback address leads to this computer.

The tests in `test/` need no simulator. They use the same node and relay, and check what the app does when something fails: a full disk, a relay that drops out at the wrong moment, damaged files, a key store that cannot answer.

```bash
node ../tools/bench.mjs -- flutter test test "--dart-define-from-file={PAI_BENCH_FILE}"
```

### Using the app yourself

1. In one terminal, in the repository root, start the node and the relay. It prints one line with the settings and runs until you stop it with Ctrl-C:

   ```bash
   node sdk/tools/bench.mjs
   ```

2. In a second terminal, in `sdk/flutter-example`, start the app with the `PAI_RELAY_DEV_MAP` from that line:

   ```bash
   flutter run -d "iPhone 18 Pro" --dart-define=PAI_RELAY_DEV_MAP=<value from the line>
   ```

3. In a third one, in the repository root, give commands to that node. It needs the same setting, and the `home` from that line:

   ```bash
   export PAI_RELAY_DEV_MAP=<value from the line>
   ```

   ```bash
   node dist/cli.js --home <home from the line> device invite --code
   ```

The simulator has no camera: type the code, with the relay `https://relay.pai.test`, or paste the text that starts with `pai-pair:` into the same field.

## Try it on your own phone

**Nobody has done this yet.** The app has run in the iOS Simulator and in an Android emulator only. A release build for iPhones compiles; it has not been started on one.

Build the node first, as above (`npm ci && npm run build`). All commands that start with `node` are for the repository root. The node and the relay for trying things out get a folder of their own:

```bash
mkdir -p ~/pai-phone-test
```

### iPhone

A phone cannot reach a relay on your computer's own address: the SDK connects to public `https` addresses only. So the relay needs one. For a short test, a tunnel gives it one, for example [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/do-more-with-tunnels/trycloudflare/), which needs no account for this. While it runs, anybody who knows the address can reach this test relay. It only ever holds encrypted messages.

1. In one terminal, start the relay:

   ```bash
   node dist/relay/cli.js init --data ~/pai-phone-test/relay.db
   ```

   ```bash
   node dist/relay/cli.js --data ~/pai-phone-test/relay.db --trust-proxy
   ```

   The first command makes the data file, once. A relay started with `--trust-proxy` does not start on a file that `init` or `restore` did not make.

2. In a second one, start the tunnel. It prints an address like `https://some-words.trycloudflare.com`:

   ```bash
   cloudflared tunnel --url http://127.0.0.1:4725
   ```

3. In a third one, create a node that uses this address, and open it:

   ```bash
   node dist/cli.js --home ~/pai-phone-test/home init --key-store file --relay https://some-words.trycloudflare.com
   ```

   ```bash
   node dist/cli.js --home ~/pai-phone-test/home ui
   ```

4. Connect the iPhone with a cable and turn on its developer mode (Settings › Privacy & Security › Developer Mode). Open `sdk/flutter-example/ios/Runner.xcworkspace` in Xcode, choose your own team under Signing & Capabilities, and change the bundle identifier if Xcode asks for it. A free Apple ID is enough; such an app runs for seven days.

5. Start the app from `sdk/flutter-example`:

   ```bash
   flutter run --release
   ```

6. In the node's page choose **Add a device**, scan the QR code with the app, and approve the request on the computer. Then try: suggest a memory in the app; forget one on the computer; close the app, change something on the computer, and open the app again; switch the phone to airplane mode and back.

When you are done, choose **Disconnect this app** and remove the app on the **Devices** page. Then stop the three programs and delete `~/pai-phone-test`.

### Android

A cable is enough, with no tunnel: `adb` lets the phone reach a port of the computer. You need the Android SDK with its NDK and CMake, because libsodium and one of Flutter's own plugins are compiled for the phone. Start the relay as in step 1, without `--trust-proxy`. The node gets a relay address that only stands for the local one:

```bash
export PAI_RELAY_DEV_MAP=https://relay.pai.test=http://127.0.0.1:4725
```

```bash
node dist/cli.js --home ~/pai-phone-test/home init --key-store file --relay https://relay.pai.test
```

```bash
node dist/cli.js --home ~/pai-phone-test/home ui
```

With the phone connected and USB debugging on, in `sdk/flutter-example`:

```bash
adb reverse tcp:4725 tcp:4725
```

```bash
flutter run --release --dart-define=PAI_RELAY_DEV_MAP=https://relay.pai.test=http://127.0.0.1:4725
```

## What was checked

On 2026-12-24, in the iOS Simulator (iPhone 18 Pro, iOS 27.2), against a node and a relay on the same Mac:

- By the tests: pairing by invitation and by typed code, the first snapshot, a proposal, forgetting from both sides, the relay out of reach, the node moving to another computer, removal by the owner, a key that is gone, and libsodium inside the app.
- By the tests that run on the computer: a disk that refuses a deletion, a relay that drops out while a removal is confirmed, a damaged or missing copy of the app's own, memories that became too old, a key store that cannot answer, a start in the background, and a QR code seen while the camera page closes.
- By hand: approval while the app was in the background, an app killed and started again, an app updated over the installed one, typing with a Chinese input method, and the camera permission refused.

On 2026-12-25, in an Android emulator (Android 11, arm64), against a node and a relay on the same Mac: the same tests of `integration_test/`, end to end and for libsodium inside the app. By hand, with the release build and the steps above: pairing with a typed code, and an app that was killed and started again.

Not checked: a real iPhone, a real Android phone, scanning a code with a camera, and a sync while the phone is locked.
