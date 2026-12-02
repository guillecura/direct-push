import XCTest
import UserNotifications
@testable import DirectPush

/// Answers every request from a function and keeps what was asked, so the client is tested against the server's shapes.
final class Stub: URLProtocol, @unchecked Sendable {
    /// Sendable: URLSession calls it from its own thread, never the test's actor.
    nonisolated(unsafe) static var answer: @Sendable (URLRequest, Data) -> (Int, String) = { _, _ in (404, "{}") }
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let (status, body) = Stub.answer(request, Stub.body(of: request))
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}

    /// URLSession hands a protocol the body as a stream, not `httpBody`.
    static func body(of request: URLRequest) -> Data {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return Data() }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let n = stream.read(&buffer, maxLength: buffer.count)
            if n <= 0 { break }
            data.append(buffer, count: n)
        }
        return data
    }

    /// What was asked, from URLSession's thread.
    final class Log: @unchecked Sendable {
        private let lock = NSLock()
        private var items: [(method: String?, body: String)] = []
        func add(_ request: URLRequest, _ body: Data) {
            lock.lock()
            defer { lock.unlock() }
            items.append((request.httpMethod, String(decoding: body, as: UTF8.self)))
        }
        var all: [(method: String?, body: String)] {
            lock.lock()
            defer { lock.unlock() }
            return items
        }
    }

    static var session: URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [Stub.self]
        return URLSession(configuration: config)
    }
}

final class DirectPushTests: XCTestCase {
    // MARK: Tokens

