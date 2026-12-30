// What a device stores: the same shape as in the other SDKs, member for member.

/// A stored state this version does not read.
private struct Unreadable: Error {}

struct DeviceState: Sendable {
    struct Keys: Sendable {
        var sign: KeyPair
        var enc: KeyPair
    }

    /// The parts of a node certificate a device uses. Made only from a certificate that was checked.
    struct Cert: Sendable {
        let json: JSONObject
        let identityPk: String
        let nodeSignPk: Bytes
        let nodeEncPk: Bytes
        let inbox: String
        /// In its one form.
        let relay: String
        let seq: Int

        init?(_ json: JSONObject?) {
            guard let json, let identityPk = json["identity_pk"]?.string, let nodeSignPk = publicKey(from: json["node_sign_pk"]), let nodeEncPk = publicKey(from: json["node_enc_pk"]),
                  let inbox = json["inbox"]?.string, let relay = json["relay"]?.string.flatMap({ try? normalizeRelayUrl($0) }), let seq = json["seq"]?.int else { return nil }
            self.json = json
            self.identityPk = identityPk
            self.nodeSignPk = nodeSignPk
            self.nodeEncPk = nodeEncPk
            self.inbox = inbox
            self.relay = relay
            self.seq = seq
        }
    }

    struct Pairing: Sendable {
        let invite: JSONObject
        /// In its one form.
        let relay: String
        let fingerprint: String
        let secret: Bytes
        let requested: [JSONValue]
        let startedMs: Int
        let requestHash: String

        init?(invite: JSONObject?, requested: [JSONValue]?, startedMs: Int?, requestHash: String?) {
            guard let invite, let relay = invite["relay"]?.string.flatMap({ try? normalizeRelayUrl($0) }), let fingerprint = invite["fp"]?.string,
                  let secret = publicKey(from: invite["secret"]), let requested, let startedMs, let requestHash else { return nil }
            self.invite = invite
            self.relay = relay
            self.fingerprint = fingerprint
            self.secret = secret
            self.requested = requested
            self.startedMs = startedMs
            self.requestHash = requestHash
        }
    }

    struct Paired: Sendable {
        var deviceId: String
        var identityPk: String
        var cert: Cert
        var grants: [Grant]
    }

    struct Queued: Sendable {
        var id: String
        var seq: Int
        var type: String
        var body: JSONObject
        var json: String
        var delivered = false
        var sentAt: String?
        var firstSentMs: Int?
        var lastSentMs: Int?
        var sends = 0

        var needsAnswer: Bool { type == "propose" || type == "forget" }
    }

    struct Snapshot: Sendable {
        var base: Int
        var parts: Int
        var got: [Int: JSONObject] = [:]
        var lastSentAt: String?
    }

    struct Leaving: Sendable {
        var seq: Int
        /// Missing in a state stored before it was recorded.
        var sinceMs: Int?
    }

    /// An event waiting for the product. Received memories are named only: what is returned is what is cached then.
    enum Event: Sendable {
        case upsert(ids: [String])
        case plain(DeviceEvent)

        var isPurge: Bool { if case .plain(.purge) = self { return true } else { return false } }
        var idCount: Int {
            switch self {
            case let .upsert(ids), let .plain(.purge(.memories(ids), _)): return ids.count
            default: return 0
            }
        }
    }

    var keys: Keys?
    var inbox: String?
    var pairing: Pairing?
    var paired: Paired?
    var downLast = 0
    var downBuffer: [JSONObject] = []
    var downGapSinceMs: Int?
    var downDropped = false
    var awaitingSnapshot = false
    var acked = 0
    var snapshot: Snapshot?
    var freshMs: Int?
    var staleTold = false
    /// The node sent `unpaired`: the keys stay until the product has confirmed its deletions and the
    /// acknowledgement has gone out (spec 7.6).
    var leaving: Leaving?
    var upSeq = 0
    var queue: [Queued] = []
    /// Memories by id, in the order they arrived.
    var cache = JSONObject()
    var cacheBytes = 0
    var rev = 0
    var eventsDone = 0
    var events: [Event] = []
    var lastResyncMs: Int?
    var lastContactMs: Int?

