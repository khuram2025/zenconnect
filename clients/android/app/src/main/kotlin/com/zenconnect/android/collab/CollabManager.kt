package com.zenconnect.android.collab

import com.zenconnect.android.AppGraph
import com.zenconnect.android.data.AuthState
import com.zenconnect.core.collab.CollabApi
import com.zenconnect.core.collab.CollabEvent
import com.zenconnect.core.collab.CollabStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

/**
 * Presence and team chat for the signed-in person (services/collab through web-admin).
 *
 * The live stream is what shows this phone online to colleagues, and it is also how chat messages
 * arrive (there is no push service yet). It stays open while the app is on screen, and in the
 * background while the phone keeps itself reachable for calls (the foreground service). After
 * five minutes in the background the app reports itself idle, so colleagues see "Away" unless
 * another of the person's apps is in use.
 */
class CollabManager(private val g: AppGraph) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val _store = MutableStateFlow<CollabStore?>(null)
    val store: StateFlow<CollabStore?> = _store

    private var eventsJob: Job? = null
    private var backgroundJob: Job? = null
    @Volatile private var foreground = false

    /** Called when a session starts or is restored. */
    fun onSignedIn() {
        val s = (g.sessions.state.value as? AuthState.SignedIn)?.session ?: return
        val api = g.sessions.api ?: return
        if (_store.value?.api?.api === api && _store.value?.api?.tenantId == s.tenant.id) {
            ensureRunning()
            return
        }
        _store.value?.clear()
        val st = CollabStore(CollabApi(api, s.tenant.id), g.http, scope, client = "android", onUnauthorized = { g.sessions.onUnauthorized() })
        _store.value = st
        eventsJob?.cancel()
        eventsJob = scope.launch {
            st.events.collect { e ->
                when (e) {
                    is CollabEvent.NewMessage -> ChatNotifications.onMessage(g.app, st, e, appVisible = foreground)
                    is CollabEvent.ConversationRemoved -> ChatNotifications.cancel(g.app, e.conversationId)
                }
            }
        }
        ensureRunning()
    }

    fun onSignedOut() {
        eventsJob?.cancel()
        backgroundJob?.cancel()
        _store.value?.clear()
        _store.value = null
        ChatNotifications.cancelAll(g.app)
    }

    /** The app came to the front or left it (from the activity lifecycle). */
    fun onForeground(visible: Boolean) {
        foreground = visible
        val st = _store.value ?: return
        backgroundJob?.cancel()
        if (visible) {
            st.setIdle(false)
            ensureRunning()
            return
        }
        // Not looking at a chat any more: new messages notify again.
        st.focused = null
        backgroundJob = scope.launch {
            delay(if (g.settings.receiveCalls) IDLE_AFTER_MS else CLOSE_AFTER_MS)
            if (g.settings.receiveCalls) {
                st.setIdle(true)
            } else {
                // Nothing keeps this app reachable in the background: close the stream (shows offline).
                st.stop()
            }
        }
    }

    private fun ensureRunning() {
        val st = _store.value ?: return
        if (!st.running && (foreground || g.settings.receiveCalls)) st.start()
    }

    /** "Receive calls in the background" was switched; the stream follows it. */
    fun onBackgroundModeChanged() {
        if (!foreground) onForeground(false) else ensureRunning()
    }

    companion object {
        const val IDLE_AFTER_MS = 5 * 60_000L
        const val CLOSE_AFTER_MS = 60_000L
    }
}
