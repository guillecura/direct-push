package io.directpush

import com.google.firebase.messaging.RemoteMessage

/**
 * What a push shows. A direct-push server sends a notification message (FCM's `notification` with the
 * `android.notification` fields): with the app in the background the system shows it by itself, and with the app
 * open it reaches [DirectPushService], which shows it the same way from these fields. A data-only message shows too
 * when its data has a `title` or a `body` (the usual convention); one with neither is silent,
 * and goes to [DirectPushService.onSilent] instead.
 */
data class Notice(
    val title: String?,
    val body: String?,
    /** The channel the server named (the message's `channelId`, FCM `android.notification.channel_id`). */
    val channelId: String? = null,
    val imageUrl: String? = null,
    /** FCM's `tag`: a newer notification with the same tag replaces the older one. */
    val tag: String? = null,
    /** False for a quiet push (`sound: null`). From Android 8 on the channel decides, as it does for the system's. */
    val sound: Boolean = true,
    /** The badge count (`notification_count`). */
    val count: Int? = null,
    /** FCM's `click_action`: an activity's intent action the tap opens instead of the launcher's. */
    val clickAction: String? = null,
) {
    companion object {
        /** The data keys a data-only push shows. `channel_id` and `image` are read too, for pushes sent without FCM's notification. */
        const val TITLE = "title"
        const val BODY = "body"
        const val CHANNEL = "channel_id"
        const val IMAGE = "image"

        /** What [message] shows; null for a silent push. */
        @JvmStatic
        fun from(message: RemoteMessage): Notice? {
            val shown = message.notification?.let {
                Notice(
                    title = it.title,
                    body = it.body,
                    channelId = it.channelId,
                    imageUrl = it.imageUrl?.toString(),
                    tag = it.tag,
                    sound = it.sound != null,
                    count = it.notificationCount,
                    clickAction = it.clickAction,
                )
            }
            return resolve(shown, message.data)
        }

        /**
         * The notification's own fields when FCM sent one with something to show, else the data's. The channel comes
         * from the push, never from a table in the app: one kept on both sides drifted (a new kind of push landed on
         * the wrong channel, past the user's per-channel mute).
         */
        internal fun resolve(notification: Notice?, data: Map<String, String>): Notice? {
            if (notification != null && (notification.title != null || notification.body != null || notification.imageUrl != null)) {
                return if (notification.channelId.isNullOrEmpty()) notification.copy(channelId = data[CHANNEL]) else notification
            }
            val title = data[TITLE]
            val body = data[BODY]
            if (title == null && body == null) return null
            return Notice(title = title, body = body, channelId = data[CHANNEL], imageUrl = data[IMAGE])
        }
    }
}
