// Talking to a relay (spec 8.2).
//
// The relay is not trusted: every response is read with a size cap and
// checked for shape before use, and nothing it returns is believed beyond
// "here are some bytes". What the bytes say is verified end to end by the
// caller.
import Foundation

/// The relay refused (its HTTP status), or could not be reached, or answered with something unusable (status 0).
public struct RelayError: Error, Equatable, CustomStringConvertible, LocalizedError {
    public let status: Int
    public let message: String
    /// Seconds the relay asked the caller to wait, when it said so.
    public let retryAfter: Int?

    public init(status: Int, message: String, retryAfter: Int? = nil) {
        self.status = status
        self.message = message
        self.retryAfter = retryAfter
    }

    static let unreachable = RelayError(status: 0, message: "The relay could not be reached.")
    static let unusable = RelayError(status: 0, message: "The relay sent an unusable answer.")

    public var description: String { message }
    public var errorDescription: String? { message }
}

// ---- signed requests ----------------------------------------------------------------------

func relaySigningBytes(method: String, target: String, ts: Int, body: Bytes?) -> Bytes {
    Bytes("PAI-RELAY/0.1\n\(method.uppercased())\n\(target)\n\(ts)\n\(b64u(blake2b(body ?? [])))".utf8)
}

/// `Authorization: PAI-Sig ts=<unix seconds>,sig=<base64url>`, signed by the inbox owner's key.
func relayAuthHeader(method: String, target: String, body: Bytes?, signSk: Bytes, nowMs: Int) throws -> String {
    let ts = nowMs / 1000
    return "PAI-Sig ts=\(ts),sig=\(try signBytes(relaySigningBytes(method: method, target: target, ts: ts, body: body), signSk: signSk))"
}

// ---- relay addresses ------------------------------------------------------------------------

