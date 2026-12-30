// JSON as the reference implementation's language holds it.
//
// Foundation's own JSON types are not used for protocol objects. A signature
// covers an object's exact numbers and strings (spec 7.1), and Foundation
// turns `true` into a number, merges member names that only look the same,
// and accepts text that is not JSON.
import Foundation

/// A JSON value. Every number is a double, as in ECMAScript.
public enum JSONValue: Sendable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object(JSONObject)
    /// A string that holds half of a surrogate pair. JSON can write one; Unicode text cannot hold it. It has
    /// no canonical form, so nothing signed can contain one. It is kept apart so that no other string is changed.
    case illFormedString([UInt16])
}

/// Two strings are the same only if their code points are. Swift's own `==` also accepts canonically
/// equivalent ones ("é" written in two ways), which are different strings to every signature.
func sameText(_ a: String, _ b: String) -> Bool { a.utf8.elementsEqual(b.utf8) }

/// The order RFC 8785 asks for, and the order in which ECMAScript compares strings: by UTF-16 code units.
func comesBefore(_ a: String, _ b: String) -> Bool { a.utf16.lexicographicallyPrecedes(b.utf16) }

extension JSONValue: Equatable {
    /// Equality as JSON Schema defines it: by value, and without regard to the order of members.
    public static func == (a: JSONValue, b: JSONValue) -> Bool {
        switch (a, b) {
        case (.null, .null): return true
        case let (.bool(x), .bool(y)): return x == y
        case let (.number(x), .number(y)): return x == y
        case let (.string(x), .string(y)): return sameText(x, y)
        case let (.array(x), .array(y)): return x == y
        case let (.object(x), .object(y)): return x == y
        case let (.illFormedString(x), .illFormedString(y)): return x == y
        default: return false
        }
    }
}

public extension JSONValue {
    var string: String? { if case let .string(value) = self { return value } else { return nil } }
    var bool: Bool? { if case let .bool(value) = self { return value } else { return nil } }
    var number: Double? { if case let .number(value) = self { return value } else { return nil } }
    /// The number, if it is a whole one an `Int` holds.
    var int: Int? { if case let .number(value) = self { return Int(exactly: value) } else { return nil } }
    var array: [JSONValue]? { if case let .array(value) = self { return value } else { return nil } }
    var object: JSONObject? { if case let .object(value) = self { return value } else { return nil } }
    var isNull: Bool { if case .null = self { return true } else { return false } }
}

// There is no literal for null on purpose: `nil` would then mean "no member" in one place and `null` in another.
extension JSONValue: ExpressibleByBooleanLiteral, ExpressibleByIntegerLiteral, ExpressibleByFloatLiteral, ExpressibleByStringLiteral, ExpressibleByArrayLiteral, ExpressibleByDictionaryLiteral {
    public init(booleanLiteral value: Bool) { self = .bool(value) }
    public init(integerLiteral value: Int) { self = .number(Double(value)) }
    public init(floatLiteral value: Double) { self = .number(value) }
    public init(stringLiteral value: String) { self = .string(value) }
    public init(arrayLiteral elements: JSONValue...) { self = .array(elements) }
    public init(dictionaryLiteral elements: (String, JSONValue)...) { self = .object(JSONObject(elements)) }
    init(_ value: Int) { self = .number(Double(value)) }
}

/// A string that can be looked up, compared code point by code point.
struct ExactText: Hashable, Sendable {
    let text: String
    static func == (a: ExactText, b: ExactText) -> Bool { sameText(a.text, b.text) }
    func hash(into hasher: inout Hasher) {
        var text = self.text
        text.withUTF8 { hasher.combine(bytes: UnsafeRawBufferPointer($0)) }
    }
}

/// A JSON object: members in the order they were added, found by their exact name.
public struct JSONObject: Sendable {

