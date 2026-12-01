package io.directpush

import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.core.app.NotificationChannelCompat
import androidx.core.app.NotificationManagerCompat

/**
 * Which channel a push shown by [DirectPushService] goes to, picked the way FCM picks for the pushes it shows itself:
 * the one the push names, else the app's default (the manifest's
 * `com.google.firebase.messaging.default_notification_channel_id`), else FCM's own fallback channel. A channel that
 * doesn't exist is skipped: Android 8 and later drop a notification posted to one, without a word.
 */
internal object Channels {
    const val DEFAULT_META = "com.google.firebase.messaging.default_notification_channel_id"

    /** FCM's fallback channel: the same one its own background pushes end up on, under the same localized name. */
    const val FALLBACK = "fcm_fallback_notification_channel"
    private const val FALLBACK_LABEL = "fcm_fallback_notification_channel_label"

    /** The first candidate that names an existing channel. */
    fun pick(candidates: List<String?>, exists: (String) -> Boolean): String? =
        candidates.firstOrNull { !it.isNullOrEmpty() && exists(it) }

    fun resolve(context: Context, requested: String?): String {
        val configured = Meta.of(context)?.getString(DEFAULT_META)
        // Before Android 8 there are no channels: any id does.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return requested ?: configured ?: FALLBACK
        val manager = NotificationManagerCompat.from(context)
        pick(listOf(requested, configured)) { manager.getNotificationChannelCompat(it) != null }?.let { return it }
        if (manager.getNotificationChannelCompat(FALLBACK) == null) {
            manager.createNotificationChannel(
                NotificationChannelCompat.Builder(FALLBACK, NotificationManagerCompat.IMPORTANCE_DEFAULT)
                    .setName(fallbackLabel(context))
                    .build(),
            )
        }
        return FALLBACK
    }

    /** firebase-messaging's own string (translated), looked up by name as FCM does; it is in every app that has FCM. */
    @SuppressLint("DiscouragedApi")
    private fun fallbackLabel(context: Context): CharSequence {
        val id = context.resources.getIdentifier(FALLBACK_LABEL, "string", context.packageName)
        return if (id != 0) context.getString(id) else "Notifications"
    }
}

/** The app's manifest meta-data, read once: it can't change while the process runs. */
internal object Meta {
    @Volatile private var cached: Bundle? = null
    @Volatile private var read = false

    @Suppress("DEPRECATION")
    fun of(context: Context): Bundle? {
        if (read) return cached
        val bundle = runCatching {
            val pm = context.packageManager
            val info = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.getApplicationInfo(context.packageName, PackageManager.ApplicationInfoFlags.of(PackageManager.GET_META_DATA.toLong()))
            } else {
                pm.getApplicationInfo(context.packageName, PackageManager.GET_META_DATA)
            }
            info.metaData
        }.getOrNull()
        cached = bundle
        read = true
        return bundle
    }
}
