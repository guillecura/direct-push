package io.directpush

import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.cancellation.CancellationException

/** The token the backend was last given, kept across launches (SharedPreferences in the app). */
internal interface TokenMemory {
    var token: String?
}

/**
 * Where this phone's token goes, and when. The rules:
 *
 * - **Only while notifications are allowed.** FCM hands out a token without the permission; stored then, the
 *   account's other devices took this phone for one that receives pushes. So a phone without the permission has its
 *   token withdrawn, and [recheck] (each return to the foreground) follows a switch flipped in the system's settings.
 *   That withdrawal has its own call ([start]'s `onPermissionOff`): it spares a device the person switched off in the
 *   app, so turning notifications back on finds it as they left it. A rotation and a sign-out forget it either way.
 * - **A rotated token withdraws the old one**, instead of leaving it to fail on the next send.
 * - **A token that arrives before [start]** (a cold start, signed out) is not lost: [start] asks FCM for the current
 *   one, and withdraws the one the backend had if it changed meanwhile.
 * - **[unregister] withdraws the last token sent**, read from [memory] when this process never saw it: a sign-out
 *   that missed it left the phone getting the old account's pushes.
 *
 * One call at a time (a token renewal racing a registration would send them out of order). Pure: no Android here,
 * so it is tested on the JVM.
 */
internal class Registrar(
    private val allowed: () -> Boolean,
    private val fetch: suspend () -> String,
    private val memory: TokenMemory,
    private val onError: (Throwable) -> Unit = {},
) {
    private val lock = Mutex()
    private var onToken: (suspend (Device) -> Unit)? = null
    private var onWithdraw: (suspend (String) -> Unit)? = null
    private var onPermissionOff: (suspend (String) -> Unit)? = null
    /** Notifications allowed at the last sync; null until one in this process, and [recheck] waits for it. */
    private var lastAllowed: Boolean? = null
    /** Bumped by each registration and sign-out, as they are called (their work runs later, in the background). */
    private val generation = AtomicLong()

    /**
     * Taken when the app registers, before the work is queued: a sign-out (or a newer registration) called after it
     * voids it, so a registration that runs late never brings a signed-out account back.
     */
    fun takeTicket(): Long = generation.incrementAndGet()

    /**
     * At sign-in and at every launch with a session: sends (or withdraws) the current token. [onPermissionOff] is the
     * withdrawal for notifications turned off, [onWithdraw] unless given.
     */
    suspend fun start(
        onToken: suspend (Device) -> Unit,
        onWithdraw: (suspend (String) -> Unit)?,
        ticket: Long = takeTicket(),
        onPermissionOff: (suspend (String) -> Unit)? = onWithdraw,
    ) {
        lock.withLock {
            if (ticket != generation.get()) return@withLock
            this.onToken = onToken
            this.onWithdraw = onWithdraw
            this.onPermissionOff = onPermissionOff
            sync(fetch())
        }
    }

    /** FCM's onNewToken. */
    suspend fun newToken(token: String) {
        lock.withLock {
            if (onToken != null) sync(token)
        }
    }

    /** Back in the foreground: the token follows the permission when it changed since the last sync. */
    suspend fun recheck() {
        lock.withLock {
            val before = lastAllowed ?: return@withLock
            if (onToken == null || before == allowed()) return@withLock
            sync(fetch())
        }
    }

    /** Sign-out, while the session that may withdraw still exists: nothing more goes to this account. */
    suspend fun unregister() {
        generation.incrementAndGet()
        lock.withLock {
            val withdraw = onWithdraw
            onToken = null
            onWithdraw = null
            onPermissionOff = null
            lastAllowed = null
            val token = memory.token ?: return@withLock
            if (withdraw != null) {
                withdraw(token)
                memory.token = null
            }
        }
    }

    private suspend fun sync(token: String) {
        val send = onToken ?: return
        val ok = allowed()
        lastAllowed = ok
        val previous = memory.token
        if (!ok) {
            // The token the backend had, or this one when there's no record of it (an app that registered before
            // it used this library): one call at most per launch, and the row goes, unless the person switched it off.
            val withdraw = onPermissionOff ?: return
            withdraw(previous ?: token)
            memory.token = null
            return
        }
        if (previous != null && previous != token) {
            val withdraw = onWithdraw
            // The old token is dead anyway (the server drops it on its next send): failing here never holds up the new one.
            if (withdraw != null) {
                try {
                    withdraw(previous)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    onError(e)
                }
            }
        }
        send(Device(token))
        memory.token = token
    }
}
