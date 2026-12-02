import Foundation
import UserNotifications
#if os(macOS)
import AppKit
#elseif os(iOS) || os(visionOS)
import UIKit
#endif

/// Push notifications on iOS and macOS for a direct-push server (github.com/guillecura/direct-push), or for any
/// backend that sends to APNs itself: this device's token when APNs gives it, the system prompt, banners while the app
/// is in front, and what a tap opens.
///
/// The app keeps its own app delegate (a package can't own it) and forwards three calls to `DirectPush.shared`:
///
///     func application(_ application: UIApplication,
///                      didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
///         DirectPush.shared.start()               // before launch finishes, or the tap that launched the app is lost
///         return true
///     }
///     func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
///         DirectPush.shared.didRegister(deviceToken: token)
///     }
///     func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
///         DirectPush.shared.didFailToRegister(error: error)
///     }
///
/// Then, signed in:
///
///     let push = DirectPush.shared
///     push.register(to: URL(string: "https://api.example.com/push/devices")!) {
///         ["Authorization": "Bearer \(try await session.accessToken())"]
///     }
///     push.onOpen = { opened in if opened.isTap { router.open(opened.data) } }
///     await push.requestAuthorization()           // the prompt the first time; the token goes up while allowed
///
/// Back in the foreground (`scenePhase` turning `.active`), `await push.recheck()`: notifications turned off in
/// Settings withdraw the token from the server, turned back on send it again. Signing out,
/// `try? await push.unregister(from: url) { … }` while the session still works.
@MainActor
public final class DirectPush: NSObject, UNUserNotificationCenterDelegate {
    public static let shared = DirectPush(defaults: .standard)

    /// Where the last token is kept between launches (UserDefaults.standard).
    public static let tokenKey = "directPush.token"

    // MARK: What the app hears

    /// This device's token, each time APNs gives it: on every launch that asks, since a token can change (a restore,
    /// a reinstall) and registering it again is how the server tells a live device from one APNs reported gone
    /// earlier. One that comes before this is set waits for it, so setting it at sign-in sends the token this launch
    /// already has. `register(to:)` sets it for a direct-push server.
    public var onToken: (@MainActor (Device) async -> Void)? {
        didSet { deliverToken() }
    }

    /// A notification was tapped (or one of its actions chosen). A tap that comes before this is set, like the one
    /// that launched the app, waits for it: set it once the app can show what the tap asks for.
    public var onOpen: (@MainActor (Opened) -> Void)? {
        didSet { deliverOpened() }
    }

    /// A push arrived while the app is in front, just before it shows: what it is about changed on the server, so
    /// it is the moment to refresh what's on screen.
    public var onForeground: (@MainActor (Received) -> Void)?

    /// A silent push (`content-available`) woke the app, which has about 30 seconds: return whether it fetched
    /// anything new. Needs the `remote-notification` background mode, and the app delegate forwarding
    /// `didReceiveRemoteNotification`.
    public var onSilent: (@MainActor (Received) async -> Bool)?

    /// A token the server should forget while the person stays signed in: notifications were turned off (seen at a
    /// launch, a sign-in or `recheck()`). `register(to:)` sets it to the server's `DELETE …/devices`; an app that sends
    /// tokens to a backend of its own sets it next to `onToken`. Sign-out is `unregister(from:)`'s, not this.
    public var onWithdraw: (@MainActor (String) async throws -> Void)?

    /// APNs refused to register (no network, no `aps-environment` entitlement, the simulator before Xcode 14), or the
    /// server refused the token or its withdrawal.
    public var onError: (@MainActor (any Error) -> Void)?

    // MARK: Settings

    /// How a push shows while the app is in front. A banner by default too: nothing opens until it's tapped.
    public var presentInForeground: UNNotificationPresentationOptions = [.banner, .list, .sound]

    /// The environment `onToken`'s devices carry. Nil (unknown) by default, so the server learns it from APNs;
    /// `DirectPush.apnsEnvironment()` reads it from the build when it can be told.
    public var environment: Environment?

    /// The token follows the permission: withdrawn (`onWithdraw`) when notifications are turned off, sent again when
    /// they're turned back on. On by default, since a phone that shows nothing must not count, for the account's
    /// other devices, as one that receives its pushes. An app that relies on silent pushes, which need no
    /// permission, turns it off and keeps its token whatever the answer.
    public var followsPermission = true

    // MARK: State

    /// This launch's token, in hex, once APNs gave it.
    public private(set) var token: String?