    // A removed member leaves an empty place, so that removing one of many does not move the others.
    private var places: [(name: String, value: JSONValue)?] = []
    private var index: [ExactText: Int] = [:]
    /// Names with half a surrogate pair that were read. They cannot be held.
    private(set) var illFormedNames = 0

    /// Notes a member whose name is not text. The object then has no canonical form, exactly as if the name were
    /// there. A member that no schema knows stands for it, so that an object that may have no others is refused.
    mutating func addIllFormedName() {
        illFormedNames += 1
        self["\u{FFFD}ill-formed name \(illFormedNames)"] = .null
    }

    public init() {}

    /// Of two members with the same name the later one counts, as in ECMAScript.
    public init(_ members: [(String, JSONValue)]) {
        for (name, value) in members { self[name] = value }
    }

    public var count: Int { index.count }
    public var isEmpty: Bool { index.isEmpty }
    /// The members, in the order they were added.
    public var members: [(name: String, value: JSONValue)] { places.compactMap { $0 } }
    public var names: [String] { places.compactMap { $0?.name } }
    public var values: [JSONValue] { places.compactMap { $0?.value } }

    public subscript(name: String) -> JSONValue? {
        get { index[ExactText(text: name)].flatMap { places[$0]?.value } }
        set {
            let key = ExactText(text: name)
            if let place = index[key] {
                if let newValue { places[place] = (places[place]!.name, newValue); return }
                places[place] = nil
                index[key] = nil
                if places.count > 32, index.count < places.count / 2 { compact() }
            } else if let newValue {
                index[key] = places.count
                places.append((name, newValue))
            }
        }
    }

    private mutating func compact() {
        places = places.filter { $0 != nil }
        for (place, member) in places.enumerated() { index[ExactText(text: member!.name)] = place }
    }

    /// This object without some of its members.
    func without(_ names: String...) -> JSONObject {
        var rest = self
        for name in names { rest[name] = nil }
        return rest
    }

    /// This object with the members of another added, or replaced where both have them.
    func merging(_ other: JSONObject) -> JSONObject {
        var all = self
        for (name, value) in other.members { all[name] = value }
        return all
    }
}

extension JSONObject: Equatable {
    public static func == (a: JSONObject, b: JSONObject) -> Bool {
        a.count == b.count && a.members.allSatisfy { b[$0.name] == $0.value }
    }
}

extension JSONObject: ExpressibleByDictionaryLiteral {
    public init(dictionaryLiteral elements: (String, JSONValue)...) { self.init(elements) }
}

// ---- reading ------------------------------------------------------------------------------------

/// Text that is not JSON.
struct JSONError: Error, CustomStringConvertible {
    let description = "Not JSON"
}

/// Reads JSON text as ECMAScript's `JSON.parse` does, and nothing it would refuse: no byte order mark, no
/// comments, no trailing commas, no unescaped control characters.
///
/// It keeps its own stack, so that text made of nothing but brackets cannot use up the stack of a thread.
struct JSONParser {
    /// Deeper than anything real, and shallow enough that the value can be walked by simple recursion.
    static let maxDepth = 200

    private let bytes: [UInt8]
    private var at = 0

    private init(_ bytes: [UInt8]) { self.bytes = bytes }

    static func parse(_ text: String) throws -> JSONValue { try parse(Array(text.utf8)) }

    /// The bytes must be UTF-8.
    static func parse(_ bytes: [UInt8]) throws -> JSONValue {
        guard String(validatingUTF8Bytes: bytes) != nil else { throw JSONError() }
        var parser = JSONParser(bytes)
        let value = try parser.value()
        parser.space()
        guard parser.at == bytes.count else { throw JSONError() }
        return value
    }

    /// An array or an object whose end has not come yet. It is changed where it lies: taking it out and putting
    /// it back would copy everything in it once per element.
    private struct Open {
        var isArray: Bool
        var items: [JSONValue] = []
        var object = JSONObject()
        /// The name of the member that comes next. Nil for one that is not text.
        var name: String?
    }

