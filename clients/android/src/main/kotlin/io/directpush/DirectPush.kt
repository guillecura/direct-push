package io.directpush

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Log
import androidx.core.app.NotificationChannelCompat
import androidx.core.app.NotificationManagerCompat
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.messaging.FirebaseMessaging
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.tasks.await
import java.util.Locale
import kotlin.coroutines.cancellation.CancellationException

/**
 * This phone's push token and what goes with it, for a direct-push server or any backend:
 *
 * ```kotlin
 * // Application.onCreate, and again at sign-in: the token now, and each renewal after (only while notifications are allowed)
 * DirectPush.register(this, "https://api.example.com/push/devices") { mapOf("Authorization" to "Bearer ${session.jwt()}") }
 * // or to a backend of your own
 * DirectPush.register(this, onToken = { device -> api.saveDevice(device.token) }, onWithdraw = { token -> api.deleteDevice(token) })
 *
 * DirectPush.recheck(this)                   // in onStart: the token follows a switch flipped in the system's settings
 * DirectPush.devices(this)                   // the account's devices on the server, this phone marked (isThisPhone)
 * DirectPush.setEnabled(this, false)         // this phone's switch in the app: the server keeps it, and skips it
 * DirectPush.unregister(this)                // at sign-out, before the session ends
 * DirectPush.opened(intent)?.let(::route)    // in onCreate (savedInstanceState == null) and onNewIntent: a tapped push's data
 * ```
 *
 * The token comes from Firebase Cloud Messaging, so the app needs Firebase set up: its `google-services.json` and
 * the `com.google.gms.google-services` plugin, or [initialize] with the same four values. Without it nothing
 * crashes: [token] throws a [DirectPushException] that says so, and [register] logs it.
 */
object DirectPush {
    /** The `platform` of the devices this client registers: the server sends to them through FCM. */
    const val PLATFORM: String = "fcm"

    private const val TAG = "DirectPush"
    private const val PREFS = "io.directpush"
    private const val ASKED = "permission.asked"
    private const val TOKEN = "token"
    private const val NOT_SET_UP =
        "Firebase isn't set up in this app, so FCM can't give it a token: add its google-services.json and the " +
            "com.google.gms.google-services Gradle plugin, or call DirectPush.initialize(context, …) in Application.onCreate"

    /** The registrations' work: off the main thread, and a failure is logged instead of taking the app down. */
    private val scope = CoroutineScope(
        SupervisorJob() + Dispatchers.IO + CoroutineExceptionHandler { _, error -> Log.w(TAG, error.message ?: error.toString(), error) },
    )

    @Volatile private var shared: Registrar? = null

    /** The direct-push server [register] was given, for [devices] and [setEnabled]; in memory, gone at sign-out. */
    private class Server(val url: String, val locale: () -> String?, val headers: suspend () -> Map<String, String>)

    @Volatile private var server: Server? = null

    /**
     * The last registration's withdrawal, kept from the moment [register] is called: its work is queued, and a
     * sign-out that runs before it (an app opened and signed out at once) must still reach the backend.
     */
    @Volatile private var withdrawal: (suspend (String) -> Unit)? = null

    private fun registrar(context: Context): Registrar {
        shared?.let { return it }
        return synchronized(this) {
            shared ?: run {
                val app = context.applicationContext
                val prefs = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                val memory = object : TokenMemory {
                    override var token: String?
                        get() = prefs.getString(TOKEN, null)
                        set(value) {
                            val editor = prefs.edit()
                            if (value == null) editor.remove(TOKEN) else editor.putString(TOKEN, value)
                            editor.apply()
                        }
                }
                Registrar(
                    allowed = { notificationsAllowed(app) },
                    fetch = { token() },
                    memory = memory,
                    onError = { Log.w(TAG, it.message ?: it.toString(), it) },
                ).also { shared = it }
            }
        }
    }

    // MARK: Firebase

