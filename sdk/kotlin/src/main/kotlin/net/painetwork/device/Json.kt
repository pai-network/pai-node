// JSON as the reference implementation's language holds it.
//
// Values are plain Kotlin ones: null, Boolean, Double, String, List and Map.
// The common libraries are not used for protocol objects. A signature covers
// an object's exact numbers and strings (spec 7.1), and those libraries keep
// numbers as they were spelled, or accept text that is not JSON.
package net.painetwork.device

import java.math.BigDecimal
import java.math.MathContext
import java.math.RoundingMode
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction

/** A JSON object: its members in the order they were added. A value is null, a Boolean, a Number, a String, a List, or a Map with String keys. */
public typealias JsonObject = Map<String, Any?>

/** Text that is not JSON. */
internal class JsonException : IllegalArgumentException("Not JSON")

/** The value has no canonical form. */
internal class CanonicalizationException(message: String) : IllegalArgumentException(message)

/** Reads one JSON object from its text, for a product that keeps its own copies as text. Throws [IllegalArgumentException] if it is not one. */
public fun readJson(text: String): JsonObject = parseJson(text).obj ?: throw JsonException()

/** The object as JSON text. Throws [IllegalArgumentException] if it holds anything JSON cannot, or more than 200 levels. */
public fun writeJson(value: JsonObject): String = jsonText(value)

// ---- looking into a value ------------------------------------------------------------------------

internal val Any?.str: String? get() = this as? String

@Suppress("UNCHECKED_CAST")
internal val Any?.obj: JsonObject? get() = this as? JsonObject

@Suppress("UNCHECKED_CAST")
internal val Any?.list: List<Any?>? get() = this as? List<Any?>

internal val Any?.num: Double? get() = (this as? Number)?.toDouble()

/** The number, if it is a whole one that a Long holds. */
internal val Any?.whole: Long? get() = num?.takeIf { it == Math.rint(it) && Math.abs(it) < TWO_63 }?.toLong()

private const val TWO_53 = 9_007_199_254_740_992.0
private const val TWO_63 = 9_223_372_036_854_775_808.0

/** Equality as JSON Schema defines it: by value, and without regard to the order of members. */
internal fun sameJson(a: Any?, b: Any?): Boolean = when {
    // Compared as doubles are, not as objects: 1 and 1.0 are the same number, and so are 0 and -0.
    a is Number && b is Number -> a.toDouble() == b.toDouble()
    a is List<*> && b is List<*> -> a.size == b.size && a.indices.all { sameJson(a[it], b[it]) }
    a is Map<*, *> && b is Map<*, *> -> a.size == b.size && a.all { (name, value) -> b.containsKey(name) && sameJson(value, b[name]) }
    else -> a == b
}

// ---- reading ------------------------------------------------------------------------------------

/** Deeper than anything real, and shallow enough for simple recursion on any thread. */
private const val MAX_DEPTH = 200

/** The text of UTF-8 bytes, or null if they are not UTF-8. A byte order mark stays a character. */
internal fun utf8OrNull(bytes: ByteArray): String? = try {
    Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT).onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(bytes)).toString()
} catch (_: CharacterCodingException) {
    null
}

/** The bytes must be UTF-8. */
internal fun parseJson(bytes: ByteArray): Any? = parseJson(utf8OrNull(bytes) ?: throw JsonException())

/**
 * Reads JSON text as ECMAScript's `JSON.parse` does, and nothing it would refuse: no byte order mark, no comments,
 * no trailing commas, no unescaped control characters. Every number is a double. Of two members with the same name
 * the later one counts, in the place of the first.
 */
internal fun parseJson(text: String): Any? = JsonReader(text).whole()

private class JsonReader(private val text: String) {
    private var at = 0

    fun whole(): Any? {
        val value = value(0)
        space()
        if (at != text.length) throw JsonException()
        return value
    }

    private val peek: Char get() = if (at < text.length) text[at] else '\u0000' // which starts nothing in JSON

    private fun space() {
        while (at < text.length && (text[at] == ' ' || text[at] == '\n' || text[at] == '\r' || text[at] == '\t')) at++
    }