    init() {}

    /// An empty state that continues this one: the pending events, their numbering and the revision carry over.
    var blank: DeviceState {
        var next = DeviceState()
        next.events = events
        next.eventsDone = eventsDone
        next.rev = rev
        return next
    }
}

// ---- as JSON --------------------------------------------------------------------------------

private extension JSONObject {
    /// An optional whole number. One that is there and is something else makes the state unreadable.
    func whole(_ name: String) throws -> Int? {
        guard let value = self[name], !value.isNull else { return nil }
        guard let number = value.int else { throw Unreadable() }
        return number
    }

    func text(_ name: String) throws -> String {
        guard let text = self[name]?.string else { throw Unreadable() }
        return text
    }

    func bytes(_ name: String, _ count: Int) throws -> Bytes {
        guard let bytes = try? fromB64u(try text(name)), bytes.count == count else { throw Unreadable() }
        return bytes
    }

    func object(_ name: String) throws -> JSONObject? {
        guard let value = self[name], !value.isNull else { return nil }
        guard let object = value.object else { throw Unreadable() }
        return object
    }

    func objects(_ name: String) throws -> [JSONObject] {
        guard let value = self[name], !value.isNull else { return [] }
        guard let items = value.array else { throw Unreadable() }
        return try items.map { item in
            guard let object = item.object else { throw Unreadable() }
            return object
        }
    }
}

private func strings(_ value: JSONValue?) throws -> [String] {
    guard let items = value?.array else { throw Unreadable() }
    return try items.map { item in
        guard let text = item.string else { throw Unreadable() }
        return text
    }
}

extension DeviceState {
    static let format = "pai-device-state"

    /// Reads a stored state. Nil if this version does not read it.
    init?(json: JSONObject) {
        do { try self.init(reading: json) } catch { return nil }
    }

    private init(reading json: JSONObject) throws {
        guard json["format"]?.string == Self.format, json["v"]?.int == 1 else { throw Unreadable() }
        if let k = try json.object("keys") {
            keys = Keys(sign: KeyPair(publicKey: try k.bytes("sign_pk", 32), secretKey: try k.bytes("sign_sk", 64)), enc: KeyPair(publicKey: try k.bytes("enc_pk", 32), secretKey: try k.bytes("enc_sk", 32)))
        }
        inbox = json["inbox"]?.string
        if let p = try json.object("pairing") {
            guard let known = Pairing(invite: try p.object("invite"), requested: p["requested"]?.array, startedMs: try p.whole("started_ms"), requestHash: p["request_hash"]?.string) else { throw Unreadable() }
            pairing = known
        }
        if let p = try json.object("paired") {
            guard let cert = Cert(try p.object("cert")), let grants = Grant.list(p["grants"]) else { throw Unreadable() }
            paired = Paired(deviceId: try p.text("device_id"), identityPk: try p.text("identity_pk"), cert: cert, grants: grants)
        }
        downLast = try json.whole("down_last") ?? 0
        downBuffer = try json.objects("down_buffer")
        downGapSinceMs = try json.whole("down_gap_since_ms")
        downDropped = json["down_dropped"]?.bool ?? false
        awaitingSnapshot = json["awaiting_snapshot"]?.bool ?? false
        acked = try json.whole("acked") ?? 0
        if let s = try json.object("snapshot") {
            guard let base = try s.whole("base"), let parts = try s.whole("parts"), let got = try s.object("got") else { throw Unreadable() }
            var snapshot = Snapshot(base: base, parts: parts, lastSentAt: s["last_sent_at"]?.string)
            for (part, body) in got.members {
                guard let n = Int(part), let body = body.object else { throw Unreadable() }
                snapshot.got[n] = body
            }
            self.snapshot = snapshot
        }
        freshMs = try json.whole("fresh_ms")
        staleTold = json["stale_told"]?.bool ?? false
        if let l = try json.object("leaving") {
            guard let seq = try l.whole("seq") else { throw Unreadable() }
            leaving = Leaving(seq: seq, sinceMs: try l.whole("since_ms"))
        }
        upSeq = try json.whole("up_seq") ?? 0
        queue = try json.objects("queue").map { q in
            guard let seq = try q.whole("seq"), let body = try q.object("body") else { throw Unreadable() }
            return Queued(id: try q.text("id"), seq: seq, type: try q.text("type"), body: body, json: try q.text("json"), delivered: q["delivered"]?.bool ?? false, sentAt: q["sent_at"]?.string, firstSentMs: try q.whole("first_sent_ms"), lastSentMs: try q.whole("last_sent_ms"), sends: try q.whole("sends") ?? 0)
        }
        cache = try json.object("cache") ?? JSONObject()
        guard cache.values.allSatisfy({ $0.object != nil }) else { throw Unreadable() }
        cacheBytes = try json.whole("cache_bytes") ?? 0
        rev = try json.whole("rev") ?? 0
        eventsDone = try json.whole("events_done") ?? 0
        events = try json.objects("events").map(Event.init(reading:))
        lastResyncMs = try json.whole("last_resync_ms")
        lastContactMs = try json.whole("last_contact_ms")
    }

