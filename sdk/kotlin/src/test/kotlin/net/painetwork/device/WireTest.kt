// The wire layer against vectors.json: what the reference implementation
// (TypeScript, in this repository) computes for the same inputs. Every answer
// must be the same, byte for byte.
//
// A port of sdk/swift/Tests/PaiDeviceTests/WireTests.swift, with tests for
// what is particular to Kotlin at the end.
package net.painetwork.device

import com.sun.jna.Memory as NativeMemory
import com.sun.jna.ptr.IntByReference
import java.math.BigDecimal
import java.math.BigInteger
import java.math.MathContext
import java.math.RoundingMode
import java.util.Locale
import java.util.Random
import kotlin.math.pow
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

private fun hex(bytes: ByteArray): String = bytes.joinToString("") { (it.toInt() and 255).toString(16).padStart(2, '0') }
private fun unhex(text: String): ByteArray = text.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
private fun bytes(vararg values: Int): ByteArray = values.map { it.toByte() }.toByteArray()

class WireTest {
    private companion object {
        /** Read with the SDK's own reader. A class loader finds the file on Android as well. */
        val vectors: JsonObject by lazy { readJson(WireTest::class.java.getResourceAsStream("/vectors.json")!!.use { it.readBytes() }.decodeToString()) }
    }

    private val v: Any? get() = vectors
    private fun key(vararg path: String): ByteArray = fromB64u(path.fold(v["keys"]) { at, name -> at[name] }.text)!!

    @Test
    fun vectorsAreForTheProtocolCommitThisSdkEmbeds() {
        assertEquals(ProtocolData.COMMIT, v["protocol_commit"].text)
    }

    // ---- canonical JSON -----------------------------------------------------------------

    @Test
    fun canonicalJsonAsTheReferenceWritesIt() {
        val cases = v["jcs"].items
        assertTrue(cases.size > 1000)
        for (c in cases) {
            // Refused by the reader or by the writer: both are the reference's "no canonical form".
            val canonical = unless<IllegalArgumentException, _> { canonicalize(parseJson(c["text"].text)) }
            assertEquals(c["canonical"].str, canonical, c["text"].text)
        }
    }

    @Test
    fun whatIsNotJsonIsRefused() {
        for (text in v["not_json"].items) assertFailsWith<JsonException>(text.text) { parseJson(text.text) }
        for (bytes in listOf(bytes(0xFF, 0xFE), bytes(0x22, 0xC3, 0x22), bytes(0x22, 0xED, 0xA0, 0x80, 0x22), bytes(0x22, 0xC0, 0x80, 0x22))) {
            assertFailsWith<JsonException>(hex(bytes)) { parseJson(bytes) }
        }
        // What a product may call takes objects only, and says no in the same way.
        for (text in listOf("", "{", "[]", "1", "null", "{}x")) assertFailsWith<IllegalArgumentException>(text) { readJson(text) }
        assertJson(mapOf("a" to listOf(1, null, true)), readJson(""" {"a":[1,null,true]} """))
    }

    @Test
    fun valuesThatHaveNoCanonicalForm() {
        for (value in listOf(Double.NaN, Double.POSITIVE_INFINITY, Double.NEGATIVE_INFINITY, Float.NaN, Float.POSITIVE_INFINITY, "\uD800")) {
            assertFailsWith<CanonicalizationException>("$value") { canonicalize(value) }
        }
    }

    @Test
    fun numbersAreHeldAsTheNodeHoldsThem() {
        val read = parseJson("""{"a":2.0,"b":1e2,"c":9007199254740993,"d":1.5,"e":-0.0}""")
        assertJson(mapOf("a" to 2, "b" to 100, "c" to 9_007_199_254_740_992, "d" to 1.5, "e" to 0), read)
        assertTrue(read.obj!!.values.all { it is Double })
        assertEquals("""{"a":2,"b":100,"c":9007199254740992,"d":1.5,"e":0}""", jsonText(read))
    }

    /** "é" can be written in two ways. In JSON, and in every signature, they are two different strings. */
    @Test
    fun stringsThatOnlyLookTheSameAreDifferent() {
        val value = parseJson("""{"\u00e9":1,"e\u0301":2,"a\r\nb":3}""")
        assertEquals(3, value.obj?.size)
        assertJson(1, value["\u00E9"])
        assertJson(2, value["e\u0301"])
        assertFalse(sameJson("\u00E9", "e\u0301"))
        assertEquals("{\"a\\r\\nb\":3,\"e\u0301\":2,\"\u00E9\":1}", canonicalize(value))
    }

