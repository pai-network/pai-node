// The relay client against servers that misbehave. A relay is not trusted, so
// none of this may hang or crash a product.
//
// A port of sdk/dart/test/relay_test.dart. Not ported: that the system's proxy
// settings are not used, because a test cannot set them for its own process.
import XCTest
@testable import PaiDevice

private let inbox = "ibx_" + String(repeating: "0", count: 26)
private let fixedNow = 1_796_000_000_000

/// One accepted connection, written to without caring whether the client is still there.
private final class Connection: @unchecked Sendable {
    let descriptor: Int32
    init(_ descriptor: Int32) {
        self.descriptor = descriptor
        var on: Int32 = 1
        setsockopt(descriptor, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
    }

    @discardableResult
    func send(_ bytes: Bytes) -> Bool {
        var done = 0
        while done < bytes.count {
            let n = bytes.withUnsafeBytes { Darwin.write(descriptor, $0.baseAddress! + done, bytes.count - done) }
            if n <= 0 { return false }
            done += n
        }
        return true
    }

    /// Reads up to the end of the request's head. None of the requests these tests answer has a body the answer depends on.
    func head() -> Bytes {
        var data = Bytes()
        var chunk = Bytes(repeating: 0, count: 4096)
        while String(decoding: data, as: UTF8.self).range(of: "\r\n\r\n") == nil {
            let n = read(descriptor, &chunk, chunk.count)
            if n <= 0 { break }
            data += chunk[0..<n]
        }
        return data
    }
}

/// Answers each connection, on a thread of its own, with whatever `respond` writes.
private final class Server: @unchecked Sendable {
    typealias Respond = @Sendable (Connection, Server) -> Void
    let port: UInt16
    let requests = Shared<[String]>([])
    let closed = DispatchSemaphore(value: 0)
    private let listener: Int32

    /// With `reads` false the server accepts connections and takes no further notice of them.
    init(reads: Bool = true, _ respond: @escaping Respond) {
        let descriptor = socket(AF_INET, SOCK_STREAM, 0)
        var address = sockaddr_in(sin_len: UInt8(MemoryLayout<sockaddr_in>.size), sin_family: sa_family_t(AF_INET), sin_port: 0, sin_addr: in_addr(s_addr: inet_addr("127.0.0.1")), sin_zero: (0, 0, 0, 0, 0, 0, 0, 0))
        var size = socklen_t(MemoryLayout<sockaddr_in>.size)
        let bound = withUnsafeMutablePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(descriptor, $0, size) == 0 && listen(descriptor, 16) == 0 && getsockname(descriptor, $0, &size) == 0 } }
        precondition(bound)
        listener = descriptor
        port = UInt16(bigEndian: address.sin_port)
        Thread.detachNewThread { [requests] in
            while true {
                let accepted = accept(descriptor, nil, nil)
                if accepted < 0 { return }
                let connection = Connection(accepted)
                if !reads { continue }
                Thread.detachNewThread {
                    let head = connection.head()
                    requests.change { $0.append(String(decoding: head, as: UTF8.self)) }
                    respond(connection, self)
                    close(accepted)
                }
            }
        }
    }

    func stop() {
        closed.signal()
        close(listener)
    }
}

private func http(_ status: Int, _ body: String = "", _ headers: [String] = []) -> Bytes {
    Bytes((["HTTP/1.1 \(status) X", "Content-Length: \(body.utf8.count)", "Connection: close"] + headers).joined(separator: "\r\n").utf8) + Bytes("\r\n\r\n\(body)".utf8)
}

final class RelayTests: XCTestCase {
    private var servers: [Server] = []

    override func tearDown() {
        servers.forEach { $0.stop() }
        servers = []
    }

    private func serve(reads: Bool = true, _ respond: @escaping Server.Respond) -> Server {
        let server = Server(reads: reads, respond)
        servers.append(server)
        return server
    }

    private func client(timeout: TimeInterval = 2, reads: Bool = true, _ respond: @escaping Server.Respond) throws -> (RelayClient, Server) {
        let server = serve(reads: reads, respond)
        return (try RelayClient(relayUrl, now: { fixedNow }, devMap: [relayUrl: "http://127.0.0.1:\(server.port)"], timeout: timeout), server)
    }

