package com.zenconnect.android.phone

import android.content.Context
import android.content.Intent
import android.media.AudioManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.util.Log
import com.zenconnect.android.AppGraph
import com.zenconnect.android.data.AuthState
import com.zenconnect.android.media.Quality
import com.zenconnect.android.media.WebRtcEngine
import com.zenconnect.android.telecom.TelecomBridge
import com.zenconnect.android.ui.CallActivity
import com.zenconnect.core.ApiException
import com.zenconnect.core.CallLog
import com.zenconnect.core.CallLogEntry
import com.zenconnect.core.cleanDialString
import com.zenconnect.sip.Call
import com.zenconnect.sip.CallInfo
import com.zenconnect.sip.CallState
import com.zenconnect.sip.RegState
import com.zenconnect.sip.Registration
import com.zenconnect.sip.SipAccount
import com.zenconnect.sip.TransferResult
import com.zenconnect.sip.UaListener
import com.zenconnect.sip.UserAgent
import com.zenconnect.sip.WebSocketTransport
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.io.File

/**
 * The phone: one SIP registration for the signed-in user's own extension, at most one call,
 * the call log, and the Android pieces around a call (Telecom, notifications, ringing, audio).
 * Everything the UI shows comes from the StateFlows here.
 */
class PhoneController(private val app: Context, private val g: AppGraph) {
    private val main = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    private val _registration = MutableStateFlow(Registration(RegState.OFF))
    val registration: StateFlow<Registration> = _registration
    private val _call = MutableStateFlow<CallInfo?>(null)
    val call: StateFlow<CallInfo?> = _call
    private val _quality = MutableStateFlow<Quality?>(null)
    val quality: StateFlow<Quality?> = _quality
    private val _log = MutableStateFlow<List<CallLogEntry>>(emptyList())
    val log: StateFlow<List<CallLogEntry>> = _log
    private val _missed = MutableStateFlow(0)
    val missed: StateFlow<Int> = _missed
    private val _speaker = MutableStateFlow(false)
    val speaker: StateFlow<Boolean> = _speaker
    private val _extension = MutableStateFlow<String?>(null)
    val extension: StateFlow<String?> = _extension
    /** Why the phone can't run (no extension linked, API error); null when fine. */
    private val _problem = MutableStateFlow<String?>(null)
    val problem: StateFlow<String?> = _problem
    /** The last call that ended, for a short "call ended" note in the UI. */
    private val _lastEnded = MutableStateFlow<CallInfo?>(null)
    val lastEnded: StateFlow<CallInfo?> = _lastEnded

    val engine: WebRtcEngine by lazy { WebRtcEngine(app) }
    private val ringer = Ringer(app)
    private val audio = app.getSystemService(AudioManager::class.java)

    private var ua: UserAgent? = null
    private var current: Call? = null
    private var callLog: CallLog? = null
    private var startJob: Job? = null
    private var qualityJob: Job? = null
    private var authRetried = false
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    @Volatile var sipTrace: ((Boolean, String) -> Unit)? = null

    val isRunning: Boolean get() = ua != null || startJob?.isActive == true

    // -------------------------------------------------------------------------------- lifecycle

    /** Fetches the SIP login for the user's extension and registers. Safe to call again. */
    fun start() {
        if (isRunning) return
        val st = g.sessions.state.value as? AuthState.SignedIn ?: return
        val api = g.sessions.api ?: return
        _problem.value = null
        _registration.value = Registration(RegState.CONNECTING)
        PhoneService.start(app)
        startJob = main.launch {
            val login = try {
                api.sipLogin(st.session.tenant.id)
            } catch (e: ApiException) {
                Log.w(TAG, "SIP login failed: ${e.status} ${e.message}")
                if (e.unauthorized) g.sessions.onUnauthorized()
                _problem.value = e.message
                _registration.value = Registration(RegState.FAILED, e.message)
                // Retry in a while unless it's a "you have no extension" answer.
                if (e.status == 0 || e.status >= 500) {
                    delay(30_000)
                    startJob = null
                    if (ua == null) start()
                } else PhoneService.stop(app)
                return@launch
            }
            val account = SipAccount(
                extension = login.extension,
                domain = login.sipDomain,
                ha1 = login.ha1,
                displayName = login.displayName,
                wssUrl = login.wssUrl ?: api.defaultWssUrl(),
                userAgent = "ZenConnect-Android/${com.zenconnect.android.BuildConfig.VERSION_NAME}",
            )
            _extension.value = account.extension
            Log.i(TAG, "registering ${account.extension}@${account.domain} via ${account.wssUrl}")
            val logFile = File(app.filesDir, "calls-${st.session.tenant.id}-${account.extension}.json")
            callLog = CallLog(logFile).also { publishLog(it) }
            val wsClient = WebSocketTransport.client(g.http)
            val agent = UserAgent(account, { WebSocketTransport(account.wssUrl, wsClient) }, engine, Listener())
            ua = agent
            agent.start()
            watchNetwork()
            TelecomBridge.register(app)
        }
    }

