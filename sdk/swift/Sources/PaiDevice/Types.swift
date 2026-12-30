// What a product sees: memories, grants, requests, events.
//
// The types that come from the node keep the JSON they were made from
// (`json`), so nothing the node sent is lost on the way through them.
import Foundation

/// What an end point may do with a category (spec 6.1).
public enum MemoryAction: String, Sendable, CaseIterable {
    case read, propose, forget
}

/// How sensitive a memory is (spec 4.3), least first.
public enum Sensitivity: String, Sendable, CaseIterable, Comparable {
    case low, medium, high, restricted

    public static func < (a: Sensitivity, b: Sensitivity) -> Bool { rank(a.rawValue) < rank(b.rawValue) }
}

/// The protocol's device categories (spec 7.4).
public enum DeviceCategory: String, Sendable, CaseIterable {
    case aiGlasses = "ai_glasses"
    case aiEarbuds = "ai_earbuds"
    case aiWearable = "ai_wearable"
    case aiDeskDevice = "ai_desk_device"
    case smartHome = "smart_home"
    case car, phone, computer, other
}

/// What the product is, as the owner will see it before approving.
public struct DeviceProfile: Sendable, Equatable {
    public enum Kind: String, Sendable {
        /// Hardware, or the app that speaks for it.
        case device
        /// A maker's cloud service.
        case cloud
    }

    public var kind: Kind
    public var deviceCategory: DeviceCategory
    public var maker: String
    public var model: String
    public var name: String

    public init(kind: Kind = .device, deviceCategory: DeviceCategory, maker: String, model: String, name: String) {
        self.kind = kind
        self.deviceCategory = deviceCategory
        self.maker = maker
        self.model = model
        self.name = name
    }
}

/// One line of what a product asks for when it pairs (spec 7.4).
public struct AccessRequest: Sendable, Equatable {
    /// A category path, a path followed by `.*`, or `*` (every category but the restricted ones).
    public var category: String
    public var actions: [MemoryAction]
    /// The ceiling asked for. Nil means medium.
    public var maxSensitivity: Sensitivity?

    public init(_ category: String, _ actions: [MemoryAction], maxSensitivity: Sensitivity? = nil) {
        self.category = category
        self.actions = actions
        self.maxSensitivity = maxSensitivity
    }

    var json: JSONValue {
        var out: JSONObject = ["category": .string(category), "actions": .array(actions.map { .string($0.rawValue) })]
        if let maxSensitivity { out["max_sensitivity"] = .string(maxSensitivity.rawValue) }
        return .object(out)
    }
}

/// Access the owner gave (spec 6.2).
public struct Grant: Sendable, Equatable {
    public let json: JSONObject
    public let category: String
    public let actions: [MemoryAction]
    public let maxSensitivity: Sensitivity
    /// When the grant ends (RFC 3339), or nil for no end.
    public let expiresAt: String?

    /// Nil unless the object is a grant.
    init?(_ value: JSONValue) {
        guard let json = value.object, let category = json["category"]?.string, let actions = json["actions"]?.array,
              let ceiling = json["max_sensitivity"]?.string.flatMap(Sensitivity.init) else { return nil }
        let known = actions.compactMap { $0.string.flatMap(MemoryAction.init) }
        guard known.count == actions.count else { return nil }
        switch json["expires_at"] {
        case nil, .null: expiresAt = nil
        case let .string(text): expiresAt = text
        default: return nil
        }
        self.json = json
        self.category = category
        self.actions = known
        maxSensitivity = ceiling
    }

    static func list(_ value: JSONValue?) -> [Grant]? {
        guard let items = value?.array else { return nil }
        let grants = items.compactMap(Grant.init)
        return grants.count == items.count ? grants : nil
    }
}

/// One memory, as devices receive it (spec 3.7).
public struct Memory: Sendable, Equatable {
    /// Where a memory came from. For a device, the name is a generic category, never a model or brand.
    public struct Source: Sendable, Equatable {
        public let kind: String
        public let name: String
    }