    var json: JSONObject {
        func whole(_ value: Int?) -> JSONValue? { value.map { JSONValue($0) } }
        func flag(_ value: Bool) -> JSONValue? { value ? .bool(true) : nil }
        var out: JSONObject = ["format": .string(Self.format), "v": 1]
        if let keys {
            out["keys"] = ["sign_pk": .string(b64u(keys.sign.publicKey)), "sign_sk": .string(b64u(keys.sign.secretKey)), "enc_pk": .string(b64u(keys.enc.publicKey)), "enc_sk": .string(b64u(keys.enc.secretKey))]
        }
        out["inbox"] = inbox.map { .string($0) }
        if let p = pairing {
            out["pairing"] = ["invite": .object(p.invite), "requested": .array(p.requested), "started_ms": JSONValue(p.startedMs), "request_hash": .string(p.requestHash)]
        }
        if let p = paired {
            out["paired"] = ["device_id": .string(p.deviceId), "identity_pk": .string(p.identityPk), "cert": .object(p.cert.json), "grants": .array(p.grants.map { .object($0.json) })]
        }
        out["down_last"] = JSONValue(downLast)
        out["down_buffer"] = .array(downBuffer.map { .object($0) })
        out["down_gap_since_ms"] = whole(downGapSinceMs)
        out["down_dropped"] = flag(downDropped)
        out["awaiting_snapshot"] = flag(awaitingSnapshot)
        out["acked"] = JSONValue(acked)
        if let s = snapshot {
            var members: JSONObject = ["base": JSONValue(s.base), "parts": JSONValue(s.parts), "got": .object(JSONObject(s.got.sorted { $0.key < $1.key }.map { (String($0.key), .object($0.value)) }))]
            members["last_sent_at"] = s.lastSentAt.map { .string($0) }
            out["snapshot"] = .object(members)
        }
        out["fresh_ms"] = whole(freshMs)
        out["stale_told"] = flag(staleTold)
        if let l = leaving {
            var body: JSONObject = ["seq": JSONValue(l.seq)]
            body["since_ms"] = l.sinceMs.map { JSONValue($0) }
            out["leaving"] = .object(body)
        }
        out["up_seq"] = JSONValue(upSeq)
        out["queue"] = .array(queue.map { q in
            var item: JSONObject = ["id": .string(q.id), "seq": JSONValue(q.seq), "type": .string(q.type), "body": .object(q.body), "json": .string(q.json), "delivered": .bool(q.delivered)]
            item["sent_at"] = q.sentAt.map { .string($0) }
            item["first_sent_ms"] = whole(q.firstSentMs)
            item["last_sent_ms"] = whole(q.lastSentMs)
            item["sends"] = JSONValue(q.sends)
            return .object(item)
        })
        out["cache"] = .object(cache)
        out["cache_bytes"] = JSONValue(cacheBytes)
        out["rev"] = JSONValue(rev)
        out["events_done"] = JSONValue(eventsDone)
        out["events"] = .array(events.map { .object($0.json) })
        out["last_resync_ms"] = whole(lastResyncMs)
        out["last_contact_ms"] = whole(lastContactMs)
        return out
    }
}