    @Test
    fun anObjectKeepsItsMembersInOrder() {
        val value = readJson((0 until 100).joinToString(",", "{", "}") { "\"m$it\":$it" }).toMutableMap()
        for (i in 0 until 90) value.remove("m$i")
        value["m95"] = "changed"
        value["m3"] = "back"
        assertEquals(listOf("m90", "m91", "m92", "m93", "m94", "m95", "m96", "m97", "m98", "m99", "m3"), value.keys.toList())
        assertEquals("""{"m90":90,"m91":91,"m92":92,"m93":93,"m94":94,"m95":"changed","m96":96,"m97":97,"m98":98,"m99":99,"m3":"back"}""", writeJson(value))
        assertFalse("m4" in value)
        assertEquals(11, value.size)
        // Of two members with the same name the later one counts, in the place of the first.
        assertEquals("""{"a":3,"b":2}""", writeJson(readJson("""{"a":1,"b":2,"a":3}""")))
    }

    // ---- encodings -------------------------------------------------------------------------

    @Test
    fun base32() {
        for (c in v["base32"].items) assertEquals(c["text"].text, base32Encode(unhex(c["hex"].text)))
    }

    @Test
    fun whatAPersonTyped() {
        for (c in v["typed"].items) assertEquals(c["normalized"].str, normalizeTyped(c["text"].text), c["text"].text)
    }

    @Test
    fun base64urlIsStrict() {
        for (c in v["b64u"].items) {
            val bytes = fromB64u(c["text"].text)
            assertEquals(c["hex"].str, bytes?.let(::hex), c["text"].text)
            if (bytes != null) assertEquals(c["text"].text, b64u(bytes))
        }
    }

    // ---- envelopes --------------------------------------------------------------------------

    @Test
    fun opensWhatTheReferenceSealedAndRefusesWhatItRefuses() {
        val keys = KeyPair(key("recipient", "enc_pk"), key("recipient", "enc_sk"))
        for (c in v["envelopes"].items) assertEquals(c["plaintext"].str, fromB64u(c["envelope"].text)?.let { unless<EnvelopeException, _> { openEnvelope(it, keys) } }, c["note"].text)
    }

    @Test
    fun sealsToOneOfFourLengthsAndReadsItsOwn() {
        val pair = newEncryptionKey()
        for ((length, size) in listOf(0 to 1072, 1023 to 1072, 1024 to 4144, 4095 to 4144, 4096 to 16432, 16383 to 16432, 16384 to 65584, 65535 to 65584)) {
            val text = "x".repeat(length)
            val sealed = sealEnvelope(text, pair.publicKey)
            assertEquals(size, sealed.size)
            assertEquals(text, openEnvelope(sealed, pair))
        }
        assertEquals(true, v["seal_overflow"]["error"])
        assertFailsWith<EnvelopeException> { sealEnvelope("x".repeat(65536), pair.publicKey) }
        assertFailsWith<EnvelopeException> { sealEnvelope("{}", ByteArray(32)) }
        assertFalse(usableEncryptionKey(ByteArray(32)))
        assertTrue(usableEncryptionKey(pair.publicKey))
    }

    // ---- signatures ---------------------------------------------------------------------------

    @Test
    fun verifiesExactlyWhatTheReferenceVerifies() {
        for (c in v["signed"].items) assertEquals(c["valid"], verifyObject(c["object"].obj!!, key("signer", "sign_pk")), c["note"].text)
    }

    @Test
    fun coversTheSameBytesAndSignsTheSameSignature() {
        val covered = v["covered"]
        val value = covered["object"].obj!!
        assertEquals(covered["text"].text, coveredBytes(value, *covered["without"].items.map { it.text }.toTypedArray()).decodeToString(throwOnInvalidSequence = true))
        assertEquals(value["sig"].text, signObject(value - "sig", key("signer", "sign_sk"))["sig"])
        assertFailsWith<IllegalArgumentException> { signObject(value, key("signer", "sign_sk")) }
    }

    // ---- relay --------------------------------------------------------------------------------------

