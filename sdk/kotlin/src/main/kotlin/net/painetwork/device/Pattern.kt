// Regular expressions with ECMAScript's meaning.
//
// The protocol's schemas, and the rules this SDK shares with the others, are
// written as ECMAScript patterns. Java's engine and Android's (ICU) read some
// of the same signs differently, from ECMAScript and from each other: `\d` may
// also take digits of other scripts, `\s` another set of spaces, and `$`
// matches before a final line end. So a pattern is rewritten to say exactly
// what ECMAScript means, and one that uses anything not known here is refused.
//
// Java's engine also calls itself once for every turn of a repeated group, and
// runs out of stack on a long text. A group that may repeat without end is
// therefore made possessive (it gives nothing back, and needs no stack), which
// is the same only where giving back could not help: at the end of a pattern
// whose turns each begin with a sign that cannot be inside one. Anywhere else
// it is refused, unless the text is known to be short.
package net.painetwork.device

/** With [short], the texts it is used on have a limited length, and groups may repeat anywhere. */
internal class Pattern(source: String, short: Boolean = false) {
    private val expression = java.util.regex.Pattern.compile(translated(source).let { if (short) it else possessive(source, it) })

    fun matches(text: String): Boolean = expression.matcher(text).find()

    /** The whole match and its groups, or null if there is no match. A group that took no part is null. */
    fun groups(text: String): List<String?>? {
        val matcher = expression.matcher(text)
        return if (matcher.find()) (0..matcher.groupCount()).map { matcher.group(it) } else null
    }

    private companion object {
        /** ECMAScript's white space and line ends. */
        const val SPACE = "\\u0009-\\u000D\\u0020\\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF"

        fun refuse(source: String, why: String): Nothing = throw IllegalArgumentException("The pattern $source $why")

        val REPEATED_GROUP = Regex("""(?<!\\)\)([*+]|\{[0-9]+,\})""")
        /** The one shape known to be safe: turns that begin with "-", which is in none of them, up to the end. */
        const val DASHED = "(?:-[A-Za-z0-9]{1,8})*"

        fun possessive(source: String, translated: String): String {
            val out = if (translated.endsWith("$DASHED\\z")) translated.removeSuffix("\\z") + "+\\z" else translated
            if (REPEATED_GROUP.containsMatchIn(out.removeSuffix("$DASHED+\\z"))) refuse(source, "repeats a group without end")
            return out
        }

        fun translated(source: String): String {
            val out = StringBuilder()
            var inClass = false
            var at = 0
            while (at < source.length) {
                val c = source[at++]
                when {
                    c.code >= 128 -> refuse(source, "uses a character outside ASCII")
                    c == '\\' -> when (val escaped = source.getOrNull(at++) ?: refuse(source, "ends in a backslash")) {
                        'd' -> out.append(if (inClass) "0-9" else "[0-9]")
                        's' -> out.append(if (inClass) SPACE else "[$SPACE]")
                        '.', '*', '[', ']', '/', '-', '\\' -> out.append('\\').append(escaped)
                        else -> refuse(source, "uses \\$escaped, which is not known here")
                    }
                    c == '$' && !inClass -> out.append("\\z")
                    // Inside a class both engines give "[" and "&&" a meaning that ECMAScript does not.
                    c == '[' -> {
                        if (inClass) refuse(source, "has [ inside a class")
                        inClass = true
                        out.append(c)
                    }
                    c == ']' -> {
                        inClass = false
                        out.append(c)
                    }
                    c == '&' && inClass -> refuse(source, "has & inside a class")
                    else -> out.append(c)
                }
            }
            return out.toString()
        }
    }
}
