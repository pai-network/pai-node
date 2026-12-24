// The wire layer against vectors.json: what the reference implementation
// (TypeScript, in this repository) computes for the same inputs. Every answer
// must be the same, byte for byte.
//
// A port of sdk/dart/test/wire_test.dart.
import XCTest
@testable import PaiDevice

func hex(_ bytes: Bytes) -> String { bytes.map { String(format: "%02x", $0) }.joined() }
func unhex(_ text: String) -> Bytes {
    let digits = Array(text.utf8)
    return stride(from: 0, to: digits.count, by: 2).map { UInt8(String(decoding: digits[$0..<$0 + 2], as: UTF8.self), radix: 16)! }
}

/// Shorter ways to take a test's own data apart. Something missing is a mistake in the test.
extension JSONValue {
    subscript(_ name: String) -> JSONValue { object?[name] ?? .null }
    subscript(_ index: Int) -> JSONValue { array![index] }
    var text: String { string! }
    var list: [JSONValue] { array! }
}

final class WireTests: XCTestCase {
    static let vectors: JSONValue = {
        let file = Bundle.module.url(forResource: "vectors", withExtension: "json")!
        return try! JSONParser.parse(Bytes(try! Data(contentsOf: file)))
    }()

    private var v: JSONValue { Self.vectors }
    private func key(_ path: String...) -> Bytes { try! fromB64u(path.reduce(v["keys"]) { $0[$1] }.text) }

    func testVectorsAreForTheProtocolCommitThisSDKEmbeds() {
        XCTAssertEqual(v["protocol_commit"].text, ProtocolData.commit)
    }

    // ---- canonical JSON -----------------------------------------------------------------

    func testCanonicalJSONAsTheReferenceWritesIt() {
        let cases = v["jcs"].list
        XCTAssertGreaterThan(cases.count, 1000)
        for c in cases {
            let canonical = try? canonicalize(try JSONParser.parse(c["text"].text))
            XCTAssertEqual(canonical.map { Bytes($0.utf8) }, c["canonical"].string.map { Bytes($0.utf8) }, c["text"].text)
        }
    }

    func testWhatIsNotJSONIsRefused() {
        for text in v["not_json"].list { XCTAssertThrowsError(try JSONParser.parse(text.text), text.text) }
        for bytes: Bytes in [[0xFF, 0xFE], [0x22, 0xC3, 0x22], [0x22, 0xED, 0xA0, 0x80, 0x22], [0x22, 0xC0, 0x80, 0x22]] { XCTAssertThrowsError(try JSONParser.parse(bytes), hex(bytes)) }
    }

    func testValuesThatHaveNoCanonicalForm() {
        XCTAssertThrowsError(try canonicalize(.number(.nan)))
        XCTAssertThrowsError(try canonicalize(.number(.infinity)))
        XCTAssertThrowsError(try canonicalize(.illFormedString([0xD800])))
    }