    @Test
    fun requestSignatures() {
        for (c in v["relay_auth"].items) {
            val body = c["body"].str?.encodeToByteArray()
            val now = c["now_ms"].long
            assertContentEquals(c["signing_text"].text.encodeToByteArray(), relaySigningBytes(c["method"].text, c["target"].text, now / 1000, body))
            assertEquals(c["header"].text, relayAuthHeader(c["method"].text, c["target"].text, body, key("signer", "sign_sk"), now))
        }
    }

    @Test
    fun relayAddresses() {
        val cases = v["relay_urls"].items
        assertTrue(cases.size > 60)
        for (c in cases) {
            assertEquals(c["normalized"].str, unless<RelayException, _> { normalizeRelayUrl(c["url"].text) }, c["url"].text)
            assertEquals(c["public"], isPublicRelayHost(c["url"].text), c["url"].text)
        }
    }

    @Test
    fun theMappingForARelayUnderTest() {
        assertEquals(mapOf("https://relay.pai.test" to "http://127.0.0.1:4725"), parseDevMap("https://relay.pai.test=http://127.0.0.1:4725"))
        assertEquals(
            mapOf("https://relay.pai.test" to "http://localhost:1", "https://b.pai.test" to "http://[::1]:2"),
            parseDevMap(" https://Relay.pai.test/=http://localhost:1 , https://b.pai.test=http://[::1]:2/"),
        )
        assertEquals(emptyMap(), parseDevMap(null))
        for (bad in listOf(
            "https://relay.pai.test=http://10.0.0.1:80", "https://relay.pai.test=https://127.0.0.1:1", "https://relay.pai.test=http://127.0.0.1:1/path",
            "https://relay.pai.test=http://user@127.0.0.1:1",
            "https://relay.pai.test=http://127.0.0.1.evil.example:1", "nonsense", "http://a.test=http://127.0.0.1:1",
        )) assertFailsWith<IllegalArgumentException>(bad) { parseDevMap(bad) }
    }

    // ---- categories ------------------------------------------------------------------------------------

    @Test
    fun filters() {
        for (c in v["taxonomy"]["matches"].items) assertEquals(c[2], filterMatches(c[0].text, c[1].text), "${c[0]} matches ${c[1]}")
        for (c in v["taxonomy"]["covers"].items) assertEquals(c[2], filterCovers(c[0].text, c[1].text), "${c[0]} covers ${c[1]}")
    }

    @Test
    fun whatWasGrantedAgainstWhatWasAskedFor() {
        for (c in v["within"].items) assertEquals(c["within"], accessWithin(c["granted"].items, c["requested"].items), "$c")
    }

    // ---- pairing -------------------------------------------------------------------------------------------

    @Test
    fun fingerprints() {
        assertEquals(v["pairing"]["fingerprint"].text, fingerprint(fromB64u(v["pairing"]["identity_pk"].text)!!))
    }

    @Test
    fun whatACodeDerives() {
        val p = v["pairing"]
        for (c in p["codes"].items) {
            val d = deriveFromCode(c["code"].text)
            assertEquals(listOf(c["lookup_id"].text, c["drop_key"].text, c["secret"].text), listOf(d.lookupId, b64u(d.dropKey), b64u(d.secret)))
        }
        for (c in p["typed_codes"].items) assertEquals(c["code"].str, unless<PairingException, _> { parsePairingCode(c["text"].text) }, c["text"].text)
        for (bad in listOf("0123456789AB\n", "0123456789ab")) assertFailsWith<PairingException>(bad) { deriveFromCode(bad) }
    }

    @Test
    fun invitationsAndDrops() {
        for (c in v["pairing"]["invitations"].items) assertJson(c["invite"], unless<PairingException, _> { decodeInvitation(c["text"].text, c["now_ms"].long) }, c["note"].text)
        for (c in v["pairing"]["drops"].items) {
            val derived = deriveFromCode(c["code"].text)
            assertJson(c["invite"], fromB64u(c["body"].text)?.let { unless<PairingException, _> { openDrop(it, derived, c["now_ms"].long) } }, c["note"].text)
        }
    }

    @Test
    fun buildsTheSameRequestAndTheSameHashOfIt() {
        val p = v["pairing"]
        val request = buildPairRequest(p["request_fields"].obj!!, key("device_sign_sk"), fromB64u(p["request_secret"].text)!!)
        assertJson(p["request"], request)
        assertTrue(matches(SchemaName.PAIR_REQUEST, request))
        assertEquals(p["request_hash"].text, requestHash(request))
    }

