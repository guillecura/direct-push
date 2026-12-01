package io.directpush

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test

class NoticeTest {
    private val data = mapOf("type" to "comment", "id" to "42")

    @Test fun aNotificationMessageShowsItsOwnFields() {
        val notification = Notice(
            title = "Café ☕",
            body = "José commented: ¡qué bueno! 👍",
            channelId = "comments",
            imageUrl = "https://example.com/a.png",
            tag = "post-p1",
            sound = true,
            count = 3,
        )
        assertEquals(notification, Notice.resolve(notification, data + ("title" to "not this one")))
    }

    @Test fun theChannelComesFromThePush() {
        val named = Notice(title = "Hi", body = null, channelId = "reminders")
        assertEquals("reminders", Notice.resolve(named, mapOf("channel_id" to "other"))?.channelId)
        // FCM's notification names none: the data's `channel_id`, then (in the service) the app's default.
        val unnamed = Notice(title = "Hi", body = null)
        assertEquals("other", Notice.resolve(unnamed, mapOf("channel_id" to "other"))?.channelId)
        assertNull(Notice.resolve(unnamed, emptyMap())?.channelId)
    }

    @Test fun aBodyAloneShows() {
        val notice = Notice.resolve(Notice(title = null, body = "Your order is on its way"), emptyMap())
        assertEquals("Your order is on its way", notice?.body)
        assertNull(notice?.title)
    }

    @Test fun aDataMessageWithATitleOrABodyShows() {
        val notice = Notice.resolve(null, data + mapOf("title" to "Café ☕", "body" to "José commented: ¡qué bueno! 👍", "channel_id" to "comments", "image" to "https://example.com/a.png"))
        assertEquals(Notice(title = "Café ☕", body = "José commented: ¡qué bueno! 👍", channelId = "comments", imageUrl = "https://example.com/a.png"), notice)
        assertEquals("Only a body", Notice.resolve(null, mapOf("body" to "Only a body"))?.body)
        assertEquals("Only a title", Notice.resolve(null, mapOf("title" to "Only a title"))?.title)
    }

    @Test fun aDataMessageWithNothingToShowIsSilent() {
        assertNull(Notice.resolve(null, data))
        assertNull(Notice.resolve(null, emptyMap()))
    }

    @Test fun anEmptyNotificationFallsBackToTheData() {
        assertNull(Notice.resolve(Notice(title = null, body = null), data))
        assertEquals("From data", Notice.resolve(Notice(title = null, body = null), mapOf("title" to "From data"))?.title)
    }

    @Test fun aQuietPushStaysQuiet() {
        assertFalse(Notice.resolve(Notice(title = "Hush", body = null, sound = false), emptyMap())!!.sound)
    }
}
