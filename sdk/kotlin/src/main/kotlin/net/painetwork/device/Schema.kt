// Checks inbox objects against the protocol's own schemas. Nothing that
// arrives through an inbox is used before it has passed here.
//
// The schemas are the protocol's JSON Schema files, embedded as text
// (ProtocolData.kt). They are read by a small validator written for exactly
// the keywords those files use. A keyword it does not know is an error when
// the schemas are loaded, so a newer schema can never be half understood. Its
// verdicts are tested against the reference node's validator on thousands of
// cases (src/test/resources/vectors.json).
package net.painetwork.device

/** The deepest nesting accepted in an inbox object. Real ones are a handful of levels deep. */
private const val MAX_DEPTH = 32

internal enum class SchemaName(name: String) {
    INBOX("inbox"), PAIR_INVITE("pairInvite"), PAIR_REQUEST("pairRequest"), PAIR_CONFIRM("pairConfirm"), PAIR_DECLINE("pairDecline"), NODE_CERT("nodeCert");

    val key: String = name
    val reference: String = if (name == "inbox") "inbox.schema.json" else "identity.schema.json#/\$defs/$name"
}

/** Whether a value is valid under one of the named schemas. */
internal fun matches(schema: SchemaName, value: Any?): Boolean =
    // Refused before validation: every implementation must agree on what is too deep, whatever its own limits.
    !tooDeep(value, MAX_DEPTH) && Schemas.valid(schema, value)

private fun tooDeep(value: Any?, left: Int): Boolean = when (value) {
    is List<*> -> left == 0 || value.any { tooDeep(it, left - 1) }
    is Map<*, *> -> left == 0 || value.values.any { tooDeep(it, left - 1) }
    else -> false
}

/** The protocol's schemas, read once and never changed. The first use fails if a schema uses anything this validator does not implement. */
internal object Schemas {
    private val annotations = setOf("\$schema", "\$id", "\$comment", "\$defs", "title", "description")
    private val keywords = setOf(
        "\$ref", "type", "enum", "const", "minLength", "maxLength", "pattern", "format", "minimum", "maximum", "items", "minItems", "maxItems", "uniqueItems",
        "properties", "required", "additionalProperties", "propertyNames", "allOf", "oneOf", "not", "if", "then", "else",
    )
    private val types = setOf("null", "boolean", "object", "array", "number", "integer", "string")

    private val patterns = HashMap<String, Pattern>()
    private val files: Map<String, Any?> = ProtocolData.schemas.mapValues { (name, text) ->
        val schema = parseJson(text)
        check(schema.obj?.get("\$id") == name) { "The schema $name cannot be read" }
        inspect(schema, name)
        schema
    }

    /** Walks a schema and refuses any keyword this validator does not implement. */
    private fun inspect(schema: Any?, place: String) {
        if (schema is Boolean) return
        for ((key, value) in checkNotNull(schema.obj) { "Not a schema at $place" }) {
            if (key in annotations || key.startsWith("x-pai-")) {
                if (key == "\$defs") value.obj?.forEach { (name, part) -> inspect(part, "$place/\$defs/$name") }
                continue
            }
            check(key in keywords) { "The schema at $place uses \"$key\", which this validator does not implement" }
            when (key) {
                "properties" -> value.obj?.forEach { (name, part) -> inspect(part, "$place/properties/$name") }
                "items", "additionalProperties", "propertyNames", "not", "if", "then", "else" -> inspect(value, "$place/$key")
                "allOf", "oneOf" -> value.list?.forEach { inspect(it, "$place/$key") }
                "format" -> check(value == "date-time") { "The schema at $place uses a format this validator does not implement" }
                "pattern" -> patterns[value as String] = Pattern(value)
                "type" -> check((value.list ?: listOf(value)).all { it in types }) { "Unknown type at $place" }
            }
        }
    }

    fun valid(schema: SchemaName, value: Any?): Boolean {
        val (target, file) = resolve(schema.reference, "")
        return valid(target, value, file)
    }

    /** The schema a reference names, and the file it is in: references inside it are read relative to that file. */
    private fun resolve(reference: String, from: String): Pair<Any?, String> {
        val name = reference.substringBefore('#').ifEmpty { from }
        check(name in files) { "Unknown schema $name" }
        var node = files[name]
        for (part in reference.substringAfter('#', "").split('/').filter { it.isNotEmpty() }) node = checkNotNull(node.obj?.get(part)) { "Nothing at $reference" }
        return node to name
    }

    private fun isType(type: Any?, v: Any?): Boolean = when (type) {
        "null" -> v == null
        "boolean" -> v is Boolean
        "object" -> v is Map<*, *>
        "array" -> v is List<*>
        "string" -> v is String
        "number" -> v.num?.let { !it.isInfinite() && !it.isNaN() } ?: false
        "integer" -> v.num?.let { !it.isInfinite() && it == Math.rint(it) } ?: false
        else -> false
    }

    private fun valid(schema: Any?, v: Any?, file: String): Boolean {
        if (schema is Boolean) return schema
        val s = schema.obj ?: return false
        return s.all { (keyword, rule) -> holds(keyword, rule, s, v, file) }
    }

    private fun holds(keyword: String, rule: Any?, s: JsonObject, v: Any?, file: String): Boolean = when (keyword) {
        "\$ref" -> resolve(rule as String, file).let { (target, home) -> valid(target, v, home) }
        "type" -> (rule.list ?: listOf(rule)).any { isType(it, v) }
        "enum" -> rule.list!!.any { sameJson(it, v) }
        "const" -> sameJson(rule, v)
        // The length of a string is counted in code points. Half a surrogate pair counts as one.
        "minLength" -> v !is String || v.codePointCount(0, v.length) >= rule.num!!
        "maxLength" -> v !is String || v.codePointCount(0, v.length) <= rule.num!!
        "pattern" -> v !is String || patterns.getValue(rule as String).matches(v)
        "format" -> v !is String || isDateTime(v)
        "minimum" -> v !is Number || v.toDouble() >= rule.num!!
        "maximum" -> v !is Number || v.toDouble() <= rule.num!!
        "items" -> v.list?.all { valid(rule, it, file) } ?: true
        "minItems" -> v !is List<*> || v.size >= rule.num!!
        "maxItems" -> v !is List<*> || v.size <= rule.num!!
        "uniqueItems" -> rule != true || v !is List<*> || unique(v)
        "properties" -> v.obj?.let { o -> rule.obj!!.all { (name, part) -> name !in o || valid(part, o[name], file) } } ?: true
        "required" -> v.obj?.let { o -> rule.list!!.all { it in o } } ?: true
        "additionalProperties" -> v.obj?.let { o -> o.all { (name, value) -> s["properties"].obj?.containsKey(name) == true || valid(rule, value, file) } } ?: true
        "propertyNames" -> v.obj?.keys?.all { valid(rule, it, file) } ?: true
        "allOf" -> rule.list!!.all { valid(it, v, file) }
        "oneOf" -> rule.list!!.count { valid(it, v, file) } == 1
        "not" -> !valid(rule, v, file)
        "if" -> (if (valid(rule, v, file)) "then" else "else").let { branch -> branch !in s || valid(s[branch], v, file) }
        else -> true // then, else, and annotations
    }

    private fun unique(items: List<*>): Boolean {
        // A list of ids can be long, and comparing each with each would take a second or more.
        if (items.all { it is String }) return items.toSet().size == items.size
        return items.indices.none { i -> (i + 1 until items.size).any { sameJson(items[i], items[it]) } }
    }
}
