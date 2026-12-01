package io.directpush

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.io.ByteArrayInputStream

class DeviceTest {
    @Test fun theDeviceAsTheServerTakesIt() {
        val device = Device("fGx1:APA91b-abc_123")
        assertEquals("fcm", device.platform)
        assertEquals("""{"platform":"fcm","token":"fGx1:APA91b-abc_123"}""", device.json())
        assertEquals("""{"platform":"fcm","token":"fGx1:APA91b-abc_123","locale":"es-UY"}""", device.json("es-UY"))
    }

    @Test fun withdrawalsSendTheTokenAlone() {
        assertEquals("""{"token":"abc"}""", tokenJson("abc"))
        // Notifications turned off: the server keeps a device the person switched off in the app.
        assertEquals("""{"token":"abc","onlyEnabled":true}""", tokenJson("abc", onlyEnabled = true))
    }

    @Test fun stringsAreEscaped() {
        assertEquals("\"a\\\"b\\\\c\\nd\\u0001é\"", jsonString("a\"b\\c\nd\u0001é"))
    }

    @Test fun anImageIsReadUpToItsLimit() {
        val bytes = ByteArray(20_000) { it.toByte() }
        assertArrayEquals(bytes, readBounded(ByteArrayInputStream(bytes), 20_000))
        assertNull(readBounded(ByteArrayInputStream(bytes), 19_999))
        assertArrayEquals(ByteArray(0), readBounded(ByteArrayInputStream(ByteArray(0)), 10))
    }
}