// A relay address as this implementation accepts it: https, a host name of plain ASCII labels, an optional
// port, and an optional path of plain segments. The spec's own pattern allows more. Anything outside this
// grammar would have to be rewritten before use (international names, numbers in other bases, "..", percent
// escapes), and two implementations that rewrite differently would disagree about which relay an address
// names. So such an address is refused instead. The other SDKs use the same expression.
private let relayUrlPattern = Pattern(known: #"^https://([A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)(?::([0-9]{1,5}))?((?:/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)*)/?$"#)
private let opaquePattern = Pattern(known: "^[A-Za-z0-9_-]{1,64}$")
private let retryPattern = Pattern(known: "^[0-9]{1,9}$")
private let internalSuffixPattern = Pattern(known: #"(?:^|\.)(?:localhost|local|internal|lan|home|intranet|corp|test|invalid|example)$"#)
private let numberLabelPattern = Pattern(known: "^(?:[0-9]+|0x[0-9a-f]*)$")
private let devTargetPattern = Pattern(known: #"^http://(127\.0\.0\.1|localhost|\[::1\])(?::([0-9]{1,5}))?/?$"#)

private struct RelayAddress {
    let host: String
    let port: String
    let path: String

    init(_ url: String) throws {
        guard url.utf16.count <= 256, let g = relayUrlPattern.groups(url) else { throw RelayError(status: 0, message: "A relay address is https://, a host name, and optionally a port and a plain path.") }
        let port = g[2].flatMap { Int($0) }
        if let port, !(1...65535).contains(port) { throw RelayError(status: 0, message: "The relay address has a port that does not exist.") }
        host = g[1]!.lowercased() // ASCII by the pattern
        self.port = port == nil || port == 443 ? "" : ":\(port!)"
        path = g[3]!
    }

    var origin: String { "https://\(host)\(port)" }
}

/// Checks a relay address and returns it in one form: lower-case host, no default port, no trailing slash.
/// Throws `RelayError` for anything else.
public func normalizeRelayUrl(_ url: String) throws -> String {
    let address = try RelayAddress(url)
    return address.origin + address.path
}

/// Whether a relay address taken from an invitation looks like a public host.
///
/// An invitation names its relay, and whoever answers it makes requests to that host, so it must not point into
/// a private network: hosts that are or end in a number (in any base), single-label names and internal names
/// are refused. This looks at the name only: a public name can still resolve to an internal address.
public func isPublicRelayHost(_ url: String) -> Bool {
    guard let host = try? RelayAddress(url).host else { return false }
    let labels = host.split(separator: ".")
    // A host whose last label is a number is read as an IP address by the system's resolver, whatever comes before it.
    guard labels.count >= 2, !numberLabelPattern.matches(String(labels.last!)) else { return false }
    return !internalSuffixPattern.matches(host)
}

/// A mapping for a relay under test that cannot be used.
public struct DevMapError: Error, Equatable, CustomStringConvertible, LocalizedError {
    public let description: String
    public var errorDescription: String? { description }
}

/// Reads a PAI_RELAY_DEV_MAP value: "https://relay.example=http://127.0.0.1:4725", comma separated.
///
/// It lets a relay under test run without a certificate. The protocol objects keep the https address; only the
/// connection goes to the loopback address. A target that is not plain HTTP on a loopback address is refused,
/// so this cannot be used to send traffic anywhere else unencrypted.
public func parseDevMap(_ text: String?) throws -> [String: String] {
    var out: [String: String] = [:]
    for entry in (text ?? "").split(separator: ",").map({ $0.trimmingCharacters(in: .whitespaces) }) where !entry.isEmpty {
        guard let at = entry.firstIndex(of: "=") else { throw DevMapError(description: "PAI_RELAY_DEV_MAP entries have the form https://relay=http://127.0.0.1:port") }
        guard let target = devTargetPattern.groups(String(entry[entry.index(after: at)...])) else { throw DevMapError(description: "PAI_RELAY_DEV_MAP may only point at plain HTTP on a loopback address, for example http://127.0.0.1:4725") }
        out[try normalizeRelayUrl(String(entry[..<at]))] = "http://\(target[1]!)\(target[2].map { ":\(Int($0)!)" } ?? "")"
    }
    return out
}

// ---- the client -------------------------------------------------------------------------------

/// One message as a relay hands it out.
public struct RelayMessage: Sendable, Equatable {
    public let msgId: String
    public let envelope: [UInt8]

    public init(msgId: String, envelope: [UInt8]) {
        self.msgId = msgId
        self.envelope = envelope
    }
}

/// The requests of spec 8.2 that a device makes. Each throws `RelayError`.
public protocol RelayApi: Sendable {
    func createInbox(_ inboxId: String, signPk: [UInt8], signSk: [UInt8]) async throws
    func deleteInbox(_ inboxId: String, signSk: [UInt8]) async throws
    func deliver(_ inboxId: String, envelope: [UInt8]) async throws -> String
    func fetchMessages(_ inboxId: String, signSk: [UInt8], limit: Int) async throws -> [RelayMessage]
    func ack(_ inboxId: String, signSk: [UInt8], msgIds: [String]) async throws
    func getDrop(_ lookupId: String) async throws -> [UInt8]?
}

/// A client for the requests of spec 8.2 that a device needs.
///
/// Every request has one deadline for the whole exchange, however slowly the relay answers. Redirects are not
/// followed, and proxy settings of the system are not used.
public final class RelayClient: RelayApi {
    /// The relay's address as it appears in certificates and invitations.
    public let url: String
    public let timeout: TimeInterval
    private let now: @Sendable () -> Int
    private let prefix: String
    private let connectTo: String

    public init(_ url: String, now: @escaping @Sendable () -> Int = systemClock, devMap: [String: String] = [:], timeout: TimeInterval = 20) throws {
        let address = try RelayAddress(url)
        self.url = address.origin + address.path
        self.timeout = timeout
        self.now = now
        prefix = address.path
        // With a dev mapping the connection goes to the loopback target; paths and signatures stay the same.
        connectTo = devMap[self.url] ?? address.origin
    }

    private func request(_ method: String, _ path: String, body: Bytes? = nil, signSk: Bytes? = nil, contentType: String? = nil, cap: Int = 1024, discard: Bool = false) async throws -> Answer {
        let target = prefix + path
        guard let address = URL(string: connectTo + target) else { throw RelayError.unreachable }
        var request = URLRequest(url: address)
        request.httpMethod = method
        request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        // Left alone, the system tells every server the name of the app, its version and the languages the phone
        // is set to. A relay has no use for any of it.
        request.setValue("pai-device", forHTTPHeaderField: "User-Agent")
        request.setValue("*", forHTTPHeaderField: "Accept-Language")
        if let signSk { request.setValue(try relayAuthHeader(method: method, target: target, body: body, signSk: signSk, nowMs: now()), forHTTPHeaderField: "Authorization") }
        if let body {
            if let contentType { request.setValue(contentType, forHTTPHeaderField: "Content-Type") }
            request.httpBody = Data(body)
        }
        return try await Exchange(cap: cap, discard: discard).run(request, timeout: timeout)
    }

    private func failure(_ answer: Answer) -> RelayError { RelayError(status: answer.status, message: "The relay answered \(answer.status).", retryAfter: answer.retryAfter) }

    private func json(_ data: Bytes) throws -> JSONObject {
        guard let object = (try? JSONParser.parse(data))?.object else { throw RelayError.unusable }
        return object
    }

    /// Creates an inbox owned by the key. Repeating the call has no further effect (spec 8.2).
    public func createInbox(_ inboxId: String, signPk: [UInt8], signSk: [UInt8]) async throws {
        let body = Bytes("{\"owner_pk\":\"\(b64u(signPk))\"}".utf8)
        let answer = try await request("PUT", "/v1/inboxes/\(inboxId)", body: body, signSk: signSk, contentType: "application/json", discard: true)
        guard answer.status == 201 || answer.status == 204 else { throw failure(answer) }
    }

    public func deleteInbox(_ inboxId: String, signSk: [UInt8]) async throws {
        let answer = try await request("DELETE", "/v1/inboxes/\(inboxId)", signSk: signSk, discard: true)
        guard answer.status == 204 || answer.status == 404 else { throw failure(answer) }
    }

    /// Delivers one envelope. Unauthenticated: the relay does not learn who sent it.
    public func deliver(_ inboxId: String, envelope: [UInt8]) async throws -> String {
        precondition(envelopeSizes.contains(envelope.count), "Not an envelope")
        let answer = try await request("POST", "/v1/inboxes/\(inboxId)/messages", body: envelope, contentType: "application/octet-stream")
        guard answer.status == 200 || answer.status == 201 else { throw failure(answer) }
        guard let msgId = try json(answer.body)["msg_id"]?.string, opaquePattern.matches(msgId) else { throw RelayError.unusable }
        return msgId
    }

    /// Fetches waiting messages in arrival order. Entries the relay made up badly are dropped here.
    public func fetchMessages(_ inboxId: String, signSk: [UInt8], limit: Int = 20) async throws -> [RelayMessage] {
        let count = min(max(limit, 1), 50)
        let cap = count * ((envelopeSizes.last! * 4 + 2) / 3 + 512) + 1024
        let answer = try await request("GET", "/v1/inboxes/\(inboxId)/messages?limit=\(count)", signSk: signSk, cap: cap)
        guard answer.status == 200 else { throw failure(answer) }
        guard let listed = try json(answer.body)["messages"]?.array else { throw RelayError.unusable }
        return listed.prefix(count).compactMap { raw in
            guard let entry = raw.object, let msgId = entry["msg_id"]?.string, opaquePattern.matches(msgId),
                  let cursor = entry["cursor"]?.string, opaquePattern.matches(cursor),
                  let envelope = entry["envelope"]?.string, let bytes = try? fromB64u(envelope) else { return nil }
            return RelayMessage(msgId: msgId, envelope: bytes)
        }
    }

    /// Tells the relay which messages were stored or processed. It deletes them (spec 8.2).
    public func ack(_ inboxId: String, signSk: [UInt8], msgIds: [String]) async throws {
        for start in stride(from: 0, to: msgIds.count, by: 500) {
            let ids = msgIds[start..<min(start + 500, msgIds.count)].map { JSONValue.string($0) }
            let body = Bytes(try jsonText(["msg_ids": .array(ids)]).utf8)
            let answer = try await request("POST", "/v1/inboxes/\(inboxId)/acks", body: body, signSk: signSk, contentType: "application/json", discard: true)
            guard answer.status == 200 || answer.status == 204 else { throw failure(answer) }
        }
    }

    /// Fetches a pairing-code drop, or nil if none is stored under this id.
    public func getDrop(_ lookupId: String) async throws -> [UInt8]? {
        let answer = try await request("GET", "/v1/drops/\(lookupId)", cap: dropMaxBytes)
        if answer.status == 404 { return nil }
        guard answer.status == 200 else { throw failure(answer) }
        return answer.body
    }
}

/// The time now, in milliseconds since 1970.
public let systemClock: @Sendable () -> Int = { Int((Date().timeIntervalSince1970 * 1000).rounded(.down)) }

private struct Answer {
    var status: Int
    var body: Bytes = []
    var retryAfter: Int?
}

/// One request and its answer, on a connection of its own.
///
/// A connection is not kept for the next request: iOS closes the connections of an app it suspends, and a
/// request sent on a dead one fails without having been sent.
private final class Exchange: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let cap: Int
    private let discard: Bool
    private let lock = NSLock()
    // Under the lock. The first outcome counts; whatever the session reports after it is ignored.
    private var continuation: CheckedContinuation<Answer, Error>?
    private var ended = false
    private var session: URLSession?
    private var answer: Answer?

    init(cap: Int, discard: Bool) {
        self.cap = cap
        self.discard = discard
    }

    func run(_ request: URLRequest, timeout: TimeInterval) async throws -> Answer {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.connectionProxyDictionary = [:]
        configuration.httpShouldSetCookies = false
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = timeout
        configuration.timeoutIntervalForResource = timeout
        let session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
        // One deadline for the whole exchange: connecting, sending and reading. Without it a relay that sends a
        // byte now and then could hold a request open for as long as it liked. By the wall clock, so that a
        // request the phone slept through ends when it wakes.
        DispatchQueue.global().asyncAfter(wallDeadline: .now() + timeout) { [weak self] in self?.end(.failure(RelayError.unreachable)) }
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                lock.lock()
                self.continuation = continuation
                self.session = session
                // Made under the lock: `end` closes the session, and the system ends the whole app when a closed
                // session is asked for a task. To resume a task whose session was closed does nothing.
                let task = ended ? nil : session.dataTask(with: request)
                lock.unlock()
                if let task { task.resume() } else { end(.failure(RelayError.unreachable)) }
            }
        } onCancel: {
            end(.failure(RelayError.unreachable))
        }
    }

    private func end(_ outcome: Result<Answer, Error>) {
        lock.lock()
        ended = true
        let waiting = continuation
        let open = session
        continuation = nil
        if waiting != nil { session = nil }
        lock.unlock()
        guard let waiting else { return }
        // Closes the connection whatever state it is in, so nothing of a request outlives its deadline.
        open?.invalidateAndCancel()
        waiting.resume(with: outcome)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        // A relay does not redirect. One that tries is not followed, and is no use.
        completionHandler(nil)
        end(.failure(RelayError.unreachable))
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        guard let http = response as? HTTPURLResponse else {
            completionHandler(.cancel)
            return end(.failure(RelayError.unreachable))
        }
        let status = http.statusCode
        if (200..<300).contains(status), !discard {
            lock.lock()
            answer = Answer(status: status)
            lock.unlock()
            return completionHandler(.allow)
        }
        completionHandler(.cancel)
        // Nothing in this answer is needed: it is not kept, so its size cannot matter.
        if (200..<300).contains(status) { return end(.success(Answer(status: status))) }
        if status < 200 || status < 400 { return end(.failure(RelayError.unreachable)) }
        // Whole seconds only, as the spec's relay sends them. Anything else is read as no advice at all. A
        // header sent twice arrives here as "5, 9", which says nothing that can be relied on.
        let header = http.value(forHTTPHeaderField: "Retry-After")?.trimmingCharacters(in: CharacterSet(charactersIn: " \t")) ?? ""
        let retry = retryPattern.matches(header) ? Int(header)! : 0
        end(.success(Answer(status: status, retryAfter: retry > 0 ? retry : nil)))
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        lock.lock()
        answer?.body.append(contentsOf: data)
        let tooMuch = (answer?.body.count ?? 0) > cap
        lock.unlock()
        if tooMuch { end(.failure(RelayError(status: 0, message: "The relay sent more than it should."))) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        lock.lock()
        let complete = answer
        lock.unlock()
        // Unreachable, cut off, too slow, or not speaking HTTP: all the same to the caller.
        if error == nil, let complete { end(.success(complete)) } else { end(.failure(RelayError.unreachable)) }
    }
}
