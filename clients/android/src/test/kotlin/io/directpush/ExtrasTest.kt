package io.directpush

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ExtrasTest {
    private val data = mapOf("type" to "comment", "post_id" to "10000000-0000-0000-0000-00000000000a", "note" to "")

    @Test fun aForegroundTapGivesTheDataBack() {
        val extras: Map<String, Any?> = Extras.write(data, "0:1700000000000000%abc")
        assertEquals(data, Extras.read(extras, fromHistory = false))
    }

    @Test fun aMessageWithoutAnIdIsStillAPush() {
        val extras = Extras.write(data, null)
        assertEquals("", extras[Extras.MARKER])
        assertEquals(data, Extras.read(extras, fromHistory = false))
    }

    @Test fun aSystemTapLeavesFcmsOwnExtrasOut() {
        // What FCM puts on the launcher intent of a push it showed in the background.
        val extras: Map<String, Any?> = data + mapOf(
            "google.message_id" to "0:1700000000000000%abc",
            "google.sent_time" to 1_700_000_000_000L,
            "google.ttl" to 86_400,
            "google.original_priority" to "high",
            "google.delivered_priority" to "high",
            "from" to "123456789",
            "collapse_key" to "com.example.app",
            "gcm.n.e" to "1",
        )
        assertEquals(data, Extras.read(extras, fromHistory = false))
    }

    @Test fun aPushWithNoDataIsAnEmptyMap() {
        assertEquals(emptyMap<String, String>(), Extras.read(Extras.write(emptyMap(), "id"), fromHistory = false))
        assertEquals(emptyMap<String, String>(), Extras.read(mapOf("google.message_id" to "id"), fromHistory = false))
    }

    @Test fun reopenedFromRecentsIsNotATapAgain() {
        assertNull(Extras.read(Extras.write(data, "id"), fromHistory = true))
    }

    @Test fun anIntentWithoutAPushsMarkerIsNotOne() {
        // A launcher start, or another app's extras: a `type` alone never routed again.
        assertNull(Extras.read(emptyMap(), fromHistory = false))
        assertNull(Extras.read(mapOf("type" to "comment", "post_id" to "x"), fromHistory = false))
    }

    @Test fun onlyStringsAreData() {
        val extras: Map<String, Any?> = Extras.write(data, "id") + mapOf("count" to 3, "flag" to true, "nothing" to null)
        assertEquals(data, Extras.read(extras, fromHistory = false))
    }

    @Test fun reservedKeysNeverReachTheExtrasTwice() {
        // A data key FCM itself would refuse, or this library's marker, can't pose as either.
        val extras = Extras.write(data + mapOf("from" to "me", "io.directpush.PUSH" to "forged"), "real")
        assertEquals("real", extras[Extras.MARKER])
        assertEquals(data, Extras.read(extras, fromHistory = false))
    }
}
