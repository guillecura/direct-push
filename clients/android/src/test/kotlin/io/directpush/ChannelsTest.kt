package io.directpush

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ChannelsTest {
    private val existing = setOf("notifications", "reminders")

    @Test fun thePushsChannelFirst() {
        assertEquals("reminders", Channels.pick(listOf("reminders", "notifications"), { it in existing }))
    }

    @Test fun aChannelThatDoesntExistFallsToTheAppsDefault() {
        // Posted to a missing channel, Android 8 and later drop the notification without a word.
        assertEquals("notifications", Channels.pick(listOf("comments", "notifications"), { it in existing }))
        assertEquals("notifications", Channels.pick(listOf(null, "notifications"), { it in existing }))
        assertEquals("notifications", Channels.pick(listOf("", "notifications"), { it in existing }))
    }

    @Test fun noneLeftMeansFcmsFallback() {
        assertNull(Channels.pick(listOf("comments", null), { it in existing }))
        assertNull(Channels.pick(emptyList(), { it in existing }))
    }
}
