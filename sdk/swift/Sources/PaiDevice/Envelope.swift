// Inbox envelopes (spec 8.3):
//
//     envelope = crypto_box_seal(sodium_pad(plaintext), recipient_encryption_key)
//
// The plaintext is padded up to the smallest of four block sizes, so a relay
// learns only which of four lengths a message has.

let blockSizes = [1024, 4096, 16384, 65536]
let envelopeSizes = blockSizes.map { $0 + 48 } // crypto_box_SEALBYTES

/// The longest plaintext one envelope can carry. sodium_pad always adds at least one byte, so a block of
/// 65,536 holds 65,535 bytes of content.
let maxPlaintextBytes = blockSizes.last! - 1

struct EnvelopeError: Error, CustomStringConvertible {
    let description: String
}

/// Seals one inbox object, given as its JSON text, to the recipient's encryption key.
func sealEnvelope(_ plaintext: String, to recipientEncPk: Bytes) throws -> Bytes {
    let bytes = Bytes(plaintext.utf8)
    guard let block = blockSizes.first(where: { bytes.count < $0 }) else { throw EnvelopeError(description: "The message is too large for one envelope (\(bytes.count) bytes, at most \(maxPlaintextBytes))") }
    let padded = try pad(bytes, block: block)
    guard padded.count == block else { throw EnvelopeError(description: "Padding produced an unexpected length") }
    do { return try seal(padded, encPk: recipientEncPk) } catch { throw EnvelopeError(description: "The recipient key cannot be sealed to") }
}

/// Opens an envelope with the recipient's key pair and returns the JSON text.
func openEnvelope(_ envelope: Bytes, encPk: Bytes, encSk: Bytes) throws -> String {
    guard envelopeSizes.contains(envelope.count) else { throw EnvelopeError(description: "The envelope does not have one of the four allowed lengths") }
    guard let padded = try? sealOpen(envelope, encPk: encPk, encSk: encSk),
          let bytes = try? unpad(padded, block: padded.count),
          let text = String(validatingUTF8Bytes: bytes) else { throw EnvelopeError(description: "The envelope could not be opened") }
    return text
}
