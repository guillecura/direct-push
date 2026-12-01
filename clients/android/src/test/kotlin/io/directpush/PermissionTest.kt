package io.directpush

import io.directpush.NotificationPermission.ALLOWED
import io.directpush.NotificationPermission.DENIED
import io.directpush.NotificationPermission.NOT_DETERMINED
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PermissionTest {
    @Test fun allowedIsAllowedEverywhere() {
        assertEquals(ALLOWED, permissionOf(sdk = 26, enabled = true, asked = false))
        assertEquals(ALLOWED, permissionOf(sdk = 35, enabled = true, asked = true))
    }

    @Test fun beforeAndroid13OnlyTheSettingsTurnThemBackOn() {
        assertEquals(DENIED, permissionOf(sdk = 32, enabled = false, asked = false))
    }

    @Test fun fromAndroid13TheAppTellsNeverAskedFromRefused() {
        assertEquals(NOT_DETERMINED, permissionOf(sdk = 33, enabled = false, asked = false))
        assertEquals(DENIED, permissionOf(sdk = 33, enabled = false, asked = true))
    }

    @Test fun refusedOnceThePromptStillShows() {
        // The system shows the prompt again after one refusal, and says so through the rationale.
        assertEquals(NOT_DETERMINED, permissionOf(sdk = 33, enabled = false, asked = true, rationale = true))
        assertEquals(DENIED, permissionOf(sdk = 34, enabled = false, asked = true, rationale = false))
        assertEquals(DENIED, permissionOf(sdk = 32, enabled = false, asked = true, rationale = true))
    }

    @Test fun aFirstPromptDismissedWithoutAnAnswerIsNoRefusal() {
        assertFalse(stillAsked(granted = false, askedBefore = false, rationaleAfter = false)) // Back, or a tap outside it
        assertTrue(stillAsked(granted = false, askedBefore = false, rationaleAfter = true)) // "Don't allow": once
        assertTrue(stillAsked(granted = false, askedBefore = true, rationaleAfter = false)) // refused for good, at once
        assertTrue(stillAsked(granted = true, askedBefore = false, rationaleAfter = false))
    }
}
