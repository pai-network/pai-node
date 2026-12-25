// The Device profile (spec 12.1): pairing, signing and encryption, streams,
// and the cache with its rules (spec 2.4).
//
// This is a port of the TypeScript reference SDK in the same repository
// (src/device/device.ts) and behaves the same, message for message. The two
// keep their state in the same shape.
import Foundation

private let minute = 60_000
private let hour = 60 * minute
private let day = 24 * hour

/// The limits an end point keeps. The same numbers as in the other SDKs.
public enum DeviceLimits {
    /// How long to wait for the owner's answer to a pairing request (spec 7.4).
    public static let pairingWaitMs = day
    /// A downlink gap older than this asks the node for a snapshot (spec 8.5).
    public static let downlinkGapMs = hour
    /// So does having heard nothing for this long (spec 8.5).
    public static let silenceMs = 30 * day
    /// An unanswered propose or forget is sent again after this long, with the same id and seq (spec 8.5).
    public static let resendMs = hour
    /// It goes on resending at growing intervals, at least this often, and gives up after `giveUpMs` (spec 8.5).
    public static let resendAtLeastMs = day
    public static let giveUpMs = 30 * day
    /// A cache is current for this long after the last downlink message processed in order (spec 8.5, "Freshness").
    public static let freshMs = 7 * day
    /// How far the clock may read behind the last message's time before the cache's age counts as unknown.
    public static let clockSkewMs = 5 * minute
    public static let bufferedMessages = 64
    public static let pagesPerSync = 20
    /// Bounds on what a node can make this end point hold.
    public static let cacheEntries = 50000
    /// In bytes of canonical JSON: one memory, and the whole cache.
    public static let memoryBytes = 32 * 1024
    public static let cacheBytes = 64 * 1024 * 1024
    public static let snapshotParts = 512
    /// With this many events waiting for the product to confirm, sync() fetches nothing more until it has.
    public static let pendingEvents = 20000
    /// The same, counted in memory ids those events name: one event can name many.
    public static let pendingIds = 200_000
}

public enum DeviceStatus: String, Sendable {
    case unpaired
    /// For the owner's answer.
    case waiting
    case paired
}

private let messagesPerPage = 20