    private mutating func value() throws -> JSONValue {
        var open: [Open] = []
        while true {
            // One value, or the start of an array or an object.
            var done: JSONValue
            space()
            switch peek {
            case UInt8(ascii: "["):
                at += 1
                space()
                if peek == UInt8(ascii: "]") {
                    at += 1
                    done = .array([])
                } else {
                    guard open.count < Self.maxDepth else { throw JSONError() }
                    open.append(Open(isArray: true))
                    continue
                }
            case UInt8(ascii: "{"):
                at += 1
                space()
                if peek == UInt8(ascii: "}") {
                    at += 1
                    done = .object(JSONObject())
                } else {
                    guard open.count < Self.maxDepth else { throw JSONError() }
                    open.append(Open(isArray: false, name: try name()))
                    continue
                }
            case UInt8(ascii: "\""): done = try string()
            case UInt8(ascii: "t"): done = try word("true", .bool(true))
            case UInt8(ascii: "f"): done = try word("false", .bool(false))
            case UInt8(ascii: "n"): done = try word("null", .null)
            default: done = .number(try number())
            }
            // It belongs to whatever is open around it, and may be the last thing in it.
            while true {
                let top = open.count - 1
                guard top >= 0 else { return done }
                space()
                let next = peek
                at += 1
                if open[top].isArray {
                    open[top].items.append(done)
                    if next == UInt8(ascii: "]") { done = .array(open.removeLast().items); continue }
                    guard next == UInt8(ascii: ",") else { throw JSONError() }
                } else {
                    if let name = open[top].name { open[top].object[name] = done } else { open[top].object.addIllFormedName() }
                    if next == UInt8(ascii: "}") { done = .object(open.removeLast().object); continue }
                    guard next == UInt8(ascii: ",") else { throw JSONError() }
                    space()
                    open[top].name = try name()
                }
                break
            }
        }
    }

    /// A member name and the colon after it. Nil for a name that is not text.
    private mutating func name() throws -> String? {
        guard peek == UInt8(ascii: "\"") else { throw JSONError() }
        let text = try string()
        space()
        guard peek == UInt8(ascii: ":") else { throw JSONError() }
        at += 1
        return text.string
    }

    private var peek: UInt8? { at < bytes.count ? bytes[at] : nil }

    private mutating func space() {
        while at < bytes.count, bytes[at] == 0x20 || bytes[at] == 0x0A || bytes[at] == 0x0D || bytes[at] == 0x09 { at += 1 }
    }

    private mutating func word(_ text: StaticString, _ value: JSONValue) throws -> JSONValue {
        let count = text.utf8CodeUnitCount
        let same = text.withUTF8Buffer { bytes[at...].starts(with: $0) }
        guard same else { throw JSONError() }
        at += count
        return value
    }

    private mutating func digits() throws {
        let start = at
        while let c = peek, c >= 0x30, c <= 0x39 { at += 1 }
        if at == start { throw JSONError() }
    }

    private mutating func number() throws -> Double {
        let start = at
        if peek == UInt8(ascii: "-") { at += 1 }
        if peek == UInt8(ascii: "0") { at += 1 } else { try digits() }
        if peek == UInt8(ascii: ".") {
            at += 1
            try digits()
        }
        if peek == UInt8(ascii: "e") || peek == UInt8(ascii: "E") {
            at += 1
            if peek == UInt8(ascii: "+") || peek == UInt8(ascii: "-") { at += 1 }
            try digits()
        }
        // The nearest double; a number too large for one is infinite, which has no canonical form.
        let text = String(decoding: bytes[start..<at], as: UTF8.self)
        guard let value = Double(text) else { throw JSONError() }
        return value
    }