    @Test
    fun confirmationsDeclinesAndCertificates() {
        val p = v["pairing"]
        val own = p["request_hash"].text
        for (c in p["confirms"].items) assertEquals(c["valid"], verifyPairConfirm(c["confirm"], p["fingerprint"].text, own), c["note"].text)
        for (c in p["declines"].items) assertEquals(c["valid"], verifyPairDecline(c["decline"], fromB64u(p["request_secret"].text)!!, own), c["note"].text)
        for (c in p["certs"].items) assertEquals(c["valid"], verifyNodeCert(c["cert"]), c["note"].text)
    }

    // ---- stream messages --------------------------------------------------------------------------------------

    @Test
    fun buildsSignsAndVerifiesMessagesAsTheReferenceDoes() {
        for (c in v["messages"].items) {
            val m = c["message"].obj!!
            val node = c["signer"].text == "node"
            val built = buildMessage(
                m["type"].text, m["from"].text, m["to"].text, m["seq"].long, m["body"].obj!!, key(if (node) "node_sign_sk" else "device_sign_sk"), c["now_ms"].long, m["id"].text,
            )
            assertJson(m, built, m["type"].text)
            assertTrue(verifyObject(m, key(if (node) "node_sign_pk" else "device_sign_pk")))
            assertFalse(verifyObject(m, key(if (node) "device_sign_pk" else "node_sign_pk")))
            assertTrue(matches(SchemaName.INBOX, m))
        }
    }

    @Test
    fun messageIdsAndOrdering() {
        val id = newMessageId(1_796_083_200_000)
        assertTrue(Pattern("^msg_[0-9A-HJKMNP-TV-Z]{26}$").matches(id))
        assertEquals(newMessageId(1_796_083_200_000).take(14), id.take(14))
        assertNotEquals(newMessageId(1_796_083_200_000), id)
        assertTrue(newMessageId(1_796_083_200_001) > id)
        assertEquals(
            listOf(StreamPlace.DUPLICATE, StreamPlace.DUPLICATE, StreamPlace.NEXT, StreamPlace.AHEAD),
            listOf(placeInStream(3, 3), placeInStream(2, 3), placeInStream(4, 3), placeInStream(5, 3)),
        )
    }

    // ---- schemas ------------------------------------------------------------------------------------------------

    private fun schema(name: Any?): SchemaName = SchemaName.entries.first { it.key == name }

    /** The value with the one at a path changed, or taken out. */
    private fun changed(value: Any?, path: List<Any?>, delete: Boolean, new: Any?): Any? {
        val step = path.firstOrNull() ?: return new
        val last = path.size == 1
        val items = value.list
        if (step is Number && items != null) {
            val at = step.toInt()
            return items.toMutableList().also { if (last && delete) it.removeAt(at) else it[at] = changed(items[at], path.drop(1), delete, new) }
        }
        val members = value.obj!!
        if (last) return if (delete) members - step.text else members + (step.text to new)
        return members + (step.text to changed(members.getValue(step.text), path.drop(1), delete, new))
    }

    @Test
    fun agreesWithTheReferenceValidatorOnEveryCase() {
        val bases = v["schema_bases"].items
        val cases = v["schema_cases"].items
        assertTrue(cases.size > 5000)
        var valid = 0
        for (c in cases) {
            val base = bases[c["base"].long.toInt()]
            assertEquals(c["schema"], base["schema"])
            val value = changed(base["value"], c["path"].items, c["op"].text == "delete", c["value"])
            val verdict = matches(schema(c["schema"]), value)
            if (verdict) valid++
            assertEquals(c["valid"], verdict, "${c["schema"]} base ${c["base"]} ${c["op"]} ${c["path"]}")
        }
        assertTrue(valid > 500)
        for (c in bases) assertTrue(matches(schema(c["schema"]), c["value"]))
        for (c in v["schema_extras"].items) assertEquals(c["valid"], matches(schema(c["schema"]), c["value"]), "${c["schema"]} ${c["value"].toString().take(80)}")
    }

