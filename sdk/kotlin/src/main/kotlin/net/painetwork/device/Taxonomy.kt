// Category filters and sensitivity levels (spec 4.1, 4.3, 4.4, 6.2).
package net.painetwork.device

/** The order of sensitivity levels. An unknown level ranks below every other. */
internal fun rank(level: String?): Int = listOf("none", "low", "medium", "high", "restricted").indexOf(level)

internal fun isRestrictedCategory(category: String): Boolean = category.substringBefore('.') in ProtocolData.restricted

private fun atOrBelow(category: String, path: String) = category == path || category.startsWith("$path.")

/**
 * Whether a filter matches a category.
 *
 * - `*` matches every category except the restricted ones.
 * - `p.*` matches p and every path below it.
 * - `p` matches exactly p.
 *
 * A restricted category is therefore matched only by a filter whose first segment names it.
 */
internal fun filterMatches(filter: String, category: String): Boolean = when {
    filter == "*" -> !isRestrictedCategory(category)
    filter.endsWith(".*") -> atOrBelow(category, filter.dropLast(2))
    else -> category == filter
}

/** Whether every category [inner] matches is also matched by [outer]. */
internal fun filterCovers(outer: String, inner: String): Boolean {
    if (inner == "*") return outer == "*"
    val subtree = inner.endsWith(".*")
    val innerPath = if (subtree) inner.dropLast(2) else inner
    return when {
        outer == "*" -> !isRestrictedCategory(innerPath)
        outer.endsWith(".*") -> atOrBelow(innerPath, outer.dropLast(2))
        else -> !subtree && inner == outer
    }
}