    private mutating func string() throws -> JSONValue {
        at += 1 // the opening quote
        var plain: [UInt8] = []
        // Used only once the string turns out to hold half a surrogate pair.
        var units: [UInt16]?
        func flushed(_ plain: [UInt8]) -> [UInt16] { Array(String(decoding: plain, as: UTF8.self).utf16) }
        func add(_ scalar: UInt32) {
            plain.append(contentsOf: String(Character(Unicode.Scalar(scalar)!)).utf8)
        }
        while true {
            guard let c = peek else { throw JSONError() }
            at += 1
            switch c {
            case UInt8(ascii: "\""):
                if let units { return .illFormedString(units + flushed(plain)) }
                return .string(String(decoding: plain, as: UTF8.self))
            case 0..<0x20: throw JSONError()
            case UInt8(ascii: "\\"):
                guard let e = peek else { throw JSONError() }
                at += 1
                switch e {
                case UInt8(ascii: "\""), UInt8(ascii: "\\"), UInt8(ascii: "/"): plain.append(e)
                case UInt8(ascii: "b"): plain.append(0x08)
                case UInt8(ascii: "f"): plain.append(0x0C)
                case UInt8(ascii: "n"): plain.append(0x0A)
                case UInt8(ascii: "r"): plain.append(0x0D)
                case UInt8(ascii: "t"): plain.append(0x09)
                case UInt8(ascii: "u"):
                    let unit = try hex4()
                    if unit >= 0xD800, unit < 0xDC00, at + 1 < bytes.count, bytes[at] == UInt8(ascii: "\\"), bytes[at + 1] == UInt8(ascii: "u") {
                        let back = at
                        at += 2
                        let low = try hex4()
                        if low >= 0xDC00, low < 0xE000 {
                            add(0x10000 + ((unit - 0xD800) << 10) + (low - 0xDC00))
                            continue
                        }
                        at = back // the first half stands alone; what follows is read again
                    }
                    if unit >= 0xD800, unit < 0xE000 {
                        units = (units ?? []) + flushed(plain) + [UInt16(unit)]
                        plain = []
                    } else {
                        add(unit)
                    }
                default: throw JSONError()
                }
            default: plain.append(c)
            }
        }
    }

    private mutating func hex4() throws -> UInt32 {
        guard at + 4 <= bytes.count else { throw JSONError() }
        var value: UInt32 = 0
        for _ in 0..<4 {
            let c = UInt32(bytes[at])
            switch c {
            case 0x30...0x39: value = value << 4 | (c - 0x30)
            case 0x41...0x46: value = value << 4 | (c - 0x37)
            case 0x61...0x66: value = value << 4 | (c - 0x57)
            default: throw JSONError()
            }
            at += 1
        }
        return value
    }
}

extension String {
    /// The text of UTF-8 bytes, or nil if they are not UTF-8. A byte order mark stays a character.
    init?(validatingUTF8Bytes bytes: [UInt8]) {
        var decoder = UTF8()
        var iterator = bytes.makeIterator()
        scan: while true {
            switch decoder.decode(&iterator) {
            case .scalarValue: continue
            case .emptyInput: break scan
            case .error: return nil
            }
        }
        self = String(decoding: bytes, as: UTF8.self)
    }
}

// ---- writing --------------------------------------------------------------------------------------

/// The value has no canonical form.
struct CanonicalizationError: Error, CustomStringConvertible {
    let description: String
}

/// The canonical JSON text of a value (RFC 8785). Every signature and MAC in the protocol covers an object in
/// this form (spec 7.1).
func canonicalize(_ value: JSONValue) throws -> String {
    var out = [UInt8]()
    try write(value, to: &out, sorted: true, depth: 0)
    return String(decoding: out, as: UTF8.self)
}

/// A value as JSON text, members in the order they have.
func jsonText(_ value: JSONValue) throws -> String {
    var out = [UInt8]()
    try write(value, to: &out, sorted: false, depth: 0)
    return String(decoding: out, as: UTF8.self)
}

