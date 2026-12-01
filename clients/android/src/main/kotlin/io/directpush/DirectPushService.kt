package io.directpush

import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.Intent
import android.content.res.Resources
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.drawable.AdaptiveIconDrawable
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import java.net.HttpURLConnection
import java.net.URL

/**
 * How a tap on a push shown here starts the activity: as FCM starts it for the pushes the system shows, so both reach
 * the app the same way whatever its launch mode. CLEAR_TOP brings the launcher activity back to the top of its task
 * (another activity open over it, a settings screen, is closed): one of the default launch mode is created again
 * (onCreate), a singleTop or singleTask one gets onNewIntent. SINGLE_TOP alone would only bring the task to the front
 * when another activity is on top, and the tap's data would reach nobody.
 */
internal const val TAP_FLAGS: Int = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP

/**
 * FCM's messages and token renewals. A push that arrives while the app is in the background is shown by the system
 * itself, and its tap opens the app with the data as extras. One that arrives while the app is open comes here and is
 * shown the same way, from the same fields: nothing opens until it's tapped, and the tap starts the activity as the
 * system's own do ([TAP_FLAGS]), so it goes through the same [DirectPush.opened] in onCreate or onNewIntent. A silent
 * push (data only, nothing to show) goes to [onSilent].
 *
 * The library's manifest declares this service, below any an app declares: it works as it is. To add to it, extend
 * it and declare the subclass in the app's manifest (it takes over by priority):
 *
 * ```xml
 * <service android:name=".PushService" android:exported="false">
 *     <intent-filter><action android:name="com.google.firebase.MESSAGING_EVENT" /></intent-filter>
 * </service>
 * ```
 *
 * Its icon and color are the ones the system uses for the background pushes, from the app's manifest
 * (`com.google.firebase.messaging.default_notification_icon` and `default_notification_color`), so both look alike.
 */
open class DirectPushService : FirebaseMessagingService() {

    /** Goes to [DirectPush.register]'s callback; final so a subclass can't stop the renewals by forgetting `super`. */
    final override fun onNewToken(token: String) {
        DirectPush.onNewToken(applicationContext, token)
    }

    override fun onMessageReceived(message: RemoteMessage) {
        val data = message.data
        val notice = Notice.from(message)
        if (notice == null) {
            onSilent(data)
            return
        }
        show(notice, data, message.messageId)
        onNotice(notice, data)
    }

    /**
     * A push with nothing to show: a job for the app. Runs on FCM's background thread, with about ten seconds to
     * finish; longer work belongs in WorkManager.
     */
    protected open fun onSilent(data: Map<String, String>) {}

    /** A push that shows arrived while the app runs (and is shown already, when notifications are allowed): refresh what it's about. */
    protected open fun onNotice(notice: Notice, data: Map<String, String>) {}

    /** The channel [notice] is posted on: the one it names when it exists, else the app's default, else FCM's fallback. */
    protected open fun channelId(notice: Notice, data: Map<String, String>): String = Channels.resolve(this, notice.channelId)

    /** The status bar icon: the manifest's default notification icon, else the app's icon. */
    protected open fun smallIcon(): Int {
        val configured = Meta.of(this)?.getInt(ICON_META, 0) ?: 0
        if (configured != 0 && usableIcon(configured)) return configured
        val app = applicationInfo.icon
        if (app != 0 && usableIcon(app)) return app
        return android.R.drawable.sym_def_app_icon
    }

    /** The accent color: the manifest's default notification color, else none. */
    protected open fun color(): Int? {
        val id = Meta.of(this)?.getInt(COLOR_META, 0) ?: 0
        if (id == 0) return null
        return runCatching { ContextCompat.getColor(this, id) }.getOrNull()
    }

