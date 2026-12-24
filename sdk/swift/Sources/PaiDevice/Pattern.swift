// Regular expressions with ECMAScript's meaning.
//
// The protocol's schemas, and the rules this SDK shares with the others, are
// written as ECMAScript patterns. The system's engine (ICU) reads some of
// the same signs differently: its `\d` also takes digits of other scripts,
// its `\s` another set of spaces, and its `$` matches before a final line
// end. So a pattern is rewritten to say exactly what ECMAScript means, and
// one that uses anything not known here is refused.
import Foundation

struct Pattern: @unchecked Sendable { // NSRegularExpression is immutable and safe to use from any thread
    private let expression: NSRegularExpression

    struct Unsupported: Error, CustomStringConvertible {
        let description: String
    }

    init(_ source: String) throws {
        expression = try NSRegularExpression(pattern: try Self.translated(source))
    }

    /// For the patterns written in this package. One that does not compile is a mistake in it.
    init(known source: String) {
        do { try self.init(source) } catch { preconditionFailure("\(source): \(error)") }
    }

    /// ECMAScript's white space and line ends.
    private static let space = #"\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF"#

    private static func translated(_ source: String) throws -> String {
        var out = ""
        var inClass = false
        var scalars = source.unicodeScalars.makeIterator()
        while let c = scalars.next() {
            guard c.isASCII else { throw Unsupported(description: "The pattern \(source) uses a character outside ASCII") }
            switch c {
            case "\\":
                guard let escaped = scalars.next() else { throw Unsupported(description: "The pattern \(source) ends in a backslash") }
                switch escaped {
                case "d": out += inClass ? "0-9" : "[0-9]"
                case "s": out += inClass ? space : "[\(space)]"
                case ".", "*", "[", "]", "/", "-", "\\": out += "\\\(escaped)"
                default: throw Unsupported(description: "The pattern \(source) uses \\\(escaped), which is not known here")
                }
            case "$" where !inClass: out += "\\z"
            case "[":
                // Inside a class ICU gives "[" and "&&" a meaning that ECMAScript does not.
                guard !inClass else { throw Unsupported(description: "The pattern \(source) has [ inside a class") }
                inClass = true
                out += "["
            case "]":
                inClass = false
                out += "]"
            case "&" where inClass: throw Unsupported(description: "The pattern \(source) has & inside a class")
            default: out.unicodeScalars.append(c)
            }
        }
        return out
    }

    func matches(_ text: String) -> Bool { groups(text) != nil }

    /// The whole match and its groups, or nil if there is no match. A group that took no part is nil.
    func groups(_ text: String) -> [String?]? {
        let whole = text as NSString
        guard let match = expression.firstMatch(in: text, range: NSRange(location: 0, length: whole.length)) else { return nil }
        return (0..<match.numberOfRanges).map { i in
            let range = match.range(at: i)
            return range.location == NSNotFound ? nil : whole.substring(with: range)
        }
    }
}
