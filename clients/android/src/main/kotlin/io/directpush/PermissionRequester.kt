package io.directpush

import android.Manifest
import android.os.Build
import androidx.activity.ComponentActivity
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.app.ActivityCompat
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlin.coroutines.resume

/** Where this phone stands on notifications for the app. */
enum class NotificationPermission {
    /** Notifications show (the permission is granted and the app's switch in the system's settings is on). */
    ALLOWED,

    /**
     * Refused for good (twice, from Android 11's prompts on), or switched off in the system's settings: only the
     * settings bring them back ([DirectPush.openNotificationSettings]).
     */
    DENIED,

    /**
     * Android 13 and later, and the prompt still shows: never asked, refused once, or dismissed without an answer.
     * [PermissionRequester.request] shows it.
     */
    NOT_DETERMINED,
}

/**
 * Android can't tell "never asked" from "refused for good" by itself, so the app notes when it asked
 * ([DirectPush.markPermissionAsked]; [PermissionRequester] does it before the prompt). After one refusal the system
 * still shows the prompt, and says so through the rationale (`shouldShowRequestPermissionRationale`), which only an
 * activity can read. Before Android 13 there is no prompt at all: notifications are on unless switched off in the
 * settings.
 */
internal fun permissionOf(sdk: Int, enabled: Boolean, asked: Boolean, rationale: Boolean = false): NotificationPermission = when {
    enabled -> NotificationPermission.ALLOWED
    sdk < 33 -> NotificationPermission.DENIED // Android 13 (TIRAMISU)
    !asked || rationale -> NotificationPermission.NOT_DETERMINED
    else -> NotificationPermission.DENIED
}

/**
 * Whether the app's note that it asked still holds once the prompt answered [granted]. A first prompt dismissed
 * without an answer (Back, a tap outside it) leaves no rationale, as a refusal would: it was no answer, so the note
 * goes and the prompt is still the app's to show. A prompt asked before keeps it: with no rationale then, the system
 * refused at once, for good.
 */
internal fun stillAsked(granted: Boolean, askedBefore: Boolean, rationaleAfter: Boolean): Boolean =
    granted || askedBefore || rationaleAfter

/**
 * Android 13's notification prompt (POST_NOTIFICATIONS) for one activity. Create it while the activity is being
 * created, as a property (`private val notifications = PermissionRequester(this)`): Android registers the prompt's
 * result before the activity starts, so that a result that comes back after the process was killed still lands.
 *
 * Ask in context (when the person turns something on that notifies them), not at launch: a refusal is for good after
 * the second time, and only the settings undo it. A grant registers this phone's token right away when
 * [DirectPush.register] was called. Compose apps can use their own `rememberLauncherForActivityResult` instead, with
 * [DirectPush.markPermissionAsked] before launching it and [DirectPush.recheck] after.
 */
class PermissionRequester(private val activity: ComponentActivity) {
    private val waiting = mutableListOf<(Boolean) -> Unit>()
    /**
     * Whether the app had asked before the prompt that is out now. True until a prompt goes out from here: a result
     * that lands in an activity made again after the process died can't tell, and then the note stays.
     */
    private var askedBefore = true

    private val launcher: ActivityResultLauncher<String> =
        activity.registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            if (!stillAsked(granted, askedBefore, rationale())) DirectPush.forgetPermissionAsked(activity)
            DirectPush.recheck(activity)
            val callbacks = waiting.toList()
            waiting.clear()
            for (callback in callbacks) callback(granted)
        }

    /** Allowed, denied for good, or a prompt that still shows: read with the activity, which knows the rationale. */
    val status: NotificationPermission
        get() = permissionOf(Build.VERSION.SDK_INT, DirectPush.notificationsAllowed(activity), DirectPush.permissionAsked(activity), rationale())

    /** The system's prompt can be shown: Android 13 and later, never asked or refused once. Otherwise offer the settings. */
    val canAsk: Boolean
        get() = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && status == NotificationPermission.NOT_DETERMINED

    /**
     * Shows the system's prompt (Android 13 and later; it stays away by itself after a second refusal) and calls
     * [onResult] with whether notifications are allowed. Allowed already: no prompt. Before Android 13: no prompt,
     * the answer is the settings' switch. Call it on the main thread.
     */
    fun request(onResult: (allowed: Boolean) -> Unit) {
        if (DirectPush.notificationsAllowed(activity)) return onResult(true)
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return onResult(false)
        waiting += onResult
        // One prompt for every caller waiting on it.
        if (waiting.size == 1) {
            askedBefore = DirectPush.permissionAsked(activity)
            DirectPush.markPermissionAsked(activity)
            launcher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    /** [request], suspended until the person answers. */
    suspend fun request(): Boolean = suspendCancellableCoroutine { continuation ->
        request { allowed -> if (continuation.isActive) continuation.resume(allowed) }
    }

    /** The app's notification settings, where a refusal is undone. */
    fun openSettings() = DirectPush.openNotificationSettings(activity)

    /** The system would show the prompt again, after a refusal (Android 13 and later). */
    private fun rationale(): Boolean =
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ActivityCompat.shouldShowRequestPermissionRationale(activity, Manifest.permission.POST_NOTIFICATIONS)
}
