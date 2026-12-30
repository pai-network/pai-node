// Stream messages (spec 8.4) and the ordering rule every receiver follows (spec 8.5).

let wireVersion = "0.1"
let uplinkTypes: Set<String> = ["propose", "forget", "ack", "resync"]

/// `msg_` followed by a ULID: 48 bits of time and 80 random bits, in Crockford base32.
func newMessageId(nowMs: Int) -> String {
    var out = Bytes(repeating: crockford[0], count: 26)
    var t = max(0, nowMs) // a clock before 1970 has no ULID
    for i in stride(from: 9, through: 0, by: -1) {
        out[i] = crockford[t % 32]
        t /= 32
    }
    // 16 characters of 5 random bits each. 256 is a multiple of 32, so masking a random byte keeps the distribution uniform.
    for (i, byte) in randomBytes(16).enumerated() { out[10 + i] = crockford[Int(byte & 31)] }
    return "msg_" + String(decoding: out, as: UTF8.self)
}

func buildMessage(type: String, from: String, to: String, seq: Int, body: JSONObject, signSk: Bytes, nowMs: Int, id: String? = nil, sentAt: String? = nil) throws -> JSONObject {
    try signObject([
        "type": .string(type), "v": .string(wireVersion), "from": .string(from), "to": .string(to), "id": .string(id ?? newMessageId(nowMs: nowMs)),
        "seq": JSONValue(seq), "sent_at": .string(sentAt ?? timestamp(nowMs)), "body": .object(body),
    ], signSk: signSk)
}

enum StreamPlace { case duplicate, next, ahead }

/// Where a message stands against a stream's position (spec 8.5): `last` is the highest seq processed in order.
func placeInStream(_ seq: Int, after last: Int) -> StreamPlace {
    if seq <= last { return .duplicate }
    return seq == last + 1 ? .next : .ahead
}
