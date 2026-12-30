// Checks inbox objects against the protocol's own schemas. Nothing that
// arrives through an inbox is used before it has passed here.
//
// The schemas are the protocol's JSON Schema files, embedded as text
// (ProtocolData.swift). They are read by a small validator written for
// exactly the keywords those files use. A keyword it does not know stops the
// program when the schemas are loaded, so a newer schema can never be half
// understood. Its verdicts are tested against the reference node's validator
// on thousands of cases (Tests/PaiDeviceTests/vectors.json).

/// The deepest nesting accepted in an inbox object. Real ones are a handful of levels deep.
let maxDepth = 32

enum SchemaName: String, CaseIterable {
    case inbox, pairInvite, pairRequest, pairConfirm, pairDecline, nodeCert

    fileprivate var reference: String { self == .inbox ? "inbox.schema.json" : "identity.schema.json#/$defs/\(rawValue)" }
}

/// Whether a value is valid under one of the named schemas.
func matches(_ schema: SchemaName, _ value: JSONValue) -> Bool {
    // Refused before validation: every implementation must agree on what is too deep, whatever its own limits.
    !tooDeep(value, maxDepth) && Schemas.shared.valid(schema, value)
}

private func tooDeep(_ value: JSONValue, _ left: Int) -> Bool {
    switch value {
    case let .array(items): return left == 0 || items.contains { tooDeep($0, left - 1) }
    case let .object(object): return left == 0 || object.values.contains { tooDeep($0, left - 1) }
    default: return false
    }
}

/// The protocol's schemas, read once and never changed.
final class Schemas: Sendable {
    /// Reading it stops the program if a schema uses anything this validator does not implement.
    static let shared = Schemas()

    private let files: [String: JSONValue]
    private let patterns: [String: Pattern]

    private static let annotations: Set<String> = ["$schema", "$id", "$comment", "$defs", "title", "description"]
    private static let keywords: Set<String> = [
        "$ref", "type", "enum", "const", "minLength", "maxLength", "pattern", "format", "minimum", "maximum", "items", "minItems", "maxItems", "uniqueItems",
        "properties", "required", "additionalProperties", "propertyNames", "allOf", "oneOf", "not", "if", "then", "else",
    ]
    private static let types: Set<String> = ["null", "boolean", "object", "array", "number", "integer", "string"]

    private init() {
        var files: [String: JSONValue] = [:]
        var patterns: [String: Pattern] = [:]
        for (name, text) in ProtocolData.schemas {
            guard let schema = try? JSONParser.parse(text), schema.object?["$id"]?.string == name else { fatalError("The schema \(name) cannot be read") }
            Self.check(schema, name, &patterns)
            files[name] = schema
        }
        self.files = files
        self.patterns = patterns
    }

    /// Walks a schema and refuses any keyword this validator does not implement.
    private static func check(_ schema: JSONValue, _ place: String, _ patterns: inout [String: Pattern]) {
        if case .bool = schema { return }
        guard let members = schema.object?.members else { fatalError("Not a schema at \(place)") }
        for (key, value) in members {
            if annotations.contains(key) || key.hasPrefix("x-pai-") {
                if key == "$defs" { value.object?.members.forEach { check($0.value, "\(place)/$defs/\($0.name)", &patterns) } }
                continue
            }
            guard keywords.contains(key) else { fatalError("The schema at \(place) uses \"\(key)\", which this validator does not implement") }
            switch key {
            case "properties": value.object?.members.forEach { check($0.value, "\(place)/properties/\($0.name)", &patterns) }
            case "items", "additionalProperties", "propertyNames", "not", "if", "then", "else": check(value, "\(place)/\(key)", &patterns)
            case "allOf", "oneOf": value.array?.forEach { check($0, "\(place)/\(key)", &patterns) }
            case "format": guard value.string == "date-time" else { fatalError("The schema at \(place) uses a format this validator does not implement") }
            case "pattern": patterns[value.string!] = Pattern(known: value.string!)
            case "type": for type in value.array ?? [value] where !types.contains(type.string ?? "") { fatalError("Unknown type at \(place)") }
            default: break
            }
        }
    }

    func valid(_ schema: SchemaName, _ value: JSONValue) -> Bool {
        let (target, file) = resolve(schema.reference, from: "")
        return valid(target, value, file)
    }