    /** Firebase started in this process (it does by itself with google-services.json, or through [initialize]). */
    @JvmStatic
    fun isAvailable(context: Context): Boolean = runCatching { FirebaseApp.getApps(context).isNotEmpty() }.getOrDefault(false)

    /**
     * Starts Firebase from these values instead of google-services.json and its Gradle plugin (they are the same
     * values, from the Firebase console's Android app). Call it in Application.onCreate. False when Firebase had
     * started already.
     */
    @JvmStatic
    fun initialize(context: Context, applicationId: String, apiKey: String, projectId: String, senderId: String): Boolean {
        if (isAvailable(context)) return false
        val options = FirebaseOptions.Builder()
            .setApplicationId(applicationId)
            .setApiKey(apiKey)
            .setProjectId(projectId)
            .setGcmSenderId(senderId)
            .build()
        FirebaseApp.initializeApp(context.applicationContext, options)
        return true
    }

    /**
     * This phone's FCM registration token. Throws a [DirectPushException] when Firebase isn't set up, or when FCM
     * can't give one (no Google Play services on the phone, no network for the first one).
     */
    suspend fun token(): String {
        val messaging = try {
            FirebaseMessaging.getInstance()
        } catch (e: Exception) {
            throw DirectPushException(NOT_SET_UP, e)
        }
        return try {
            messaging.token.await()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            throw DirectPushException("FCM gave no token: ${e.message ?: e}", e)
        }
    }

    /** This phone as a direct-push device: `{ platform: "fcm", token }`. */
    suspend fun device(): Device = Device(token())

    /**
     * Invalidates this phone's token: the server's next send to it answers UNREGISTERED and the device is dropped.
     * The hard stop at sign-out, for when [unregister] couldn't reach the backend. FCM makes a new token after.
     */
    suspend fun deleteToken() {
        val messaging = try {
            FirebaseMessaging.getInstance()
        } catch (e: Exception) {
            throw DirectPushException(NOT_SET_UP, e)
        }
        messaging.deleteToken().await()
    }

    // MARK: Registration

    /**
     * Hands this phone's [Device] to [onToken] now and at each renewal, while notifications are allowed (FCM gives a
     * token without the permission, and a phone that can't show pushes must not count as one that receives them).
     * Call it at every launch with a session and at sign-in; the work runs in the background and a failure is logged.
     *
     * Call it in Application.onCreate rather than in an activity: Android runs that in the background process FCM
     * starts for a token renewal too, so the new token reaches the backend from there. Registered only in an
     * activity, a renewal waits for the app's next launch (sending it takes the app's session).
     */
    @JvmStatic
    fun register(context: Context, onToken: suspend (Device) -> Unit) {
        start(context, onToken, null)
    }

    /**
     * [register], and [onWithdraw] with a token the backend should forget: notifications turned off, a token FCM
     * replaced, a sign-out ([unregister]). For notifications turned off, a backend that keeps a per-device switch
     * should forget the device only while it is switched on, as a direct-push server does with `onlyEnabled`: one the
     * person switched off in the app then stays off when notifications come back.
     */
    @JvmStatic
    fun register(context: Context, onToken: suspend (Device) -> Unit, onWithdraw: suspend (token: String) -> Unit) {
        start(context, onToken, onWithdraw)
    }

    /**
     * [register] with a direct-push server: `POST` [url] (its `/devices` route, e.g.
     * `https://api.example.com/push/devices`) with the device and its [locale], and `DELETE` [url] to withdraw (with
     * `onlyEnabled` when notifications were turned off, so a device switched off in the app keeps its switch).
     * [headers] is asked before each call, so a session token is always the current one. The server is kept (in
     * memory, until [unregister]) for [devices] and [setEnabled].
     */
    @JvmStatic
    fun register(
        context: Context,
        url: String,
        locale: () -> String? = { Locale.getDefault().toLanguageTag() },
        headers: suspend () -> Map<String, String> = { emptyMap() },
    ) {
        val send: suspend (Device) -> Unit = { device -> Http.send("POST", url, device.json(locale()), headers()) }
        val withdraw: suspend (String) -> Unit = { token -> Http.send("DELETE", url, tokenJson(token), headers()) }
        val permissionOff: suspend (String) -> Unit = { token -> Http.send("DELETE", url, tokenJson(token, onlyEnabled = true), headers()) }
        start(context, send, withdraw, permissionOff, Server(url, locale, headers))
    }

