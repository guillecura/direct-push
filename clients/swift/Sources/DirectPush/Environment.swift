import Foundation

extension DirectPush {
    /// The APNs environment this build's tokens belong to, when it can be told, or nil.
    ///
    /// The simulator's tokens are sandbox ones. On a device, the build's embedded provisioning profile says: its
    /// `aps-environment` entitlement is `development` (sandbox) or `production`. Builds from TestFlight and the App
    /// Store carry no profile, and then this is nil rather than a guess: with `environment` left nil the server tries
    /// its default first (production) and learns the token's environment from APNs at the first push. A wrong answer
    /// costs more than none: a sandbox token sent only to production is reported as a bad token and deleted.
    ///
    ///     DirectPush.shared.environment = DirectPush.apnsEnvironment()
    public nonisolated static func apnsEnvironment(bundle: Bundle = .main) -> Environment? {
        #if targetEnvironment(simulator)
        return .sandbox
        #else
        #if os(macOS)
        let url: URL? = bundle.bundleURL.appendingPathComponent("Contents/embedded.provisionprofile")
        #else
        let url = bundle.url(forResource: "embedded", withExtension: "mobileprovision")
        #endif
        guard let url, let profile = try? Data(contentsOf: url) else { return nil }
        return apnsEnvironment(profile: profile)
        #endif
    }

    /// The environment a provisioning profile grants (`embedded.mobileprovision`, a Mac's `embedded.provisionprofile`).
    ///
    /// A profile is a signed CMS message whose content is an XML property list, stored whole inside it, so the plist is
    /// read from between `<?xml` and `</plist>` without checking the signature: the system already did, at install.
    /// iOS names the entitlement `aps-environment`, macOS `com.apple.developer.aps-environment`.
    public nonisolated static func apnsEnvironment(profile: Data) -> Environment? {
        guard let start = profile.range(of: Data("<?xml".utf8)),
              let end = profile.range(of: Data("</plist>".utf8), in: start.upperBound..<profile.endIndex),
              let plist = try? PropertyListSerialization.propertyList(from: profile.subdata(in: start.lowerBound..<end.upperBound), format: nil),
              let entitlements = (plist as? [String: Any])?["Entitlements"] as? [String: Any],
              let value = (entitlements["aps-environment"] ?? entitlements["com.apple.developer.aps-environment"]) as? String
        else { return nil }
        switch value {
        case "development": return .sandbox
        case "production": return .production
        default: return nil
        }
    }
}