    /// The schema a reference names, and the file it is in: references inside it are read relative to that file.
    private func resolve(_ reference: String, from file: String) -> (JSONValue, String) {
        let split = reference.split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false)
        let name = split[0].isEmpty ? file : String(split[0])
        guard var node = files[name] else { fatalError("Unknown schema \(name)") }
        if split.count > 1 {
            for part in split[1].split(separator: "/") {
                guard let next = node.object?[String(part)] else { fatalError("Nothing at \(reference)") }
                node = next
            }
        }
        return (node, name)
    }

    private func isType(_ type: String, _ v: JSONValue) -> Bool {
        switch (type, v) {
        case ("null", .null), ("boolean", .bool), ("object", .object), ("array", .array), ("string", .string), ("string", .illFormedString): return true
        case let ("number", .number(x)): return x.isFinite
        case let ("integer", .number(x)): return x.isFinite && x == x.rounded(.towardZero)
        default: return false
        }
    }

    /// The length of a string in code points, and the string as a pattern sees it. Half a surrogate pair counts as one.
    private func text(_ v: JSONValue) -> (length: Int, text: String)? {
        switch v {
        case let .string(text): return (text.unicodeScalars.count, text)
        case let .illFormedString(units):
            let text = String(decoding: units, as: UTF16.self)
            return (text.unicodeScalars.count, text)
        default: return nil
        }
    }

    private func valid(_ schema: JSONValue, _ v: JSONValue, _ file: String) -> Bool {
        if case let .bool(verdict) = schema { return verdict }
        guard let s = schema.object else { return false }
        return s.members.allSatisfy { holds($0.name, $0.value, s, v, file) }
    }

    private func holds(_ keyword: String, _ rule: JSONValue, _ s: JSONObject, _ v: JSONValue, _ file: String) -> Bool {
        switch keyword {
        case "$ref":
            let (target, home) = resolve(rule.string!, from: file)
            return valid(target, v, home)
        case "type": return (rule.array ?? [rule]).contains { isType($0.string!, v) }
        case "enum": return rule.array!.contains(v)
        case "const": return rule == v
        case "minLength": return text(v).map { Double($0.length) >= rule.number! } ?? true
        case "maxLength": return text(v).map { Double($0.length) <= rule.number! } ?? true
        case "pattern": return text(v).map { patterns[rule.string!]!.matches($0.text) } ?? true
        case "format": return text(v).map { isDateTime($0.text) } ?? true
        case "minimum": return v.number.map { $0 >= rule.number! } ?? true
        case "maximum": return v.number.map { $0 <= rule.number! } ?? true
        case "items": return v.array?.allSatisfy { valid(rule, $0, file) } ?? true
        case "minItems": return v.array.map { Double($0.count) >= rule.number! } ?? true
        case "maxItems": return v.array.map { Double($0.count) <= rule.number! } ?? true
        case "uniqueItems":
            guard rule == .bool(true), let items = v.array else { return true }
            // A list of ids can be long, and comparing each with each would take a second or more.
            let texts = items.compactMap(\.string)
            if texts.count == items.count { return Set(texts.map(ExactText.init)).count == items.count }
            return !items.indices.contains { i in items[(i + 1)...].contains(items[i]) }
        case "properties":
            guard let object = v.object else { return true }
            return rule.object!.members.allSatisfy { property in object[property.name].map { valid(property.value, $0, file) } ?? true }
        case "required":
            guard let object = v.object else { return true }
            return rule.array!.allSatisfy { object[$0.string!] != nil }
        case "additionalProperties":
            guard let object = v.object else { return true }
            let known = s["properties"]?.object
            return object.members.allSatisfy { known?[$0.name] != nil || valid(rule, $0.value, file) }
        case "propertyNames": return v.object?.names.allSatisfy { valid(rule, .string($0), file) } ?? true
        case "allOf": return rule.array!.allSatisfy { valid($0, v, file) }
        case "oneOf": return rule.array!.filter { valid($0, v, file) }.count == 1
        case "not": return !valid(rule, v, file)
        case "if": return s[valid(rule, v, file) ? "then" : "else"].map { valid($0, v, file) } ?? true
        default: return true // then, else, and annotations
        }
    }
}