    private fun start(
        context: Context,
        onToken: suspend (Device) -> Unit,
        onWithdraw: (suspend (String) -> Unit)?,
        onPermissionOff: (suspend (String) -> Unit)? = onWithdraw,
        server: Server? = null,
    ) {
        val registrar = registrar(context)
        val ticket = registrar.takeTicket()
        this.withdrawal = onWithdraw
        this.server = server
        scope.launch { registrar.start(onToken, onWithdraw, ticket, onPermissionOff) }
    }

    /**
     * Back in the foreground (an activity's onStart, or ProcessLifecycleOwner's): notifications allowed or turned off
     * in the system's settings since, the backend follows. Does nothing before [register].
     */
    @JvmStatic
    fun recheck(context: Context) {
        val registrar = registrar(context)
        scope.launch { registrar.recheck() }
    }

    /**
     * Sign-out: withdraws this phone's token (through [register]'s `onWithdraw`) and stops sending renewals. Await it
     * before ending the session, which the backend may need to accept the withdrawal; it throws when that failed, and
     * may be called again then.
     *
     * It needs a [register] called in this process (its work may still be queued). An app that can sign out in a
     * process that never registered (it registers only at sign-in, or only in some activity) calls the form with the
     * server's url instead, which withdraws the token sent in an earlier launch all the same.
     */
    suspend fun unregister(context: Context) {
        signOut(context, withdrawal)
    }

    /**
     * [unregister] from a direct-push server: `DELETE` [url] (its `/devices` route, as given to [register]) with the
     * token this phone last sent, even when [register] never ran in this process. A registration in this process
     * withdraws through its own `onWithdraw` first. [headers] are the session's, still valid.
     */
    suspend fun unregister(context: Context, url: String, headers: Map<String, String> = emptyMap()) {
        val delete: suspend (String) -> Unit = { token -> Http.send("DELETE", url, tokenJson(token), headers) }
        signOut(context, withdrawal ?: delete)
    }

    private suspend fun signOut(context: Context, fallback: (suspend (String) -> Unit)?) {
        val before = withdrawal
        registrar(context).unregister(fallback)
        // Forgotten once the sign-out went through (one that threw keeps them for a retry), unless a newer
        // registration came in meanwhile.
        if (withdrawal === before) {
            withdrawal = null
            server = null
        }
    }

    // MARK: The account's devices

    /**
     * The signed-in account's devices on the direct-push server given to [register] (`GET` its url): this phone,
     * marked [ServerDevice.isThisPhone], and the others. Throws a [DirectPushException] when [register] wasn't
     * called with a server's url in this process (or the app signed out), or when the server refused.
     */
    suspend fun devices(context: Context): List<ServerDevice> {
        val server = server ?: throw notRegistered()
        val text = Http.get(server.url, server.headers())
        return serverDevices(text, registrar(context).token)
    }

    /**
     * This phone's switch in the app: off, the server keeps the device but sends it nothing (the person's choice,
     * which turning notifications off and on in the system's settings leaves as it is); on, it gets pushes again.
     * Answers the device as the server has it now. Throws a [DirectPushException] when [register] wasn't called with a
     * server's url, when this phone's token isn't on the server (not registered yet, or notifications are off: it
     * can't be switched on without them), or when the server refused.
     */
    suspend fun setEnabled(context: Context, enabled: Boolean): ServerDevice {
        val server = server ?: throw notRegistered()
        // In turn with the registrations, so a renewal can't put the old token back on the server.
        return registrar(context).withToken { token ->
            val text = Http.send("POST", server.url, Device(token).json(server.locale(), enabled), server.headers())
            registeredDevice(text, token)
        }
    }

