package com.zentryc.zenconnect

import android.app.*
import android.content.*
import android.content.pm.PackageManager
import android.media.*
import android.net.*
import android.os.*
import android.provider.Settings
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.embedding.engine.dart.DartExecutor
import io.flutter.plugin.common.MethodChannel
import java.util.UUID

/** One SIP registration and one Flutter isolate across Activity lifecycles. */
class ZenApplication : Application() {
    private val prefs by lazy { getSharedPreferences("line", MODE_PRIVATE) }
    private val nm by lazy { getSystemService(NotificationManager::class.java) }
    val main = Handler(Looper.getMainLooper())
    var activity: MainActivity? = null
    var service: LineService? = null
    var visible = false
    var state = "idle"
        private set
    var session = ""
        private set
    var caller = ""
        private set
    var registered = false
        private set
    var background: Boolean
        get() = prefs.getBoolean("enabled", false)
        set(v) { prefs.edit().putBoolean("enabled",v).apply() }
    private var ringing: Ringtone? = null
    private var wake: PowerManager.WakeLock? = null
    private lateinit var bridge: MethodChannel
    private var engine: FlutterEngine? = null
    val notifications get() = nm.areNotificationsEnabled() &&
        (Build.VERSION.SDK_INT < 26 || (nm.getNotificationChannel(Alerts.CALLS)?.importance ?: 4) != 0)
    val fullScreen get() = Build.VERSION.SDK_INT < 34 || nm.canUseFullScreenIntent()
    val mic get() = checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    override fun onCreate() {
        super.onCreate()
        Alerts.channels(this)
        val manager = getSystemService(ConnectivityManager::class.java)
        manager.registerDefaultNetworkCallback(object: ConnectivityManager.NetworkCallback() {
            private var last: Network? = null
            override fun onAvailable(n: Network) {
                val changed = last != null && last != n
                last = n
                if (changed) main.postDelayed({ signal("network") },1200)
            }
        })
    }
    fun flutter(): FlutterEngine {
        engine?.let { return it }
        val e = FlutterEngine(this)
        engine = e
        bridge = MethodChannel(e.dartExecutor.binaryMessenger,"zenconnect/line")
        bridge.setMethodCallHandler { call, result ->
            when(call.method) {
                "settings" -> result.success(settings())
                "enable" -> {
                    val ok = mic && notifications && visible
                    if(ok) {
                        background=true
                        if(!startLine()) background=false
                    }
                    result.success(ok && background)
                }
                "disable", "logout" -> {
                    background=false
                    if(call.method=="logout") {
                        registered=false
                        transition("idle","",false)
                        nm.cancel(Alerts.MISSED)
                    }
                    if(state=="idle") stopService(Intent(this,LineService::class.java))
                    result.success(null)
                }
                "ready" -> {
                    registered = call.arguments==true
                    if(background && service==null && visible)startLine()
                    service?.update()
                    result.success(null)
                }
                "state" -> {
                    transition(call.argument<String>("state")?:"idle",call.argument<String>("caller")?:"",call.argument<Boolean>("missed")==true)
                    result.success(null)
                }
                "open" -> {
                    val target=call.arguments as? String
                    val action=when(target) {
                        "full" -> if(Build.VERSION.SDK_INT>=34) Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT else Settings.ACTION_APPLICATION_DETAILS_SETTINGS
                        "battery" -> Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS
                        else -> Settings.ACTION_APPLICATION_DETAILS_SETTINGS
                    }
                    val view=Intent(action)
                    view.data=Uri.parse("package:"+packageName)
                    result.success(runCatching { activity?.startActivity(view) }.isSuccess)
                }
                else -> result.notImplemented()
            }
        }
        e.dartExecutor.executeDartEntrypoint(DartExecutor.DartEntrypoint.createDefault())
        return e
    }
    fun settings(): Map<String,Boolean> = mapOf("enabled" to background, "notifications" to notifications, "full" to fullScreen, "microphone" to mic,
        "battery" to getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName), "running" to (service!=null), "visible" to visible)
    fun startLine(): Boolean = try {
        val i=Intent(this,LineService::class.java)
        if(Build.VERSION.SDK_INT>=26)startForegroundService(i) else startService(i)
        true
    } catch (_:RuntimeException){false}
    fun signal(name:String) {
        if(::bridge.isInitialized)bridge.invokeMethod(name,null)
    }
    private val timeout=Runnable { if (state=="incoming")signal("timeout") }
    private fun stopRinging(){
        main.removeCallbacks(timeout)
        runCatching{ringing?.stop()}
        ringing=null
    }
    private fun transition(next:String, label:String, missed:Boolean) {
        if(next==state && next!="idle")return
        val old=state
        state=next
        if(old=="incoming")stopRinging()
        if(next=="idle") {
            activity?.callWindow(false)
            nm.cancel(Alerts.RING)
            if(missed && old=="incoming" && notifications)Alerts.missed(this)
            session="";caller=""
            if(wake?.isHeld==true)wake?.release()
            wake=null
            if(background)service?.update() else stopService(Intent(this,LineService::class.java))
            return
        }
        if(old=="idle") {
            session=UUID.randomUUID().toString()
            caller=label.take(80).ifBlank{"ZenConnect"}
        }
        if(wake?.isHeld==true)wake?.release()
        wake=getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK,"ZenConnect:Call").apply{
            acquire(if(next=="incoming") 65000L else 4*3600000L)
        }
        if(next=="incoming") {
            main.postDelayed(timeout,60000L)
            if(notifications && (visible || background)) {
                if(!visible || getSystemService(KeyguardManager::class.java).isKeyguardLocked)Alerts.incoming(this)
                else ring()
            } else if(visible) ring()
        }else{
            nm.cancel(Alerts.RING)
            if(service==null && visible && mic) startLine()
        }
        activity?.callWindow(true)
        service?.update()
    }
    private fun ring(){
        try{
            val sound=RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
            ringing=RingtoneManager.getRingtone(this,sound)?.apply {
                audioAttributes=AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE).build()
                if(Build.VERSION.SDK_INT>=28)isLooping=true
                play()
            }
        }catch(_:RuntimeException){}
    }
    fun onHidden(){
        if(state=="incoming" && ringing!=null && notifications && background){
            ringing?.stop()
            ringing=null
            Alerts.incoming(this)
        }
    }
}