    /**
     * The activity a tap opens: the one named by FCM's `click_action`, else the app's launcher activity, with the
     * flags the system's own taps have ([TAP_FLAGS]). The push's data is added to it as extras. Null shows nothing.
     */
    protected open fun tapIntent(notice: Notice, data: Map<String, String>): Intent? {
        notice.clickAction?.let { action ->
            val intent = Intent(action).setPackage(packageName)
            if (intent.resolveActivity(packageManager) != null) return intent.addFlags(TAP_FLAGS)
        }
        return packageManager.getLaunchIntentForPackage(packageName)?.addFlags(TAP_FLAGS)
    }

    /**
     * The push's image, as the system fetches it for the pushes it shows: a few seconds and 1 MB at most, else the
     * notification goes without it.
     */
    protected open fun image(url: String): Bitmap? {
        return try {
            val connection = URL(url).openConnection() as HttpURLConnection
            try {
                connection.connectTimeout = IMAGE_TIMEOUT_MS
                connection.readTimeout = IMAGE_TIMEOUT_MS
                if (connection.responseCode !in 200..299) return null
                val bytes = connection.inputStream.use { readBounded(it, IMAGE_MAX_BYTES) } ?: return null
                BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
            } finally {
                connection.disconnect()
            }
        } catch (e: Exception) {
            null
        }
    }

    /** Last changes to the notification before it is posted (actions, a category, a group). */
    protected open fun decorate(builder: NotificationCompat.Builder, notice: Notice, data: Map<String, String>) {}

    /**
     * Posts [notice] as the system would have: its tap opens [tapIntent] with the data as extras (immutable, one
     * request code per message so two pushes never share one), the body expanded, cancelled by the tap. Nothing when
     * notifications are off. Returns whether it was posted.
     */
    @SuppressLint("MissingPermission")
    protected fun show(notice: Notice, data: Map<String, String>, messageId: String?): Boolean {
        val manager = NotificationManagerCompat.from(this)
        if (!manager.areNotificationsEnabled()) return false
        val tap = tapIntent(notice, data) ?: return false
        for ((key, value) in Extras.write(data, messageId)) tap.putExtra(key, value)
        val id = (messageId ?: "${notice.title}${notice.body}${data.hashCode()}").hashCode()
        val pending = PendingIntent.getActivity(this, id, tap, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val builder = NotificationCompat.Builder(this, channelId(notice, data))
            .setSmallIcon(smallIcon())
            .setContentTitle(notice.title)
            .setContentText(notice.body)
            .setAutoCancel(true)
            .setContentIntent(pending)
            // Before Android 8, where there are no channels: what a channel of high importance does after.
            .setPriority(NotificationCompat.PRIORITY_HIGH)
        if (notice.sound) builder.setDefaults(NotificationCompat.DEFAULT_SOUND)
        color()?.let { builder.setColor(it) }
        notice.count?.let { builder.setNumber(it) }
        val picture = notice.imageUrl?.let { image(it) }
        if (picture != null) {
            builder.setLargeIcon(picture)
                .setStyle(NotificationCompat.BigPictureStyle().bigPicture(picture).setSummaryText(notice.body))
        } else if (notice.body != null) {
            builder.setStyle(NotificationCompat.BigTextStyle().bigText(notice.body))
        }
        decorate(builder, notice, data)
        return try {
            if (notice.tag != null) manager.notify(notice.tag, 0, builder.build()) else manager.notify(id, builder.build())
            true
        } catch (e: SecurityException) {
            // The permission went away between the check and the post.
            false
        }
    }

    /**
     * Android 8.0 fails to post a notification whose small icon is an adaptive icon (an app icon, often), so FCM
     * skips those there; so does this.
     */
    private fun usableIcon(id: Int): Boolean {
        if (Build.VERSION.SDK_INT != Build.VERSION_CODES.O) return true
        return try {
            resources.getDrawable(id, null) !is AdaptiveIconDrawable
        } catch (e: Resources.NotFoundException) {
            false
        }
    }

    private companion object {
        const val ICON_META = "com.google.firebase.messaging.default_notification_icon"
        const val COLOR_META = "com.google.firebase.messaging.default_notification_color"
        const val IMAGE_TIMEOUT_MS = 5_000
        const val IMAGE_MAX_BYTES = 1024 * 1024
    }
}