    private func client(answering raw: Bytes) throws -> RelayClient { try client { connection, _ in connection.send(raw) }.0 }

    private let key = newSigningKey()

    private func fetch(_ relay: RelayClient, limit: Int = 20) async throws -> [RelayMessage] { try await relay.fetchMessages(inbox, signSk: key.secretKey, limit: limit) }

    private func failure(_ why: String = "", file: StaticString = #filePath, line: UInt = #line, _ work: () async throws -> Void) async -> RelayError? {
        do {
            try await work()
            XCTFail("nothing was thrown: \(why)", file: file, line: line)
        } catch let error as RelayError {
            return error
        } catch {
            XCTFail("\(error): \(why)", file: file, line: line)
        }
        return nil
    }

    private func assertTimeout(_ relay: RelayClient, _ range: ClosedRange<TimeInterval>, file: StaticString = #filePath, line: UInt = #line) async {
        let started = Date()
        let error = await failure(file: file, line: line) { _ = try await fetch(relay) }
        XCTAssertEqual(error?.status, 0, file: file, line: line)
        XCTAssertTrue(range.contains(Date().timeIntervalSince(started)), "\(Date().timeIntervalSince(started)) s", file: file, line: line)
    }

    func testOneDeadlineForTheWholeAnswerHoweverSlowlyItTrickles() async throws {
        let (relay, _) = try client(timeout: 0.6) { connection, _ in
            connection.send(Bytes("HTTP/1.1 200 OK\r\nContent-Length: 100000\r\n\r\n".utf8))
            for _ in 0..<200 {
                if !connection.send([0x20]) { return }
                usleep(100_000)
            }
        }
        await assertTimeout(relay, 0.5...2.5) // each byte did not start the clock again
    }

    func testAServerThatAcceptsTheConnectionAndNeverAnswers() async throws {
        let (relay, server) = try client(timeout: 0.5, reads: false) { _, _ in }
        await assertTimeout(relay, 0.4...2.5)
        XCTAssertEqual(server.requests.value, [])
    }

    func testAnAnswerThatTricklesFromItsFirstByte() async throws {
        let (relay, _) = try client(timeout: 0.5) { connection, _ in
            for byte in Bytes("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nX-Padding: \(String(repeating: "p", count: 200))\r\n".utf8) {
                if !connection.send([byte]) { return }
                usleep(100_000)
            }
        }
        await assertTimeout(relay, 0.4...2.5)
    }

    func testAServerThatReadsTheRequestAndSaysNothing() async throws {
        let (relay, server) = try client(timeout: 0.5) { _, server in server.closed.wait() }
        let started = Date()
        let error = await failure { _ = try await relay.getDrop(String(repeating: "x", count: 43)) }
        XCTAssertEqual(error?.status, 0)
        XCTAssertLessThan(Date().timeIntervalSince(started), 2.5)
        XCTAssertEqual(server.requests.value.count, 1)
    }

    func testNobodyListens() async throws {
        let server = serve { _, _ in }
        server.stop()
        servers = []
        let relay = try RelayClient(relayUrl, devMap: [relayUrl: "http://127.0.0.1:\(server.port)"], timeout: 2)
        let error = await failure { _ = try await fetch(relay) }
        XCTAssertEqual(error, .unreachable)
    }

    /// An app cancels a task when its screen goes away. The request ends then, not at its deadline.
    func testACancelledTaskEndsItsRequest() async throws {
        let (relay, _) = try client(timeout: 20) { _, server in server.closed.wait() }
        let started = Date()
        let task = Task { try await self.fetch(relay) }
        try await Task.sleep(nanoseconds: 200_000_000)
        task.cancel()
        let error = await failure { _ = try await task.value }
        XCTAssertEqual(error, .unreachable)
        // One that is cancelled before it began ends as well.
        let early = Task { () -> [RelayMessage] in
            withUnsafeCurrentTask { $0?.cancel() }
            return try await self.fetch(relay)
        }
        let second = await failure { _ = try await early.value }
        XCTAssertEqual(second, .unreachable)
        XCTAssertLessThan(Date().timeIntervalSince(started), 3)
    }