    func testNumbersAreHeldAsTheNodeHoldsThem() throws {
        XCTAssertEqual(try JSONParser.parse(#"{"a":2.0,"b":1e2,"c":9007199254740993,"d":1.5,"e":-0.0}"#), ["a": 2, "b": 100, "c": 9_007_199_254_740_992, "d": 1.5, "e": 0])
    }

    /// Swift compares "é" written in two ways as equal. JSON, and every signature, does not.
    func testStringsThatOnlyLookTheSameAreDifferent() throws {
        let object = try JSONParser.parse(#"{"\u00e9":1,"e\u0301":2,"a\r\nb":3}"#)
        XCTAssertEqual(object.object?.count, 3)
        XCTAssertEqual(object["\u{E9}"], 1)
        XCTAssertEqual(object["e\u{301}"], 2)
        XCTAssertNotEqual(JSONValue.string("\u{E9}"), JSONValue.string("e\u{301}"))
        XCTAssertEqual(try canonicalize(object), "{\"a\\r\\nb\":3,\"e\u{301}\":2,\"\u{E9}\":1}")
    }

    func testAnObjectKeepsItsMembersInOrder() {
        var object = JSONObject((0..<100).map { ("m\($0)", JSONValue($0)) })
        for i in 0..<90 { object["m\(i)"] = nil }
        object["m95"] = "changed"
        object["m3"] = "back"
        XCTAssertEqual(object.names, ["m90", "m91", "m92", "m93", "m94", "m95", "m96", "m97", "m98", "m99", "m3"])
        XCTAssertEqual(object["m95"], "changed")
        XCTAssertEqual(object["m3"], "back")
        XCTAssertNil(object["m4"])
        XCTAssertEqual(object.count, 11)
    }

    // ---- encodings -------------------------------------------------------------------------

    func testBase32() {
        for c in v["base32"].list { XCTAssertEqual(base32Encode(unhex(c["hex"].text)), c["text"].text) }
    }

    func testWhatAPersonTyped() {
        for c in v["typed"].list { XCTAssertEqual(normalizeTyped(c["text"].text), c["normalized"].string, c["text"].text) }
    }

    func testBase64urlIsStrict() {
        for c in v["b64u"].list {
            let bytes = try? fromB64u(c["text"].text)
            XCTAssertEqual(bytes.map(hex), c["hex"].string, c["text"].text)
            if let bytes { XCTAssertEqual(b64u(bytes), c["text"].text) }
        }
    }

    // ---- envelopes --------------------------------------------------------------------------

    func testOpensWhatTheReferenceSealedAndRefusesWhatItRefuses() throws {
        let pk = key("recipient", "enc_pk"), sk = key("recipient", "enc_sk")
        for c in v["envelopes"].list {
            XCTAssertEqual((try? openEnvelope(try fromB64u(c["envelope"].text), encPk: pk, encSk: sk)).map { Bytes($0.utf8) }, c["plaintext"].string.map { Bytes($0.utf8) }, c["note"].text)
        }
    }

    func testSealsToOneOfFourLengthsAndReadsItsOwn() throws {
        let pair = newEncryptionKey()
        for (length, size) in [(0, 1072), (1023, 1072), (1024, 4144), (4095, 4144), (4096, 16432), (16383, 16432), (16384, 65584), (65535, 65584)] {
            let text = String(repeating: "x", count: length)
            let sealed = try sealEnvelope(text, to: pair.publicKey)
            XCTAssertEqual(sealed.count, size)
            XCTAssertEqual(try openEnvelope(sealed, encPk: pair.publicKey, encSk: pair.secretKey), text)
        }
        XCTAssertEqual(v["seal_overflow"]["error"], true)
        XCTAssertThrowsError(try sealEnvelope(String(repeating: "x", count: 65536), to: pair.publicKey))
        XCTAssertThrowsError(try sealEnvelope("{}", to: Bytes(repeating: 0, count: 32)))
        XCTAssertFalse(usableEncryptionKey(Bytes(repeating: 0, count: 32)))
        XCTAssertTrue(usableEncryptionKey(pair.publicKey))
    }

    // ---- signatures ---------------------------------------------------------------------------

    func testVerifiesExactlyWhatTheReferenceVerifies() {
        for c in v["signed"].list { XCTAssertEqual(verifyObject(c["object"].object!, signPk: key("signer", "sign_pk")), c["valid"].bool, c["note"].text) }
    }

    func testCoversTheSameBytesAndSignsTheSameSignature() throws {
        let covered = v["covered"]
        let object = covered["object"].object!
        XCTAssertEqual(try coveredBytes(object, without: covered["without"].list.map(\.text)), Bytes(covered["text"].text.utf8))
        XCTAssertEqual(try signObject(object.without("sig"), signSk: key("signer", "sign_sk"))["sig"], object["sig"])
        XCTAssertThrowsError(try signObject(object, signSk: key("signer", "sign_sk")))
    }

    // ---- relay --------------------------------------------------------------------------------------

    func testRequestSignatures() throws {
        for c in v["relay_auth"].list {
            let body = c["body"].string.map { Bytes($0.utf8) }
            let now = c["now_ms"].int!
            XCTAssertEqual(relaySigningBytes(method: c["method"].text, target: c["target"].text, ts: now / 1000, body: body), Bytes(c["signing_text"].text.utf8))
            XCTAssertEqual(try relayAuthHeader(method: c["method"].text, target: c["target"].text, body: body, signSk: key("signer", "sign_sk"), nowMs: now), c["header"].text)
        }
    }

    func testRelayAddresses() {
        let cases = v["relay_urls"].list
        XCTAssertGreaterThan(cases.count, 60)
        for c in cases {
            XCTAssertEqual(try? normalizeRelayUrl(c["url"].text), c["normalized"].string, c["url"].text)
            XCTAssertEqual(isPublicRelayHost(c["url"].text), c["public"].bool, c["url"].text)
        }
    }

    func testTheMappingForARelayUnderTest() throws {
        XCTAssertEqual(try parseDevMap("https://relay.pai.test=http://127.0.0.1:4725"), ["https://relay.pai.test": "http://127.0.0.1:4725"])
        XCTAssertEqual(try parseDevMap(" https://Relay.pai.test/=http://localhost:1 , https://b.pai.test=http://[::1]:2/"), ["https://relay.pai.test": "http://localhost:1", "https://b.pai.test": "http://[::1]:2"])
        XCTAssertEqual(try parseDevMap(nil), [:])
        for bad in ["https://relay.pai.test=http://10.0.0.1:80", "https://relay.pai.test=https://127.0.0.1:1", "https://relay.pai.test=http://127.0.0.1:1/path", "https://relay.pai.test=http://user@127.0.0.1:1", "https://relay.pai.test=http://127.0.0.1.evil.example:1", "nonsense", "http://a.test=http://127.0.0.1:1"] {
            XCTAssertThrowsError(try parseDevMap(bad), bad)
        }
    }

    // ---- categories ------------------------------------------------------------------------------------

    func testFilters() {
        for c in v["taxonomy"]["matches"].list { XCTAssertEqual(filterMatches(c[0].text, c[1].text), c[2].bool, "\(c[0].text) matches \(c[1].text)") }
        for c in v["taxonomy"]["covers"].list { XCTAssertEqual(filterCovers(c[0].text, c[1].text), c[2].bool, "\(c[0].text) covers \(c[1].text)") }
    }

    func testWhatWasGrantedAgainstWhatWasAskedFor() throws {
        for c in v["within"].list { XCTAssertEqual(accessWithin(c["granted"].list, c["requested"].list), c["within"].bool, (try? jsonText(c)) ?? "") }
    }

    // ---- pairing -------------------------------------------------------------------------------------------

    func testFingerprint() throws {
        XCTAssertEqual(fingerprint(of: try fromB64u(v["pairing"]["identity_pk"].text)), v["pairing"]["fingerprint"].text)
    }

    func testWhatACodeDerives() throws {
        let p = v["pairing"]
        for c in p["codes"].list {
            let d = try derive(fromCode: c["code"].text)
            XCTAssertEqual([d.lookupId, b64u(d.dropKey), b64u(d.secret)], [c["lookup_id"].text, c["drop_key"].text, c["secret"].text])
        }
        for c in p["typed_codes"].list { XCTAssertEqual(try? parsePairingCode(c["text"].text), c["code"].string, c["text"].text) }
        for bad in ["0123456789AB\n", "0123456789ab"] { XCTAssertThrowsError(try derive(fromCode: bad)) }
    }

    func testInvitationsAndDrops() throws {
        for c in v["pairing"]["invitations"].list {
            XCTAssertEqual(try? decodeInvitation(c["text"].text, nowMs: c["now_ms"].int!), c["invite"].object, c["note"].text)
        }
        for c in v["pairing"]["drops"].list {
            let derived = try derive(fromCode: c["code"].text)
            XCTAssertEqual(try? openDrop(try fromB64u(c["body"].text), derived, nowMs: c["now_ms"].int!), c["invite"].object, c["note"].text)
        }
    }

    func testBuildsTheSameRequestAndTheSameHashOfIt() throws {
        let p = v["pairing"]
        let request = try buildPairRequest(p["request_fields"].object!, signSk: key("device_sign_sk"), secret: try fromB64u(p["request_secret"].text))
        XCTAssertEqual(request, p["request"].object)
        XCTAssertTrue(matches(.pairRequest, .object(request)))
        XCTAssertEqual(try requestHash(request), p["request_hash"].text)
    }

    func testConfirmationsDeclinesAndCertificates() throws {
        let p = v["pairing"]
        let own = p["request_hash"].text
        for c in p["confirms"].list { XCTAssertEqual(verifyPairConfirm(c["confirm"], inviteFingerprint: p["fingerprint"].text, ownRequestHash: own), c["valid"].bool, c["note"].text) }
        for c in p["declines"].list { XCTAssertEqual(verifyPairDecline(c["decline"], secret: try fromB64u(p["request_secret"].text), ownRequestHash: own), c["valid"].bool, c["note"].text) }
        for c in p["certs"].list { XCTAssertEqual(verifyNodeCert(c["cert"]), c["valid"].bool, c["note"].text) }
    }

    // ---- stream messages --------------------------------------------------------------------------------------

    func testBuildsSignsAndVerifiesMessagesAsTheReferenceDoes() throws {
        for c in v["messages"].list {
            let m = c["message"].object!
            let node = c["signer"].text == "node"
            let built = try buildMessage(type: m["type"]!.text, from: m["from"]!.text, to: m["to"]!.text, seq: m["seq"]!.int!, body: m["body"]!.object!, signSk: key(node ? "node_sign_sk" : "device_sign_sk"), nowMs: c["now_ms"].int!, id: m["id"]!.text)
            XCTAssertEqual(built, m, m["type"]!.text)
            XCTAssertTrue(verifyObject(m, signPk: key(node ? "node_sign_pk" : "device_sign_pk")))
            XCTAssertFalse(verifyObject(m, signPk: key(node ? "device_sign_pk" : "node_sign_pk")))
            XCTAssertTrue(matches(.inbox, .object(m)))
        }
    }

    func testMessageIdsAndOrdering() {
        let id = newMessageId(nowMs: 1_796_083_200_000)
        XCTAssertTrue(Pattern(known: "^msg_[0-9A-HJKMNP-TV-Z]{26}$").matches(id))
        XCTAssertEqual(id.prefix(14), newMessageId(nowMs: 1_796_083_200_000).prefix(14))
        XCTAssertNotEqual(id, newMessageId(nowMs: 1_796_083_200_000))
        XCTAssertGreaterThan(newMessageId(nowMs: 1_796_083_200_001), id)
        XCTAssertEqual([placeInStream(3, after: 3), placeInStream(2, after: 3), placeInStream(4, after: 3), placeInStream(5, after: 3)], [.duplicate, .duplicate, .next, .ahead])
    }

    // ---- schemas ------------------------------------------------------------------------------------------------

    private func changed(_ value: JSONValue, _ path: ArraySlice<JSONValue>, _ new: JSONValue?) -> JSONValue {
        guard let step = path.first else { return new! }
        let last = path.count == 1
        if let at = step.int, var items = value.array {
            if last, new == nil { items.remove(at: at) } else { items[at] = changed(items[at], path.dropFirst(), new) }
            return .array(items)
        }
        var object = value.object!
        object[step.text] = last ? new : changed(object[step.text]!, path.dropFirst(), new)
        return .object(object)
    }

    func testAgreesWithTheReferenceValidatorOnEveryCase() throws {
        let bases = v["schema_bases"].list
        let cases = v["schema_cases"].list
        XCTAssertGreaterThan(cases.count, 5000)
        var valid = 0
        for c in cases {
            let base = bases[c["base"].int!]
            XCTAssertEqual(base["schema"], c["schema"])
            let value = changed(base["value"], c["path"].list[...], c["op"].text == "delete" ? nil : c["value"])
            let verdict = matches(SchemaName(rawValue: c["schema"].text)!, value)
            if verdict { valid += 1 }
            XCTAssertEqual(verdict, c["valid"].bool, "\(c["schema"].text) base \(c["base"].int!) \(c["op"].text) \((try? jsonText(c["path"])) ?? "")")
        }
        XCTAssertGreaterThan(valid, 500)
        for c in bases { XCTAssertTrue(matches(SchemaName(rawValue: c["schema"].text)!, c["value"])) }
        for c in v["schema_extras"].list { XCTAssertEqual(matches(SchemaName(rawValue: c["schema"].text)!, c["value"]), c["valid"].bool, "\(c["schema"].text) \(((try? jsonText(c["value"])) ?? "").prefix(80))") }
    }

    func testNestingHasOneLimitEverywhere() throws {
        func nested(_ levels: Int) -> JSONValue { (0..<levels).reduce(1) { value, _ in ["v": value] } }
        let invite = v["pairing"]["invitations"][0]["invite"].object!
        XCTAssertTrue(matches(.pairInvite, .object(invite)))
        XCTAssertFalse(matches(.pairInvite, .object(invite.merging(["exp": nested(200)]))))
        let message = v["messages"][0]["message"].object!
        // A memory without a registered slot: its value may hold anything.
        let memory = message["body"]!["memories"].list.last!.object!
        XCTAssertNil(memory["key"])
        func withValue(_ levels: Int) -> JSONValue { .object(message.merging(["body": ["memories": [.object(memory.merging(["value": nested(levels)]))]]])) }
        // The message, its body, the list and the memory are four levels; the value may add 28 more.
        XCTAssertEqual(maxDepth, 32)
        XCTAssertTrue(matches(.inbox, withValue(28)))
        XCTAssertFalse(matches(.inbox, withValue(29)))
        // Text made of nothing but brackets is refused, and does not use up the stack of the thread that reads it.
        for bracket in ["[", "{\"a\":"] { XCTAssertThrowsError(try JSONParser.parse(String(repeating: bracket, count: 1_000_000))) }
    }

    /// Ten times as much text takes about ten times as long, not a hundred times.
    func testReadingTakesTimeInProportionToTheText() throws {
        func seconds(_ text: String) throws -> Double {
            let started = Date()
            _ = try JSONParser.parse(text)
            return Date().timeIntervalSince(started)
        }
        for (open, item, close) in [("[", { (_: Int) in "1" }, "]"), ("{", { "\"k\($0)\":1" }, "}")] {
            func text(_ n: Int) -> String { open + (0..<n).map(item).joined(separator: ",") + close }
            let few = try seconds(text(5_000)), many = try seconds(text(50_000))
            XCTAssertLessThan(many, max(few, 0.01) * 40, "\(open)")
        }
    }

    func testANameWithHalfASurrogatePairHasNoCanonicalFormWhateverElseIsThere() throws {
        for text in [#"{"\ud800":1}"#, #"{"\ud800":1,"\ufffdill-formed name 1":2}"#, #"{"\ufffdill-formed name 1":2,"\ud800":1}"#] {
            let value = try JSONParser.parse(text)
            XCTAssertThrowsError(try canonicalize(value), text)
            XCTAssertThrowsError(try canonicalize(.array([value])), text)
        }
    }

    func testKnowsCheckpointAndASeqIsBelow2To53() {
        let base: JSONObject = [
            "type": "checkpoint", "v": "0.1", "from": "node", "to": .string("dev_" + String(repeating: "0", count: 26)), "id": .string("msg_" + String(repeating: "0", count: 26)), "seq": 1,
            "sent_at": "2026-12-01T00:00:00Z", "sig": .string(String(repeating: "A", count: 86)), "body": [:],
        ]
        func ok(_ change: JSONObject) -> Bool { matches(.inbox, .object(base.merging(change))) }
        XCTAssertTrue(ok([:]))
        XCTAssertFalse(ok(["body": ["x": 1]]))
        XCTAssertTrue(ok(["seq": 9_007_199_254_740_991]))
        XCTAssertFalse(ok(["seq": 9_007_199_254_740_992]))
    }

    /// ICU, which reads the patterns here, gives `$`, `\d` and `\s` other meanings than ECMAScript does.
    func testPatternsMeanWhatTheyMeanInECMAScript() throws {
        XCTAssertFalse(try Pattern("^a$").matches("a\n"))
        XCTAssertFalse(try Pattern(#"^\d$"#).matches("\u{0663}"))
        XCTAssertTrue(try Pattern(#"^\s$"#).matches("\u{FEFF}"))
        XCTAssertFalse(try Pattern(#"^\s$"#).matches("\u{0085}"))
        for unknown in [#"\w"#, #"\bx"#, "[a[b]]", "[a&&b]", "é", #"x\"#] { XCTAssertThrowsError(try Pattern(unknown), unknown) }
    }

    // ---- time -------------------------------------------------------------------------------------------------------

    func testWhichStringsAreDatesAndWhichInstantTheyName() {
        let cases = v["dates"].list
        XCTAssertGreaterThan(cases.count, 300)
        for c in cases {
            let text = c["text"].text
            XCTAssertEqual(isDateTime(text), c["valid"].bool, text)
            // The reference reads an instant only from strings its validator accepted.
            if c["valid"].bool == true { XCTAssertEqual(parseTime(text), c["ms"].int, text) }
        }
        XCTAssertNil(parseTime(nil))
        XCTAssertNil(parseTime("2026-02-30T00:00:00Z"))
    }

    func testWritesTimestampsAsTheNodeDoes() {
        for c in v["timestamps"].list { XCTAssertEqual(timestamp(c["ms"].int!), c["text"].text) }
    }
}