    /** Unregisters and stops the background service (sign out, or "receive calls" switched off). */
    suspend fun stop() {
        startJob?.cancel()
        startJob = null
        unwatchNetwork()
        val a = ua
        ua = null
        current = null
        a?.shutdown()
        ringer.stop()
        _registration.value = Registration(RegState.OFF)
        _call.value = null
        _extension.value = null
        PhoneService.stop(app)
        Notifications.cancelCall(app)
    }

    fun retry() {
        main.launch {
            if (ua == null) {
                startJob?.cancel()
                startJob = null
                start()
            } else ua?.reconnectNow()
        }
    }

    fun retryIfOffline() {
        if (_registration.value.state == RegState.FAILED) retry()
    }

    private fun watchNetwork() {
        if (networkCallback != null) return
        val cm = app.getSystemService(ConnectivityManager::class.java) ?: return
        var lastNetwork: Network? = null
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                // Wi-Fi <-> mobile: the old socket is dead or about to be; connect again on the new network.
                if (lastNetwork != null && lastNetwork != network) ua?.reconnectNow()
                lastNetwork = network
            }
            override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
                if (_registration.value.state == RegState.FAILED && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) ua?.reconnectNow()
            }
        }
        runCatching { cm.registerDefaultNetworkCallback(cb) }.onSuccess { networkCallback = cb }
    }

    private fun unwatchNetwork() {
        val cb = networkCallback ?: return
        networkCallback = null
        runCatching { app.getSystemService(ConnectivityManager::class.java)?.unregisterNetworkCallback(cb) }
    }

    // -------------------------------------------------------------------------------- SIP events

    private inner class Listener : UaListener {
        override fun onRegistration(reg: Registration) {
            Log.i(TAG, "registration $reg")
            main.launch {
                _registration.value = reg
                if (reg.state == RegState.REGISTERED) authRetried = false
                // The extension's password may have been reset: fetch the login again once.
                if (reg.authFailed && !authRetried) {
                    authRetried = true
                    val old = ua
                    ua = null
                    old?.shutdown()
                    start()
                }
            }
        }

        override fun onIncomingCall(call: Call) {
            main.launch { onIncoming(call) }
        }

        override fun onCallChanged(call: Call) {
            val info = call.info
            main.launch { onChanged(call, info) }
        }

        override fun onTrace(outgoing: Boolean, text: String) {
            sipTrace?.invoke(outgoing, text)
        }
    }

    private fun onIncoming(c: Call) {
        if (current != null && current !== c) return
        current = c
        _call.value = c.info
        val telecom = TelecomBridge.reportIncoming(app, c.info)
        if (!telecom) Log.i(TAG, "Telecom did not take the incoming call; ringing on our own")
        ringer.ring()
        Notifications.showIncoming(app, c.info)
        PhoneService.update(app)
        // In front: open the call screen straight away (in the background the full-screen notification does it).
        if ((app as? com.zenconnect.android.ZenApp)?.visibleActivities ?: 0 > 0) showCallScreen()
    }

    private fun onChanged(c: Call, info: CallInfo) {
        if (info.state == CallState.ENDED) {
            if (current === c || current == null) onEnded(c, info)
            else callLog?.add(CallLogEntry.from(info))?.also { publishLog(callLog!!) } // a busy-rejected second caller
            return
        }
        if (current !== c) return
        _call.value = info
        when (info.state) {
            CallState.RINGING_OUT -> if (info.earlyMedia) ringer.stop() else ringer.ringback()
            CallState.CONNECTING, CallState.TALKING -> {
                ringer.stop()
                if (info.state == CallState.TALKING) {
                    startAudio()
                    TelecomBridge.setActive(info.id)
                    TelecomBridge.setHeld(info.id, info.held)
                    startQuality()
                }
                Notifications.showOngoing(app, info)
                PhoneService.update(app)
            }
            else -> Unit
        }
    }

    private fun onEnded(c: Call, info: CallInfo) {
        current = null
        ringer.stop()
        qualityJob?.cancel()
        _quality.value = null
        _call.value = null
        _lastEnded.value = info
        stopAudio()
        TelecomBridge.disconnect(info)
        Notifications.cancelCall(app)
        val log = callLog
        if (log != null) {
            val e = CallLogEntry.from(info)
            log.add(e)
            publishLog(log)
            if (e.missed) Notifications.showMissed(app, e, log.unseenMissed)
        }
        PhoneService.update(app)
    }

    private fun startQuality() {
        if (qualityJob?.isActive == true) return
        qualityJob = main.launch {
            while (isActive) {
                val q = runCatching { engine.current?.quality() }.getOrNull()
                if (current != null) _quality.value = q
                delay(2000)
            }
        }
    }

    private fun publishLog(l: CallLog) {
        _log.value = l.entries
        _missed.value = l.unseenMissed
    }

    // -------------------------------------------------------------------------------- audio

    private fun startAudio() {
        try {
            audio?.mode = AudioManager.MODE_IN_COMMUNICATION
        } catch (_: Exception) {
        }
        applySpeaker(_speaker.value)
    }

    private fun stopAudio() {
        _speaker.value = false
        try {
            if (!TelecomBridge.handlesAudio) AudioRoutes.setSpeaker(audio, false)
            audio?.mode = AudioManager.MODE_NORMAL
        } catch (_: Exception) {
        }
    }

    private fun applySpeaker(on: Boolean) {
        if (!TelecomBridge.setSpeaker(on)) AudioRoutes.setSpeaker(audio, on)
    }

    /** Telecom reports where audio goes (speaker, earpiece, Bluetooth). */
    fun onAudioRoute(speakerOn: Boolean) {
        _speaker.value = speakerOn
    }

    // -------------------------------------------------------------------------------- controls

    /** Starts a call; returns why it can't, or null. */
    fun dial(number: String): String? {
        val n = cleanDialString(number)
        if (n.isEmpty()) return "Type a number first"
        val a = ua ?: return _problem.value ?: "The phone is not connected"
        if (current != null) return "Finish the current call first"
        if (_registration.value.state != RegState.REGISTERED) return _registration.value.reason ?: "The phone is still connecting"
        val c = a.call(n)
        current = c
        _call.value = c.info
        TelecomBridge.reportOutgoing(app, c.info)
        Notifications.showOngoing(app, c.info)
        PhoneService.update(app)
        startAudio()
        ringer.ringback()
        showCallScreen()
        return null
    }

    fun answer() {
        val c = current ?: return
        ringer.stop()
        c.answer()
        showCallScreen()
    }

    fun decline() {
        ringer.stop()
        current?.decline()
    }

    fun hangup() {
        ringer.stop()
        current?.hangup()
    }

    fun setMuted(m: Boolean) {
        current?.setMuted(m)
    }

    fun setHold(h: Boolean) {
        current?.setHold(h)
    }

    fun setSpeaker(on: Boolean) {
        _speaker.value = on
        applySpeaker(on)
    }

    fun dtmf(digit: Char) {
        current?.sendDtmf(digit.toString())
        ringer.dtmfTone(digit)
    }

    fun transfer(target: String, onResult: (String?) -> Unit) {
        val c = current ?: return onResult("No call to transfer")
        val t = cleanDialString(target)
        if (t.isEmpty()) return onResult("Type the number to transfer to")
        c.transfer(t) { r -> main.launch { onResult(if (r is TransferResult.Refused) r.reason else null) } }
    }

    fun markMissedSeen() {
        val l = callLog ?: return
        l.markSeen()
        publishLog(l)
        Notifications.cancelMissed(app)
    }

    fun clearLog() {
        val l = callLog ?: return
        l.clear()
        publishLog(l)
    }

    fun showCallScreen() {
        app.startActivity(Intent(app, CallActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP))
    }

    /** Called by Telecom when it wants our incoming-call UI (self-managed calls draw their own). */
    fun showIncomingUi() {
        _call.value?.let { Notifications.showIncoming(app, it) }
    }

    companion object {
        const val TAG = "ZenPhone"
    }
}