    private fun notRegistered() =
        DirectPushException("No direct-push server: call DirectPush.register(context, url, …) first (and not signed out since)")

    /**
     * FCM's new token, for apps whose own FirebaseMessagingService doesn't extend [DirectPushService]: call it from
     * their `onNewToken`.
     */
    @JvmStatic
    fun onNewToken(context: Context, token: String) {
        val registrar = registrar(context)
        scope.launch { registrar.newToken(token) }
    }

    // MARK: Taps

    /**
     * A tapped push's data, or null when [intent] is not a push's tap: a push shown by the system (the app was in the
     * background) or by [DirectPushService] (it was open). Call it in onCreate when `savedInstanceState == null` (a
     * rotation re-delivers the same intent) and in onNewIntent. An intent reopened from Recents is never a tap again.
     *
     * The data is the app's own (`type`, ids), but read it as untrusted: the launcher activity is exported, so any app
     * can start it with extras that look like a push's. Route only to places the person could open anyway, and check ids.
     */
    @JvmStatic
    @Suppress("DEPRECATION")
    fun opened(intent: Intent?): Map<String, String>? {
        if (intent == null) return null
        val fromHistory = (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0
        // Reading extras unparcels them, which throws on a class this app doesn't have (another app's extras).
        val extras = try {
            val bundle = intent.extras ?: return null
            bundle.keySet().associateWith { bundle.get(it) }
        } catch (e: RuntimeException) {
            return null
        }
        return Extras.read(extras, fromHistory)
    }

    // MARK: Channels

    /**
     * Creates the notification channel [id], or renames it: run it at every start, so the name follows the app's
     * language. Its importance is set once, at creation; after that it is the person's. Name the channel in the
     * server's message (`channelId`) and as the app's default in the manifest
     * (`com.google.firebase.messaging.default_notification_channel_id`) for the pushes that name none.
     */
    @JvmStatic
    @JvmOverloads
    fun ensureChannel(
        context: Context,
        id: String,
        name: CharSequence,
        importance: Int = NotificationManagerCompat.IMPORTANCE_HIGH,
        description: String? = null,
    ) {
        val channel = NotificationChannelCompat.Builder(id, importance)
            .setName(name)
            .setDescription(description)
            .build()
        NotificationManagerCompat.from(context).createNotificationChannel(channel)
    }

    // MARK: Permission

    /** Notifications show for this app: the permission (Android 13 and later) and the app's switch in the settings. */
    @JvmStatic
    fun notificationsAllowed(context: Context): Boolean = NotificationManagerCompat.from(context).areNotificationsEnabled()

    /**
     * Allowed, denied, or (Android 13 and later) never asked. Without an activity the rationale can't be read, so a
     * prompt refused once (which the system still shows) reads as DENIED here; [PermissionRequester.status] tells
     * the two apart.
     */
    @JvmStatic
    fun permission(context: Context): NotificationPermission =
        permissionOf(Build.VERSION.SDK_INT, notificationsAllowed(context), asked(context))

    /** Notes that the app showed the system's prompt, for an app that launches it itself ([PermissionRequester] does this). */
    @JvmStatic
    fun markPermissionAsked(context: Context) {
        prefs(context).edit().putBoolean(ASKED, true).apply()
    }

    /** The app's notification settings, where notifications are turned back on; the app's details page where those don't exist. */
    @JvmStatic
    fun openNotificationSettings(context: Context) {
        val app = context.packageName
        val details = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", app, null))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val notifications = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, app)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        } else {
            details
        }
        try {
            context.startActivity(notifications)
        } catch (e: ActivityNotFoundException) {
            runCatching { context.startActivity(details) }
        }
    }

    private fun asked(context: Context): Boolean = prefs(context).getBoolean(ASKED, false)

    internal fun permissionAsked(context: Context): Boolean = asked(context)

    /** A prompt dismissed without an answer was no refusal: the app may show it again. */
    internal fun forgetPermissionAsked(context: Context) {
        prefs(context).edit().remove(ASKED).apply()
    }

    private fun prefs(context: Context) = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
}
