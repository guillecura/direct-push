package io.directpush

import org.json.JSONException
import org.json.JSONObject

/**
 * This phone as the server knows it: `{ "platform": "fcm", "token": "…" }`, direct-push's `Device` for FCM. The
 * token is FCM's registration token; it changes now and then (a restore, a reinstall, FCM's own rotation), and each
 * change reaches [DirectPush.register]'s callback.
 */
data class Device(val token: String) {
    val platform: String get() = DirectPush.PLATFORM

    /** The JSON a direct-push server's `POST /devices` takes, with the language its messages are written in when given. */
    fun json(locale: String? = null): String = json(locale, null)

    /** The same with the app's switch for this phone ([DirectPush.setEnabled]); without it the server keeps the one it has. */
    internal fun json(locale: String?, enabled: Boolean?): String = buildString {
        append("{\"platform\":").append(jsonString(platform))
        append(",\"token\":").append(jsonString(token))
        if (locale != null) append(",\"locale\":").append(jsonString(locale))
        if (enabled != null) append(",\"enabled\":").append(enabled)
        append('}')
    }
}

/**
 * One of the signed-in account's devices as a direct-push server lists them ([DirectPush.devices]): this phone or
 * another (an iPhone, a browser, a tablet). [enabled] is the app's own switch for it ([DirectPush.setEnabled]);
 * [isThisPhone] marks the one this phone registered. [env] is APNs' environment (null for anything else), [locale]
 * the language its pushes are written in, and the dates are epoch milliseconds.
 */
data class ServerDevice(
    val id: String,
    val platform: String,
    val token: String,
    val env: String?,
    val locale: String?,
    val enabled: Boolean,
    val createdAt: Long,
    val updatedAt: Long,
    val isThisPhone: Boolean = false,
)

/** `GET /devices`' answer, `{ "devices": [ … ] }`, with this phone marked by the token it registered ([thisToken]). */
internal fun serverDevices(json: String, thisToken: String?): List<ServerDevice> = parsing {
    val list = JSONObject(json).getJSONArray("devices")
    List(list.length()) { serverDevice(list.getJSONObject(it), thisToken) }
}

/** `POST /devices`' answer, `{ "ok": true, "device": { … } }`. */
internal fun registeredDevice(json: String, thisToken: String?): ServerDevice = parsing {
    serverDevice(JSONObject(json).getJSONObject("device"), thisToken)
}

private fun serverDevice(o: JSONObject, thisToken: String?): ServerDevice {
    val platform = o.getString("platform")
    val token = o.getString("token")
    return ServerDevice(
        id = o.getString("id"),
        platform = platform,
        token = token,
        // isNull, not optString: Android's optString reads a JSON null as "null".
        env = if (o.isNull("env")) null else o.getString("env"),
        locale = if (o.isNull("locale")) null else o.getString("locale"),
        enabled = o.optBoolean("enabled", true),
        createdAt = o.getLong("createdAt"),
        updatedAt = o.getLong("updatedAt"),
        // FCM's tokens are case-sensitive and the server keeps them as sent.
        isThisPhone = thisToken != null && platform == DirectPush.PLATFORM && token == thisToken,
    )
}

private inline fun <T> parsing(read: () -> T): T =
    try {
        read()
    } catch (e: JSONException) {
        throw DirectPushException("The server's answer isn't a direct-push server's: ${e.message}", e)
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