class LineService: Service(){
    private val app get()=application as ZenApplication
    private var promoted=false
    private var audio=false
    override fun onCreate(){
        super.onCreate()
        app.service=this
    }
    override fun onBind(intent:Intent?)=null
    override fun onStartCommand(intent:Intent?,flags:Int,startId:Int):Int{
        if(!app.background && app.state=="idle"){stopSelf();return START_NOT_STICKY}
        update()
        app.flutter()
        return if(app.background)START_STICKY else START_NOT_STICKY
    }
    fun update(){
        val mic=app.state=="active" && app.mic
        val n=Alerts.line(app)
        if(Build.VERSION.SDK_INT>=29){
            val special=if(Build.VERSION.SDK_INT>=34) android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0
            val recording=if(mic && Build.VERSION.SDK_INT>=30) android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0
            try{
                startForeground(Alerts.SERVICE,n,special or recording)
                audio=mic
            }catch(_:SecurityException){
                audio=false
                startForeground(Alerts.SERVICE,n,special)
            }
        }else startForeground(Alerts.SERVICE,n)
        promoted=true
    }
    fun resumed(){if(promoted && !audio && app.state=="active")update()}
    override fun onDestroy(){
        app.service=null
        super.onDestroy()
    }
}
class RestoreReceiver: BroadcastReceiver(){
    override fun onReceive(context:Context,intent:Intent){
        val app=context.applicationContext as ZenApplication
        if(app.background && (intent.action==Intent.ACTION_BOOT_COMPLETED||intent.action==Intent.ACTION_MY_PACKAGE_REPLACED))app.startLine()
    }
}
class CallReceiver: BroadcastReceiver(){
    override fun onReceive(context:Context,intent:Intent){
        val app=context.applicationContext as ZenApplication
        if(app.session.isEmpty()||app.session!=intent.getStringExtra("session"))return
        if((intent.action=="decline" && app.state=="incoming")||(intent.action=="end" && app.state=="active"))app.signal("end")
    }
}