package com.zenconnect.android.ui

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.core.content.ContextCompat
import com.zenconnect.android.data.AuthState
import com.zenconnect.android.graph

class MainActivity : ComponentActivity() {
    /** A number handed to us (tel: link, "call back" on a missed-call notification). */
    private val dialRequest = mutableStateOf<String?>(null)
    private val tabRequest = mutableStateOf<String?>(null)
    /** A team chat to open (from a chat notification). */
    private val chatRequest = mutableStateOf<String?>(null)

    private val permissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        handle(intent)
        setContent {
            ZenTheme {
                val auth by graph.sessions.state.collectAsState()
                when (auth) {
                    is AuthState.SignedOut -> SignInScreen()
                    is AuthState.SignedIn -> {
                        LaunchedEffect(Unit) { askPermissions() }
                        HomeScreen(dialRequest, tabRequest, chatRequest)
                    }
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handle(intent)
    }

    override fun onResume() {
        super.onResume()
        val g = graph
        if (g.sessions.state.value is AuthState.SignedIn) {
            if (g.settings.receiveCalls && !g.phone.isRunning) g.phone.start()
            // Back in front: make sure the socket is alive after a long sleep.
            g.phone.retryIfOffline()
            g.sessions.refreshAgent()
        }
    }

    private fun handle(intent: Intent?) {
        intent ?: return
        intent.getStringExtra(EXTRA_DIAL)?.let { dialRequest.value = it }
        intent.getStringExtra(EXTRA_TAB)?.let { tabRequest.value = it }
        intent.getStringExtra(EXTRA_CHAT)?.let { chatRequest.value = it }
        val data = intent.data
        if (data != null && (data.scheme == "tel" || data.scheme == "sip")) {
            dialRequest.value = data.schemeSpecificPart?.substringBefore('@')?.substringBefore(';')
        }
    }

    private var asked = false

    private fun askPermissions() {
        if (asked) return
        asked = true
        val want = buildList {
            add(Manifest.permission.RECORD_AUDIO)
            if (Build.VERSION.SDK_INT >= 33) add(Manifest.permission.POST_NOTIFICATIONS)
            if (Build.VERSION.SDK_INT >= 31) add(Manifest.permission.BLUETOOTH_CONNECT)
        }.filter { ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED }
        if (want.isNotEmpty()) permissions.launch(want.toTypedArray())
    }

    companion object {
        const val EXTRA_DIAL = "dial"
        const val EXTRA_TAB = "tab"
        const val EXTRA_CHAT = "chat"
    }
}
