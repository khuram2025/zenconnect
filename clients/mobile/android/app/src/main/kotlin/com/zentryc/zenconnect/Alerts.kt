package com.zentryc.zenconnect

import android.app.*
import android.content.*
import android.graphics.Color
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.os.Build

object Alerts {
    const val SERVICE=501
    const val RING=502
    const val MISSED=503
    const val CALLS="zen.call.v1"
    private const val PRESENCE="zen.line.v1"
    private const val HISTORY="zen.missed.v1"
    private const val immutable=PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT

    fun channels(ctx:Context) {
        if(Build.VERSION.SDK_INT<26)return
        val ring=NotificationChannel(CALLS,"Incoming calls", NotificationManager.IMPORTANCE_HIGH).apply{
            description="Ringing and answer controls for your extension"
            lockscreenVisibility=Notification.VISIBILITY_PRIVATE
            enableVibration(true)
            setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE),AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build())
        }
        val line=NotificationChannel(PRESENCE,"Phone connection",NotificationManager.IMPORTANCE_LOW).apply{
            description="Shows when your extension can receive calls"
            setSound(null,null)
            setShowBadge(false)
        }
        val history=NotificationChannel(HISTORY,"Missed calls",NotificationManager.IMPORTANCE_DEFAULT)
        ctx.getSystemService(NotificationManager::class.java).createNotificationChannels(listOf(ring,line,history))
    }
    private fun open(app:ZenApplication,what:String):PendingIntent{
        val i=Intent(app,MainActivity::class.java).apply{
            action="com.zentryc.zenconnect."+what
            flags=Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra("session",app.session)
        }
        val options=if(Build.VERSION.SDK_INT>=35) ActivityOptions.makeBasic()
            .setPendingIntentCreatorBackgroundActivityStartMode(ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOWED).toBundle() else null
        return PendingIntent.getActivity(app,(what+app.session).hashCode(),i,immutable,options)
    }
    private fun stop(app:ZenApplication,action:String)=PendingIntent.getBroadcast(app,(action+app.session).hashCode(),
        Intent(app,CallReceiver::class.java).setAction(action).putExtra("session",app.session),immutable)
    @Suppress("DEPRECATION")
    private fun builder(app:ZenApplication,channel:String)=(if(Build.VERSION.SDK_INT>=26) Notification.Builder(app,channel) else Notification.Builder(app))
        .setSmallIcon(R.drawable.ic_line).setColor(Color.rgb(15,95,190)).setVisibility(Notification.VISIBILITY_PRIVATE)
    private fun person(app:ZenApplication)=Person.Builder().setName(app.caller).setImportant(true).build()
    @Suppress("DEPRECATION")
    fun incoming(app:ZenApplication){
        val answer=open(app,"answer")
        val show=open(app,"ring")
        val decline=stop(app,"decline")
        val b=builder(app,CALLS).setContentTitle(app.caller).setContentText("Incoming call")
            .setCategory(Notification.CATEGORY_CALL).setOngoing(true).setOnlyAlertOnce(true)
            .setContentIntent(show).setPriority(Notification.PRIORITY_MAX)
        if(app.fullScreen)b.setFullScreenIntent(show,true)
        if(Build.VERSION.SDK_INT>=31)b.setStyle(Notification.CallStyle.forIncomingCall(person(app),decline,answer))
        else b.addAction(android.R.drawable.ic_menu_close_clear_cancel,"Decline",decline).addAction(android.R.drawable.sym_action_call,"Answer",answer)
        if(Build.VERSION.SDK_INT<26)b.setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE),AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE).build())
        val n=b.build()
        n.flags=n.flags or Notification.FLAG_INSISTENT
        app.getSystemService(NotificationManager::class.java).notify(RING,n)
    }
    @Suppress("DEPRECATION")
    fun line(app:ZenApplication):Notification{
        val b=builder(app,PRESENCE).setOngoing(true).setContentIntent(open(app,"open")).setOnlyAlertOnce(true)
            .setShowWhen(false).setCategory(Notification.CATEGORY_SERVICE)
        if(app.state=="active"){
            val end=stop(app,"end")
            b.setContentTitle(app.caller).setContentText("Call in progress").setCategory(Notification.CATEGORY_CALL)
            if(Build.VERSION.SDK_INT>=31)b.setStyle(Notification.CallStyle.forOngoingCall(person(app),end))
            else b.addAction(android.R.drawable.ic_menu_close_clear_cancel,"End call",end)
        } else {
            b.setContentTitle(if(app.registered)"ZenConnect is ready" else "ZenConnect is reconnecting")
                .setContentText(if(app.registered)"Receiving calls in the background" else "Waiting for phone registration")
        }
        return b.build()
    }
    fun missed(app:ZenApplication){
        val n=builder(app,HISTORY).setContentTitle("Missed call").setContentText(app.caller)
            .setContentIntent(open(app,"open")).setAutoCancel(true).build()
        app.getSystemService(NotificationManager::class.java).notify(MISSED,n)
    }
}