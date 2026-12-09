package com.zenconnect.android

import android.util.Base64
import android.util.Log
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import com.zenconnect.android.data.AuthState
import com.zenconnect.core.TrustStore
import com.zenconnect.fakesip.FakeSipServer
import com.zenconnect.sip.CallState
import com.zenconnect.sip.RegState
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The app against the real ZenConnect stack (web-admin, Kamailio WSS through the console proxy,
 * RTPEngine, FreeSWITCH). Skipped unless the runner passes the stack's address and a login:
 *   -e zcServer https://<SIP_IP>:9443 -e zcEmail alice@acme.local -e zcPassword ... -e zcCa <base64 PEM>
 * The CI job "android on the real phone system" starts the compose stack and supplies them; the
 * host side calls this phone with SIPp when the test logs ZC_READY_FOR_INCOMING.
 */
@RunWith(AndroidJUnit4::class)
class RealStackTest {
    @get:Rule
    val permissions: GrantPermissionRule = GrantPermissionRule.grant(android.Manifest.permission.RECORD_AUDIO)

    private val args = InstrumentationRegistry.getArguments()
    private val g get() = (InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as ZenApp).graph

    private fun waitUntil(what: String, ms: Long, cond: () -> Boolean) {
        if (FakeSipServer.waitFor(ms, cond)) return
        val media = g.phone.engine.current
        throw AssertionError(
            "timed out: $what\ncall=${g.phone.call.value}\nreg=${g.phone.registration.value}\n" +
                "ice=${media?.iceState} pc=${media?.connectionState} quality=${runBlocking { media?.quality() }}",
        )
    }

    /** SIP start lines and headers, plus the SDP lines that matter for media through RTPEngine. */
    private fun traceLine(text: String): String {
        val lines = text.lineSequence().toList()
        val blank = lines.indexOfFirst { it.isBlank() }
        val sdp = if (blank >= 0) lines.drop(blank + 1).filter { it.isNotBlank() && !it.startsWith("a=rtcp-fb") && !it.startsWith("a=extmap") } else emptyList()
        return (lines.take(10) + sdp).joinToString(" | ")
    }

    @Test fun signInRegisterEchoCallAndIncomingCall() {
        val server = args.getString("zcServer")
        assumeTrue("no real stack given (zcServer)", !server.isNullOrBlank())
        val email = args.getString("zcEmail")!!
        val password = args.getString("zcPassword")!!
        val echo = args.getString("zcEcho") ?: "9196"
        args.getString("zcCa")?.let { b64 ->
            val pem = String(Base64.decode(b64, Base64.DEFAULT))
            g.sessions.trust(TrustStore.fromPem(pem))
        }

        g.phone.sipTrace = { out, text -> Log.d("ZenSip", (if (out) "-> " else "<- ") + traceLine(text)) }
        runBlocking { g.sessions.signOut("test reset") }
        runBlocking { g.sessions.signIn(server!!, email, password) }
        val s = (g.sessions.state.value as AuthState.SignedIn).session
        Log.i(TAG, "signed in as ${s.user.email}, tenant ${s.tenant.slug}, extension ${s.user.extension}")
        waitUntil("registered on Kamailio", 30_000) { g.phone.registration.value.state == RegState.REGISTERED }
        Log.i(TAG, "registered as ${g.phone.extension.value}")

        // ---- echo test: WSS signalling, DTLS-SRTP through RTPEngine, audio back from FreeSWITCH
        val t0 = System.currentTimeMillis()
        InstrumentationRegistry.getInstrumentation().runOnMainSync { assertEquals(null, g.phone.dial(echo)) }
        waitUntil("echo answered", 20_000) { g.phone.call.value?.state == CallState.TALKING }
        val setup = System.currentTimeMillis() - t0
        waitUntil("media flowing", 20_000) {
            val q = runBlocking { g.phone.engine.current?.quality() }
            q != null && q.dtlsConnected && q.packetsIn > 100 && q.packetsOut > 100
        }
        val q = runBlocking { g.phone.engine.current?.quality() }!!
        Log.i(TAG, "RESULT echo: setup ${setup} ms, codec ${q.codec}, MOS ${q.mos}, loss ${q.lossPct}%, in ${q.packetsIn}, out ${q.packetsOut}")

        // hold and resume against FreeSWITCH
        InstrumentationRegistry.getInstrumentation().runOnMainSync { g.phone.setHold(true) }
        waitUntil("held", 10_000) { g.phone.call.value?.held == true }
        InstrumentationRegistry.getInstrumentation().runOnMainSync { g.phone.setHold(false) }
        waitUntil("resumed", 10_000) { g.phone.call.value?.held == false }
        InstrumentationRegistry.getInstrumentation().runOnMainSync { g.phone.dtmf('1') }
        Thread.sleep(1000)
        InstrumentationRegistry.getInstrumentation().runOnMainSync { g.phone.hangup() }
        waitUntil("idle", 10_000) { g.phone.call.value == null }
        // The call clears on the main thread just before the log entry is published.
        waitUntil("call logged", 5_000) { g.phone.log.value.isNotEmpty() }
        assertEquals("answered", g.phone.log.value.first().result)

        // ---- incoming: the host calls this extension with SIPp and expects an answer
        Log.i(TAG, "ZC_READY_FOR_INCOMING ${g.phone.extension.value}")
        waitUntil("incoming call", 90_000) { g.phone.call.value?.state == CallState.INCOMING }
        Log.i(TAG, "incoming from ${g.phone.call.value?.peer}")
        InstrumentationRegistry.getInstrumentation().runOnMainSync { g.phone.answer() }
        waitUntil("talking on incoming", 15_000) { g.phone.call.value?.state == CallState.TALKING }
        waitUntil("incoming media", 20_000) {
            val iq = runBlocking { g.phone.engine.current?.quality() }
            iq != null && iq.dtlsConnected && iq.packetsIn > 50 && iq.packetsOut > 50
        }
        val iq = runBlocking { g.phone.engine.current?.quality() }!!
        Log.i(TAG, "RESULT incoming: codec ${iq.codec}, in ${iq.packetsIn}, out ${iq.packetsOut}")
        // SIPp hangs up after its pause.
        waitUntil("caller hung up", 60_000) { g.phone.call.value == null }
        assertEquals("answered", g.phone.log.value.first().result)
        runBlocking { g.sessions.signOut() }
        Log.i(TAG, "RESULT pass")
    }

    companion object { const val TAG = "RealStackTest" }
}