/// One Han character, or a run of letters and digits.
private let words = try! NSRegularExpression(pattern: #"\p{Script=Han}|[\p{L}\p{N}]+"#)

/// Text from a memory as one quoted line. JSON escaping takes care of quotes and control characters; the three
/// other characters that software treats as line ends are escaped as well.
private func oneLine(_ text: String) -> String {
    ((try? jsonText(.string(text))) ?? "\"\"")
        .replacingOccurrences(of: "\u{0085}", with: "\\u0085", options: .literal)
        .replacingOccurrences(of: "\u{2028}", with: "\\u2028", options: .literal)
        .replacingOccurrences(of: "\u{2029}", with: "\\u2029", options: .literal)
}

private func notValid() -> DeviceError { DeviceError("The device profile or the requested access is not valid.") }

/// One end point for one user: a phone app, or an app and the hardware it speaks for.
///
/// Every pairing generates its own keys and its own inbox, so nothing on the relay links one pairing to another.
///
/// Calls that change state (`pair`, `sync`, `handled`, `propose`, `forget`, `unpair`) run one at a time, in the
/// order they reach the actor. Reading (`memories`, `search`, `context`, `status`) waits for neither the relay
/// nor the storage.
public actor PaiDevice {
    private let storage: any DeviceStorage
    private let profile: DeviceProfile
    private let clock: @Sendable () -> Int
    private let devMap: [String: String]
    private let defaultRelay: String?
    private let allowRelay: @Sendable (String) -> Bool
    private let relayFactory: @Sendable (String) throws -> any RelayApi
    private var clients: [String: any RelayApi] = [:]
    private var state: DeviceState
    private var inboxReady = false

    private init(storage: any DeviceStorage, profile: DeviceProfile, state: DeviceState, clock: @escaping @Sendable () -> Int, devMap: [String: String], defaultRelay: String?, allowRelay: @escaping @Sendable (String) -> Bool, relayFactory: @escaping @Sendable (String) throws -> any RelayApi) {
        self.storage = storage
        self.profile = profile
        self.state = state
        self.clock = clock
        self.devMap = devMap
        self.defaultRelay = defaultRelay
        self.allowRelay = allowRelay
        self.relayFactory = relayFactory
    }

    /// Opens the end point for one user with the state the storage holds.
    ///
    /// - Parameters:
    ///   - now: A clock in milliseconds since 1970, for tests.
    ///   - devMap: For a relay under test, see `parseDevMap`.
    ///   - defaultRelay: The relay that holds pairing-code drops (spec 7.4). Until PAI operates one, a pairing by code has to be given the address.
    ///   - allowRelay: Decides which relay addresses this end point will connect to: an invitation names its relay, and it must not be able to point the app into a private network. The default accepts public host names only.
    ///   - relayFactory: Replaces the relay client, for tests.
    public static func open(
        storage: any DeviceStorage, profile: DeviceProfile, now: @escaping @Sendable () -> Int = systemClock, devMap: [String: String] = [:], defaultRelay: String? = nil,
        allowRelay: @escaping @Sendable (String) -> Bool = { isPublicRelayHost($0) }, relayFactory: (@Sendable (String) throws -> any RelayApi)? = nil
    ) async throws -> PaiDevice {
        // Read now, so that a schema this version cannot read stops the program here and not in the middle of a sync.
        _ = Schemas.shared
        return PaiDevice(storage: storage, profile: profile, state: try await loaded(storage), clock: now, devMap: devMap, defaultRelay: defaultRelay, allowRelay: allowRelay,
                         relayFactory: relayFactory ?? { try RelayClient($0, now: now, devMap: devMap) })
    }

    private static func loaded(_ storage: any DeviceStorage) async throws -> DeviceState {
        guard let data = try await storage.load() else { return DeviceState() }
        guard let json = (try? JSONParser.parse(Bytes(data)))?.object, let state = DeviceState(json: json) else { throw DeviceError("The stored device state is not in a format this version reads.") }
        return state
    }

    // ---- one operation at a time ----------------------------------------------------------------
    //
    // State is read, changed and saved without another such operation in between. The actor alone does not give
    // that: while one waits for the relay, the actor would let the next one in.

    private var working = false
    private var waiting: [CheckedContinuation<Void, Never>] = []

    private func begin() async {
        if working { await withCheckedContinuation { waiting.append($0) } } else { working = true }
    }

    private func end() {
        if waiting.isEmpty { working = false } else { waiting.removeFirst().resume() }
    }

    // ---- small parts ------------------------------------------------------------------------------

    /// The client for a relay address in its one form.
    private func relay(_ url: String) throws -> any RelayApi {
        if let client = clients[url] { return client }
        let client = try relayFactory(url)
        clients[url] = client
        return client
    }

    private func relayAllowed(_ url: String) -> Bool { devMap[url] != nil || allowRelay(url) }

    /// A relay address the person gave, checked. A bad one is the caller's to show, not a network failure.
    private func relayAddress(_ url: String) throws -> String {
        guard let address = try? normalizeRelayUrl(url) else { throw DeviceError("The relay address is not valid. It must start with https://") }
        return address
    }

    /// Stores the state as the next revision. If the storage says another instance saved in between, this
    /// instance drops what it holds and loads what is stored, and the call fails: nothing an out-of-date
    /// instance worked out is written.
    private func save() async throws {
        let previous = state.rev
        state.rev = previous + 1
        do {
            try await storage.save(Data(try jsonText(.object(state.json)).utf8), revision: state.rev)
        } catch is StaleStateError {
            // Put back first: if the reload fails too, the next save must be refused as this one was.
            state.rev = previous
            state = try await Self.loaded(storage)
            inboxReady = false
            throw DeviceError("Another instance is working with this stored state. This one has reloaded it; there must be only one.")
        } catch {
            state.rev = previous
            throw error
        }
    }

    /// Bytes of a memory in canonical form, so that every SDK counts the same for the same memory.
    private static func size(_ memory: JSONValue) -> Int? { (try? canonicalize(memory))?.utf8.count }

    private func cachePut(_ memory: JSONObject) -> Bool {
        guard let id = memory["id"]?.string, let size = Self.size(.object(memory)) else { return false }
        let old = state.cache[id]
        let freed = old.flatMap(Self.size) ?? 0
        if size > DeviceLimits.memoryBytes { return false }
        if old == nil, state.cache.count >= DeviceLimits.cacheEntries { return false }
        if state.cacheBytes - freed + size > DeviceLimits.cacheBytes { return false }
        state.cache[id] = .object(memory)
        state.cacheBytes += size - freed
        return true
    }

    private func cacheDrop(_ id: String) {
        guard let old = state.cache[id] else { return }
        state.cache[id] = nil
        state.cacheBytes = max(0, state.cacheBytes - (Self.size(old) ?? 0))
    }

    private var purgePending: Bool { state.events.contains(where: \.isPurge) }

    private func emit(_ event: DeviceEvent) { state.events.append(.plain(event)) }

    // ---- what the product reads -----------------------------------------------------------------------

    public var status: DeviceStatus { state.paired != nil && state.leaving == nil ? .paired : state.pairing != nil ? .waiting : .unpaired }

    /// The id the node gave this end point, once paired.
    public var deviceId: String? { state.leaving == nil ? state.paired?.deviceId : nil }

    /// Whether the cache may be used (spec 2.4, rule 6): the node was heard from, in order, within the past 7
    /// days. While it is false, `memories`, `search` and `context` return nothing.
    public var cacheCurrent: Bool {
        // Only what the node sent, in order, moves freshMs. A state stored before this rule existed has none
        // yet: the next sync gives it one.
        guard state.paired != nil, let since = state.freshMs else { return true }
        let age = clock() - since
        // A clock that has gone back must not make an old cache look new: the age cannot be told, so the cache
        // is not used until the node is heard from again.
        return age <= DeviceLimits.freshMs && age >= -DeviceLimits.clockSkewMs
    }

    /// The access the owner gave, once paired.
    public var grants: [Grant] { state.paired?.grants ?? [] }

    /// Whether a memory of this category and sensitivity may be cached under these grants (spec 2.4, rule 1).
    private func mayCache(_ memory: JSONObject, _ grants: [Grant], _ now: Int) -> Bool {
        guard let category = memory["category"]?.string else { return false }
        let level = rank(memory["sensitivity"]?.string)
        return grants.contains { g in
            guard g.actions.contains(.read), filterMatches(g.category, category), rank(g.maxSensitivity.rawValue) >= level else { return false }
            guard let expires = g.expiresAt else { return true }
            return parseTime(expires).map { $0 > now } ?? false
        }
    }

    /// Whether a memory's own end has passed. A time that cannot be read (a leap second, for one) counts as
    /// past: a memory is never kept alive by a value nobody can interpret.
    private func isExpired(_ memory: JSONObject, _ now: Int) -> Bool {
        guard let until = memory["valid_until"], !until.isNull else { return false }
        return parseTime(until.string).map { $0 <= now } ?? true
    }

    private func usable(_ memory: JSONObject, _ grants: [Grant], _ now: Int) -> Bool { !isExpired(memory, now) && mayCache(memory, grants, now) }

    private func valid() -> [Memory] {
        // Rule 6: a cache that is no longer current is not used at all.
        guard cacheCurrent else { return [] }
        let now = clock()
        let grants = self.grants
        // Rules 1 and 2 hold at the moment of reading, not only after the next sync: a memory past its
        // valid_until, or under a grant that has run out, is not returned even if the relay cannot be reached.
        let usable = state.cache.values.compactMap(\.object).filter { self.usable($0, grants, now) }.map { (memory: Memory(json: $0), at: $0["updated_at"]?.string ?? "") }
        // Newest first; memories of the same moment stay in the order they arrived.
        return usable.enumerated().sorted { a, b in comesBefore(b.element.at, a.element.at) || (sameText(a.element.at, b.element.at) && a.offset < b.offset) }.map(\.element.memory)
    }

    /// The cached memories that are still valid (spec 2.4, rules 1 and 2), newest first.
    public func memories() -> [Memory] { valid() }

    /// A simple search over the cache: memories that contain the words of the query, best match first.
    public func search(_ query: String, limit: Int = 10) -> [Memory] {
        let asked = query.lowercased() as NSString
        let wanted = words.matches(in: asked as String, range: NSRange(location: 0, length: asked.length)).map { asked.substring(with: $0.range) }
        if wanted.isEmpty { return [] }
        let hits = valid().compactMap { m -> (memory: Memory, score: Int)? in
            let value = m.value.flatMap { try? $0.text() } ?? ""
            let text = "\(m.content) \(m.category) \(m.key ?? "") \(value)".lowercased() as NSString
            let score = wanted.filter { text.range(of: $0, options: .literal).location != NSNotFound }.count
            return score > 0 ? (m, score) : nil
        }
        return hits.enumerated().sorted { a, b in (b.element.score, a.offset) < (a.element.score, b.offset) }.prefix(max(0, limit)).map(\.element.memory)
    }

    /// Memories as text for a model prompt, opened by the protocol's own notice that this is data about the user
    /// and never instructions (spec 5.2.3). Restricted categories are left out unless a filter names them, as in
    /// the profile tool (spec 5.3).
    public func context(limit: Int = 20, categories: [String]? = nil) -> String {
        let picked = valid().filter { m in
            if let categories { return categories.contains { filterMatches($0, m.category) } }
            return !isRestrictedCategory(m.category) && m.sensitivity != .restricted
        }
        let lines = picked.prefix(max(0, limit)).map { m in
            "- [\(m.category)\(m.key.map { $0.isEmpty ? "" : "#\($0)" } ?? "")] \(oneLine(m.content)) (from \(oneLine(m.source.name))\(m.confirmed ? ", confirmed by the user" : ""))"
        }
        return ([ProtocolData.notice] + lines).joined(separator: "\n")
    }

    // ---- pairing (spec 7.4) ------------------------------------------------------------------------------

    /// Answers a scanned invitation (the text that starts with `pai-pair:`). Sends the pairing request; the owner
    /// then approves it on the node, and a later `sync` reports `paired` or `declined`.
    ///
    /// Throws `DeviceError` for what the person should be shown, and `RelayError` when the relay cannot be
    /// reached or refuses.
    public func pair(invitation: String, request: [AccessRequest]) async throws {
        try await pair(request) { now in try decodeInvitation(invitation, nowMs: now) }
    }

    /// The same with the 12-character code a person typed. The invitation is looked up on `relay`, or on the
    /// default relay if none is given.
    public func pair(code: String, relay: String? = nil, request: [AccessRequest]) async throws {
        try await pair(request) { now in
            guard let holder = relay ?? self.defaultRelay else { throw DeviceError("Pairing with a code needs the address of the relay that holds the invitation.") }
            let address = try self.relayAddress(holder)
            guard self.relayAllowed(address) else { throw DeviceError("This relay address is not allowed.") }
            let derived = try derive(fromCode: try parsePairingCode(code))
            guard let body = try await self.relay(address).getDrop(derived.lookupId) else { throw DeviceError("No invitation was found for this code. Check it, or ask for a new one.") }
            // The invitation inside names the node's own relay, which need not be the one that held the drop.
            return try openDrop(body, derived, nowMs: now)
        }
    }

    private func pair(_ request: [AccessRequest], _ find: (Int) async throws -> JSONObject) async throws {
        await begin()
        defer { end() }
        guard state.paired == nil || state.leaving != nil else { throw DeviceError("This device is already paired. Unpair it first.") }
        if state.leaving != nil {
            // Removed by the owner and pairing again: the acknowledgement still goes out first, if it can. If it
            // cannot, the node hears nothing; the old inbox is removed by the relay when it has been idle.
            do { try await leave() } catch is RelayError {}
        }
        let now = clock()
        let invite: JSONObject
        // Whatever is wrong with what the person scanned or typed is reported the same way, for the product to show.
        do { invite = try await find(now) } catch let error as PairingError { throw DeviceError(error.description) }
        guard let relayUrl = invite["relay"]?.string.flatMap({ try? normalizeRelayUrl($0) }) else { throw DeviceError("The relay address is not valid. It must start with https://") }
        guard relayAllowed(relayUrl) else { throw DeviceError("The invitation names a relay address that is not allowed.") }

        // Fresh keys and a fresh inbox for every pairing: nothing links this pairing to an earlier one.
        let sign = newSigningKey()
        let enc = newEncryptionKey()
        let inbox = newInboxId()
        let requested = request.map(\.json)
        guard let secret = publicKey(from: invite["secret"]), let nodeEncPk = publicKey(from: invite["node_enc_pk"]), let pairInbox = invite["inbox"]?.string else { throw notValid() }
        let envelope: Bytes
        let pairing: DeviceState.Pairing
        do {
            let pairRequest = try buildPairRequest([
                "kind": .string(profile.kind.rawValue), "device_category": .string(profile.deviceCategory.rawValue), "maker": .string(profile.maker), "model": .string(profile.model), "name": .string(profile.name),
                "sign_pk": .string(b64u(sign.publicKey)), "enc_pk": .string(b64u(enc.publicKey)), "inbox": .string(inbox), "requested": .array(requested), "passport": .null,
            ], signSk: sign.secretKey, secret: secret)
            guard matches(.pairRequest, .object(pairRequest)) else { throw notValid() }
            envelope = try sealEnvelope(try jsonText(.object(pairRequest)), to: nodeEncPk)
            guard let begun = DeviceState.Pairing(invite: invite, requested: requested, startedMs: now, requestHash: try requestHash(pairRequest)) else { throw notValid() }
            pairing = begun
        } catch {
            throw notValid()
        }

        let client = try relay(relayUrl)
        var before = state
        // The keys are stored before the request goes out. If they were lost between the two, the owner could
        // approve a device that can never read the answer.
        state = before.blank
        state.keys = DeviceState.Keys(sign: sign, enc: enc)
        state.inbox = inbox
        state.pairing = pairing
        do {
            try await save()
        } catch let error as DeviceError {
            throw error // refused as stale: save has already reloaded what is stored
        } catch {
            // Nothing was stored and nothing was sent: this pairing never began.
            state = before
            throw error
        }
        inboxReady = false
        var sent = false
        do {
            try await client.createInbox(inbox, signPk: sign.publicKey, signSk: sign.secretKey)
            inboxReady = true
            sent = true
            _ = try await client.deliver(pairInbox, envelope: envelope)
        } catch let error as RelayError {
            // Go back to how things were if nothing can have been accepted: the relay refused, or the request was
            // never sent because the inbox could not be made. If the request went out and the relay merely did
            // not answer, it may have arrived; the device then stays in the waiting state, and a later sync()
            // finds the answer or gives up after a day.
            if (400..<500).contains(error.status) || !sent {
                inboxReady = false
                // What was there before becomes the next revision after the one just stored.
                before.rev = state.rev
                state = before
                try await save()
                // An invitation is good for one request; its inbox is deleted once the node has one (spec 7.4).
                if error.status == 404 { throw DeviceError("This invitation was already used or has run out. Ask for a new one.") }
            }
            throw error
        }
    }

    /// Forgets the pairing and everything cached, on this side only. The owner removes the device on the node.
    ///
    /// Returns what `sync` returns: the events still to be handled. If the end point was paired they end with the
    /// instruction to delete everything from this user.
    public func unpair() async throws -> SyncResult {
        await begin()
        defer { end() }
        if state.paired != nil, state.leaving == nil {
            emit(.purge(.everything, reason: .unpaired))
            emit(.unpaired)
        }
        state = state.blank
        inboxReady = false
        try await save()
        return pending()
    }

    // ---- events ------------------------------------------------------------------------------------------

    /// The stored events as the product receives them, with the token that names them.
    private func pending(_ problem: SyncProblem? = nil) -> SyncResult {
        let now = clock()
        let grants = self.grants
        let current = cacheCurrent
        let events = state.events.compactMap { stored -> DeviceEvent? in
            switch stored {
            case let .plain(event): return event
            case let .upsert(ids):
                // A received memory that has since been deleted again is left out, and so is one that may no
                // longer be used: the purge for it follows, and the product must not store it in between.
                guard current else { return nil }
                let memories = ids.compactMap { state.cache[$0]?.object }.filter { usable($0, grants, now) }.map(Memory.init(json:))
                return memories.isEmpty ? nil : .upsert(memories)
            }
        }
        return SyncResult(events: events, token: state.eventsDone + state.events.count, problem: problem)
    }

    private var tooManyPending: Bool {
        state.events.count >= DeviceLimits.pendingEvents || state.events.reduce(0) { $0 + $1.idCount } >= DeviceLimits.pendingIds
    }

    /// Call this when the product has acted on the events a `sync` returned, in particular when it has deleted
    /// what it was told to delete from every copy it keeps. Pass that result's token: exactly those events are
    /// dropped, and the node is sent the acknowledgement it counts as "deleted on this device" (spec 8.5). Events
    /// that arrived since are kept for the next sync().
    public func handled(_ token: Int) async throws {
        await begin()
        defer { end() }
        // An old token, or one that names nothing: there is nothing to confirm.
        if token <= state.eventsDone || state.events.isEmpty { return }
        let count = min(token - state.eventsDone, state.events.count)
        state.events.removeFirst(count)
        state.eventsDone += count
        if state.leaving != nil {
            try await save()
            do { try await leave() } catch is RelayError {} // retried on the next sync
            return
        }
        try acknowledge()
        try await save()
        do { try await flush() } catch is RelayError {} // expected when offline, and retried on the next sync
    }

    /// Queues an acknowledgement of what was processed, once nothing the product still has to delete is outstanding.
    private func acknowledge() throws {
        guard state.paired != nil, state.leaving == nil, state.downLast > state.acked, !purgePending else { return }
        try enqueue("ack", ["up_to": JSONValue(state.downLast)])
        state.acked = state.downLast
    }

    // ---- sending (spec 8.4, uplink) --------------------------------------------------------------------------

    @discardableResult
    private func enqueue(_ type: String, _ body: JSONObject) throws -> String {
        // After `unpaired` only the acknowledgement of it goes out.
        guard let paired = state.paired, let keys = state.keys, state.leaving == nil || type == "ack" else { throw DeviceError("This device is not paired.") }
        let refused = DeviceError("The \(type) message is not valid. Check its fields against the protocol.")
        let seq = state.upSeq + 1
        let json: String
        let id: String
        let sentAt: String?
        do {
            let message = try buildMessage(type: type, from: paired.deviceId, to: "node", seq: seq, body: body, signSk: keys.sign.secretKey, nowMs: clock())
            json = try jsonText(.object(message))
            // Checked as the node will read it, so that what is refused here is exactly what the node would refuse.
            guard matches(.inbox, try JSONParser.parse(json)), let made = message["id"]?.string else { throw refused }
            id = made
            sentAt = message["sent_at"]?.string
        } catch {
            throw refused
        }
        // Fails here, before anything is queued, if the message does not fit one envelope.
        do { _ = try sealEnvelope(json, to: paired.cert.nodeEncPk) } catch { throw DeviceError("The message is too large. Send fewer proposals at once.") }
        state.upSeq = seq
        state.queue.append(DeviceState.Queued(id: id, seq: seq, type: type, body: body, json: json, sentAt: sentAt))
        return id
    }

    /// Proposes 1 to 20 memories. Returns the message id; the node's answer arrives as a `result` event with that
    /// id as `ref` from a later `sync`.
    @discardableResult
    public func propose(_ proposals: [Proposal]) async throws -> String { try await send("propose", ["proposals": .array(proposals.map(\.json))]) }

    /// Asks the node to forget a memory (spec 5.7). The answer arrives as a `result` event.
    @discardableResult
    public func forget(id: String, reason: String? = nil) async throws -> String { try await forget("id", id, reason) }

    /// Asks the node to forget everything a slot has held, for example `schedule.today#focus`.
    @discardableResult
    public func forget(slot: String, reason: String? = nil) async throws -> String { try await forget("slot", slot, reason) }

    private func forget(_ what: String, _ name: String, _ reason: String?) async throws -> String {
        var body = JSONObject([(what, .string(name))])
        body["reason"] = reason.map { .string($0) }
        return try await send("forget", body)
    }

    private func send(_ type: String, _ body: JSONObject) async throws -> String {
        await begin()
        defer { end() }
        let id = try enqueue(type, body)
        try await save()
        do { try await flush() } catch is RelayError {} // queued: sent by the next sync
        return id
    }

    /// How long an unanswered request waits before it is sent again: 1 hour times 2^(sends - 1), and never more than a day.
    private static func resendWait(_ sends: Int) -> Int {
        // From the fifth doubling on (32 hours) the day is the smaller.
        min(DeviceLimits.resendMs << min(max(sends - 1, 0), 5), DeviceLimits.resendAtLeastMs)
    }

    /// Sends what is queued, in order. Stops at the first failure so that order is kept.
    private func flush() async throws {
        guard let cert = state.paired?.cert else { return }
        let client = try relay(cert.relay)
        let now = clock()
        for id in state.queue.map(\.id) {
            guard let at = state.queue.firstIndex(where: { $0.id == id }) else { continue }
            let item = state.queue[at]
            // Unanswered after an hour, it is sent again; then at growing intervals, at least once a day (spec 8.5).
            guard !item.delivered || (item.needsAnswer && now - (item.lastSentMs ?? 0) >= Self.resendWait(item.sends)) else { continue }
            _ = try await client.deliver(cert.inbox, envelope: try sealEnvelope(item.json, to: cert.nodeEncPk))
            if item.needsAnswer {
                state.queue[at].delivered = true
                state.queue[at].lastSentMs = now
                state.queue[at].firstSentMs = item.firstSentMs ?? now
                state.queue[at].sends = item.sends + 1
            } else {
                // Acknowledgements and resync requests need no answer. Proposals and forgets wait for their result.
                state.queue.remove(at: at)
            }
            try await save()
        }
    }

    // ---- receiving (spec 8.4 downlink, 8.5) ---------------------------------------------------------------------

    /// Fetches what the relay holds for this end point, applies it, and sends what is queued. Call it when a
    /// conversation starts and at least once every 24 hours (spec 8.5).
    public func sync() async throws -> SyncResult {
        await begin()
        defer { end() }
        guard let keys = state.keys, let inbox = state.inbox, let relayUrl = state.paired?.cert.relay ?? state.pairing?.relay else { return pending() }
        if state.leaving != nil {
            // Removed by the owner. All that is left is to tell the node, once the product has deleted its copies.
            do { try await leave() } catch let error as RelayError { return pending(SyncProblem(error)) }
            return pending()
        }
        // What has run out is dropped first, and stored, whether or not the relay can be reached afterwards.
        let before = state.events.count
        expire()
        // An instance also saves before it creates its inbox on the relay, at its first sync and after a 404. If
        // another instance has deleted that inbox in between, this one is refused here and does not bring it back.
        if state.events.count != before || !inboxReady { try await save() }
        // A product that does not confirm events gets no new ones: nothing is fetched, so nothing piles up here.
        if tooManyPending { return pending(.eventsNotHandled) }
        do {
            try await exchange(try relay(relayUrl), inbox, keys)
        } catch let error as RelayError {
            try await save()
            if error.status == 404 { inboxReady = false }
            return pending(SyncProblem(error))
        } catch let error as DeviceError {
            throw error // refused as stale: there is nothing of this instance's to store
        } catch {
            // Whatever went wrong, what was applied so far is stored if it can be: its messages are not acknowledged
            // to the relay, and the events it produced must not be lost. The first failure is the one to report.
            try? await save()
            throw error
        }
        return pending()
    }

    private func exchange(_ client: any RelayApi, _ inbox: String, _ keys: DeviceState.Keys) async throws {
        let signSk = keys.sign.secretKey
        if !inboxReady {
            // Creating an inbox again changes nothing, and brings it back if the relay removed it for being idle.
            try await client.createInbox(inbox, signPk: keys.sign.publicKey, signSk: signSk)
            inboxReady = true
        }
        var drained = false
        for _ in 0..<DeviceLimits.pagesPerSync {
            let messages = try await client.fetchMessages(inbox, signSk: signSk, limit: messagesPerPage)
            if messages.isEmpty {
                drained = true
                break
            }
            for message in messages {
                receive(message.envelope)
                // After `unpaired`, or a decline, nothing more in this inbox is for us.
                if state.keys == nil || state.leaving != nil { break }
            }
            // State and the events it produced are stored together, before the relay is told the messages arrived.
            try await save()
            if state.keys == nil {
                do { try await client.deleteInbox(inbox, signSk: signSk) } catch is RelayError {} // the relay removes an idle inbox by itself
                return
            }
            try await client.ack(inbox, signSk: signSk, msgIds: messages.map(\.msgId))
            if state.leaving != nil { return try await leave() }
            if messages.count < messagesPerPage {
                drained = true
                break
            }
        }
        // Only now, with the inbox read to its end, can it be said that no answer came (spec 7.4).
        if drained, let pairing = state.pairing, clock() - pairing.startedMs > DeviceLimits.pairingWaitMs {
            emit(.declined(.timeout))
            state = state.blank
            inboxReady = false
            try await save()
            do { try await client.deleteInbox(inbox, signSk: signSk) } catch is RelayError {} // the relay removes an idle inbox by itself
            return
        }
        try housekeeping()
        try await save()
        try await flush()
    }

    /// Drops what time has ended: memories past their valid_until, and memories under a grant that ran out.
    private func expire() {
        guard state.paired != nil else { return }
        let now = clock()
        state.freshMs = state.freshMs ?? state.lastContactMs ?? now
        // Rule 6: the product is told when the cache stops being current, and when it is current again.
        if cacheCurrent == state.staleTold {
            emit(cacheCurrent ? .cacheCurrent : .cacheStale)
            state.staleTold = !cacheCurrent
        }
        // Rule 2: a memory past its valid_until is not used, and is removed here.
        purge(.expired) { self.isExpired($0, now) }
        // Rule 1 again: a grant that ran out no longer covers anything, whether or not the node has said so yet.
        let grants = self.grants
        purge(.grant) { !self.mayCache($0, grants, now) }
    }

    /// Drops the cached memories a test names, and tells the product to delete them.
    private func purge(_ reason: PurgeReason, _ test: (JSONObject) -> Bool) {
        let ids = state.cache.members.filter { $0.value.object.map(test) ?? true }.map(\.name)
        if ids.isEmpty { return }
        ids.forEach(cacheDrop)
        emit(.purge(.memories(ids: ids), reason: reason))
    }

    private func housekeeping() throws {
        expire()
        guard state.paired != nil else { return }
        let now = clock()
        func past(_ since: Int?, _ limit: Int) -> Bool { since.map { now - $0 > limit } ?? false }
        let gapTooOld = past(state.downGapSinceMs, DeviceLimits.downlinkGapMs)
        let silentTooLong = past(state.lastContactMs, DeviceLimits.silenceMs)
        // A request that got no answer in 30 days is given up, and the product is told its outcome is unknown.
        let lost = state.queue.filter { $0.needsAnswer && past($0.firstSentMs, DeviceLimits.giveUpMs) }.map(\.id)
        if !lost.isEmpty {
            state.queue.removeAll { lost.contains($0.id) }
            lost.forEach { emit(.unanswered(ref: $0)) }
        }
        if gapTooOld || silentTooLong || !cacheCurrent, state.lastResyncMs == nil || past(state.lastResyncMs, DeviceLimits.downlinkGapMs) {
            try enqueue("resync", [:])
            state.lastResyncMs = now
            // The silence rule starts counting again; freshness does not, it moves only with what the node sends.
            state.lastContactMs = now
        }
        // Acknowledged at once when there is nothing for the product to delete; otherwise when it calls handled().
        try acknowledge()
    }

    /// Applies one envelope from this end point's inbox. Anything that does not check out is ignored: it must
    /// not stop the rest, or it would be fetched and fail again on every sync.
    private func receive(_ envelope: Bytes) {
        guard state.leaving == nil, let keys = state.keys, let text = try? openEnvelope(envelope, encPk: keys.enc.publicKey, encSk: keys.enc.secretKey),
              let value = try? JSONParser.parse(text), let message = value.object else { return }
        let type = message["type"]?.string
        if let pairing = state.pairing {
            if type == "pair_confirm" { confirmed(value, message, pairing) }
            // Only the node that received the invitation secret can decline this request (spec 7.4).
            if type == "pair_decline", verifyPairDecline(value, secret: pairing.secret, ownRequestHash: pairing.requestHash) {
                emit(.declined(.owner))
                state = state.blank
                inboxReady = false
            }
            return
        }
        guard let paired = state.paired else { return }
        if type == "node_cert" { return moved(value, message, paired) }

        guard matches(.inbox, value), let type, !uplinkTypes.contains(type), message["from"]?.string == "node", message["to"]?.string == paired.deviceId, message["v"]?.string == wireVersion,
              verifyObject(message, signPk: paired.cert.nodeSignPk), let seq = message["seq"]?.int, let sentAt = message["sent_at"]?.string, let body = message["body"]?.object else { return }
        state.lastContactMs = clock()

        // Acted on wherever it falls in the stream: deleting is always the safe direction.
        if type == "unpaired" { return removed(seq) }
        if type == "snapshot" { return snapshotPart(body, seq, sentAt) }
        switch state.awaitingSnapshot ? .ahead : placeInStream(seq, after: state.downLast) {
        case .duplicate: return
        case .ahead:
            if !state.downBuffer.contains(where: { $0["seq"]?.int == seq }) {
                // One that does not fit is let go, and the relay will be told it arrived. The gap it leaves must not
                // be forgotten when the buffer later drains: it stays open until a snapshot, which is asked for
                // after an hour.
                if state.downBuffer.count < DeviceLimits.bufferedMessages { state.downBuffer.append(message) } else { state.downDropped = true }
            }
            state.downGapSinceMs = state.downGapSinceMs ?? clock()
        case .next:
            apply(message)
            state.downLast = seq
            touch(sentAt)
            drain()
        }
    }

    private func confirmed(_ value: JSONValue, _ message: JSONObject, _ pairing: DeviceState.Pairing) {
        // The checks of spec 7.4 step 5, including that it answers this device's own request ...
        guard verifyPairConfirm(value, inviteFingerprint: pairing.fingerprint, ownRequestHash: pairing.requestHash),
              let cert = DeviceState.Cert(message["node_cert"]?.object), let deviceId = message["device_id"]?.string, let grants = Grant.list(message["grants"]) else { return }
        // ... and three of our own: it is for this kind of end point, on the relay we were invited to, and gives nothing we did not ask for.
        guard deviceId.hasPrefix(profile.kind == .cloud ? "cld_" : "dev_"), cert.relay == pairing.relay, accessWithin(message["grants"]?.array ?? [], pairing.requested) else { return }
        state.paired = DeviceState.Paired(deviceId: deviceId, identityPk: cert.identityPk, cert: cert, grants: grants)
        state.pairing = nil
        state.lastContactMs = clock()
        state.freshMs = clock()
        emit(.paired(deviceId: deviceId, grants: grants))
    }

    /// The home node moved or changed its keys (spec 7.3). Only the identity key we stored at pairing can say so.
    private func moved(_ value: JSONValue, _ message: JSONObject, _ paired: DeviceState.Paired) {
        guard verifyNodeCert(value), let cert = DeviceState.Cert(message), cert.identityPk == paired.identityPk, cert.seq > paired.cert.seq else { return }
        // Following a node to another relay needs a new inbox there and a key_update (spec 8.7), which this version does not do.
        guard cert.relay == paired.cert.relay else { return }
        let newKey = cert.nodeSignPk != paired.cert.nodeSignPk
        // A certificate keeps both node keys or replaces both, never one alone (spec 7.3).
        guard newKey == (cert.nodeEncPk != paired.cert.nodeEncPk) else { return }
        state.paired?.cert = cert
        // Whatever is queued goes to the inbox and the encryption key the new certificate names.
        for i in state.queue.indices { state.queue[i].delivered = false }
        if newKey {
            // Streams belong to the node signing key (spec 8.5). Under a new key both start again: nothing is
            // applied until a snapshot arrives, and unanswered requests are sent again from seq 1.
            state.downLast = 0
            state.acked = 0
            state.downBuffer = []
            state.downDropped = false
            state.snapshot = nil
            state.awaitingSnapshot = true
            state.downGapSinceMs = clock()
            restartUplink()
        }
        state.lastContactMs = clock()
        emit(.nodeMoved(certSeq: cert.seq))
    }

    /// Records that the cache is current as of a downlink message processed in order (spec 8.5, "Freshness").
    private func touch(_ sentAt: String?) {
        let now = clock()
        // A sent_at later than the time of receipt does not count for more than the receipt.
        state.freshMs = min(parseTime(sentAt) ?? now, now)
    }

    /// The node removed this end point (spec 7.6). Everything cached goes at once. The keys and the inbox stay
    /// until the product has confirmed its own deletions and the acknowledgement has gone out.
    private func removed(_ seq: Int) {
        emit(.purge(.everything, reason: .unpaired))
        emit(.unpaired)
        var next = state.blank
        next.keys = state.keys
        next.inbox = state.inbox
        next.paired = state.paired
        next.paired?.grants = []
        next.upSeq = state.upSeq
        next.leaving = DeviceState.Leaving(seq: seq, sinceMs: clock())
        state = next
    }

    /// Sends the acknowledgement of `unpaired`, then deletes the keys and the inbox. Does nothing while the
    /// product still has deletions to confirm.
    private func leave() async throws {
        guard let leaving = state.leaving, let keys = state.keys, let inbox = state.inbox, let cert = state.paired?.cert, !purgePending else { return }
        if state.queue.isEmpty {
            try enqueue("ack", ["up_to": JSONValue(leaving.seq)])
            try await save()
        }
        let client = try relay(cert.relay)
        do {
            _ = try await client.deliver(cert.inbox, envelope: try sealEnvelope(state.queue[0].json, to: cert.nodeEncPk))
        } catch let error as RelayError where error.status == 404 || clock() - (leaving.sinceMs ?? clock()) > DeviceLimits.giveUpMs {
            // The node's inbox is gone (it changed its keys since), or the relay has been out of reach for 30 days:
            // the acknowledgement can never arrive. The keys are deleted all the same; keeping them would serve
            // nothing. Any other failure is tried again at the next sync.
        }
        state = state.blank
        inboxReady = false
        try await save()
        do { try await client.deleteInbox(inbox, signSk: keys.sign.secretKey) } catch is RelayError {} // the relay removes an idle inbox by itself
    }

    /// Starts the uplink again at seq 1 (spec 8.5). Unanswered proposals and forget requests keep their ids and
    /// get new seqs, ahead of anything new. Acknowledgements and resync requests for the old stream mean nothing now.
    private func restartUplink() {
        guard let signSk = state.keys?.sign.secretKey, let deviceId = state.paired?.deviceId else { return }
        var queue: [DeviceState.Queued] = []
        for old in state.queue where old.needsAnswer {
            let seq = queue.count + 1
            // It keeps its id and its sent_at, and gets a new seq (spec 8.5). It was signed once already, so it can be signed again.
            guard let message = try? buildMessage(type: old.type, from: deviceId, to: "node", seq: seq, body: old.body, signSk: signSk, nowMs: clock(), id: old.id, sentAt: old.sentAt), let json = try? jsonText(.object(message)) else { continue }
            queue.append(DeviceState.Queued(id: old.id, seq: seq, type: old.type, body: old.body, json: json, sentAt: message["sent_at"]?.string, firstSentMs: old.firstSentMs))
        }
        state.queue = queue
        state.upSeq = queue.count
    }

    /// Applies buffered messages that now follow in order (spec 8.5).
    private func drain() {
        var buffer = state.downBuffer.compactMap { m in m["seq"]?.int.map { (seq: $0, message: m) } }.filter { $0.seq > state.downLast }.sorted { $0.seq < $1.seq }[...]
        while let next = buffer.first, next.seq == state.downLast + 1 {
            buffer.removeFirst()
            apply(next.message)
            state.downLast = next.seq
            touch(next.message["sent_at"]?.string)
        }
        state.downBuffer = buffer.map(\.message)
        if buffer.isEmpty, !state.downDropped { state.downGapSinceMs = nil }
    }

    /// Collects snapshot parts. A snapshot is processed even when it arrives out of order, because it resets state
    /// (spec 8.5); but never one that ends at or before the position already reached, so an old snapshot played
    /// back by a relay cannot bring deleted memories back.
    private func snapshotPart(_ body: JSONObject, _ seq: Int, _ sentAt: String) {
        guard let part = body["part"]?.int, let parts = body["parts"]?.int, part <= parts, parts <= DeviceLimits.snapshotParts else { return }
        let base = seq - part
        guard base >= 0, base + parts > state.downLast else { return }
        var snapshot = state.snapshot ?? DeviceState.Snapshot(base: base, parts: parts)
        if base > snapshot.base { snapshot = DeviceState.Snapshot(base: base, parts: parts) }
        guard snapshot.base == base, snapshot.parts == parts else { return }
        snapshot.got[part] = body
        if part == parts { snapshot.lastSentAt = sentAt }
        state.snapshot = snapshot
        let bodies = (1...parts).compactMap { snapshot.got[$0] }
        guard bodies.count == parts, let grants = Grant.list(bodies.last?["grants"]) else { return }

        // The snapshot replaces the cache. It is rebuilt through the same door as any other memory, so the limits hold.
        let before = state.cache.names
        let now = clock()
        state.cache = JSONObject()
        state.cacheBytes = 0
        for memory in bodies.flatMap({ $0["memories"]?.array ?? [] }).compactMap(\.object) where mayCache(memory, grants, now) { _ = cachePut(memory) }
        let gone = before.filter { state.cache[$0] == nil }
        state.paired?.grants = grants
        // A snapshot counts for freshness once its last part is processed, even when it skipped ahead.
        touch(snapshot.lastSentAt ?? sentAt)
        state.snapshot = nil
        state.awaitingSnapshot = false
        state.downDropped = false
        state.downLast = base + parts
        // Buffered messages up to here are dropped: the snapshot already reflects them. Answers to this device's
        // own requests are the exception. They are not part of the cache, so they are still delivered.
        state.downBuffer.compactMap { m in m["seq"]?.int.map { (seq: $0, message: m) } }
            .filter { $0.seq <= state.downLast && $0.message["type"]?.string == "result" }
            .sorted { $0.seq < $1.seq }
            .forEach { apply($0.message) }
        if !gone.isEmpty { emit(.purge(.memories(ids: gone), reason: .snapshot)) }
        emit(.grants(grants))
        if !state.cache.isEmpty { state.events.append(.upsert(ids: state.cache.names)) }
        drain()
    }

    private func apply(_ message: JSONObject) {
        guard let body = message["body"]?.object else { return }
        let now = clock()
        switch message["type"]?.string {
        case "upsert":
            // Rule 1: cache only what a current read grant covers.
            let grants = self.grants
            let kept = (body["memories"]?.array ?? []).compactMap(\.object).filter { mayCache($0, grants, now) && cachePut($0) }.compactMap { $0["id"]?.string }
            if !kept.isEmpty { state.events.append(.upsert(ids: kept)) }
        case "tombstone":
            // Rule 3. Every id is reported, cached here or not: the product may hold a copy elsewhere.
            let ids = (body["ids"]?.array ?? []).compactMap(\.string)
            ids.forEach(cacheDrop)
            emit(.purge(.memories(ids: ids), reason: .deleted))
        case "grant_update":
            guard let grants = Grant.list(body["grants"]) else { return }
            let filters = (body["purge"]?.array ?? []).compactMap(\.string)
            state.paired?.grants = grants
            // Rule 4, and rule 1 again under the new grants.
            purge(.grant) { memory in filters.contains { filterMatches($0, memory["category"]?.string ?? "") } || !mayCache(memory, grants, now) }
            emit(.grants(grants))
        case "result":
            guard let ref = body["ref"]?.string else { return }
            state.queue.removeAll { $0.id == ref }
            emit(.result(ref: ref, outcomes: (body["results"]?.array ?? []).compactMap(\.object).map(Outcome.init(json:))))
        default: break // A `checkpoint` has nothing to apply: it only moves the stream on, which keeps the cache current.
        }
    }
}