    @Test
    fun nestingHasOneLimitEverywhere() {
        fun nested(levels: Int): Any? = (0 until levels).fold(1 as Any?) { value, _ -> mapOf("v" to value) }
        val invite = v["pairing"]["invitations"][0]["invite"].obj!!
        assertTrue(matches(SchemaName.PAIR_INVITE, invite))
        assertFalse(matches(SchemaName.PAIR_INVITE, invite + ("exp" to nested(200))))
        val message = v["messages"][0]["message"].obj!!
        // A memory without a registered slot: its value may hold anything.
        val memory = message["body"]["memories"].items.last().obj!!
        assertFalse("key" in memory)
        fun withValue(levels: Int) = message + ("body" to mapOf("memories" to listOf(memory + ("value" to nested(levels)))))
        // The limit is 32. The message, its body, the list and the memory are four levels; the value may add 28 more.
        assertTrue(matches(SchemaName.INBOX, withValue(28)))
        assertFalse(matches(SchemaName.INBOX, withValue(29)))
        // Text made of nothing but brackets is refused, and does not use up the stack of the thread that reads it.
        for (bracket in listOf("[", "{\"a\":")) assertFailsWith<JsonException> { parseJson(bracket.repeat(1_000_000)) }
        // A value a product made by hand is refused as well, before it uses up the stack.
        assertFailsWith<CanonicalizationException> { jsonText(nested(100_000)) }
        assertFalse(matches(SchemaName.INBOX, message + ("body" to nested(100_000))))
    }

    /** Ten times as much text takes about ten times as long, not a hundred times. */
    @Test
    fun readingTakesTimeInProportionToTheText() {
        fun seconds(text: String): Double {
            val started = System.nanoTime()
            parseJson(text)
            return (System.nanoTime() - started) / 1e9
        }
        val kinds = listOf<Triple<String, (Int) -> String, String>>(Triple("[", { "1" }, "]"), Triple("{", { "\"k$it\":1" }, "}"))
        for ((open, item, close) in kinds) {
            fun text(n: Int) = (0 until n).joinToString(",", open, close) { item(it) }
            val few = seconds(text(5_000))
            val many = seconds(text(50_000))
            assertTrue(many < maxOf(few, 0.01) * 40, "$open $few s, $many s")
        }
    }

    @Test
    fun aNameWithHalfASurrogatePairHasNoCanonicalFormWhateverElseIsThere() {
        for (text in listOf("""{"\ud800":1}""", """{"\ud800":1,"\ufffdill-formed name 1":2}""", """{"\ufffdill-formed name 1":2,"\ud800":1}""")) {
            val value = parseJson(text)
            assertFailsWith<CanonicalizationException>(text) { canonicalize(value) }
            assertFailsWith<CanonicalizationException>(text) { canonicalize(listOf(value)) }
        }
    }

    @Test
    fun knowsCheckpointAndASeqIsBelow2To53() {
        val base = mapOf(
            "type" to "checkpoint", "v" to "0.1", "from" to "node", "to" to "dev_" + "0".repeat(26), "id" to "msg_" + "0".repeat(26), "seq" to 1,
            "sent_at" to "2026-12-01T00:00:00Z", "sig" to "A".repeat(86), "body" to emptyMap<String, Any?>(),
        )
        fun ok(vararg change: Pair<String, Any?>) = matches(SchemaName.INBOX, base + change)
        assertTrue(ok())
        assertFalse(ok("body" to mapOf("x" to 1)))
        assertTrue(ok("seq" to 9_007_199_254_740_991))
        assertFalse(ok("seq" to 9_007_199_254_740_992))
    }

