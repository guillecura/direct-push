import Foundation

extension DirectPush {
    // MARK: A direct-push server

    /// Sends each token to a direct-push server's `POST …/devices` (`url` is that address, `basePath` included):
    /// `{"platform":"apns","token":"…","locale":"es"}`, with `env` when `environment` is set. It sets `onToken`, and a
    /// token this launch already has goes at once. The server answers for the account `headers` sign in as, and takes
    /// the token over from another account that had it (the phone changed hands, or sign-in did).
    ///
    /// `locale` is the language the app runs in, for the server to write the account's pushes in; nil leaves it out.
    /// Failures go to `onError`; the next launch sends the token again. It sets `onWithdraw` too: notifications turned
    /// off withdraw the token with `DELETE …/devices` and `onlyEnabled`, which spares a device the person switched off
    /// in the app, so turning notifications back on finds it as they left it. Until sign-out, `devices()` and
    /// `setEnabled(_:)` ask the same server as the same account.
    public func register(to url: URL, headers: [String: String] = [:],
                         locale: String? = Bundle.main.preferredLocalizations.first, session: URLSession = .shared) {
        register(to: url, locale: locale, session: session, headers: { headers })
    }

    /// The same, with headers made for each request: a session's access token expires, and APNs may give the token
    /// long after sign-in.
    public func register(to url: URL, locale: String? = Bundle.main.preferredLocalizations.first, session: URLSession = .shared,
                         headers: @escaping @Sendable () async throws -> [String: String]) {
        let ticket = generation
        server = Server(url: url, locale: locale, session: session, headers: headers)
        onWithdraw = { token in
            try await Self.send(Self.json(Withdrawal(token: token, onlyEnabled: true)), method: "DELETE", to: url, headers: try await headers(), session: session)
        }
        onToken = { [weak self] device in
            do {
                let signed = try await headers()
                // Signed out while the headers were made (a session refreshed over the network): that account is gone.
                guard let self, ticket == self.generation else { return }
                try await Self.send(Self.registration(device, locale: locale), method: "POST", to: url, headers: signed, session: session)
            } catch {
                self?.onError?(error)
            }
        }
    }

    /// Sign-out: removes this device from the server (`DELETE …/devices`, `{"token":"…"}`) so the old account's pushes
    /// stop reaching it, and stops sending tokens until `register(to:)` is called again. Call it while the session
    /// still signs requests. It uses the token kept from an earlier launch when APNs hasn't given one in this one.
    public func unregister(from url: URL, headers: [String: String] = [:], session: URLSession = .shared) async throws {
        try await unregister(from: url, session: session, headers: { headers })
    }

    public func unregister(from url: URL, session: URLSession = .shared,
                           headers: @escaping @Sendable () async throws -> [String: String]) async throws {
        // Stopped first, so a token arriving meanwhile isn't sent for the account that's leaving, and a registration
        // already on its way lands before the DELETE or not at all: after it, it would give the device back to them.
        await releaseToken()
        guard let token = lastToken else { return }
        try await Self.send(Self.json(["token": token]), method: "DELETE", to: url, headers: try await headers(), session: session)
    }

    // MARK: The account's devices

    /// The signed-in account's devices, from the server `register(to:)` was given (`GET …/devices`): this phone and
    /// the account's others, on every platform, for a settings screen that lists them. `isThisDevice(_:)` tells
    /// which one is this phone. Throws `ClientError.notRegistered` before `register(to:)` or after a sign-out, and
    /// the server's refusals as `ServerError`.
    public func devices() async throws -> [ServerDevice] {
        guard let server else { throw ClientError.notRegistered }
        let data = try await Self.send(nil, method: "GET", to: server.url, headers: try await server.headers(), session: server.session)
        struct List: Decodable { let devices: [ServerDevice] }
        return try JSONDecoder().decode(List.self, from: data).devices
    }

    /// Whether a device from `devices()` is this phone: an APNs one with the token this device last had.
    public func isThisDevice(_ device: ServerDevice) -> Bool {
        device.platform == "apns" && device.token == lastToken
    }

    /// The in-app switch, "Receive notifications on this device": this device goes up again (`POST …/devices`) with
    /// `enabled`, and the server sends the account's pushes to it or not. Off, it stays the account's (unlike a
    /// sign-out), and turning notifications off and on in Settings leaves it off. Throws `ClientError.notRegistered`
    /// before `register(to:)`, `ClientError.noToken` before APNs ever gave a token, and the server's refusals as
    /// `ServerError`.
    public func setEnabled(_ enabled: Bool) async throws {
        guard let server else { throw ClientError.notRegistered }
        guard let token = lastToken else { throw ClientError.noToken }
        let body = try Self.registration(Device(token: token, env: environment), locale: server.locale, enabled: enabled)
        try await Self.send(body, method: "POST", to: server.url, headers: try await server.headers(), session: server.session)
    }

    /// What `register(to:)` was given, kept until sign-out so `devices()` and `setEnabled(_:)` ask the same server
    /// as the same account.
    struct Server: Sendable {
        let url: URL
        let locale: String?
        let session: URLSession
        let headers: @Sendable () async throws -> [String: String]
    }

    /// What `onWithdraw` sends: the token, and that a device switched off in the app is to stay.
    struct Withdrawal: Encodable {
        let token: String
        let onlyEnabled: Bool
    }

    // MARK: The requests

    /// What `register(to:)` posts: the device, and the locale when there is one. `enabled` is the in-app switch
    /// (`setEnabled(_:)`); left out, the server keeps the device's as it was, so a token sent again at a launch never
    /// turns back on a device the person switched off.
    public nonisolated static func registration(_ device: Device, locale: String?, enabled: Bool? = nil) throws -> Data {
        struct Registration: Encodable {
            let device: Device
            let locale: String?
            let enabled: Bool?
            func encode(to encoder: any Encoder) throws {
                try device.encode(to: encoder)
                var c = encoder.container(keyedBy: Key.self)
                try c.encodeIfPresent(locale, forKey: .locale)
                try c.encodeIfPresent(enabled, forKey: .enabled)
            }
            enum Key: String, CodingKey { case locale, enabled }
        }
        return try json(Registration(device: device, locale: locale, enabled: enabled))
    }

    nonisolated static func json(_ value: some Encodable) throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return try encoder.encode(value)
    }

    /// One JSON request, its body nil for a GET; anything but a 2xx throws `ServerError` with the server's
    /// `{"error": "…"}`. Returns what the server answered.
    @discardableResult
    nonisolated static func send(_ body: Data?, method: String, to url: URL, headers: [String: String], session: URLSession) async throws -> Data {
        var request = URLRequest(url: url, timeoutInterval: 30)
        request.httpMethod = method
        if body != nil { request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
        request.httpBody = body
        let (data, response) = try await session.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            struct Failure: Decodable { let error: String }
            throw ServerError(status: status, message: (try? JSONDecoder().decode(Failure.self, from: data))?.error ?? "HTTP \(status)")
        }
        return data
    }
}
