package io.directpush

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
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

    @Test fun theSwitchGoesWithTheDevice() {
        assertEquals("""{"platform":"fcm","token":"abc","locale":"es-UY","enabled":false}""", Device("abc").json("es-UY", false))
        assertEquals("""{"platform":"fcm","token":"abc","enabled":true}""", Device("abc").json(null, true))
    }

    @Test fun theAccountsDevicesWithThisPhoneMarked() {
        val json = """
            {"devices":[
              {"id":"d1","platform":"fcm","token":"fGx1:abc","env":null,"locale":"es-UY","enabled":true,"createdAt":1764600000000,"updatedAt":1764686400000},
              {"id":"d2","platform":"apns","token":"a1b2","env":"production","locale":null,"enabled":false,"createdAt":1,"updatedAt":2},
              {"id":"d3","platform":"fcm","token":"FGX1:ABC","env":null,"locale":null,"enabled":true,"createdAt":3,"updatedAt":4}
            ]}
        """
        val devices = serverDevices(json, thisToken = "fGx1:abc")
        assertEquals(
            ServerDevice("d1", "fcm", "fGx1:abc", null, "es-UY", true, 1764600000000, 1764686400000, isThisPhone = true),
            devices[0],
        )
        assertEquals(ServerDevice("d2", "apns", "a1b2", "production", null, false, 1, 2), devices[1])
        // FCM's tokens are case-sensitive: another phone's that differs only in case is not this one.
        assertEquals(false, devices[2].isThisPhone)
        // Signed in on no token (notifications off): none is this phone.
        assertTrue(serverDevices(json, thisToken = null).none { it.isThisPhone })
        assertTrue(serverDevices("""{"devices":[]}""", "x").isEmpty())
    }

    @Test fun theSwitchAnswersTheDevice() {
        val json = """{"ok":true,"device":{"id":"d1","platform":"fcm","token":"abc","env":null,"locale":"en","enabled":false,"createdAt":5,"updatedAt":6}}"""
        assertEquals(ServerDevice("d1", "fcm", "abc", null, "en", false, 5, 6, isThisPhone = true), registeredDevice(json, "abc"))
    }

    @Test fun anAnswerThatIsntAListSaysSo() {
        for (json in listOf("<html>", """{"error":"unauthorized"}""", """{"devices":[{"id":"d1"}]}""")) {
            val error = runCatching { serverDevices(json, null) }.exceptionOrNull()
            assertTrue(json, error is DirectPushException)
        }
    }
}