    private fun take(c: Char) {
        if (peek != c) throw JsonException()
        at++
    }

    private fun value(depth: Int): Any? {
        space()
        return when (peek) {
            '[' -> array(depth)
            '{' -> members(depth)
            '"' -> string()
            't' -> word("true", true)
            'f' -> word("false", false)
            'n' -> word("null", null)
            else -> number()
        }
    }

    private fun array(depth: Int): List<Any?> {
        at++
        space()
        val out = ArrayList<Any?>()
        if (peek == ']') { at++; return out }
        if (depth >= MAX_DEPTH) throw JsonException()
        while (true) {
            out.add(value(depth + 1))
            space()
            if (peek == ']') { at++; return out }
            take(',')
        }
    }

    private fun members(depth: Int): JsonObject {
        at++
        space()
        val out = LinkedHashMap<String, Any?>()
        if (peek == '}') { at++; return out }
        if (depth >= MAX_DEPTH) throw JsonException()
        while (true) {
            space()
            if (peek != '"') throw JsonException()
            val name = string()
            space()
            take(':')
            out[name] = value(depth + 1)
            space()
            if (peek == '}') { at++; return out }
            take(',')
        }
    }

    private fun word(word: String, value: Boolean?): Boolean? {
        if (!text.startsWith(word, at)) throw JsonException()
        at += word.length
        return value
    }

    private fun digits() {
        val start = at
        while (peek in '0'..'9') at++
        if (at == start) throw JsonException()
    }

    private fun number(): Double {
        val start = at
        if (peek == '-') at++
        if (peek == '0') at++ else digits()
        if (peek == '.') { at++; digits() }
        if (peek == 'e' || peek == 'E') {
            at++
            if (peek == '+' || peek == '-') at++
            digits()
        }
        // The nearest double; a number too large for one is infinite, which has no canonical form.
        return text.substring(start, at).toDouble()
    }

    private fun string(): String {
        at++ // the opening quote
        var start = at
        var out: StringBuilder? = null
        while (true) {
            if (at >= text.length) throw JsonException()
            val c = text[at]
            when {
                c == '"' -> {
                    val rest = text.substring(start, at++)
                    return out?.append(rest)?.toString() ?: rest
                }
                c < ' ' -> throw JsonException()
                c == '\\' -> {
                    val made = (out ?: StringBuilder().also { out = it }).append(text, start, at)
                    at++
                    val escaped = peek
                    at++
                    made.append(when (escaped) {
                        '"', '\\', '/' -> escaped
                        'b' -> '\b'
                        'f' -> '\u000C'
                        'n' -> '\n'
                        'r' -> '\r'
                        't' -> '\t'
                        'u' -> hex4()
                        else -> throw JsonException()
                    })
                    start = at
                }
                else -> at++
            }
        }
    }

    private fun hex4(): Char {
        var value = 0
        repeat(4) {
            value = value shl 4 or when (val c = peek) {
                in '0'..'9' -> c - '0'
                in 'a'..'f' -> c - 'a' + 10
                in 'A'..'F' -> c - 'A' + 10
                else -> throw JsonException()
            }
            at++
        }
        return value.toChar()
    }
}

// ---- writing --------------------------------------------------------------------------------------

/** The canonical JSON text of a value (RFC 8785). Every signature and MAC in the protocol covers an object in this form (spec 7.1). */
internal fun canonicalize(value: Any?): String = StringBuilder().also { write(value, it, sorted = true, depth = 0) }.toString()

/** A value as JSON text, members in the order they have. */
internal fun jsonText(value: Any?): String = StringBuilder().also { write(value, it, sorted = false, depth = 0) }.toString()

