package com.zenconnect.android.telecom

import android.content.ComponentName
import android.content.Context
import android.net.Uri
import android.os.Bundle
import android.telecom.CallAudioState
import android.telecom.Connection
import android.telecom.ConnectionRequest
import android.telecom.ConnectionService
import android.telecom.DisconnectCause
import android.telecom.PhoneAccount
import android.telecom.PhoneAccountHandle
import android.telecom.TelecomManager
import android.util.Log
import com.zenconnect.android.graph
import com.zenconnect.sip.CallInfo
import com.zenconnect.sip.EndResult
import java.util.concurrent.ConcurrentHashMap

/**
 * Self-managed Telecom integration: the system knows about our calls, so a cellular call and a
 * ZenConnect call don't collide, Bluetooth headsets and car kits answer and hang up, and Telecom
 * routes audio. If Telecom refuses (old or locked-down devices), the app still rings and talks on its own.
 */
object TelecomBridge {
    private const val TAG = "ZenTelecom"
    private const val EXTRA_CALL_ID = "zc_call_id"
    private val connections = ConcurrentHashMap<String, ZenConnection>()
    private val pending = ConcurrentHashMap<String, CallInfo>()
    @Volatile private var registered = false
    @Volatile var current: ZenConnection? = null
        private set

    /** True while Telecom owns audio routing for the current call. */
    val handlesAudio: Boolean get() = current != null

    private fun handle(ctx: Context) = PhoneAccountHandle(ComponentName(ctx, ZenConnectionService::class.java), "zenconnect")

    fun register(ctx: Context) {
        if (registered) return
        try {
            val tm = ctx.getSystemService(TelecomManager::class.java) ?: return
            val account = PhoneAccount.builder(handle(ctx), "ZenConnect")
                .setCapabilities(PhoneAccount.CAPABILITY_SELF_MANAGED)
                .addSupportedUriScheme(PhoneAccount.SCHEME_SIP)
                .addSupportedUriScheme(PhoneAccount.SCHEME_TEL)
                .build()
            tm.registerPhoneAccount(account)
            registered = true
        } catch (e: Exception) {
            Log.w(TAG, "phone account not registered: ${e.message}")
        }
    }

    fun reportIncoming(ctx: Context, c: CallInfo): Boolean {
        register(ctx)
        if (!registered) return false
        return try {
            val tm = ctx.getSystemService(TelecomManager::class.java) ?: return false
            if (!tm.isIncomingCallPermitted(handle(ctx))) return false
            pending[c.id] = c
            tm.addNewIncomingCall(handle(ctx), Bundle().apply { putString(EXTRA_CALL_ID, c.id) })
            true
        } catch (e: Exception) {
            Log.w(TAG, "addNewIncomingCall: ${e.message}")
            pending.remove(c.id)
            false
        }
    }

    fun reportOutgoing(ctx: Context, c: CallInfo): Boolean {
        register(ctx)
        if (!registered) return false
        return try {
            val tm = ctx.getSystemService(TelecomManager::class.java) ?: return false
            if (!tm.isOutgoingCallPermitted(handle(ctx))) return false
            pending[c.id] = c
            tm.placeCall(Uri.fromParts(PhoneAccount.SCHEME_SIP, c.peer, null), Bundle().apply {
                putParcelable(TelecomManager.EXTRA_PHONE_ACCOUNT_HANDLE, handle(ctx))
                putBundle(TelecomManager.EXTRA_OUTGOING_CALL_EXTRAS, Bundle().apply { putString(EXTRA_CALL_ID, c.id) })
            })
            true
        } catch (e: SecurityException) {
            Log.w(TAG, "placeCall: ${e.message}")
            pending.remove(c.id)
            false
        } catch (e: Exception) {
            Log.w(TAG, "placeCall: ${e.message}")
            pending.remove(c.id)
            false
        }
    }

    internal fun create(ctx: Context, request: ConnectionRequest, incoming: Boolean): Connection {
        val id = request.extras?.getString(EXTRA_CALL_ID) ?: request.extras?.getBundle(TelecomManager.EXTRA_OUTGOING_CALL_EXTRAS)?.getString(EXTRA_CALL_ID)
        val info = id?.let { pending.remove(it) }
        val phone = ctx.graph.phone
        val live = phone.call.value
        if (info == null || live == null || live.id != info.id) {
            // The call ended before Telecom asked for it.
            return Connection.createFailedConnection(DisconnectCause(DisconnectCause.LOCAL))
        }
        val conn = ZenConnection(ctx.applicationContext, info.id)
        conn.connectionProperties = Connection.PROPERTY_SELF_MANAGED
        conn.connectionCapabilities = Connection.CAPABILITY_HOLD or Connection.CAPABILITY_SUPPORT_HOLD or Connection.CAPABILITY_MUTE
        conn.audioModeIsVoip = true
        conn.setAddress(Uri.fromParts(PhoneAccount.SCHEME_SIP, info.peer, null), TelecomManager.PRESENTATION_ALLOWED)
        info.peerName?.let { conn.setCallerDisplayName(it, TelecomManager.PRESENTATION_ALLOWED) }
        if (incoming) conn.setRinging() else conn.setDialing()
        connections[info.id] = conn
        current = conn
        return conn
    }

