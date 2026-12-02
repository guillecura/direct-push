import Foundation
import UserNotifications

extension DirectPush {
    /// The APNs environment a token belongs to: `sandbox` for builds signed for development (run from Xcode, the
    /// simulator), `production` for TestFlight, the App Store and ad hoc. The server sends to the one it is told, or,
    /// told nothing, finds out.
    public enum Environment: String, Codable, Sendable {
        case production, sandbox
    }

    /// This device as a direct-push server keeps it: `{"platform":"apns","token":"…"}`, the token in lowercase hex.
    ///
    /// `env` is nil unless the app sets `DirectPush.environment`, and nil is the better default: the server tries its
    /// own default environment, then the other, and stores the one that took the token. A guess from the build
    /// configuration (`#if DEBUG`) is wrong for a Release build signed for development, whose token is a sandbox one,
    /// and a server that believes the guess gets "BadDeviceToken" and deletes a token that works.
    public struct Device: Codable, Hashable, Sendable {
        public let token: String
        public var env: Environment?

        /// Always `apns`: the platform a direct-push server sends this token through.
        public var platform: String { "apns" }

        public init(token: String, env: Environment? = nil) {
            self.token = token
            self.env = env
        }

        enum CodingKeys: String, CodingKey {
            case platform, token, env
        }

        public init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            let platform = try c.decodeIfPresent(String.self, forKey: .platform) ?? "apns"
            guard platform == "apns" else {
                throw DecodingError.dataCorruptedError(forKey: .platform, in: c, debugDescription: "not an APNs device: \(platform)")
            }
            token = try c.decode(String.self, forKey: .token)
            env = try c.decodeIfPresent(Environment.self, forKey: .env)
        }

