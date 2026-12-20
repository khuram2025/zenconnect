package com.zentryc.zenconnect

import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine

class MainActivity: FlutterActivity(){
    private val app get()=application as ZenApplication
    private var callEntry=false
    private var pendingAnswer:String?=null
    override fun provideFlutterEngine(context: Context): FlutterEngine=app.flutter()
    override fun shouldDestroyEngineWithHost()=false
    override fun onCreate(savedInstanceState:Bundle?){
        super.onCreate(savedInstanceState)
        app.activity=this
        consume(intent)
    }
    override fun onNewIntent(intent:Intent){
        super.onNewIntent(intent)
        consume(intent)
        if(app.visible)deliver()
    }
    private fun consume(intent:Intent){
        val valid=app.session.isNotEmpty()&&intent.getStringExtra("session")==app.session
        if(valid && (intent.action?.endsWith(".answer")==true || intent.action?.endsWith(".ring")==true)){
            callEntry=true
            if(intent.action?.endsWith(".answer")==true)pendingAnswer=app.session
        }
        callWindow(app.state!="idle")
    }
    private fun deliver(){
        val pending=pendingAnswer
        pendingAnswer=null
        if(pending!=null && app.session==pending && app.state=="incoming")app.signal("answer")
    }
    override fun onResume(){
        super.onResume()
        app.activity=this
        app.visible=true
        callWindow(app.state!="idle")
        app.service?.resumed()
        app.signal("resume")
        window.decorView.post { if(app.visible && app.activity===this)deliver() }
    }
    override fun onPause(){
        app.visible=false
        app.onHidden()
        super.onPause()
    }
    override fun onDestroy(){
        if(app.activity===this)app.activity=null
        super.onDestroy()
    }
    @Suppress("DEPRECATION")
    fun callWindow(active:Boolean){
        val locked=getSystemService(KeyguardManager::class.java).isKeyguardLocked
        if(active)window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        if(Build.VERSION.SDK_INT>=27){
            setShowWhenLocked(active)
            setTurnScreenOn(active)
        }else{
            val flags=WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
            if(active)window.addFlags(flags) else window.clearFlags(flags)
        }
        if(!active && callEntry){
            callEntry=false
            if(locked)moveTaskToBack(true)
        }
    }
}