    internal fun failed(id: String?) {
        id?.let { pending.remove(it) }
    }

    fun setActive(id: String) {
        connections[id]?.let { if (it.state != Connection.STATE_ACTIVE && it.state != Connection.STATE_HOLDING) it.setActive() }
    }

    fun setHeld(id: String, held: Boolean) {
        val c = connections[id] ?: return
        if (held && c.state == Connection.STATE_ACTIVE) c.setOnHold()
        else if (!held && c.state == Connection.STATE_HOLDING) c.setActive()
    }

    fun disconnect(info: CallInfo) {
        pending.remove(info.id)
        val c = connections.remove(info.id) ?: return
        val cause = when (info.result) {
            EndResult.MISSED -> DisconnectCause(DisconnectCause.MISSED)
            EndResult.DECLINED -> DisconnectCause(if (info.direction == com.zenconnect.sip.Direction.INCOMING) DisconnectCause.REJECTED else DisconnectCause.REMOTE)
            EndResult.BUSY -> DisconnectCause(DisconnectCause.BUSY)
            EndResult.FAILED -> DisconnectCause(DisconnectCause.ERROR, info.reason)
            EndResult.CANCELLED -> DisconnectCause(DisconnectCause.CANCELED)
            else -> DisconnectCause(DisconnectCause.LOCAL)
        }
        c.setDisconnected(cause)
        c.destroy()
        if (current === c) current = null
    }

    /** Speaker through Telecom; false when there is no Telecom call (caller then routes itself). */
    @Suppress("DEPRECATION")
    fun setSpeaker(on: Boolean): Boolean {
        val c = current ?: return false
        val state = c.callAudioState
        val route = if (on) CallAudioState.ROUTE_SPEAKER else {
            val mask = state?.supportedRouteMask ?: CallAudioState.ROUTE_EARPIECE
            when {
                mask and CallAudioState.ROUTE_BLUETOOTH != 0 && state?.route == CallAudioState.ROUTE_BLUETOOTH -> CallAudioState.ROUTE_BLUETOOTH
                mask and CallAudioState.ROUTE_WIRED_HEADSET != 0 -> CallAudioState.ROUTE_WIRED_HEADSET
                else -> CallAudioState.ROUTE_EARPIECE
            }
        }
        c.setAudioRoute(route)
        return true
    }
}

class ZenConnection(private val ctx: Context, val callId: String) : Connection() {
    private val phone get() = ctx.graph.phone

    override fun onShowIncomingCallUi() = phone.showIncomingUi()
    override fun onAnswer() = phone.answer()
    override fun onAnswer(videoState: Int) = phone.answer()
    override fun onReject() = phone.decline()
    override fun onDisconnect() = phone.hangup()
    override fun onAbort() = phone.hangup()
    override fun onHold() = phone.setHold(true)
    override fun onUnhold() = phone.setHold(false)
    override fun onPlayDtmfTone(c: Char) = phone.dtmf(c)

    @Deprecated("Deprecated in Java")
    override fun onCallAudioStateChanged(state: CallAudioState?) {
        state ?: return
        phone.onAudioRoute(state.route == CallAudioState.ROUTE_SPEAKER)
    }
}

class ZenConnectionService : ConnectionService() {
    override fun onCreateIncomingConnection(account: PhoneAccountHandle?, request: ConnectionRequest): Connection =
        TelecomBridge.create(this, request, incoming = true)

    override fun onCreateOutgoingConnection(account: PhoneAccountHandle?, request: ConnectionRequest): Connection =
        TelecomBridge.create(this, request, incoming = false)

    override fun onCreateIncomingConnectionFailed(account: PhoneAccountHandle?, request: ConnectionRequest?) {
        // Telecom can't take the call (e.g. an emergency call is in progress): the app keeps ringing on its own.
        TelecomBridge.failed(request?.extras?.getString("zc_call_id"))
    }

    override fun onCreateOutgoingConnectionFailed(account: PhoneAccountHandle?, request: ConnectionRequest?) {
        TelecomBridge.failed(request?.extras?.getBundle(TelecomManager.EXTRA_OUTGOING_CALL_EXTRAS)?.getString("zc_call_id"))
    }
}
