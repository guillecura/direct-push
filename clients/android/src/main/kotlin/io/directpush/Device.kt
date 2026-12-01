package io.directpush

/**
 * This phone as the server knows it: `{ "platform": "fcm", "token": "…" }`, direct-push's `Device` for FCM. The
 * token is FCM's registration token; it changes now and then (a restore, a reinstall, FCM's own rotation), and each
 * change reaches [DirectPush.register]'s callback.
 */
data class Device(val token: String) {
    val platform: String get() = DirectPush.PLATFORM

    /** The JSON a direct-push server's `POST /devices` takes, with the language its messages are written in when given. */
    fun json(locale: String? = null): String = buildString {
        append("{\"platform\":").append(jsonString(platform))
        append(",\"token\":").append(jsonString(token))
        if (locale != null) append(",\"locale\":").append(jsonString(locale))
        append('}')
    }
}

/** What went wrong, said plainly: Firebase not set up, no token from FCM, a server that refused. */
class DirectPushException(message: String, cause: Throwable? = null) : Exception(message, cause)

/**
 * The body of `DELETE /devices`; with [onlyEnabled] (notifications turned off, not a sign-out) the server keeps a
 * device the person switched off in the app.
 */
internal fun tokenJson(token: String, onlyEnabled: Boolean = false): String =
    "{\"token\":${jsonString(token)}${if (onlyEnabled) ",\"onlyEnabled\":true" else ""}}"

/** A JSON string literal: tokens are plain ASCII, but a locale or a header-made value need not be. */
internal fun jsonString(value: String): String = buildString {
    append('"')
    for (c in value) {
        when (c) {
            '"' -> append("\\\"")
            '\\' -> append("\\\\")
            '\n' -> append("\\n")
            '\r' -> append("\\r")
            '\t' -> append("\\t")
            else -> if (c < ' ') append("\\u").append(c.code.toString(16).padStart(4, '0')) else append(c)
        }
    }
    append('"')
}