    /// The last token this device had, from this launch or an earlier one: how sign-out removes the device even
    /// when APNs hasn't answered yet this launch (or can't, offline).
    public var lastToken: String? { token ?? loadToken() }

    /// What the server was last told: true once a token went up (or may still be there), false once withdrawn; nil
    /// until either happens in this process, and `recheck()` waits for it.
    private(set) var lastAllowed: Bool?
    /// The latest send of a token, each one after the one before: what a sign-out or a withdrawal waits for.
    private var sending: Task<Void, Never>?
    /// Bumped by each sign-out: a registration that runs late (its headers took a session refresh) finds it changed
    /// and sends nothing, so it never brings back the account that left.
    private(set) var generation = 0
    /// The server `register(to:)` was given and how to sign in to it, for `devices()` and `setEnabled(_:)`; nil
    /// while signed out.
    var server: Server?

    private var waitingToken: String?
    private var waitingOpened: Opened?
    private let loadToken: () -> String?
    private let saveToken: (String) -> Void

    /// The system's answer on notifications; tests give their own.
    var authorization: @MainActor () async -> UNAuthorizationStatus = {
        await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
    }

    /// Asks APNs for the token; tests give their own.
    var askAPNs: @MainActor () -> Void = {
        #if os(macOS)
        NSApplication.shared.registerForRemoteNotifications()
        #elseif os(iOS) || os(visionOS)
        UIApplication.shared.registerForRemoteNotifications()
        #endif
    }

    init(defaults: UserDefaults, key: String = DirectPush.tokenKey) {
        loadToken = { defaults.string(forKey: key) }
        saveToken = { defaults.set($0, forKey: key) }
        super.init()
    }

    /// For tests: the last token kept anywhere.
    init(load: @escaping () -> String?, save: @escaping (String) -> Void) {
        loadToken = load
        saveToken = save
        super.init()
    }

    // MARK: Start, ask, register

    /// Becomes the notification center's delegate. Call it from `application(_:didFinishLaunchingWithOptions:)`:
    /// set any later and the tap that launched the app is never delivered.
    public func start() {
        UNUserNotificationCenter.current().delegate = self
    }

    /// The system prompt the first time (later, the answer given then) and, when allowed, registration with APNs, so
    /// the token comes to `onToken`; refused, the token the server has is withdrawn. Safe to call on every launch:
    /// allowed already, nothing shows.
    @discardableResult
    public func requestAuthorization(options: UNAuthorizationOptions = [.alert, .sound, .badge]) async -> Bool {
        let granted = (try? await UNUserNotificationCenter.current().requestAuthorization(options: options)) ?? false
        await follow(granted)
        return granted
    }

    public func authorizationStatus() async -> UNAuthorizationStatus {
        await authorization()
    }

    /// Registers with APNs again when notifications are allowed, without ever asking: for each launch and sign-in, so
    /// the token follows the account and the server sees the device is alive. Not allowed, the token the server has
    /// is withdrawn. Returns whether they are allowed.
    @discardableResult
    public func refresh() async -> Bool {
        let allowed = Self.isAllowed(await authorizationStatus())
        await follow(allowed)
        return allowed
    }

    /// Back in the foreground (`scenePhase` turning `.active`, `applicationDidBecomeActive`): when notifications were
    /// turned off or on in Settings since the server was last told, the token is withdrawn or sent again. Does
    /// nothing while signed out, before a token went up in this process, or with `followsPermission` off. A
    /// withdrawal that fails goes to `onError` and is tried again at the next recheck.
    public func recheck() async {
        guard followsPermission, onToken != nil, let before = lastAllowed else { return }
        let allowed = Self.isAllowed(await authorizationStatus())
        if allowed != before { await follow(allowed) }
    }

    /// Asks APNs for the token without asking the person anything. Silent pushes need no permission, so an app that
    /// depends on them registers this way whatever the answer to the prompt was (with `followsPermission` off).
    public func registerForRemoteNotifications() {
        askAPNs()
    }

    /// The server follows the permission: allowed, the token is asked for (and goes up); not, and signed in, it is
    /// withdrawn.
    private func follow(_ allowed: Bool) async {
        if allowed {
            registerForRemoteNotifications()
            return
        }
        guard followsPermission, onToken != nil else { return }
        if await withdrawToken() {
            lastAllowed = false
        } else {
            // The server may still have it: the next recheck tries again.
            lastAllowed = lastAllowed ?? true
        }
    }

    /// The token the server has, through `onWithdraw`, once any send of it still on its way has landed. True when
    /// there is nothing left to withdraw.
    private func withdrawToken() async -> Bool {
        guard let token = lastToken, let onWithdraw else { return true }
        await sending?.value
        do {
            try await onWithdraw(token)
            return true
        } catch {
            onError?(error)
            return false
        }
    }

