package io.directpush

/**
 * A push's data as the extras of the intent its tap opens. The system's own taps (a push that arrived in the
 * background) carry the data as string extras next to FCM's (`google.message_id`, `from`, `google.sent_time`…);
 * [DirectPushService]'s taps carry the same data and a marker of their own, so one reader handles both.
 */
internal object Extras {
    /** Set on the taps this library builds: the message id, or empty when FCM gave none. */
    const val MARKER = "io.directpush.PUSH"

    /** On every tap FCM builds itself. */
    const val FCM_MESSAGE_ID = "google.message_id"

    /**
     * FCM's own keys, and this library's. FCM refuses them in a message's data (`from`, `message_type`, anything that
     * starts with `google` or `gcm`), so leaving them out never drops the app's data.
     */
    fun reserved(key: String): Boolean =
        key == "from" || key == "message_type" || key == "collapse_key" ||
            key.startsWith("google") || key.startsWith("gcm") || key.startsWith("io.directpush.")

    /** The extras of a tap on a notification [DirectPushService] showed. */
    fun write(data: Map<String, String>, messageId: String?): Map<String, String> {
        val extras = LinkedHashMap<String, String>()
        for ((key, value) in data) if (!reserved(key)) extras[key] = value
        extras[MARKER] = messageId ?: ""
        return extras
    }

    /**
     * The push's data, or null when the intent is not a push's tap. An intent relaunched from Recents (Android sets
     * FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY on it) is the original one again, with the old push's extras: removing them
     * from the activity's copy never reaches the system's, so an app would reopen the old destination.
     */
    fun read(extras: Map<String, Any?>, fromHistory: Boolean): Map<String, String>? {
        if (fromHistory) return null
        if (!extras.containsKey(MARKER) && !extras.containsKey(FCM_MESSAGE_ID)) return null
        val data = LinkedHashMap<String, String>()
        for ((key, value) in extras) if (!reserved(key) && value is String) data[key] = value
        return data
    }
}