    /// Whatever the request is doing when its task is cancelled, it ends as "unreachable". A session that was
    /// closed in between must not be given a request: the system ends the whole app for that.
    func testATaskCancelledAtAnyMomentEndsItsRequest() async throws {
        // Nobody listens there, so a request costs next to nothing: what counts is how it begins.
        let server = serve { _, _ in }
        server.stop()
        servers = []
        let relay = try RelayClient(relayUrl, devMap: [relayUrl: "http://127.0.0.1:\(server.port)"], timeout: 2)
        for round in 0..<3000 {
            let requests = (0..<4).map { _ in Task { try await self.fetch(relay) } }
            // The moment that matters is right after a request began. It moves through that time in small steps.
            let until = DispatchTime.now().uptimeNanoseconds + UInt64(round % 100) * 4000
            while DispatchTime.now().uptimeNanoseconds < until {}
            requests.forEach { $0.cancel() }
            for request in requests {
                let error = await failure { _ = try await request.value }
                XCTAssertEqual(error, .unreachable)
            }
        }
    }

    /// The deadline covers the exchange. Reading the answer comes after it, so it must be quick for anything a
    /// relay can send.
    func testALargeAnswerOfRubbishIsReadQuickly() async throws {
        for rubbish in ["1", "[]", #"{"a":1}"#] {
            let items = Array(repeating: rubbish, count: 1_500_000 / (rubbish.count + 1)).joined(separator: ",")
            let relay = try client(answering: http(200, #"{"messages":["# + items + "]}"))
            let started = Date()
            let messages = try await fetch(relay)
            XCTAssertEqual(messages.count, 0)
            XCTAssertLessThan(Date().timeIntervalSince(started), 10, rubbish)
        }
    }

    func testAnswersNobodyReadsMayBeOfAnySize() async throws {
        let large = String(repeating: "x", count: 100_000)
        try await client(answering: http(200, large)).ack(inbox, signSk: key.secretKey, msgIds: ["m1"])
        try await client(answering: http(201, large)).createInbox(inbox, signPk: key.publicKey, signSk: key.secretKey)
        try await client(answering: http(204)).createInbox(inbox, signPk: key.publicKey, signSk: key.secretKey)
        try await client(answering: http(404, large)).deleteInbox(inbox, signSk: key.secretKey)
    }

    func testAnswersThatAreNotHTTPOrNotWhatWasAskedFor() async throws {
        let answers: [(String, Bytes)] = [
            ("not HTTP at all", Bytes("SSH-2.0-OpenSSH\r\n\r\n".utf8)),
            ("a status that is not a number", Bytes("HTTP/1.1 abc OK\r\n\r\n".utf8)),
            ("nothing", []),
            ("not JSON", http(200, "<html>")),
            ("JSON of the wrong shape", http(200, "[1,2]")),
            ("a list that is not one", http(200, #"{"messages":{"a":1}}"#)),
            ("bytes that are not text", Bytes("HTTP/1.1 200 X\r\nContent-Length: 2\r\n\r\n".utf8) + [0xFF, 0xFE]),
            ("less than it promised", Bytes("HTTP/1.1 200 X\r\nContent-Length: 90\r\n\r\n{\"messages\":[]}".utf8)),
        ]
        for (why, raw) in answers {
            let relay = try client(answering: raw)
            let error = await failure(why) { _ = try await fetch(relay) }
            XCTAssertEqual(error?.status, 0, why)
        }
    }

    func testARedirectIsNotFollowed() async throws {
        let elsewhere = serve { connection, _ in connection.send(http(200, #"{"messages":[]}"#)) }
        for status in [301, 302, 307, 308] {
            let relay = try client(answering: http(status, "", ["Location: http://127.0.0.1:\(elsewhere.port)/v1/inboxes/\(inbox)/messages"]))
            let error = await failure("\(status)") { _ = try await fetch(relay) }
            XCTAssertEqual(error?.status, 0, "\(status)")
        }
        XCTAssertEqual(elsewhere.requests.value, [], "nothing was sent to where the redirect pointed")
    }

    func testNoMoreIsReadThanAnAnswerCanHold() async throws {
        var relay = try client(answering: http(200, String(repeating: "x", count: 100_000)))
        var error = await failure { _ = try await relay.getDrop(String(repeating: "x", count: 43)) }
        XCTAssertEqual(error?.status, 0)
        relay = try client(answering: http(201, #"{"msg_id":"\#(String(repeating: "a", count: 5000))"}"#))
        error = await failure { _ = try await relay.deliver(inbox, envelope: Bytes(repeating: 0, count: 1072)) }
        XCTAssertEqual(error?.status, 0)
    }

    func testAnAnswerNestedAbsurdlyDeepDoesNoHarm() async throws {
        let deep = String(repeating: "[", count: 50000) + String(repeating: "]", count: 50000)
        let relay = try client(answering: http(200, #"{"messages":\#(deep)}"#))
        let error = await failure { _ = try await fetch(relay) }
        XCTAssertEqual(error?.status, 0)
    }

    func testRetryAfterIsASmallWholeNumberOrNothing() async throws {
        let cases: [(String, Int?)] = [("30", 30), ("0", nil), ("-5", nil), ("1e9", nil), ("abc", nil), ("٣٠", nil), ("9999999999", nil), (" 7 ", 7), ("", nil), ("Wed, 21 Oct 2026 07:28:00 GMT", nil)]
        for (sent, expected) in cases {
            let relay = try client(answering: http(429, "", sent.isEmpty ? [] : ["Retry-After: \(sent)"]))
            let error = await failure(sent) { _ = try await fetch(relay) }
            XCTAssertEqual(error?.status, 429, sent)
            XCTAssertEqual(error?.retryAfter, expected, sent)
        }
        // Sent twice, it says nothing that can be relied on, and the refusal is still the refusal it was.
        for status in [429, 404] {
            let relay = try client(answering: http(status, "", ["Retry-After: 5", "Retry-After: 9"]))
            let error = await failure { _ = try await fetch(relay) }
            XCTAssertEqual(error?.status, status)
            XCTAssertNil(error?.retryAfter)
        }
    }

    func testEntriesARelayMadeUpBadlyAreDroppedOneByOne() async throws {
        let good = b64u(Bytes(repeating: 0, count: 1072))
        let relay = try client(answering: http(200, """
        {"messages":[{"msg_id":"m1","cursor":"c1","envelope":"\(good)"},{"msg_id":"m2","envelope":"\(good)"},{"msg_id":"bad id","cursor":"c","envelope":"\(good)"},\
        {"msg_id":"m4","cursor":"c4","envelope":"not base64!"},7,{"msg_id":5,"cursor":"c","envelope":"\(good)"}]}
        """))
        let messages = try await fetch(relay)
        XCTAssertEqual(messages, [RelayMessage(msgId: "m1", envelope: Bytes(repeating: 0, count: 1072))])
    }

    func testRequestsAreSignedForThePathUnderTheRelayPrefix() async throws {
        let server = serve { connection, _ in connection.send(http(200, #"{"messages":[]}"#)) }
        let under = "\(relayUrl)/pai"
        let relay = try RelayClient(under, now: { fixedNow }, devMap: [under: "http://127.0.0.1:\(server.port)"])
        let messages = try await fetch(relay, limit: 5)
        XCTAssertEqual(messages, [])
        let head = server.requests.value[0].components(separatedBy: "\r\n")
        let target = "/pai/v1/inboxes/\(inbox)/messages?limit=5"
        XCTAssertEqual(head[0], "GET \(target) HTTP/1.1")
        let line = try XCTUnwrap(head.first { $0.lowercased().hasPrefix("authorization:") })
        let parts = line.components(separatedBy: "ts=")[1].components(separatedBy: ",sig=")
        XCTAssertEqual(parts[0], "1796000000")
        XCTAssertTrue(verify(try fromB64u(parts[1]), relaySigningBytes(method: "GET", target: target, ts: 1_796_000_000, body: nil), signPk: key.publicKey))
        // The relay is told nothing about the phone, its owner's languages or the app.
        let headers = Set(head.dropFirst().filter { !$0.isEmpty && $0 != line }.map { $0.lowercased() })
        XCTAssertEqual(headers, ["host: 127.0.0.1:\(server.port)", "accept: */*", "accept-encoding: identity", "accept-language: *", "user-agent: pai-device", "connection: keep-alive"])
    }
}
