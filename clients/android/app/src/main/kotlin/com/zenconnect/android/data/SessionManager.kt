package com.zenconnect.android.data

import android.os.Build
import com.zenconnect.android.AppGraph
import com.zenconnect.core.AgentLive
import com.zenconnect.core.ApiException
import com.zenconnect.core.TrustStore
import com.zenconnect.core.ZenApi
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import java.security.cert.X509Certificate

sealed class AuthState {
    data object SignedOut : AuthState()
    data class SignedIn(val session: Session) : AuthState()
}

/** Sign-in, the stored session, and the agent's ACD state. */
class SessionManager(private val g: AppGraph) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val _state = MutableStateFlow<AuthState>(AuthState.SignedOut)
    val state: StateFlow<AuthState> = _state

    /** Why the user was signed out (shown on the sign-in screen). */
    val signedOutReason = MutableStateFlow<String?>(null)

    val agent = MutableStateFlow<AgentLive?>(null)
    /** null = not loaded; "" = loaded fine; otherwise why agent state is unavailable. */
    val agentProblem = MutableStateFlow<String?>(null)

    @Volatile var api: ZenApi? = null
        private set

    /** Restores the saved session at process start and brings the phone online. */
    fun resume() {
        val s = g.settings.session ?: return
        val t = g.settings.token ?: return
        api = runCatching { ZenApi(s.server, g.http, t) }.getOrNull() ?: return
        _state.value = AuthState.SignedIn(s)
        if (g.settings.receiveCalls) g.phone.start()
        g.collab.onSignedIn()
    }

    suspend fun signIn(server: String, email: String, password: String) {
        val a = ZenApi(server, g.http)
        val r = a.signIn(email, password, deviceName())
        val tenant = r.tenants.firstOrNull { it.id == r.user.tenantId } ?: r.tenants.firstOrNull()
            ?: throw ApiException(0, "no_tenant", "This account has no company to open. Platform administrators should use the web console.")
        val s = Session(a.base.toString(), r.user, tenant)
        g.settings.lastServer = server.trim()
        g.settings.lastEmail = email.trim()
        g.settings.token = r.accessToken
        g.settings.session = s
        api = a
        signedOutReason.value = null
        _state.value = AuthState.SignedIn(s)
        g.settings.receiveCalls = true
        g.phone.start()
        g.collab.onSignedIn()
        refreshAgent()
    }

    fun trust(cert: X509Certificate) {
        val pem = TrustStore.toPem(cert)
        val all = (g.settings.trustedCas + pem).distinct()
        g.settings.trustedCas = all
        TrustStore.setTrusted(all)
    }

    suspend fun signOut(reason: String? = null) {
        g.phone.stop()
        g.collab.onSignedOut()
        val a = api
        api = null
        if (reason == null) runCatching { a?.signOut() }
        g.settings.clearSession()
        agent.value = null
        agentProblem.value = null
        signedOutReason.value = reason
        _state.value = AuthState.SignedOut
    }

    /** Sign out from a button: runs in this manager's scope so leaving the screen cannot cut it short. */
    fun signOutFromUser() {
        scope.launch { signOut() }
    }

    /** Signs out locally when the server says the session is over (disabled user, revoked token). */
    fun onUnauthorized() {
        scope.launch { if (_state.value is AuthState.SignedIn) signOut("Your sign-in has ended. Sign in again.") }
    }

    private val tid: String? get() = (_state.value as? AuthState.SignedIn)?.session?.tenant?.id

    fun refreshAgent() {
        val a = api ?: return
        val t = tid ?: return
        scope.launch {
            try {
                agent.value = a.agentMe(t)
                agentProblem.value = ""
            } catch (e: ApiException) {
                if (e.unauthorized) return@launch onUnauthorized()
                agentProblem.value = if (e.status == 404) "You are not set up as a contact-center agent. Ask an admin to add you to a queue." else e.message
            }
        }
    }

    suspend fun setAgentState(state: String, reason: String? = null): String? {
        val a = api ?: return "Not signed in"
        val t = tid ?: return "Not signed in"
        return try {
            val r = a.setAgentState(t, state, reason)
            r.agent?.let { agent.value = it } ?: refreshAgent()
            if (r.pending) "You are on a call; the change applies when it ends." else null
        } catch (e: ApiException) {
            if (e.unauthorized) onUnauthorized()
            e.message
        }
    }

    private fun deviceName() = "${Build.MANUFACTURER} ${Build.MODEL}".trim().take(120)
}