    func testHexIsLowercaseTwoDigitsAByte() {
        XCTAssertEqual(DirectPush.hex(Data([0x00, 0xAB, 0x0F, 0xFF, 0x10])), "00ab0fff10")
        XCTAssertEqual(DirectPush.hex(Data()), "")
        // Any length: 32 bytes today, but Apple says not to count on it.
        for count in [32, 100] {
            let token = DirectPush.hex(Data((0..<count).map { UInt8(truncatingIfNeeded: $0 * 37 + 11) }))
            XCTAssertEqual(token.count, count * 2)
            XCTAssertNotNil(token.range(of: #"^(?:[0-9a-f]{2}){32,200}$"#, options: .regularExpression), "the server's isApnsToken shape")
        }
        // The apps' own encoding, for the same bytes.
        let bytes = Data((0..<32).map { UInt8($0 * 8) })
        XCTAssertEqual(DirectPush.hex(bytes), bytes.map { String(format: "%02x", $0) }.joined())
    }

    // MARK: The device's JSON

    func testDeviceJSON() throws {
        let unknown = DirectPush.Device(token: "ab01")
        XCTAssertEqual(String(decoding: try DirectPush.json(unknown), as: UTF8.self), #"{"platform":"apns","token":"ab01"}"#)
        let sandbox = DirectPush.Device(token: "ab01", env: .sandbox)
        XCTAssertEqual(String(decoding: try DirectPush.json(sandbox), as: UTF8.self), #"{"env":"sandbox","platform":"apns","token":"ab01"}"#)

        XCTAssertEqual(try JSONDecoder().decode(DirectPush.Device.self, from: Data(#"{"platform":"apns","token":"ab01","env":"production"}"#.utf8)),
                       DirectPush.Device(token: "ab01", env: .production))
        XCTAssertEqual(try JSONDecoder().decode(DirectPush.Device.self, from: Data(#"{"platform":"apns","token":"ab01","env":null}"#.utf8)), unknown)
        XCTAssertThrowsError(try JSONDecoder().decode(DirectPush.Device.self, from: Data(#"{"platform":"fcm","token":"x"}"#.utf8)))
    }

    func testRegistrationBody() throws {
        let body = try DirectPush.registration(DirectPush.Device(token: "ab01", env: .production), locale: "es")
        XCTAssertEqual(String(decoding: body, as: UTF8.self), #"{"env":"production","locale":"es","platform":"apns","token":"ab01"}"#)
        let bare = try DirectPush.registration(DirectPush.Device(token: "ab01"), locale: nil)
        XCTAssertEqual(String(decoding: bare, as: UTF8.self), #"{"platform":"apns","token":"ab01"}"#)
        let off = try DirectPush.registration(DirectPush.Device(token: "ab01"), locale: "es", enabled: false)
        XCTAssertEqual(String(decoding: off, as: UTF8.self), #"{"enabled":false,"locale":"es","platform":"apns","token":"ab01"}"#)
    }

    // MARK: Payloads

    /// A payload as a direct-push server sends a message with `data`: the app's keys next to `aps`, any types.
    static var payload: [AnyHashable: Any] { [
        "aps": ["alert": ["title": "Café ☕", "body": "José commented: ¡qué bueno! 👍"], "sound": "default", "thread-id": "p1"],
        "type": "comment",
        "post_id": "6f1c1c8e-0b7e-4e2b-9a49-3c1b8e7e2f10",
        "count": 3,
        "ratio": 1.5,
        "urgent": true,
        "nested": ["b": [1, 2], "a": "x/y"],
        "image": "https://example.com/a.png",
        "gone": NSNull(),
        42: "a key that isn't a string",
    ] }

    func testDataIsTheKeysNextToApsAsStrings() {
        XCTAssertEqual(DirectPush.data(Self.payload), [
            "type": "comment",
            "post_id": "6f1c1c8e-0b7e-4e2b-9a49-3c1b8e7e2f10",
            "count": "3",
            "ratio": "1.5",
            "urgent": "true",
            "nested": #"{"a":"x/y","b":[1,2]}"#,
            "image": "https://example.com/a.png",
        ])
        XCTAssertEqual(DirectPush.data(["aps": ["content-available": 1]]), [:], "a silent push with no data")
        XCTAssertEqual(DirectPush.data([:]), [:])
        XCTAssertEqual(DirectPush.data(["big": 12345678901234, "neg": -2, "off": false, "list": ["a", 1, true]]),
                       ["big": "12345678901234", "neg": "-2", "off": "false", "list": #"["a",1,true]"#])
        // A local notification's userInfo can hold what JSON can't: read, not a crash.
        let local = DirectPush.data(["at": Date(timeIntervalSince1970: 0), "bytes": Data([1, 2]), "nan": Double.nan, "nested": ["at": Date()]])
        XCTAssertEqual(Set(local.keys), ["at", "bytes", "nan", "nested"])
        XCTAssertEqual(local["nan"], "nan")
    }

    func testOpenedAndReceived() {
        let tap = DirectPush.Opened(data: DirectPush.data(Self.payload), id: "n1", title: "Café ☕")
        XCTAssertTrue(tap.isTap)
        XCTAssertEqual(tap.action, UNNotificationDefaultActionIdentifier)
        XCTAssertEqual(tap.data["type"], "comment")
        XCTAssertNil(tap.data["aps"])
        XCTAssertFalse(DirectPush.Opened(action: UNNotificationDismissActionIdentifier).isTap)
        XCTAssertFalse(DirectPush.Opened(action: "reply", text: "on my way").isTap)

        let silent = DirectPush.Received(userInfo: ["aps": ["content-available": 1], "type": "sync"])
        XCTAssertEqual(silent, DirectPush.Received(data: ["type": "sync"]))
    }

    func testAllowed() {
        XCTAssertFalse(DirectPush.isAllowed(.notDetermined))
        XCTAssertFalse(DirectPush.isAllowed(.denied))
        XCTAssertTrue(DirectPush.isAllowed(.authorized))
        XCTAssertTrue(DirectPush.isAllowed(.provisional))
    }

    // MARK: Provisioning profiles

    func fixture(_ path: String) throws -> URL {
        try XCTUnwrap(Bundle.module.resourceURL?.appendingPathComponent("Fixtures/\(path)"))
    }

    /// Real CMS signed-data files (signed with a throwaway key) around a profile's plist, as Xcode embeds them.
    func testProfileEnvironment() throws {
        let development = try Data(contentsOf: fixture("development.mobileprovision"))
        XCTAssertEqual(development.prefix(2), Data([0x30, 0x82]), "DER, not a bare plist")
        XCTAssertEqual(DirectPush.apnsEnvironment(profile: development), .sandbox)

        let mac = try Data(contentsOf: fixture("Mac.app/Contents/embedded.provisionprofile"))
        XCTAssertEqual(DirectPush.apnsEnvironment(profile: mac), .production, "macOS's com.apple.developer.aps-environment")

        func plist(_ entitlements: String) -> Data {
            Data(("\u{30}\u{82}junk<?xml version=\"1.0\" encoding=\"UTF-8\"?><plist version=\"1.0\"><dict><key>Name</key><string>x</string>"
                + "<key>Entitlements</key><dict>\(entitlements)</dict></dict></plist>\u{0}\u{1}more junk").utf8)
        }
        XCTAssertEqual(DirectPush.apnsEnvironment(profile: plist("<key>aps-environment</key><string>production</string>")), .production)
        XCTAssertNil(DirectPush.apnsEnvironment(profile: plist("<key>get-task-allow</key><true/>")), "no push entitlement")
        XCTAssertNil(DirectPush.apnsEnvironment(profile: plist("<key>aps-environment</key><string>staging</string>")))
        XCTAssertNil(DirectPush.apnsEnvironment(profile: Data("not a profile".utf8)))
        XCTAssertNil(DirectPush.apnsEnvironment(profile: Data()))
        XCTAssertNil(DirectPush.apnsEnvironment(profile: development.prefix(development.count / 2)), "cut short")
    }

    func testBuildEnvironment() throws {
        #if os(macOS) && !targetEnvironment(simulator)
        // A Mac app's profile is at Contents/embedded.provisionprofile.
        let app = try XCTUnwrap(Bundle(url: try fixture("Mac.app")))
        XCTAssertEqual(DirectPush.apnsEnvironment(bundle: app), .production)
        #endif
        #if targetEnvironment(simulator)
        // The simulator's tokens are sandbox ones, profile or not.
        XCTAssertEqual(DirectPush.apnsEnvironment(), .sandbox)
        #else
        // The test runner itself carries no profile: unknown, never a guess.
        XCTAssertNil(DirectPush.apnsEnvironment(bundle: Bundle(for: DirectPushTests.self)))
        #endif
    }

    // MARK: The token and the tap wait for the app

    @MainActor
    func testTheTokenWaitsForOnTokenAndIsKept() async {
        var kept: String?
        let push = DirectPush(load: { kept }, save: { kept = $0 })
        push.didRegister(deviceToken: Data([0xAB, 0xCD, 0x01]))
        XCTAssertEqual(push.token, "abcd01")
        XCTAssertEqual(kept, "abcd01")

        push.environment = .sandbox
        let got = expectation(description: "the token")
        var devices: [DirectPush.Device] = []
        push.onToken = { device in
            devices.append(device)
            got.fulfill()
        }
        await fulfillment(of: [got], timeout: 2)
        XCTAssertEqual(devices, [DirectPush.Device(token: "abcd01", env: .sandbox)])

        // Set again: the token already went, so nothing more until APNs gives one.
        let again = expectation(description: "the next token")
        push.onToken = { device in
            devices.append(device)
            again.fulfill()
        }
        push.didRegister(deviceToken: Data([0x02]))
        await fulfillment(of: [again], timeout: 2)
        XCTAssertEqual(devices.map(\.token), ["abcd01", "02"])
    }

    @MainActor
    func testATapWaitsForOnOpen() {
        let push = DirectPush(load: { nil }, save: { _ in })
        push.open(DirectPush.Opened(data: ["type": "first"]))
        push.open(DirectPush.Opened(data: ["type": "launch"]))
        var opened: [String?] = []
        push.onOpen = { opened.append($0.data["type"]) }
        XCTAssertEqual(opened, ["launch"], "the last tap, once")
        push.open(DirectPush.Opened(data: ["type": "later"]))
        XCTAssertEqual(opened, ["launch", "later"])
    }

    @MainActor
    func testForegroundPresentation() {
        let push = DirectPush(load: { nil }, save: { _ in })
        XCTAssertEqual(push.foreground(DirectPush.Received()), [.banner, .list, .sound])
        var heard: [String] = []
        push.onForeground = { heard.append($0.data["post_id"] ?? "") }
        push.presentInForeground = [.list]
        XCTAssertEqual(push.foreground(DirectPush.Received(data: ["post_id": "p1"])), [.list])
        XCTAssertEqual(heard, ["p1"])
    }

    // MARK: A direct-push server

    @MainActor
    func testRegisterPostsTheDevice() async throws {
        let posted = expectation(description: "the POST")
        Stub.answer = { request, body in
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertEqual(request.url?.absoluteString, "https://api.example.com/push/devices")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer jwt-1")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
            XCTAssertEqual(String(decoding: body, as: UTF8.self), #"{"locale":"es","platform":"apns","token":"0aff"}"#)
            posted.fulfill()
            return (200, #"{"ok":true}"#)
        }
        let push = DirectPush(load: { nil }, save: { _ in })
        var errors: [any Error] = []
        push.onError = { errors.append($0) }
        push.register(to: URL(string: "https://api.example.com/push/devices")!, locale: "es", session: Stub.session) {
            ["Authorization": "Bearer jwt-1"]
        }
        push.didRegister(deviceToken: Data([0x0A, 0xFF]))
        await fulfillment(of: [posted], timeout: 5)
        XCTAssertTrue(errors.isEmpty)
    }

    @MainActor
    func testARefusalGoesToOnError() async throws {
        Stub.answer = { _, _ in (401, #"{"error":"sign in first"}"#) }
        let push = DirectPush(load: { nil }, save: { _ in })
        let failed = expectation(description: "onError")
        var errors: [DirectPush.ServerError] = []
        push.onError = { error in
            if let e = error as? DirectPush.ServerError { errors.append(e) }
            failed.fulfill()
        }
        push.didRegister(deviceToken: Data([0x01]))
        push.register(to: URL(string: "https://api.example.com/push/devices")!, headers: [:], locale: nil, session: Stub.session)
        await fulfillment(of: [failed], timeout: 5)
        XCTAssertEqual(errors, [DirectPush.ServerError(status: 401, message: "sign in first")])
    }

    /// Sign-out before APNs answered in this launch still removes the device: the token kept from the last one.
    @MainActor
    func testUnregisterUsesTheKeptToken() async throws {
        let asked = Stub.Log()
        Stub.answer = { request, body in
            asked.add(request, body)
            return (200, #"{"ok":true}"#)
        }
        let push = DirectPush(load: { "beef" }, save: { _ in })
        XCTAssertNil(push.token)
        XCTAssertEqual(push.lastToken, "beef")
        let url = URL(string: "https://api.example.com/push/devices")!
        push.register(to: url, headers: ["Authorization": "Bearer old"], session: Stub.session)
        try await push.unregister(from: url, headers: ["Authorization": "Bearer old"], session: Stub.session)
        XCTAssertEqual(asked.all.map(\.method), ["DELETE"])
        XCTAssertEqual(asked.all.map(\.body), [#"{"token":"beef"}"#])
        XCTAssertNil(push.onToken, "no more tokens for the account that left")

        // The next account gets the device at once.
        let next = expectation(description: "the next account's token")
        push.onToken = { device in
            XCTAssertEqual(device.token, "beef")
            next.fulfill()
        }
        await fulfillment(of: [next], timeout: 2)
    }

    @MainActor
    func testUnregisterWithoutAnyToken() async throws {
        Stub.answer = { _, _ in
            XCTFail("nothing to remove, nothing asked")
            return (500, "{}")
        }
        let push = DirectPush(load: { nil }, save: { _ in })
        try await push.unregister(from: URL(string: "https://api.example.com/push/devices")!, session: Stub.session)
    }

    // MARK: The token follows the permission

    /// A phone whose permission the test sets, against a stub server that logs what it is asked.
    @MainActor
    func phone(_ status: UNAuthorizationStatus, kept: String? = nil) -> (DirectPush, Stub.Log, Box) {
        let asked = Stub.Log()
        Stub.answer = { request, body in
            asked.add(request, body)
            return (200, #"{"ok":true}"#)
        }
        let box = Box(status)
        let push = DirectPush(load: { kept }, save: { _ in })
        push.authorization = { box.status }
        push.askAPNs = { box.askedAPNs += 1 }
        return (push, asked, box)
    }

    final class Box: @unchecked Sendable {
        var status: UNAuthorizationStatus
        var askedAPNs = 0
        init(_ status: UNAuthorizationStatus) { self.status = status }
    }

    /// Waits for URLSession's thread to have logged `count` requests.
    static func requests(_ log: Stub.Log, _ count: Int) async throws -> [String] {
        for _ in 0..<200 where log.all.count < count { try await Task.sleep(nanoseconds: 10_000_000) }
        return log.all.map { "\($0.method ?? "?") \($0.body)" }
    }

    @MainActor
    func testRecheckFollowsThePermission() async throws {
        let (push, asked, box) = phone(.authorized)
        let url = URL(string: "https://api.example.com/push/devices")!
        await push.recheck()
        XCTAssertEqual(box.askedAPNs, 0, "signed out: nothing")
        push.register(to: url, locale: nil, session: Stub.session) { ["Authorization": "Bearer jwt"] }
        await push.refresh()
        XCTAssertEqual(box.askedAPNs, 1)
        push.didRegister(deviceToken: Data([0xBE, 0xEF]))
        _ = try await Self.requests(asked, 1)

        await push.recheck()
        XCTAssertEqual(asked.all.count, 1, "unchanged: nothing")

        box.status = .denied // turned off in Settings
        await push.recheck()
        box.status = .authorized // and back on
        await push.recheck()
        XCTAssertEqual(box.askedAPNs, 2)
        push.didRegister(deviceToken: Data([0xBE, 0xEF]))
        let all = try await Self.requests(asked, 3)
        XCTAssertEqual(all, [
            #"POST {"platform":"apns","token":"beef"}"#,
            #"DELETE {"onlyEnabled":true,"token":"beef"}"#,
            #"POST {"platform":"apns","token":"beef"}"#,
        ])
    }

    @MainActor
    func testNotAllowedAtLaunchTheKeptTokenIsWithdrawnNotSent() async throws {
        let (push, asked, box) = phone(.denied, kept: "beef")
        push.register(to: URL(string: "https://api.example.com/push/devices")!, locale: nil, session: Stub.session) { [:] }
        let allowed = await push.refresh()
        XCTAssertFalse(allowed)
        XCTAssertEqual(box.askedAPNs, 0)
        let all = try await Self.requests(asked, 1)
        XCTAssertEqual(all, [#"DELETE {"onlyEnabled":true,"token":"beef"}"#])
        XCTAssertEqual(push.lastToken, "beef", "kept for the sign-out")
    }

    @MainActor
    func testAnAppOnSilentPushesKeepsItsToken() async throws {
        let (push, asked, _) = phone(.denied, kept: "beef")
        push.followsPermission = false
        push.register(to: URL(string: "https://api.example.com/push/devices")!, locale: nil, session: Stub.session) { [:] }
        await push.refresh()
        try await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertTrue(asked.all.isEmpty)
    }

    @MainActor
    func testAWithdrawalThatFailsIsTriedAgainAtTheNextRecheck() async throws {
        let (push, _, box) = phone(.authorized)
        var tries = 0
        var errors = 0
        push.onError = { _ in errors += 1 }
        push.onToken = { _ in }
        push.onWithdraw = { _ in
            tries += 1
            if tries == 1 { throw URLError(.notConnectedToInternet) }
        }
        push.didRegister(deviceToken: Data([0x01]))
        box.status = .denied
        await push.recheck()
        await push.recheck()
        await push.recheck()
        XCTAssertEqual([tries, errors], [2, 1], "once more after the failure, then done")
    }

    /// A registration still making its headers (a session refreshed over the network) when the person signs out:
    /// it must not land after the DELETE and give the device back to the account that left.
    @MainActor
    func testALateRegistrationNeverOutlivesTheSignOut() async throws {
        let (push, asked, _) = phone(.authorized)
        let url = URL(string: "https://api.example.com/push/devices")!
        push.register(to: url, locale: nil, session: Stub.session) {
            try await Task.sleep(nanoseconds: 300_000_000)
            return ["Authorization": "Bearer old"]
        }
        push.didRegister(deviceToken: Data([0xBE, 0xEF]))
        try await push.unregister(from: url, headers: ["Authorization": "Bearer old"], session: Stub.session)
        try await Task.sleep(nanoseconds: 500_000_000)
        XCTAssertEqual(asked.all.map { "\($0.method ?? "?") \($0.body)" }, [#"DELETE {"token":"beef"}"#])

        // One that went out in time lands first, and the DELETE after it.
        let (again, log, _) = phone(.authorized)
        again.register(to: url, locale: nil, session: Stub.session) { [:] }
        again.didRegister(deviceToken: Data([0xBE, 0xEF]))
        _ = try await Self.requests(log, 1)
        try await again.unregister(from: url, session: Stub.session)
        XCTAssertEqual(log.all.map { "\($0.method ?? "?") \($0.body)" }, [#"POST {"platform":"apns","token":"beef"}"#, #"DELETE {"token":"beef"}"#])
    }

    // MARK: The account's devices

    /// `GET …/devices` as the server answers it: every platform, epoch milliseconds, nulls for what isn't known.
    @MainActor
    func testDevicesListsTheAccountsDevices() async throws {
        Stub.answer = { request, body in
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(request.url?.absoluteString, "https://api.example.com/push/devices")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer jwt")
            XCTAssertNil(request.value(forHTTPHeaderField: "Content-Type"), "a GET has no body")
            XCTAssertTrue(body.isEmpty)
            return (200, #"""
            {"devices":[
              {"id":"d1","platform":"apns","token":"beef","env":"sandbox","locale":"es","enabled":true,"createdAt":1700000000000,"updatedAt":1700000000500},
              {"id":"d2","platform":"fcm","token":"f:cm","env":null,"locale":null,"enabled":false,"createdAt":1600000000000,"updatedAt":1600000000000},
              {"id":"d3","platform":"web","token":"https://push.example.com/x","env":null,"locale":"en-US","enabled":true,"createdAt":0,"updatedAt":0}
            ]}
            """#)
        }
        let push = DirectPush(load: { "beef" }, save: { _ in })
        push.register(to: URL(string: "https://api.example.com/push/devices")!, locale: nil, session: Stub.session) {
            ["Authorization": "Bearer jwt"]
        }
        let devices = try await push.devices()
        XCTAssertEqual(devices, [
            DirectPush.ServerDevice(id: "d1", platform: "apns", token: "beef", env: .sandbox, locale: "es", enabled: true,
                                    createdAt: Date(timeIntervalSince1970: 1_700_000_000), updatedAt: Date(timeIntervalSince1970: 1_700_000_000.5)),
            DirectPush.ServerDevice(id: "d2", platform: "fcm", token: "f:cm", enabled: false,
                                    createdAt: Date(timeIntervalSince1970: 1_600_000_000), updatedAt: Date(timeIntervalSince1970: 1_600_000_000)),
            DirectPush.ServerDevice(id: "d3", platform: "web", token: "https://push.example.com/x", locale: "en-US",
                                    createdAt: Date(timeIntervalSince1970: 0), updatedAt: Date(timeIntervalSince1970: 0)),
        ])
        XCTAssertEqual(devices.filter(push.isThisDevice).map(\.id), ["d1"])
    }

    @MainActor
    func testSetEnabledPostsThisDevice() async throws {
        let (push, asked, _) = phone(.authorized, kept: "beef")
        push.environment = .production
        push.register(to: URL(string: "https://api.example.com/push/devices")!, locale: "es", session: Stub.session) { [:] }
        try await push.setEnabled(false)
        try await push.setEnabled(true)
        XCTAssertEqual(asked.all.map { "\($0.method ?? "?") \($0.body)" }, [
            #"POST {"enabled":false,"env":"production","locale":"es","platform":"apns","token":"beef"}"#,
            #"POST {"enabled":true,"env":"production","locale":"es","platform":"apns","token":"beef"}"#,
        ])
    }

    @MainActor
    func testDevicesAndTheSwitchNeedARegistrationAndAToken() async throws {
        let (push, asked, _) = phone(.authorized)
        let url = URL(string: "https://api.example.com/push/devices")!
        await XCTAssertThrows(.notRegistered) { try await push.devices() }
        await XCTAssertThrows(.notRegistered) { try await push.setEnabled(false) }

        push.register(to: url, locale: nil, session: Stub.session) { [:] }
        await XCTAssertThrows(.noToken) { try await push.setEnabled(false) }

        // Signed out: the server and the account are forgotten.
        push.didRegister(deviceToken: Data([0xBE, 0xEF]))
        try await push.unregister(from: url, session: Stub.session)
        await XCTAssertThrows(.notRegistered) { try await push.devices() }
        await XCTAssertThrows(.notRegistered) { try await push.setEnabled(true) }
        XCTAssertFalse(asked.all.contains { $0.body.contains("enabled") })
    }

    @MainActor
    func XCTAssertThrows(_ expected: DirectPush.ClientError, _ body: () async throws -> some Any,
                         file: StaticString = #filePath, line: UInt = #line) async {
        do {
            _ = try await body()
            XCTFail("expected \(expected)", file: file, line: line)
        } catch {
            XCTAssertEqual(error as? DirectPush.ClientError, expected, file: file, line: line)
        }
    }

    func testServerErrors() async {
        Stub.answer = { _, _ in (503, "<html>busy</html>") }
        do {
            try await DirectPush.send(Data("{}".utf8), method: "POST", to: URL(string: "https://api.example.com/push/devices")!, headers: [:], session: Stub.session)
            XCTFail("a 503 throws")
        } catch let e as DirectPush.ServerError {
            XCTAssertEqual(e, DirectPush.ServerError(status: 503, message: "HTTP 503"))
        } catch {
            XCTFail("\(error)")
        }
    }
}
