package io.directpush

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL

/** The two calls to a direct-push server, over HttpURLConnection: no HTTP library to bring along for them. */
internal object Http {
    suspend fun send(method: String, url: String, body: String, headers: Map<String, String>, timeoutMs: Int = 15_000) {
        withContext(Dispatchers.IO) {
            val connection = URL(url).openConnection() as HttpURLConnection
            try {
                connection.requestMethod = method
                connection.connectTimeout = timeoutMs
                connection.readTimeout = timeoutMs
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                connection.setRequestProperty("Accept", "application/json")
                for ((name, value) in headers) connection.setRequestProperty(name, value)
                connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
                val status = connection.responseCode
                if (status !in 200..299) {
                    // The server's JSON error says why (no session, a bad body): worth having in the log.
                    val text = runCatching { connection.errorStream?.bufferedReader()?.use { it.readText() } }.getOrNull().orEmpty()
                    val why = if (text.isBlank()) "" else ": ${text.trim().take(300)}"
                    throw DirectPushException("$method $url answered $status$why")
                }
                runCatching { connection.inputStream.use { it.readBytes() } }
            } finally {
                connection.disconnect()
            }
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
