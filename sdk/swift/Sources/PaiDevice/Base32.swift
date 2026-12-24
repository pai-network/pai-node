// Crockford base32 as the protocol uses it (spec 7.1): bits most significant
// first, the last character zero-padded, no "=" and no check character.

let crockford = Bytes("0123456789ABCDEFGHJKMNPQRSTVWXYZ".utf8)

/// Encodes any number of bytes. A final partial group is padded with zero bits.
func base32Encode(_ bytes: some Collection<UInt8>) -> String {
    var out = Bytes()
    var buffer: UInt32 = 0
    var bits = 0
    for byte in bytes {
        buffer = buffer << 8 | UInt32(byte)
        bits += 8
        while bits >= 5 {
            bits -= 5
            out.append(crockford[Int(buffer >> UInt32(bits) & 31)])
        }
        buffer &= (1 << UInt32(bits)) - 1
    }
    if bits > 0 { out.append(crockford[Int(buffer << UInt32(5 - bits) & 31)]) }
    return String(decoding: out, as: UTF8.self)
}

/// Reads what a person typed (spec 7.1): case, hyphens and plain spaces are ignored, O is read as 0, I and L
/// as 1. Nil if any other character is in it.
func normalizeTyped(_ text: String) -> String? {
    var out = Bytes()
    // Bytes, not characters: "\r\n" is one character to Swift, and an accent joins the letter before it.
    for c in text.utf8 {
        switch c {
        case 0x20, 0x09, 0x0D, 0x0A, UInt8(ascii: "-"): continue
        default: break
        }
        var upper = c >= 0x61 && c <= 0x7A ? c - 32 : c
        if upper == UInt8(ascii: "O") { upper = UInt8(ascii: "0") }
        if upper == UInt8(ascii: "I") || upper == UInt8(ascii: "L") { upper = UInt8(ascii: "1") }
        guard crockford.contains(upper) else { return nil }
        out.append(upper)
    }
    return String(decoding: out, as: UTF8.self)
}

/// A new inbox id: 128 random bits as 26 characters (spec 8.1). Never derived from any identity.
func newInboxId() -> String { "ibx_" + base32Encode(randomBytes(16)) }