private func write(_ value: JSONValue, to out: inout [UInt8], sorted: Bool, depth: Int) throws {
    guard depth <= JSONParser.maxDepth else { throw CanonicalizationError(description: "The value is nested too deeply") }
    switch value {
    case .null: out += "null".utf8
    case let .bool(flag): out += (flag ? "true" : "false").utf8
    case let .number(number): out += try numberText(number).utf8
    case let .string(text): write(text, to: &out)
    case .illFormedString: throw CanonicalizationError(description: "A string with half a surrogate pair has no canonical form")
    case let .array(items):
        out.append(UInt8(ascii: "["))
        for (i, item) in items.enumerated() {
            if i > 0 { out.append(UInt8(ascii: ",")) }
            try write(item, to: &out, sorted: sorted, depth: depth + 1)
        }
        out.append(UInt8(ascii: "]"))
    case let .object(object):
        guard object.illFormedNames == 0 else { throw CanonicalizationError(description: "A name with half a surrogate pair has no canonical form") }
        out.append(UInt8(ascii: "{"))
        let members = sorted ? object.members.sorted { comesBefore($0.name, $1.name) } : object.members
        for (i, member) in members.enumerated() {
            if i > 0 { out.append(UInt8(ascii: ",")) }
            write(member.name, to: &out)
            out.append(UInt8(ascii: ":"))
            try write(member.value, to: &out, sorted: sorted, depth: depth + 1)
        }
        out.append(UInt8(ascii: "}"))
    }
}

private func write(_ text: String, to out: inout [UInt8]) {
    let hex = Array("0123456789abcdef".utf8)
    out.append(UInt8(ascii: "\""))
    for c in text.utf8 {
        switch c {
        case 0x08: out += "\\b".utf8
        case 0x09: out += "\\t".utf8
        case 0x0A: out += "\\n".utf8
        case 0x0C: out += "\\f".utf8
        case 0x0D: out += "\\r".utf8
        case 0x22: out += "\\\"".utf8
        case 0x5C: out += "\\\\".utf8
        case 0..<0x20: out += [UInt8(ascii: "\\"), UInt8(ascii: "u"), 0x30, 0x30, hex[Int(c >> 4)], hex[Int(c & 15)]]
        default: out.append(c)
        }
    }
    out.append(UInt8(ascii: "\""))
}

/// A number as ECMAScript writes it. Swift finds the same shortest digits; only where the point goes and when
/// an exponent is used differ.
func numberText(_ x: Double) throws -> String {
    guard x.isFinite else { throw CanonicalizationError(description: "A number that is not finite has no canonical form") }
    if x == 0 { return "0" }
    if x.magnitude < 9_007_199_254_740_992, let whole = Int(exactly: x) { return String(whole) }
    // "123.45", "1.2345e-10" or "5e-324": the digits without zeros at either end, and the place of the point in them.
    var mantissa = Substring(x.magnitude.description)
    var exponent = 0
    if let e = mantissa.firstIndex(of: "e") {
        exponent = Int(mantissa[mantissa.index(after: e)...])!
        mantissa = mantissa[..<e]
    }
    let parts = mantissa.split(separator: ".", omittingEmptySubsequences: false)
    var digits = String(parts[0]) + (parts.count > 1 ? String(parts[1]) : "")
    var point = parts[0].count + exponent
    while digits.hasPrefix("0") { digits.removeFirst(); point -= 1 }
    while digits.hasSuffix("0") { digits.removeLast() }
    // ECMA-262, Number::toString, with k digits and n = point.
    let k = digits.count
    let text: String
    if k <= point, point <= 21 {
        text = digits + String(repeating: "0", count: point - k)
    } else if point > 0, point <= 21 {
        text = "\(digits.prefix(point)).\(digits.dropFirst(point))"
    } else if point > -6, point <= 0 {
        text = "0." + String(repeating: "0", count: -point) + digits
    } else {
        let e = point - 1
        let head = k == 1 ? digits : "\(digits.prefix(1)).\(digits.dropFirst())"
        text = "\(head)e\(e < 0 ? "-" : "+")\(e.magnitude)"
    }
    return x < 0 ? "-" + text : text
}