        public func encode(to encoder: any Encoder) throws {
            var c = encoder.container(keyedBy: CodingKeys.self)
            try c.encode(platform, forKey: .platform)
            try c.encode(token, forKey: .token)
            // Left out rather than null while unknown: the server reads both the same way.
            try c.encodeIfPresent(env, forKey: .env)
        }
    }

    /// One of the account's devices as a direct-push server lists them (`devices()`): this phone, the account's other
    /// phones and browsers, whatever their platform.
    ///
    /// The server's `createdAt` and `updatedAt` are milliseconds since 1970; they come here as Dates.
    public struct ServerDevice: Decodable, Hashable, Identifiable, Sendable {
        public let id: String
        /// `apns`, `fcm` or `web`.
        public let platform: String
        /// The APNs or FCM token, or a browser's endpoint.
        public let token: String
        /// APNs only, once known; nil for the others.
        public let env: Environment?
        /// The language the server writes this device's pushes in; nil when its app sent none.
        public let locale: String?
        /// The in-app switch (`setEnabled(_:)`): off, the account's pushes skip this device.
        public let enabled: Bool
        public let createdAt: Date
        /// When it last registered, which every launch with notifications allowed does: how recently it was in use.
        public let updatedAt: Date

        public init(id: String, platform: String, token: String, env: Environment? = nil, locale: String? = nil,
                    enabled: Bool = true, createdAt: Date, updatedAt: Date) {
            self.id = id
            self.platform = platform
            self.token = token
            self.env = env
            self.locale = locale
            self.enabled = enabled
            self.createdAt = createdAt
            self.updatedAt = updatedAt
        }

        enum CodingKeys: String, CodingKey {
            case id, platform, token, env, locale, enabled, createdAt, updatedAt
        }

        public init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            id = try c.decode(String.self, forKey: .id)
            platform = try c.decode(String.self, forKey: .platform)
            token = try c.decode(String.self, forKey: .token)
            // An environment this client doesn't know is unknown, not a list that fails to load.
            env = (try? c.decodeIfPresent(Environment.self, forKey: .env)) ?? nil
            locale = try c.decodeIfPresent(String.self, forKey: .locale)
            enabled = try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
            createdAt = Date(timeIntervalSince1970: try c.decode(Double.self, forKey: .createdAt) / 1000)
            updatedAt = Date(timeIntervalSince1970: try c.decode(Double.self, forKey: .updatedAt) / 1000)
        }
    }

    /// The app asked for something this client can't do yet.
    public enum ClientError: Error, Equatable, LocalizedError {
        /// `devices()` or `setEnabled(_:)` before `register(to:)`, or after a sign-out: no server to ask, nor an account.
        case notRegistered
        /// `setEnabled(_:)` before APNs ever gave this device a token: nothing to switch.
        case noToken

        public var errorDescription: String? {
            switch self {
            case .notRegistered: "register(to:) first: there is no server to ask, nor an account"
            case .noToken: "this device has no token yet: APNs hasn't given one"
            }
        }
    }

    /// A push that arrived while the app is in front, just before it shows (or, silent, woke the app).
    public struct Received: Equatable, Sendable {
        /// The notification request's identifier (APNs' `apns-collapse-id` when the push had one).
        public let id: String
        public let title: String
        public let subtitle: String
        public let body: String
        /// The APNs `thread-id` Notification Center groups by; empty when none.
        public let threadId: String
        /// The APNs `category` (its actions); empty when none.
        public let category: String
        /// The app's data: the payload's keys next to `aps`, as strings (see `DirectPush.data(_:)`).
        public let data: [String: String]

        public init(id: String = "", title: String = "", subtitle: String = "", body: String = "", threadId: String = "",
                    category: String = "", data: [String: String] = [:]) {
            self.id = id
            self.title = title
            self.subtitle = subtitle
            self.body = body
            self.threadId = threadId
            self.category = category
            self.data = data
        }

        /// Read where the delegate is called, before the hop to the main queue: `userInfo` is not Sendable.
        init(_ notification: UNNotification) {
            let content = notification.request.content
            self.init(id: notification.request.identifier, title: content.title, subtitle: content.subtitle, body: content.body,
                      threadId: content.threadIdentifier, category: content.categoryIdentifier,
                      data: DirectPush.data(content.userInfo))
        }

        /// A silent push: only `userInfo`, nothing to show.
        init(userInfo: [AnyHashable: Any]) {
            self.init(data: DirectPush.data(userInfo))
        }
    }

    /// A notification the person acted on: tapped (`isTap`), one of its category's actions, or, for a category with
    /// `.customDismissAction`, dismissed.
    public struct Opened: Equatable, Sendable {
        /// `UNNotificationDefaultActionIdentifier` for a tap on the notification itself, `UNNotificationDismissActionIdentifier`,
        /// or the identifier of the category's action that was chosen.
        public let action: String
        /// What was typed into a text input action.
        public let text: String?
        /// The app's data: the payload's keys next to `aps`, as strings (see `DirectPush.data(_:)`).
        public let data: [String: String]
        public let id: String
        public let title: String
        public let body: String
        public let threadId: String
        public let category: String

        /// The notification itself was tapped, which is what opening something means; actions are the app's to handle.
        public var isTap: Bool { action == UNNotificationDefaultActionIdentifier }

        public init(action: String = UNNotificationDefaultActionIdentifier, text: String? = nil, data: [String: String] = [:],
                    id: String = "", title: String = "", body: String = "", threadId: String = "", category: String = "") {
            self.action = action
            self.text = text
            self.data = data
            self.id = id
            self.title = title
            self.body = body
            self.threadId = threadId
            self.category = category
        }

        /// Read where the delegate is called, before the hop to the main queue: `userInfo` is not Sendable.
        init(_ response: UNNotificationResponse) {
            let received = Received(response.notification)
            self.init(action: response.actionIdentifier, text: (response as? UNTextInputNotificationResponse)?.userText,
                      data: received.data, id: received.id, title: received.title, body: received.body,
                      threadId: received.threadId, category: received.category)
        }
    }

    /// A direct-push server (or the address given) refused: its status and its own words.
    public struct ServerError: Error, Equatable, LocalizedError {
        public let status: Int
        public let message: String
        public var errorDescription: String? { message }
    }

    // MARK: Pure helpers

    /// A token as APNs and the server spell it: lowercase hex, two characters a byte. Apple says not to assume the
    /// length (32 bytes today), so none is.
    public nonisolated static func hex(_ token: Data) -> String {
        let digits = Array("0123456789abcdef".utf8)
        var out = [UInt8]()
        out.reserveCapacity(token.count * 2)
        for byte in token {
            out.append(digits[Int(byte >> 4)])
            out.append(digits[Int(byte & 0x0f)])
        }
        return String(decoding: out, as: UTF8.self)
    }

    /// The app's data in a push: every key next to `aps`, where a direct-push server puts a message's `data`.
    ///
    /// Every value comes back a string, the ones that aren't written as JSON (`3`, `true`, `{"a":1}`): that is what
    /// FCM hands the Android client, so one routing table reads both, and a number the server sent where a string was
    /// expected still routes instead of failing an `as? String`. `aps` itself, nulls and keys that aren't strings are
    /// left out.
    public nonisolated static func data(_ userInfo: [AnyHashable: Any]) -> [String: String] {
        var out: [String: String] = [:]
        for (key, value) in userInfo {
            guard let key = key.base as? String, key != "aps", !(value is NSNull) else { continue }
            out[key] = string(value)
        }
        return out
    }

    /// One value as JSON would write it. Checked before JSONSerialization, which raises (an exception `try` doesn't
    /// catch) on what JSON can't hold: a local notification's `userInfo` may carry a Date or Data, and NaN is a number.
    nonisolated static func string(_ value: Any) -> String {
        if let s = value as? String { return s }
        if let n = value as? NSNumber {
            if CFGetTypeID(n) == CFBooleanGetTypeID() { return n.boolValue ? "true" : "false" }
            return n.stringValue
        }
        if JSONSerialization.isValidJSONObject(value),
           let json = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .withoutEscapingSlashes]) {
            return String(decoding: json, as: UTF8.self)
        }
        return String(describing: value)
    }

    /// Notifications are allowed: authorized, provisional (quietly, to Notification Center) or ephemeral (an App Clip).
    public nonisolated static func isAllowed(_ status: UNAuthorizationStatus) -> Bool {
        switch status {
        case .notDetermined, .denied: false
        default: true
        }
    }
}

/// Carries a UIKit completion handler to the main queue (it is only ever called there).
struct UncheckedSendable<T>: @unchecked Sendable {
    let value: T
    init(_ value: T) { self.value = value }
}
