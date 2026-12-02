package io.directpush

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RegistrarTest {
    private class Memory(override var token: String? = null) : TokenMemory

    /** A phone: its permission and FCM's current token can change; the backend's calls are recorded. */
    private class Phone(var allowed: Boolean = true, var token: String = "t1", remembered: String? = null) {
        val memory = Memory(remembered)
        val calls = mutableListOf<String>()
        val errors = mutableListOf<Throwable>()
        var failWithdraw = false
        var failToken = false
        val registrar = Registrar(allowed = { allowed }, fetch = { token }, memory = memory, onError = { errors += it })

        private val send: suspend (Device) -> Unit = { device ->
            if (failToken) throw IllegalStateException("offline")
            calls += "register ${device.platform} ${device.token}"
        }
        private val withdrawal: suspend (String) -> Unit = { token ->
            if (failWithdraw) throw IllegalStateException("offline")
            calls += "withdraw $token"
        }
        private val permissionOff: suspend (String) -> Unit = { token ->
            if (failWithdraw) throw IllegalStateException("offline")
            calls += "withdraw $token while on"
        }

        suspend fun start(withdraw: Boolean = true) {
            registrar.start(onToken = send, onWithdraw = if (withdraw) withdrawal else null, onPermissionOff = if (withdraw) permissionOff else null)
        }
    }

    @Test fun sendsTheTokenWhileNotificationsAreAllowed() = runBlocking<Unit> {
        val phone = Phone()
        phone.start()
        assertEquals(listOf("register fcm t1"), phone.calls)
        assertEquals("t1", phone.memory.token)
    }

    @Test fun everyLaunchSendsItAgain() = runBlocking<Unit> {
        val phone = Phone(remembered = "t1")
        phone.start()
        assertEquals(listOf("register fcm t1"), phone.calls)
    }

    @Test fun withoutThePermissionTheTokenIsWithdrawnNotSent() = runBlocking<Unit> {
        // The permission's own withdrawal: a device the person switched off in the app stays, off.
        val phone = Phone(allowed = false, remembered = "t1")
        phone.start()
        assertEquals(listOf("withdraw t1 while on"), phone.calls)
        assertNull(phone.memory.token)
    }

    @Test fun withoutThePermissionAndNoRecordTheCurrentTokenIsWithdrawn() = runBlocking<Unit> {
        // An app that registered before it used this library: its row has to go too.
        val phone = Phone(allowed = false)
        phone.start()
        assertEquals(listOf("withdraw t1 while on"), phone.calls)
    }

    @Test fun oneWithdrawalForEverythingUnlessThePermissionHasItsOwn() = runBlocking<Unit> {
        // register(context, onToken, onWithdraw): a backend of the app's own gets every withdrawal through the one.
        val phone = Phone(allowed = false, remembered = "t1")
        phone.registrar.start(onToken = { phone.calls += "register ${it.token}" }, onWithdraw = { phone.calls += "withdraw $it" })
        assertEquals(listOf("withdraw t1"), phone.calls)
    }

    @Test fun withoutAWithdrawCallbackNothingIsSentEither() = runBlocking<Unit> {
        val phone = Phone(allowed = false)
        phone.start(withdraw = false)
        assertTrue(phone.calls.isEmpty())
    }

    @Test fun recheckFollowsThePermission() = runBlocking<Unit> {
        val phone = Phone(allowed = false)
        phone.registrar.recheck() // never registered in this process: nothing
        assertTrue(phone.calls.isEmpty())
        phone.start()
        phone.calls.clear()

        phone.registrar.recheck() // unchanged
        assertTrue(phone.calls.isEmpty())

        phone.allowed = true // turned on in the settings
        phone.registrar.recheck()
        assertEquals(listOf("register fcm t1"), phone.calls)

        phone.allowed = false // and off again
        phone.registrar.recheck()
        assertEquals(listOf("register fcm t1", "withdraw t1 while on"), phone.calls)
        assertNull(phone.memory.token)
    }

    @Test fun aRenewedTokenWithdrawsTheOldOne() = runBlocking<Unit> {
        val phone = Phone()
        phone.start()
        phone.token = "t2"
        phone.registrar.newToken("t2")
        assertEquals(listOf("register fcm t1", "withdraw t1", "register fcm t2"), phone.calls)
        assertEquals("t2", phone.memory.token)
    }

    @Test fun aFailedWithdrawalNeverHoldsUpTheNewToken() = runBlocking<Unit> {
        val phone = Phone()
        phone.start()
        phone.failWithdraw = true
        phone.registrar.newToken("t2")
        assertEquals(listOf("register fcm t1", "register fcm t2"), phone.calls)
        assertEquals(1, phone.errors.size)
        assertEquals("t2", phone.memory.token)
    }

    @Test fun aTokenBeforeRegisteringIsNotLost() = runBlocking<Unit> {
        // Signed out, or a cold start: the renewal finds no one to send it to yet. The sign-in asks FCM for the current
        // token and withdraws the one the backend had.
        val phone = Phone(remembered = "t1", token = "t2")
        phone.registrar.newToken("t2")
        assertTrue(phone.calls.isEmpty())
        phone.start()
        assertEquals(listOf("withdraw t1", "register fcm t2"), phone.calls)
    }

    @Test fun aFailedRegistrationIsTriedAgainNextTime() = runBlocking<Unit> {
        val phone = Phone()
        phone.failToken = true
        val failed = runCatching { phone.start() }
        assertTrue(failed.isFailure)
        assertNull(phone.memory.token)
        phone.failToken = false
        phone.start()
        assertEquals(listOf("register fcm t1"), phone.calls)
    }

    @Test fun signOutWithdrawsTheLastTokenAndStops() = runBlocking<Unit> {
        val phone = Phone()
        phone.start()
        phone.registrar.unregister()
        assertEquals(listOf("register fcm t1", "withdraw t1"), phone.calls)
        assertNull(phone.memory.token)

        // Nothing goes to the old account after: not a renewal, not a recheck.
        phone.registrar.newToken("t2")
        phone.allowed = false
        phone.registrar.recheck()
        assertEquals(listOf("register fcm t1", "withdraw t1"), phone.calls)
    }

    @Test fun signOutInANewProcessUsesTheRememberedToken() = runBlocking<Unit> {
        // The token was sent in an earlier launch; in this one the registration failed (offline) before the sign-out.
        val phone = Phone(remembered = "t1")
        phone.failToken = true
        assertTrue(runCatching { phone.start() }.isFailure)
        phone.registrar.unregister()
        assertEquals(listOf("withdraw t1"), phone.calls)
        assertNull(phone.memory.token)
    }

    @Test fun aRegistrationThatRunsAfterTheSignOutIsVoid() = runBlocking<Unit> {
        // register() queues its work; a sign-out called after it, but run first, wins.
        val phone = Phone()
        val ticket = phone.registrar.takeTicket()
        phone.registrar.unregister()
        phone.registrar.start(onToken = { phone.calls += "register ${it.token}" }, onWithdraw = null, ticket = ticket)
        assertTrue(phone.calls.isEmpty())
        assertNull(phone.memory.token)
    }

    @Test fun ofTwoQueuedRegistrationsTheNewerOneRuns() = runBlocking<Unit> {
        // At launch with a session and again at sign-in, in either order: one registration, the newer one's callbacks.
        for (newerFirst in listOf(true, false)) {
            val phone = Phone()
            val older = phone.registrar.takeTicket()
            val newer = phone.registrar.takeTicket()
            val runs = listOf(newer to "newer", older to "older").let { if (newerFirst) it else it.reversed() }
            for ((ticket, name) in runs) {
                phone.registrar.start(onToken = { phone.calls += "$name ${it.token}" }, onWithdraw = null, ticket = ticket)
            }
            assertEquals(listOf("newer t1"), phone.calls)
        }
    }

    @Test fun aSignOutBeforeTheQueuedRegistrationRanStillWithdraws() = runBlocking<Unit> {
        // Opened and signed out at once: register()'s work is still queued, so the withdrawal kept at the call does it.
        val phone = Phone(remembered = "t1")
        val ticket = phone.registrar.takeTicket()
        phone.registrar.unregister(fallback = { phone.calls += "withdraw $it" })
        phone.registrar.start(onToken = { phone.calls += "register ${it.token}" }, onWithdraw = null, ticket = ticket)
        assertEquals(listOf("withdraw t1"), phone.calls)
        assertNull(phone.memory.token)
    }

    @Test fun aSignOutInAProcessThatNeverRegisteredWithdrawsTheRememberedToken() = runBlocking<Unit> {
        // unregister(context, url): the token an earlier launch sent goes, though nothing registered in this one.
        val phone = Phone(remembered = "t1")
        phone.registrar.unregister(fallback = { phone.calls += "withdraw $it" })
        assertEquals(listOf("withdraw t1"), phone.calls)
        assertNull(phone.memory.token)
    }

    @Test fun theRegistrationsOwnWithdrawalComesFirst() = runBlocking<Unit> {
        val phone = Phone()
        phone.start()
        phone.registrar.unregister(fallback = { phone.calls += "fallback $it" })
        assertEquals(listOf("register fcm t1", "withdraw t1"), phone.calls)
    }

    @Test fun withNoWayToWithdrawTheTokenStaysForASignOutThatHasOne() = runBlocking<Unit> {
        val phone = Phone(remembered = "t1")
        phone.registrar.unregister()
        assertTrue(phone.calls.isEmpty())
        assertEquals("t1", phone.memory.token)
        phone.registrar.unregister(fallback = { phone.calls += "withdraw $it" })
        assertEquals(listOf("withdraw t1"), phone.calls)
    }

    @Test fun aFailedSignOutCanBeTriedAgain() = runBlocking<Unit> {
        val phone = Phone(remembered = "t1")
        val failed = runCatching { phone.registrar.unregister(fallback = { throw IllegalStateException("offline") }) }
        assertTrue(failed.isFailure)
        assertEquals("t1", phone.memory.token)
        phone.registrar.unregister(fallback = { phone.calls += "withdraw $it" })
        assertEquals(listOf("withdraw t1"), phone.calls)
        assertNull(phone.memory.token)
    }

    @Test fun aRenewalInAColdBackgroundProcessGoesOutWithTheRegistrationThere() = runBlocking<Unit> {
        // FCM starts the process for onNewToken; Application.onCreate registered first, its work queued. Whichever of
        // the two runs first, the backend ends with the new token and without the old one.
        for (renewalFirst in listOf(true, false)) {
            val phone = Phone(remembered = "t1", token = "t2")
            if (renewalFirst) phone.registrar.newToken("t2")
            phone.start()
            if (!renewalFirst) phone.registrar.newToken("t2")
            assertEquals(listOf("withdraw t1", "register fcm t2"), phone.calls.take(2))
            assertTrue(phone.calls.drop(2).all { it == "register fcm t2" })
            assertEquals("t2", phone.memory.token)
        }
    }

    @Test fun theSwitchNeedsTheTokenTheServerHas() = runBlocking<Unit> {
        // setEnabled: never registered, or withdrawn because notifications are off, there is nothing to switch.
        val phone = Phone(allowed = false, remembered = "t1")
        phone.start()
        val missing = runCatching { phone.registrar.withToken { it } }.exceptionOrNull()
        assertTrue(missing is DirectPushException)

        phone.allowed = true
        phone.start()
        assertEquals("t1", phone.registrar.withToken { it })
        assertEquals("t1", phone.registrar.token)
    }
}