    /// The memory as the node sent it.
    public let json: JSONObject

    /// A memory from its JSON, for a product that keeps its own copy as text. Nothing is checked.
    public init(json: JSONObject) { self.json = json }

    public var id: String { json["id"]?.string ?? "" }
    public var category: String { json["category"]?.string ?? "" }
    /// The slot name within the category, if the memory is in a slot.
    public var key: String? { json["key"]?.string }
    /// One statement about the user, in the user's language.
    public var content: String { json["content"]?.string ?? "" }
    /// The structured form of the statement, if it has one.
    public var value: JSONObject? { json["value"]?.object }
    /// A BCP 47 language tag.
    public var lang: String? { json["lang"]?.string }
    public var sensitivity: Sensitivity { json["sensitivity"]?.string.flatMap(Sensitivity.init) ?? .restricted }
    public var source: Source { Source(kind: json["source"]?.object?["kind"]?.string ?? "", name: json["source"]?.object?["name"]?.string ?? "") }
    /// Whether the user confirmed it.
    public var confirmed: Bool { json["confirmed"]?.bool ?? false }
    public var confidence: Double? { json["confidence"]?.number }
    /// Times are RFC 3339, as the node wrote them.
    public var updatedAt: String { json["updated_at"]?.string ?? "" }
    public var observedAt: String? { json["observed_at"]?.string }
    public var validUntil: String? { json["valid_until"]?.string }
}

/// A memory a product proposes (spec 5.4). The node, and through it the owner, decides what becomes of it.
public struct Proposal: Sendable, Equatable {
    public var category: String
    /// One short third-person statement about the user, in the user's language, at most 500 characters.
    public var content: String
    public var key: String?
    /// The structured form. Required for the protocol's registered slots.
    public var value: JSONObject?
    public var lang: String?
    /// When this stops being true. RFC 3339 with an offset.
    public var validUntil: String?
    /// The product's own estimate, from 0 to 1.
    public var confidence: Double?
    /// When this was observed, if earlier than now. RFC 3339 with an offset.
    public var observedAt: String?
    /// Ids of memories this one was inferred from.
    public var derivedFrom: [String]?
    /// Id of the memory this one corrects or updates.
    public var replaces: String?

    public init(category: String, content: String, key: String? = nil, value: JSONObject? = nil, lang: String? = nil, validUntil: String? = nil, confidence: Double? = nil, observedAt: String? = nil, derivedFrom: [String]? = nil, replaces: String? = nil) {
        self.category = category
        self.content = content
        self.key = key
        self.value = value
        self.lang = lang
        self.validUntil = validUntil
        self.confidence = confidence
        self.observedAt = observedAt
        self.derivedFrom = derivedFrom
        self.replaces = replaces
    }

    var json: JSONValue {
        var out: JSONObject = ["category": .string(category), "content": .string(content)]
        out["key"] = key.map { .string($0) }
        out["value"] = value.map { .object($0) }
        out["lang"] = lang.map { .string($0) }
        out["valid_until"] = validUntil.map { .string($0) }
        out["confidence"] = confidence.map { .number($0) }
        out["observed_at"] = observedAt.map { .string($0) }
        out["derived_from"] = derivedFrom.map { .array($0.map { .string($0) }) }
        out["replaces"] = replaces.map { .string($0) }
        return .object(out)
    }
}

/// What became of one proposal, or of one memory a product asked to forget (spec 5.4, 5.7).
public struct Outcome: Sendable, Equatable {
    /// The answer as the node sent it.
    public let json: JSONObject

