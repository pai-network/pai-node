// Category filters and sensitivity levels (spec 4.1, 4.3, 4.4, 6.2).

/// The order of sensitivity levels. An unknown level ranks below every other.
func rank(_ level: String?) -> Int {
    switch level {
    case "none": return 0
    case "low": return 1
    case "medium": return 2
    case "high": return 3
    case "restricted": return 4
    default: return -1
    }
}

func isRestrictedCategory(_ category: String) -> Bool {
    let top = category.utf8.prefix { $0 != UInt8(ascii: ".") }
    return ProtocolData.restricted.contains { $0.utf8.elementsEqual(top) }
}

private func atOrBelow(_ category: String, _ path: Substring.UTF8View) -> Bool {
    let c = category.utf8
    guard c.starts(with: path) else { return false }
    let rest = c.dropFirst(path.count)
    return rest.isEmpty || rest.first == UInt8(ascii: ".")
}

/// Whether a filter matches a category.
///
/// - `*` matches every category except the restricted ones.
/// - `p.*` matches p and every path below it.
/// - `p` matches exactly p.
///
/// A restricted category is therefore matched only by a filter whose first segment names it.
func filterMatches(_ filter: String, _ category: String) -> Bool {
    if filter == "*" { return !isRestrictedCategory(category) }
    if filter.hasSuffix(".*") { return atOrBelow(category, filter.dropLast(2).utf8) }
    return sameText(category, filter)
}

/// Whether every category `inner` matches is also matched by `outer`.
func filterCovers(_ outer: String, _ inner: String) -> Bool {
    if inner == "*" { return outer == "*" }
    let subtree = inner.hasSuffix(".*")
    let innerPath = subtree ? String(inner.dropLast(2)) : inner
    if outer == "*" { return !isRestrictedCategory(innerPath) }
    if outer.hasSuffix(".*") { return atOrBelow(innerPath, outer.dropLast(2).utf8) }
    return !subtree && sameText(inner, outer)
}
