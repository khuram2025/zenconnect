package com.zenconnect.android.phone

import android.Manifest
import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import androidx.core.content.ContextCompat
import com.zenconnect.android.R
import com.zenconnect.android.ui.CallActivity
import com.zenconnect.android.ui.MainActivity
import com.zenconnect.core.CallLogEntry
import com.zenconnect.sip.CallInfo
import com.zenconnect.sip.CallState
import com.zenconnect.sip.Direction

object Notifications {
    const val CH_INCOMING = "incoming_calls"
    const val CH_ONGOING = "ongoing_calls"
    const val CH_STATUS = "phone_status"
    const val CH_MISSED = "missed_calls"
    const val ID_SERVICE = 1
    const val ID_INCOMING = 2
    const val ID_MISSED = 3

    fun createChannels(ctx: Context) {
        val nm = ctx.getSystemService(NotificationManager::class.java) ?: return
        nm.createNotificationChannels(
            listOf(
                // The app plays the ringtone itself (it must, as a self-managed calling app), so the channel is silent.
                NotificationChannel(CH_INCOMING, ctx.getString(R.string.channel_incoming), NotificationManager.IMPORTANCE_HIGH).apply {
                    setSound(null, null)
                    enableVibration(false)
                    lockscreenVisibility = android.app.Notification.VISIBILITY_PUBLIC
                },
                NotificationChannel(CH_ONGOING, ctx.getString(R.string.channel_ongoing), NotificationManager.IMPORTANCE_DEFAULT).apply {
                    setSound(null, null)
                    enableVibration(false)
                },
                NotificationChannel(CH_STATUS, ctx.getString(R.string.channel_status), NotificationManager.IMPORTANCE_MIN).apply { setShowBadge(false) },
                NotificationChannel(CH_MISSED, ctx.getString(R.string.channel_missed), NotificationManager.IMPORTANCE_DEFAULT),
            ),
        )
    }

    private fun flags() = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE

    private fun callScreen(ctx: Context, action: String? = null, req: Int = 10): PendingIntent =
        PendingIntent.getActivity(ctx, req, Intent(ctx, CallActivity::class.java).setAction(action).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), flags())

    private fun broadcast(ctx: Context, action: String, req: Int): PendingIntent =
        PendingIntent.getBroadcast(ctx, req, Intent(ctx, CallActionReceiver::class.java).setAction(action), flags())

    private fun mainScreen(ctx: Context, tab: String? = null): PendingIntent =
        PendingIntent.getActivity(ctx, 20 + (tab?.hashCode() ?: 0) % 50, Intent(ctx, MainActivity::class.java).putExtra(MainActivity.EXTRA_TAB, tab).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), flags())

    private fun person(c: CallInfo) = Person.Builder().setName(c.peerName ?: c.peer).setImportant(true).build()

    private fun canPost(ctx: Context) = Build.VERSION.SDK_INT < 33 ||
        ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    @SuppressLint("MissingPermission") // canPost() checks POST_NOTIFICATIONS
    fun showIncoming(ctx: Context, c: CallInfo) {
        if (!canPost(ctx)) {
            // No notification permission: open the call screen directly (works while the app is in front).
            runCatching { callScreen(ctx).send() }
            return
        }
        val n = NotificationCompat.Builder(ctx, CH_INCOMING)
            .setSmallIcon(R.drawable.ic_stat_phone)
            .setContentTitle(c.peerName ?: c.peer)
            .setContentText(if (c.peerName != null) "Incoming call · ${c.peer}" else "Incoming call")
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setOngoing(true)
            .setAutoCancel(false)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setFullScreenIntent(callScreen(ctx, null, 11), true)
            .setContentIntent(callScreen(ctx, null, 12))
            .setStyle(NotificationCompat.CallStyle.forIncomingCall(person(c), broadcast(ctx, CallActionReceiver.DECLINE, 13), callScreen(ctx, CallActivity.ACTION_ANSWER, 14)))
            .build()
        NotificationManagerCompat.from(ctx).notify(ID_INCOMING, n)
    }

    /** The foreground service's notification during a call. */
    fun ongoing(ctx: Context, c: CallInfo): android.app.Notification {
        val text = when (c.state) {
            CallState.DIALING -> "Calling…"
            CallState.RINGING_OUT -> "Ringing…"
            CallState.CONNECTING -> "Connecting…"
            else -> if (c.held) "On hold" else if (c.direction == Direction.INCOMING) "Incoming call" else "Outgoing call"
        }
        return NotificationCompat.Builder(ctx, CH_ONGOING)
            .setSmallIcon(R.drawable.ic_stat_phone)
            .setContentTitle(c.peerName ?: c.peer)
            .setContentText(text)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setOngoing(true)
            .setSilent(true)
            .setUsesChronometer(c.answeredAt != null)
            .setWhen(c.answeredAt ?: System.currentTimeMillis())
            .setContentIntent(callScreen(ctx, null, 15))
            .setStyle(NotificationCompat.CallStyle.forOngoingCall(person(c), broadcast(ctx, CallActionReceiver.HANGUP, 16)))
            .build()
    }

    fun showOngoing(ctx: Context, c: CallInfo) {
        NotificationManagerCompat.from(ctx).cancel(ID_INCOMING)
        PhoneService.update(ctx)
    }

    /** The foreground service's notification when idle. */
    fun status(ctx: Context, title: String, text: String): android.app.Notification =
        NotificationCompat.Builder(ctx, CH_STATUS)
            .setSmallIcon(R.drawable.ic_stat_phone)
            .setContentTitle(title)
            .setContentText(text)
            .setOngoing(true)
            .setSilent(true)
            .setShowWhen(false)
            .setContentIntent(mainScreen(ctx))
            .build()

    fun cancelCall(ctx: Context) {
        NotificationManagerCompat.from(ctx).cancel(ID_INCOMING)
    }

    @SuppressLint("MissingPermission") // canPost() checks POST_NOTIFICATIONS
    fun showMissed(ctx: Context, e: CallLogEntry, count: Int) {
        if (!canPost(ctx)) return
        val n = NotificationCompat.Builder(ctx, CH_MISSED)
            .setSmallIcon(R.drawable.ic_stat_phone)
            .setContentTitle(if (count > 1) "$count missed calls" else "Missed call")
            .setContentText(e.peerName?.let { "$it · ${e.peer}" } ?: e.peer)
            .setCategory(NotificationCompat.CATEGORY_MISSED_CALL)
            .setAutoCancel(true)
            .setContentIntent(mainScreen(ctx, "recents"))
            .addAction(0, "Call back", PendingIntent.getActivity(ctx, 30, Intent(ctx, MainActivity::class.java).putExtra(MainActivity.EXTRA_DIAL, e.peer).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), flags()))
            .build()
        NotificationManagerCompat.from(ctx).notify(ID_MISSED, n)
    }

    fun cancelMissed(ctx: Context) = NotificationManagerCompat.from(ctx).cancel(ID_MISSED)

    /** Self-managed calls need the full-screen intent permission (Android 14+) to show over the lock screen. */
    fun canUseFullScreen(ctx: Context): Boolean =
        Build.VERSION.SDK_INT < 34 || ctx.getSystemService(NotificationManager::class.java)?.canUseFullScreenIntent() == true
}
