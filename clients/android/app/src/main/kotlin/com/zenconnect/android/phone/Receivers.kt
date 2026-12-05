package com.zenconnect.android.phone

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.zenconnect.android.graph

/** Starts the phone after a reboot or an app update if the user is signed in. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        // Creating the graph restores the session and starts the phone (ZenApp.onCreate -> resume).
        context.graph
    }
}

/** Buttons on call notifications. */
class CallActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val phone = context.graph.phone
        when (intent.action) {
            DECLINE -> phone.decline()
            HANGUP -> phone.hangup()
        }
    }

    companion object {
        const val DECLINE = "com.zenconnect.android.DECLINE"
        const val HANGUP = "com.zenconnect.android.HANGUP"
    }
}
