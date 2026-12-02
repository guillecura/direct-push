package io.directpush

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL

/**
 * The calls to a direct-push server, over HttpURLConnection: no HTTP library to bring along for them.
 *
 * `DELETE /devices` carries its token in a JSON body, and the server takes no other method for it. That is safe on
 * every Android this library runs on: from 4.4 the platform's HttpURLConnection is OkHttp's (com.android.okhttp),
 * and its `HttpMethod.permitsRequestBody` allows DELETE on Android 7, this library's minSdk, and after (AOSP's
 * external/okhttp, nougat-release and pie-release, read for this). The "DELETE does not support writing"
 * ProtocolException people remember came from the Harmony connection of Android 4.3 and before, and the JVM's
 * own refused it until Java 8: neither runs this. So no POST with an override header: a real DELETE, everywhere.
 */
internal object Http {
    /**
     * [method] with a JSON [body]: the answer's text, empty when it broke off (the status said yes, which is what a
     * registration needs). Throws a [DirectPushException] when the server answers anything but 2xx.
     */
    suspend fun send(method: String, url: String, body: String, headers: Map<String, String>, timeoutMs: Int = 15_000): String =
        call(method, url, body, headers, timeoutMs)

    /** `GET` [url], no body: the response's text. */
    suspend fun get(url: String, headers: Map<String, String>, timeoutMs: Int = 15_000): String =
        call("GET", url, null, headers, timeoutMs)

    private suspend fun call(method: String, url: String, body: String?, headers: Map<String, String>, timeoutMs: Int): String =
        withContext(Dispatchers.IO) {
            val connection = URL(url).openConnection() as HttpURLConnection
            try {
                connection.requestMethod = method
                connection.connectTimeout = timeoutMs
                connection.readTimeout = timeoutMs
                // Only with a body: HttpURLConnection turns a GET that may write into a POST.
                connection.doOutput = body != null
                if (body != null) connection.setRequestProperty("Content-Type", "application/json")
                connection.setRequestProperty("Accept", "application/json")
                for ((name, value) in headers) connection.setRequestProperty(name, value)
                if (body != null) connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
                val status = connection.responseCode
                if (status !in 200..299) {
                    // The server's JSON error says why (no session, a bad body): worth having in the log.
                    val text = runCatching { connection.errorStream?.bufferedReader()?.use { it.readText() } }.getOrNull().orEmpty()
                    val why = if (text.isBlank()) "" else ": ${text.trim().take(300)}"
                    throw DirectPushException("$method $url answered $status$why")
                }
                val text = runCatching { connection.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() } }
                // A read is its text, so one that broke off failed.
                if (body != null) text.getOrDefault("") else text.getOrElse { throw DirectPushException("$method $url: the answer broke off ($it)", it) }
            } finally {
                connection.disconnect()
            }
        }
}

/** At most [max] bytes from [input], or null when there are more: a push's image is not worth a large download. */
internal fun readBounded(input: InputStream, max: Int): ByteArray? {
    val out = ByteArrayOutputStream()
    val buffer = ByteArray(8192)
    while (true) {
        val read = input.read(buffer)
        if (read < 0) return out.toByteArray()
        if (out.size() + read > max) return null
        out.write(buffer, 0, read)
    }
}