extension DeviceState.Event {
    fileprivate init(reading json: JSONObject) throws {
        func grants() throws -> [Grant] {
            guard let grants = Grant.list(json["grants"]) else { throw Unreadable() }
            return grants
        }
        func reason<T: RawRepresentable>(_: T.Type) throws -> T where T.RawValue == String {
            guard let reason = T(rawValue: try json.text("reason")) else { throw Unreadable() }
            return reason
        }
        switch try json.text("type") {
        case "upsert": self = .upsert(ids: try strings(json["ids"]))
        case "paired": self = .plain(.paired(deviceId: try json.text("device_id"), grants: try grants()))
        case "declined": self = .plain(.declined(try reason(DeclineReason.self)))
        case "purge":
            let scope: PurgeScope = json["ids"]?.string == "all" ? .everything : .memories(ids: try strings(json["ids"]))
            self = .plain(.purge(scope, reason: try reason(PurgeReason.self)))
        case "grants": self = .plain(.grants(try grants()))
        case "result": self = .plain(.result(ref: try json.text("ref"), outcomes: try json.objects("results").map(Outcome.init(json:))))
        case "node_moved":
            guard let seq = try json.whole("cert_seq") else { throw Unreadable() }
            self = .plain(.nodeMoved(certSeq: seq))
        case "unpaired": self = .plain(.unpaired)
        case "cache_stale": self = .plain(.cacheStale)
        case "cache_current": self = .plain(.cacheCurrent)
        case "unanswered": self = .plain(.unanswered(ref: try json.text("ref")))
        default: throw Unreadable()
        }
    }

    var json: JSONObject {
        func texts(_ items: [String]) -> JSONValue { .array(items.map { .string($0) }) }
        func list(_ grants: [Grant]) -> JSONValue { .array(grants.map { .object($0.json) }) }
        switch self {
        case let .upsert(ids): return ["type": "upsert", "ids": texts(ids)]
        case let .plain(event):
            switch event {
            case let .paired(deviceId, grants): return ["type": "paired", "device_id": .string(deviceId), "grants": list(grants)]
            case let .declined(reason): return ["type": "declined", "reason": .string(reason.rawValue)]
            case let .upsert(memories): return ["type": "upsert", "ids": texts(memories.map(\.id))]
            case let .purge(.everything, reason): return ["type": "purge", "ids": "all", "reason": .string(reason.rawValue)]
            case let .purge(.memories(ids), reason): return ["type": "purge", "ids": texts(ids), "reason": .string(reason.rawValue)]
            case let .grants(grants): return ["type": "grants", "grants": list(grants)]
            case let .result(ref, outcomes): return ["type": "result", "ref": .string(ref), "results": .array(outcomes.map { .object($0.json) })]
            case let .nodeMoved(certSeq): return ["type": "node_moved", "cert_seq": JSONValue(certSeq)]
            case .unpaired: return ["type": "unpaired"]
            case .cacheStale: return ["type": "cache_stale"]
            case .cacheCurrent: return ["type": "cache_current"]
            case let .unanswered(ref): return ["type": "unanswered", "ref": .string(ref)]
            }
        }
    }
}
