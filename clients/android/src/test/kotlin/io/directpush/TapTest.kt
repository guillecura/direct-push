package io.directpush

import android.content.Intent
import org.junit.Assert.assertEquals
import org.junit.Test

class TapTest {
    @Test fun aTapStartsTheActivityAsFcmsOwnTapsDo() {
        // FCM's CommonNotificationBuilder starts the launcher activity with NEW_TASK and CLEAR_TOP: a default launch
        // mode root is created again, a singleTop or singleTask one gets onNewIntent, whatever is open over it.
        assertEquals(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP, TAP_FLAGS)
        // SINGLE_TOP instead only brought the task to the front when another activity was on top: the data reached nobody.
        assertEquals(0, TAP_FLAGS and Intent.FLAG_ACTIVITY_SINGLE_TOP)
    }
}
