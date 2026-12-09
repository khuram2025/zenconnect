package com.zenconnect.android.phone

import android.Manifest
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.zenconnect.android.graph
import com.zenconnect.sip.RegState

/**
 * Keeps the process (and the SIP registration) alive so calls ring while the app is in the
 * background. There is no push service yet (no FCM project), so this foreground service is how
 * incoming calls reach the phone; its notification shows the phone's status.
 */
class PhoneService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
            stopSelf()
            return START_NOT_STICKY
        }
        refresh()
        return START_STICKY
    }

    private fun refresh() {
        val phone = graph.phone
        val call = phone.call.value
        val notification = if (call != null && call.state != com.zenconnect.sip.CallState.INCOMING) {
            Notifications.ongoing(this, call)
        } else {
            val reg = phone.registration.value
            val ext = phone.extension.value
            val title = if (ext != null) "Extension $ext" else "ZenConnect"
            val text = when (reg.state) {
                RegState.REGISTERED -> "Ready for calls"
                RegState.CONNECTING -> "Connecting…"
                RegState.FAILED -> reg.reason ?: "Offline"
                RegState.OFF -> phone.problem.value ?: "Offline"
            }
            Notifications.status(this, title, text)
        }
        val inCall = call != null && call.state != com.zenconnect.sip.CallState.INCOMING
        val mic = inCall && ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        val types = if (Build.VERSION.SDK_INT >= 30) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL or (if (mic) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0)
        } else 0
        try {
            ServiceCompat.startForeground(this, Notifications.ID_SERVICE, notification, types)
        } catch (e: Exception) {
            // Microphone type can be refused when started from the background; keep the phone-call type.
            Log.w(TAG, "startForeground($types) refused: ${e.message}")
            runCatching {
                ServiceCompat.startForeground(this, Notifications.ID_SERVICE, notification, if (Build.VERSION.SDK_INT >= 30) ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL else 0)
            }.onFailure { Log.w(TAG, "startForeground refused: ${it.message}") }
        }
    }

    companion object {
        private const val TAG = "ZenPhoneService"
        private const val ACTION_STOP = "stop"
        private const val ACTION_UPDATE = "update"

        fun start(ctx: Context) {
            try {
                ContextCompat.startForegroundService(ctx, Intent(ctx, PhoneService::class.java))
            } catch (e: Exception) {
                // Android 12+ refuses to start a foreground service from the background (e.g. after boot on 15).
                Log.w(TAG, "could not start: ${e.message}")
            }
        }

        fun update(ctx: Context) {
            try {
                ctx.startService(Intent(ctx, PhoneService::class.java).setAction(ACTION_UPDATE))
            } catch (_: Exception) {
            }
        }

        fun stop(ctx: Context) {
            try {
                ctx.startService(Intent(ctx, PhoneService::class.java).setAction(ACTION_STOP))
            } catch (_: Exception) {
                ctx.stopService(Intent(ctx, PhoneService::class.java))
            }
        }
    }
}
