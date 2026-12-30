# Changelog

What changed in each release of the PAI home node, for people who run it. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). While the version is below 1.0, a minor version may change stored data or the command line; each entry says so when it does.

## [Unreleased]

Not released yet. What `main` holds beyond 0.1.0.

### The node

- Search by meaning, off by default. When you turn it on, the node downloads a small language model once and runs it on your computer; search then also finds memories that say the same thing in other words, and a new page lists memories that look like repeats of each other. `THIRD-PARTY.md` names the model and its licence.
- The node waits a random part longer before it reconnects to a relay.

### Devices

- A Swift device SDK (`sdk/swift`) for native iOS and Mac apps.
- A Kotlin device SDK (`sdk/kotlin`) for native Android apps and the JVM.
- A Flutter example app (`sdk/flutter-example`); the Dart SDK's `FileStorage` can encrypt its file with a key.

### The relay

- The relay is ready to be reached by strangers: limits on what a fetch gives out, on the memory held for slow clients and on the whole store; expiry in short steps; `pai-relay init`, `restore` and `admin`. A relay that others can reach no longer starts without a data file made by `init` or `restore`.
- A relay data file from 0.1.0 is converted the first time it is opened.
- `docs/RELAY.md`: what a relay keeps, for how long, its limits, and how to run one.

## [0.1.0] - 2026-12-30

The first release. It implements [PAI Protocol 0.1](https://github.com/pai-network/pai-protocol).

### The node

- A home node on your own computer that holds memories about you in one encrypted file. No account, and no PAI server holds your memory.
- An MCP server that AI clients start by themselves. Tested with Claude Code and Codex.
- Six memory tools for assistants: list categories, search, read the profile, get one memory, propose, forget.
- Grants per assistant: which categories it may read, propose to or forget in, and up to which sensitivity. Health, finance and identity are never covered by a wildcard.
- Write checks on every proposal. Instructions aimed at an AI, secrets and payment details are quarantined. Content that reads as health, finance or identity information waits for you, whatever category it was filed under. So does a proposal that conflicts with another source or would replace a memory you confirmed.
- A full history for each memory, an audit log, and forgetting that erases the content and leaves only a marker.
- Confirming in the conversation, where the client supports MCP elicitation. Never for an assistant you marked "Review everything it proposes": its proposals wait on the Review page only.

### For the owner

- Two ways to install: a desktop app for Macs with Apple silicon (macOS 13 or later), signed and notarized, and an npm package (`npm install -g pai-node`) for any system with Node.js 24 or later.
- The same interface in the app and in the browser (`pai-node ui`), in English and Chinese. The app adds a menu bar item and notifications.
- A recovery key, shown once at setup, and encrypted backups to a folder you choose, daily. Restoring on a new computer shows what it will do before it does it.
- Key storage in the macOS Keychain, in a file, or under a passphrase.
- Export and import in the PAI format, and a text you can hand to an assistant that has no connection to the node.
- **Import from another assistant**: paste what ChatGPT, Claude, Gemini or any other assistant remembers about you. The node splits it into statements, suggests a category for each, and stores only what you accept.
- A notice on the Overview page when a newer release exists. A node that has been set up asks GitHub at most once a day while the interface runs, and sends nothing about you; `PAI_NO_UPDATE_CHECK=1` turns it off.
- Ready-made MCP settings for Claude Desktop, Claude Code, Codex and Cursor in [`examples/`](examples/).

### Devices

- Pairing AI hardware and maker clouds through a relay, by QR code or typed code, with sealed messages the relay cannot read; a reference relay; device SDKs in TypeScript, Python and Dart that behave identically.
- This part runs end to end with simulated devices. PAI's default relay is not in service yet, so the interface leaves the Devices page out unless the node names a relay of your own, and a node on the default relay sends it nothing until you start to pair a device.

### Not in this release

- A desktop app for Intel Macs, Windows or Linux. Use the npm package there. We have used the node by hand on macOS only; its automated tests also run on Linux, and Windows is untried.
- Automatic updates.
- Assistants on a second computer, on the web or on a phone.
- Importing chat histories: only memory lists can be imported.
- Search by meaning: search matches words.

The README's "What is not implemented" section has the full list.