    /** Java's own engine, and ICU on Android, give `$`, `\d` and `\s` other meanings than ECMAScript does. */
    @Test
    fun patternsMeanWhatTheyMeanInEcmaScript() {
        assertFalse(Pattern("^a$").matches("a\n"))
        assertFalse(Pattern("""^\d$""").matches("\u0663"))
        assertTrue(Pattern("""^\s$""").matches("\uFEFF"))
        assertFalse(Pattern("""^\s$""").matches("\u0085"))
        for (unknown in listOf("""\w""", """\bx""", "[a[b]]", "[a&&b]", "é", """x\""")) assertFailsWith<IllegalArgumentException>(unknown) { Pattern(unknown) }
    }

    // ---- time -------------------------------------------------------------------------------------------------------

    @Test
    fun whichStringsAreDatesAndWhichInstantTheyName() {
        val cases = v["dates"].items
        assertTrue(cases.size > 300)
        for (c in cases) {
            val text = c["text"].text
            assertEquals(c["valid"], isDateTime(text), text)
            // The reference reads an instant only from strings its validator accepted.
            if (c["valid"] == true) assertEquals(c["ms"].whole, parseTime(text), text)
        }
        assertNull(parseTime(null))
        assertNull(parseTime("2026-02-30T00:00:00Z"))
    }

    @Test
    fun writesTimestampsAsTheNodeDoes() {
        for (c in v["timestamps"].items) assertEquals(c["text"].text, timestamp(c["ms"].long))
    }

    // ---- particular to Kotlin -----------------------------------------------------------------------------------------

    /** A Kotlin string can hold half a surrogate pair, which no UTF-8 text can. Java would write a question mark for it. */
    @Test
    fun halfASurrogatePairIsNeverWritten() {
        for (text in listOf("\uD83D", "\uDE00", "a\uD83D", "\uD83Db", "\uDE00\uD83D", "\uD83D\uD83D\uDE00", "\uD83D\uDE00\uDE00")) {
            for (value in listOf(text, listOf(text), mapOf("a" to text), mapOf(text to 1))) {
                assertFailsWith<CanonicalizationException>(hex(text.toByteArray(Charsets.UTF_16BE))) { jsonText(value) }
                assertFailsWith<CanonicalizationException>(hex(text.toByteArray(Charsets.UTF_16BE))) { canonicalize(value) }
            }
            assertFalse(verifyObject(mapOf("a" to text, "sig" to "A".repeat(86)), key("signer", "sign_pk")))
        }
        // Both halves are one character, whether they came as two escapes or as they are.
        assertEquals("\"\uD83D\uDE00\"", jsonText(parseJson("""["\ud83d\ude00"]""")[0]))
        assertEquals("\uD83D\uDE00", parseJson(bytes(0x22, 0xF0, 0x9F, 0x98, 0x80, 0x22)))
        // Names are sorted by UTF-16 code units, where a pair comes before U+FB33 although its code point is higher.
        assertEquals("{\"\uD83D\uDE00\":1,\"\uFB33\":2}", canonicalize(mapOf("\uFB33" to 2, "\uD83D\uDE00" to 1)))
    }

    /** The schemas count characters, and Kotlin counts UTF-16 code units: a smiley is one of the first and two of the second. */
    @Test
    fun aLengthIsCountedInCodePoints() {
        val message = v["messages"][0]["message"].obj!!
        val memory = message["body"]["memories"].items.last().obj!!
        fun ok(content: String) = matches(SchemaName.INBOX, message + ("body" to mapOf("memories" to listOf(memory + ("content" to content)))))
        assertTrue(ok("\uD83D\uDE00".repeat(500)))
        assertFalse(ok("\uD83D\uDE00".repeat(501)))
        assertTrue(ok("x".repeat(500)))
        assertFalse(ok("x".repeat(501)))
    }

    @Test
    fun whatIsNoJsonValueIsRefused() {
        for (value in listOf('c', intArrayOf(1), setOf(1), mapOf(1 to 2), mapOf(null to 1), Sensitivity.LOW, Any())) {
            assertFailsWith<CanonicalizationException>("$value") { jsonText(mapOf("a" to value)) }
        }
    }

    /** A caller may hold a number as any of Kotlin's types. The node holds them all as doubles, and so does what is signed. */
    @Test
    fun aNumberOfAnyTypeIsWrittenAsTheDoubleItIs() {
        val cases = listOf<Pair<Number, String>>(
            0 to "0", -1 to "-1", Int.MIN_VALUE to "-2147483648", 7.toByte() to "7", (-7).toShort() to "-7",
            9_007_199_254_740_991L to "9007199254740991", -9_007_199_254_740_991L to "-9007199254740991", 9_007_199_254_740_993L to "9007199254740992",
            Long.MAX_VALUE to "9223372036854776000", Long.MIN_VALUE to "-9223372036854776000",
            0.5f to "0.5", 3f to "3", 0.1f to "0.10000000149011612", Float.MAX_VALUE to "3.4028234663852886e+38",
            0.1 to "0.1", -0.0 to "0", -0.0f to "0", 1.0 to "1", 100.0 to "100", 1e20 to "100000000000000000000", 1e21 to "1e+21", 123456789012345680000.0 to "123456789012345680000",
            1e-6 to "0.000001", 1e-7 to "1e-7", -1.5e-9 to "-1.5e-9", 0.00001234 to "0.00001234", 333333333.33333329 to "333333333.3333333",
            // Numbers for which Java, before version 19, and Android write a digit too many.
            2e23 to "2e+23", 1e23 to "1e+23", 8.41e21 to "8.41e+21", 2.18e-322 to "2.17e-322", 0.02828101629004092 to "0.02828101629004092",
            Double.MIN_VALUE to "5e-324", -Double.MIN_VALUE to "-5e-324",
            Double.MAX_VALUE to "1.7976931348623157e+308", 2.2250738585072014E-308 to "2.2250738585072014e-308", 9.223372036854775807e18 to "9223372036854776000",
            BigDecimal("0.10") to "0.1", BigInteger.TEN.pow(21) to "1e+21",
        )
        for ((number, text) in cases) {
            assertEquals(text, numberText(number), "${number.javaClass.simpleName} $number")
            assertEquals("{\"a\":$text}", canonicalize(mapOf("a" to number)))
        }
    }

    /** What ECMAScript writes: as few digits as read back as the same double, and of those the ones nearest to it. */
    @Test
    fun aNumberIsWrittenWithTheFewestDigitsThatReadBack() {
        val form = Regex("-?(?:(?:0|[1-9][0-9]{0,20})(?:\\.[0-9]*[1-9])?|[1-9](?:\\.[0-9]*[1-9])?e(?:\\+[1-9][0-9]+|-[1-9][0-9]*))")
        fun check(x: Double) {
            val text = numberText(x)
            assertEquals(x, text.toDouble(), "$text is another number than $x")
            assertTrue(form.matches(text), text)
            val exact = BigDecimal(x).abs()
            val written = BigDecimal(text).abs().stripTrailingZeros()
            val digits = written.precision()
            // The two numbers with a given count of digits that enclose this one. If any with that count reads back, one of these does.
            fun around(count: Int) = listOf(RoundingMode.FLOOR, RoundingMode.CEILING).map { exact.round(MathContext(count, it)) }.filter { it.toString().toDouble() == Math.abs(x) }
            if (digits > 1) assertEquals(emptyList(), around(digits - 1), "$text has a digit too many")
            for (other in around(digits)) assertTrue((written - exact).abs() <= (other - exact).abs(), "$other is nearer to $x than $text")
        }

        val random = Random(20261225) // always the same numbers
        // Any bits at all: every size of number, down to the ones with fewer bits of precision.
        repeat(15_000) { Double.fromBits(random.nextLong()).let { if (!it.isNaN() && !it.isInfinite()) check(it) } }
        repeat(2_000) { check(Double.fromBits(random.nextLong() and 0x000F_FFFF_FFFF_FFFF)) }
        // Numbers of the sizes that occur, and with few digits.
        repeat(5_000) { check((random.nextDouble() - 0.5) * 10.0.pow(random.nextInt(24))) }
        repeat(5_000) { check(random.nextInt(1_000_000) / 10.0.pow(random.nextInt(9))) }
        repeat(2_000) { check(random.nextLong().toDouble()) }
        // Below a power of two the doubles are twice as close as above it, which is where shortcuts go wrong.
        for (exponent in -1074..1023) {
            val x = Math.scalb(1.0, exponent)
            listOf(x, Math.nextUp(x), Math.nextDown(x)).filter { it != 0.0 }.forEach(::check)
        }
        for (exponent in -323..308) check("1e$exponent".toDouble())
    }

    /** What a save reads of the state it replaces: one number, with the same answer as if all had been read. */
    @Test
    fun oneMemberIsReadAsTheWholeObjectWouldBe() {
        val texts = listOf(
            """{"rev":7}""", """{}""", """{"a":{"rev":1},"b":[{"rev":2}],"rev":3,"c":{"rev":4}}""", """{"rev":1,"rev":2}""", """{"rev":2,"a":1.5e3,"\u0072ev":5}""",
            """{"rev":null}""", """{"rev":{"rev":[1,{"a":2}]}}""", """{"rev":[],"a":[1,2,[3,"x\n"]]}""", """[{"rev":1}]""", "7", """"rev"""",
        )
        for (text in texts) {
            val whole = parseJson(text).obj
            val part = parseMember(text, "rev")
            assertEquals(whole == null, part == null, text)
            assertEquals(whole?.filterKeys { it == "rev" }?.let(::jsonText), part?.let(::jsonText), text)
        }
        for (text in listOf("", "{", """{"rev":1,}""", """{"a":01,"rev":1}""", """{"a":"\x","rev":1}""", """{"rev":1}}""", """{"a":[1,],"rev":1}""")) {
            assertFailsWith<JsonException>(text) { parseMember(text, "rev") }
        }
    }

    /** Java's engine calls itself for every turn of a repeated group, and a node may send a long text. */
    @Test
    fun aLongTextDoesNotExhaustAPattern() {
        val language = Pattern("^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$")
        for (count in listOf(0, 1, 2, 50_000)) {
            val good = "en" + "-a1b2".repeat(count)
            assertTrue(language.matches(good), "$count")
            for (bad in listOf("$good-", "$good\n", "$good-123456789", "$good--a", "$good a")) assertFalse(language.matches(bad), "$count ${bad.takeLast(12)}")
        }
        // A pattern of another shape that could do the same is refused when the schemas are read, long before a text arrives.
        for (source in listOf("^(?:ab)*$", "^(?:ab)+$", "(a|b)*", "^(?:a){2,}$", "^x(?:-[A-Za-z0-9]{1,8})*y$")) assertFailsWith<IllegalArgumentException>(source) { Pattern(source) }
        assertTrue(Pattern("^\\*(?:ab){1,3}$").matches("*abab"))
    }

    /** A phone can be set to a language that writes other digits, or that has two letters i. What goes over the wire stays the same. */
    @Test
    fun theLanguageOfThePhoneChangesNothing() {
        val before = Locale.getDefault()
        try {
            for (language in listOf("tr-TR", "ar-EG-u-nu-arab", "fa-IR", "hi-IN-u-nu-deva")) {
                Locale.setDefault(Locale.forLanguageTag(language))
                assertEquals("1970-01-01T00:00:00.000Z", timestamp(0), language)
                assertEquals("[1234567,0.5,1e+21]", jsonText(listOf(1234567, 0.5, 1e21)), language)
                assertEquals("https://mini.example", normalizeRelayUrl("https://MINI.EXAMPLE"), language)
                assertFalse(isPublicRelayHost("https://relay.INTERNAL"), language)
                assertEquals("1111111", normalizeTyped("i-l-I-L-1-i-l"), language)
                assertEquals(1_796_083_200_000, parseTime("2026-12-01T00:00:00Z"), language)
                writesTimestampsAsTheNodeDoes()
            }
        } finally {
            Locale.setDefault(before)
        }
    }

    /**
     * The padding is written in Kotlin, and must be what libsodium's own functions do. They write a size_t, for which
     * the library's Java interface has only room for an int, so they are given eight bytes here.
     */
    @Test
    fun paddingIsWhatLibsodiumDoes() {
        val sodium = loadSodium().also { it.sodium_init() }
        val size = IntByReference().apply { pointer = NativeMemory(8) }
        for (block in listOf(1, 2, 7, 16, 1024)) for (length in listOf(0, 1, 6, 7, 8, 15, 16, 17, 1023, 1024, 1025)) {
            val data = randomBytes(length)
            val room = NativeMemory(length + block + 1L).apply { write(0, data, 0, length) }
            assertEquals(0, sodium.sodium_pad(size, room, length, block, length + block + 1))
            val padded = room.getByteArray(0, size.value)
            assertContentEquals(padded, pad(data, block), "$length bytes, blocks of $block")
            assertContentEquals(data, unpad(padded, block), "$length bytes, blocks of $block")
        }
        // And what is not padded is refused where libsodium refuses it, the mark in every place included.
        fun reference(data: ByteArray, block: Int): Int? {
            val room = NativeMemory(data.size + 1L).apply { write(0, data, 0, data.size) }
            return if (sodium.sodium_unpad(size, room, data.size, block) == 0) size.value else null
        }
        val random = Random(1)
        for (round in 0 until 3000) {
            // Mostly zeros and marks, so that the end of the content falls everywhere, also outside the last block.
            val data = ByteArray(random.nextInt(40)) { if (random.nextInt(4) == 0) listOf(0x80, 0x80, 1, 0xFF, 0x7F)[random.nextInt(5)].toByte() else 0 }
            val block = 1 + random.nextInt(20)
            val expected = reference(data, block)?.let { data.copyOf(it) }
            assertContentEquals(expected, unless<CryptoException, _> { unpad(data, block) }, "${hex(data)}, blocks of $block")
        }
    }
}
