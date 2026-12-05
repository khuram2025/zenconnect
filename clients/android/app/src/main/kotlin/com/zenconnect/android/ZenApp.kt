package com.zenconnect.android

import android.app.Application
import android.content.Context
import com.zenconnect.android.data.SessionManager
import com.zenconnect.android.data.Settings
import com.zenconnect.android.phone.Notifications
import com.zenconnect.android.phone.PhoneController
import com.zenconnect.core.TrustStore
import okhttp3.OkHttpClient

class ZenApp : Application() {
    lateinit var graph: AppGraph
        private set

    /** Activities started and not stopped; > 0 means the user is looking at the app. */
    @Volatile var visibleActivities = 0
        private set

    override fun onCreate() {
        super.onCreate()
        registerActivityLifecycleCallbacks(object : ActivityLifecycleCallbacks {
            override fun onActivityStarted(a: android.app.Activity) { visibleActivities++ }
            override fun onActivityStopped(a: android.app.Activity) { visibleActivities = (visibleActivities - 1).coerceAtLeast(0) }
            override fun onActivityCreated(a: android.app.Activity, b: android.os.Bundle?) {}
            override fun onActivityResumed(a: android.app.Activity) {}
            override fun onActivityPaused(a: android.app.Activity) {}
            override fun onActivitySaveInstanceState(a: android.app.Activity, b: android.os.Bundle) {}
            override fun onActivityDestroyed(a: android.app.Activity) {}
        })
        graph = AppGraph(this)
        Notifications.createChannels(this)
        graph.sessions.resume()
    }
}

/** The app's few long-lived objects, made once per process. */
class AppGraph(val app: Application) {
    val settings = Settings(app)
    val http: OkHttpClient
    val sessions: SessionManager
    val phone: PhoneController

    init {
        TrustStore.setTrusted(settings.trustedCas)
        http = TrustStore.client(OkHttpClient())
        phone = PhoneController(app, this)
        sessions = SessionManager(this)
    }
}

val Context.graph: AppGraph get() = (applicationContext as ZenApp).graph