    /// The app icon's badge; 0 clears it. The server's `badge` sets it from a push; this is for the app's own count.
    public func setBadge(_ count: Int) async {
        if #available(iOS 16, macOS 13, *) {
            try? await UNUserNotificationCenter.current().setBadgeCount(count)
        } else {
            #if os(iOS)
            UIApplication.shared.applicationIconBadgeNumber = count
            #elseif os(macOS)
            NSApplication.shared.dockTile.badgeLabel = count > 0 ? String(count) : nil
            #endif
        }
    }

    #if os(iOS) || os(visionOS)
    /// The app's notification settings in Settings, where the way back is once the prompt was refused (the system
    /// never asks again).
    public static var settingsURL: URL? {
        if #available(iOS 16, *) { return URL(string: UIApplication.openNotificationSettingsURLString) }
        return URL(string: UIApplication.openSettingsURLString)
    }
    #endif

    // MARK: From the app delegate

    /// `application(_:didRegisterForRemoteNotificationsWithDeviceToken:)`: the token, kept and sent to `onToken`.
    public func didRegister(deviceToken: Data) {
        let hex = Self.hex(deviceToken)
        token = hex
        saveToken(hex)
        waitingToken = hex
        deliverToken()
    }

    /// `application(_:didFailToRegisterForRemoteNotificationsWithError:)`: to `onError`.
    public func didFailToRegister(error: any Error) {
        onError?(error)
    }

    #if os(iOS) || os(visionOS)
    /// `application(_:didReceiveRemoteNotification:fetchCompletionHandler:)`: a silent push, to `onSilent`. The
    /// completion-handler form, finished on the main thread, for the same reason as the delegate methods below.
    public func didReceiveRemoteNotification(_ userInfo: [AnyHashable: Any],
                                             fetchCompletionHandler completion: @escaping (UIBackgroundFetchResult) -> Void) {
        let received = Received(userInfo: userInfo)
        let done = UncheckedSendable(completion)
        guard let onSilent else { return done.value(.noData) }
        Task {
            let fetched = await onSilent(received)
            done.value(fetched ? .newData : .noData)
        }
    }
    #elseif os(macOS)
    /// `application(_:didReceiveRemoteNotification:)`: a silent push, to `onSilent`.
    public func didReceiveRemoteNotification(_ userInfo: [String: Any]) {
        let received = Received(userInfo: userInfo)
        guard let onSilent else { return }
        Task { _ = await onSilent(received) }
    }
    #endif

    // MARK: Waiting for the app

    private func deliverToken() {
        guard let onToken, let hex = waitingToken else { return }
        waitingToken = nil
        lastAllowed = true
        let device = Device(token: hex, env: environment)
        // One after the other, so they land in order, and a sign-out can wait for the last one.
        let previous = sending
        sending = Task {
            await previous?.value
            await onToken(device)
        }
    }

    private func deliverOpened() {
        guard let onOpen, let opened = waitingOpened else { return }
        waitingOpened = nil
        onOpen(opened)
    }

    /// Sign-out: the token waits again for the next `onToken` (this device belongs to nobody until someone signs
    /// in), and a registration still on its way either lands now or never. Returns once it has.
    func releaseToken() async {
        generation += 1
        onToken = nil
        onWithdraw = nil
        server = nil
        lastAllowed = nil
        waitingToken = lastToken
        await sending?.value
    }

    func open(_ opened: Opened) {
        // Only the latest tap waits: the person meant the last thing they touched.
        waitingOpened = opened
        deliverOpened()
    }

    func foreground(_ received: Received) -> UNNotificationPresentationOptions {
        onForeground?(received)
        return presentInForeground
    }

    // MARK: UNUserNotificationCenterDelegate
    //
    // Completion-handler versions, finished on the main thread. The `async` variants complete on a background
    // executor, and UIKit asserts ("Call must be made on main thread") when the tap that launched or resumed the app
    // completes there: apps crashed on every tap from the Lock Screen or Notification Center while they weren't in
    // the foreground. The notification is read before the hop, since its `userInfo` can't cross to another thread.

    public nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        let received = Received(notification)
        let done = UncheckedSendable(completionHandler)
        DispatchQueue.main.async {
            done.value(self.foreground(received))
        }
    }

    public nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let opened = Opened(response)
        let done = UncheckedSendable(completionHandler)
        DispatchQueue.main.async {
            self.open(opened)
            done.value()
        }
    }
}