    /// The memory's id. Nil for an error.
    public var id: String? { json["id"]?.string }
    /// For a proposal `accepted`, `pending`, `quarantined`, `superseded` or `rejected`; for a forget request
    /// `forgotten`, `pending` or `kept`. Nil for an error.
    public var status: String? { json["status"]?.string }
    public var reasons: [String] { json["reasons"]?.array?.compactMap(\.string) ?? [] }
    /// One line that can be shown to the user.
    public var message: String { (json["error"]?.object ?? json)["message"]?.string ?? "" }
    /// The protocol's error code, if the node could not do what was asked.
    public var errorCode: String? { json["error"]?.object?["code"]?.string }
}

/// Which memories a product must delete.
public enum PurgeScope: Sendable, Equatable {
    /// Everything from this user.
    case everything
    case memories(ids: [String])
}

public enum PurgeReason: String, Sendable {
    /// Forgotten, or replaced by a newer version.
    case deleted
    /// A grant was withdrawn, narrowed or ran out.
    case grant
    /// The memory's own end has passed.
    case expired
    /// The node sent the whole state again, and this was no longer in it.
    case snapshot
    /// The pairing ended.
    case unpaired
}

public enum DeclineReason: String, Sendable {
    /// The owner said no, or did not answer in time.
    case owner
    /// A day has passed without any answer.
    case timeout
}

/// Something the product has to act on. `docs/INTEGRATING.md`, section 6, says what to do for each.
public enum DeviceEvent: Sendable, Equatable {
    case paired(deviceId: String, grants: [Grant])
    case declined(DeclineReason)
    /// New or changed memories.
    case upsert([Memory])
    /// Delete these from every copy the product keeps.
    case purge(PurgeScope, reason: PurgeReason)
    case grants([Grant])
    /// The answer to the request `propose` or `forget` returned this id for.
    case result(ref: String, outcomes: [Outcome])
    /// The home node moved to another computer. The SDK followed it.
    case nodeMoved(certSeq: Int)
    /// The owner removed this end point, or `unpair` was called.
    case unpaired
    /// Nothing was heard from the node for 7 days: no copy of this user's memories may be used until `cacheCurrent`.
    case cacheStale
    case cacheCurrent
    /// A request got no answer in 30 days. Its outcome is not known.
    case unanswered(ref: String)
}

/// Why a sync could not finish. Nothing is lost: call `sync` again later.
public enum SyncProblem: Sendable, Equatable, CustomStringConvertible {
    /// The relay could not be reached, answered too slowly, or sent something unusable.
    case unreachable
    /// The relay answered with this HTTP status.
    case relay(status: Int)
    /// Too much is waiting for `handled`. Nothing new is fetched until the product confirms it.
    case eventsNotHandled

    init(_ error: RelayError) { self = error.status == 0 ? .unreachable : .relay(status: error.status) }

    /// The same words as in the other SDKs.
    public var description: String {
        switch self {
        case .unreachable: return "unreachable"
        case let .relay(status): return "relay_\(status)"
        case .eventsNotHandled: return "events_not_handled"
        }
    }
}

/// What `PaiDevice.sync` and `PaiDevice.unpair` return.
public struct SyncResult: Sendable, Equatable {
    /// Everything the product has not confirmed yet, oldest first, including events from earlier calls. Act on
    /// them, then call `PaiDevice.handled` with `token`: only then are they dropped, and only then does the
    /// node hear that deletions were done.
    public let events: [DeviceEvent]
    /// Names exactly these events.
    public let token: Int
    /// Set when the sync could not finish.
    public let problem: SyncProblem?
}

/// Something the caller did cannot be done. The message can be shown to a person.
public struct DeviceError: Error, Equatable, CustomStringConvertible, LocalizedError {
    public let message: String
    public init(_ message: String) { self.message = message }
    public var description: String { message }
    public var errorDescription: String? { message }
}

public extension JSONObject {
    /// Reads one JSON object from its text.
    init(text: String) throws {
        guard let object = try JSONParser.parse(text).object else { throw JSONError() }
        self = object
    }

    /// The object as JSON text. Fails only for a number that is not finite, or for more than 200 levels.
    func text() throws -> String { try jsonText(.object(self)) }
}