private fun write(value: Any?, out: StringBuilder, sorted: Boolean, depth: Int) {
    if (depth > MAX_DEPTH) throw CanonicalizationException("The value is nested too deeply")
    when (value) {
        null -> out.append("null")
        is Boolean -> out.append(value)
        is Number -> out.append(numberText(value))
        is String -> writeText(value, out)
        is List<*> -> {
            out.append('[')
            value.forEachIndexed { i, item ->
                if (i > 0) out.append(',')
                write(item, out, sorted, depth + 1)
            }
            out.append(']')
        }
        is Map<*, *> -> {
            val names = value.keys.map { it as? String ?: throw CanonicalizationException("Member names must be strings") }
            out.append('{')
            // Strings compare by UTF-16 code units, which is the order RFC 8785 asks for.
            (if (sorted) names.sorted() else names).forEachIndexed { i, name ->
                if (i > 0) out.append(',')
                writeText(name, out)
                out.append(':')
                write(value[name], out, sorted, depth + 1)
            }
            out.append('}')
        }
        else -> throw CanonicalizationException("A value of type ${value.javaClass.name} has no canonical form")
    }
}

private fun writeText(text: String, out: StringBuilder) {
    out.append('"')
    var i = 0
    while (i < text.length) {
        val c = text[i++]
        when {
            c == '\b' -> out.append("\\b")
            c == '\t' -> out.append("\\t")
            c == '\n' -> out.append("\\n")
            c == '\u000C' -> out.append("\\f")
            c == '\r' -> out.append("\\r")
            c == '"' -> out.append("\\\"")
            c == '\\' -> out.append("\\\\")
            c < ' ' -> out.append("\\u00").append(HEX[c.code shr 4]).append(HEX[c.code and 15])
            c.isHighSurrogate() && i < text.length && text[i].isLowSurrogate() -> out.append(c).append(text[i++])
            c.isSurrogate() -> throw CanonicalizationException("A string with half a surrogate pair has no canonical form")
            else -> out.append(c)
        }
    }
    out.append('"')
}

private const val HEX = "0123456789abcdef"

/** A number as ECMAScript writes it. */
internal fun numberText(value: Number): String {
    // ECMAScript holds every number as a double, so a larger whole number is written as the double nearest to it.
    val x = value.toDouble()
    if (x.isNaN() || x.isInfinite()) throw CanonicalizationException("A number that is not finite has no canonical form")
    if (x == 0.0) return "0"
    if (x > -TWO_53 && x < TWO_53 && x == Math.rint(x)) return x.toLong().toString()
    val shortest = shortest(Math.abs(x))
    val digits = shortest.unscaledValue().toString()
    // ECMA-262, Number::toString, with k digits and n = point, the place of the decimal point in them.
    val k = digits.length
    val point = k - shortest.scale()
    val text = when {
        point in k..21 -> digits + "0".repeat(point - k)
        point in 1..21 -> digits.substring(0, point) + "." + digits.substring(point)
        point in -5..0 -> "0." + "0".repeat(-point) + digits
        else -> {
            val e = point - 1
            digits.substring(0, 1) + (if (k > 1) "." + digits.substring(1) else "") + "e" + (if (e < 0) "-" else "+") + Math.abs(e)
        }
    }
    return if (x < 0) "-$text" else text
}

/**
 * The shortest decimal number that reads back as this double and, of those, the one nearest to it. Java's own
 * `toString` is not used for it: before Java 19, and on Android, it sometimes writes a digit too many.
 */
private fun shortest(x: Double): BigDecimal {
    val exact = BigDecimal(x)
    fun reads(digits: Int): BigDecimal? = listOf(RoundingMode.DOWN, RoundingMode.UP)
        .map { exact.round(MathContext(digits, it)) }
        .filter { it.toString().toDouble() == x } // by way of its text, as the reader will: BigDecimal has its own conversion
        .minWithOrNull(compareBy({ (it - exact).abs() }, { it.unscaledValue().testBit(0) })) // of two equally near, the even one
    // What Java writes reads back, so it has enough digits. A number that can be written with fewer can also be
    // written with any count in between, so the search goes down from there.
    var digits = BigDecimal(x.toString()).stripTrailingZeros().precision()
    var found = reads(digits)
    while (found == null) found = reads(++digits)
    while (digits > 1) found = reads(--digits) ?: break
    return found.stripTrailingZeros()
}
