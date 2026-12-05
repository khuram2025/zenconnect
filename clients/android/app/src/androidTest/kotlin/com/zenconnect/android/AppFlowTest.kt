package com.zenconnect.android

import android.Manifest
import android.os.Build
import android.util.Log
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextClearance
import androidx.compose.ui.test.performTextInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import com.zenconnect.android.media.WebRtcSession
import com.zenconnect.android.telecom.TelecomBridge
import com.zenconnect.android.ui.MainActivity
import com.zenconnect.core.TrustStore
import com.zenconnect.fakesip.FakeSipServer
import com.zenconnect.sip.Call
import com.zenconnect.sip.CallState
import com.zenconnect.sip.EndResult
import com.zenconnect.sip.RegState
import com.zenconnect.sip.SipAccount
import com.zenconnect.sip.UaListener
import com.zenconnect.sip.UserAgent
import com.zenconnect.sip.WebSocketTransport
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.net.InetAddress
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/**
 * The whole app on an emulator against a fake web API (HTTPS with a private CA, like an on-site
 * appliance) and a fake SIP registrar/proxy. The other party is a second SIP user agent in this
 * process with its own WebRTC peer connection, so calls carry real DTLS-SRTP audio packets.
 */
@OptIn(ExperimentalTestApi::class)
@RunWith(AndroidJUnit4::class)
class AppFlowTest {
    @get:Rule(order = 0)
    val permissions: GrantPermissionRule = GrantPermissionRule.grant(
        *buildList {
            add(Manifest.permission.RECORD_AUDIO)
            add(Manifest.permission.READ_CONTACTS)
            if (Build.VERSION.SDK_INT >= 33) add(Manifest.permission.POST_NOTIFICATIONS)
            if (Build.VERSION.SDK_INT >= 31) add(Manifest.permission.BLUETOOTH_CONNECT)
        }.toTypedArray(),
    )

    @get:Rule(order = 1)
    val compose = createAndroidComposeRule<MainActivity>()

    private lateinit var api: MockWebServer
    private lateinit var sip: FakeSipServer
    private lateinit var ca: HeldCertificate
    private val requests = CopyOnWriteArrayList<String>()
    private var peer: UserAgent? = null
    private val peerIncoming = LinkedBlockingQueue<Call>()
    private val peerCalls = CopyOnWriteArrayList<Call>()
    private val g get() = (InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as ZenApp).graph

    private val tid = "11111111-2222-3333-4444-555555555555"

    @Before fun setUp() {
        runBlocking { g.sessions.signOut("test reset") }
        g.phone.sipTrace = { out, text -> Log.d("ZenSip", (if (out) "-> " else "<- ") + traceLine(text)) }
        g.settings.trustedCas = emptyList()
        TrustStore.setTrusted(emptyList())

        sip = FakeSipServer("acme.local").start()
        val ha1 = sip.addUser("1001", "agent-pw")
        sip.addUser("1002", "peer-pw")

        ca = HeldCertificate.Builder().certificateAuthority(0).commonName("ZenConnect Appliance CA").build()
        val leaf = HeldCertificate.Builder().signedBy(ca).addSubjectAlternativeName("127.0.0.1").addSubjectAlternativeName("localhost").build()
        api = MockWebServer()
        api.useHttps(HandshakeCertificates.Builder().heldCertificate(leaf, ca.certificate).build().sslSocketFactory(), false)
        val user = """{"id":"u1","tenant_id":"$tid","email":"alice@acme.local","display_name":"Alice Agent","roles":["agent"],"sip_subscriber_id":"s1","extension":"1001"}"""
        val tenants = """[{"id":"$tid","slug":"acme","name":"Acme","sip_domain":"acme.local"}]"""
        var agentState = "logged_out"
        api.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path ?: ""
                val body = request.body.readUtf8()
                requests.add("${request.method} $path $body ${request.getHeader("Authorization") ?: ""}")
                val authed = request.getHeader("Authorization") == "Bearer test-token"
                fun json(s: String) = MockResponse().setHeader("Content-Type", "application/json").setBody(s)
                return when {
                    path == "/api/v1/auth/token" && request.method == "POST" ->
                        if (body.contains("\"password\":\"right-pw\"")) json("""{"access_token":"test-token","token_type":"Bearer","expires_in":2592000,"user":$user,"tenants":$tenants}""")
                        else MockResponse().setResponseCode(401).setBody("""{"title":"Sign-in failed","status":401,"code":"invalid_credentials","detail":"The e-mail or password is not correct"}""")
                    !authed -> MockResponse().setResponseCode(401).setBody("""{"title":"Unauthorized","status":401}""")
                    path == "/api/v1/auth/token/revoke" -> MockResponse().setResponseCode(204)
                    path == "/api/v1/tenants/$tid/agent/sip" ->
                        json("""{"extension":"1001","sip_domain":"acme.local","ha1":"$ha1","display_name":"Alice Agent","wss_url":"${sip.url}"}""")
                    path == "/api/v1/svc/acd/tenants/$tid/agents/me" ->
                        json("""{"agent_id":"a1","extension":"1001","display_name":"Alice Agent","enabled":true,"state":"$agentState","answered_today":3}""")
                    path == "/api/v1/svc/acd/tenants/$tid/agents/me/state" -> {
                        agentState = Regex("\"state\":\"(\\w+)\"").find(body)!!.groupValues[1]
                        json("""{"ok":true,"pending":false,"agent":{"agent_id":"a1","state":"$agentState","answered_today":3}}""")
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        api.start(InetAddress.getByName("127.0.0.1"), 0)
    }

    @After fun tearDown() {
        runBlocking { peer?.shutdown() }
        runCatching { runBlocking { g.sessions.signOut("test done") } }
        sip.close()
        api.shutdown()
    }

    /** First SIP lines plus the SDP lines that matter for media (m=, direction, connection). */
    private fun traceLine(text: String): String {
        val lines = text.lineSequence().toList()
        val sdp = lines.filter { it.startsWith("m=") || it.startsWith("c=") || it in setOf("a=sendrecv", "a=sendonly", "a=recvonly", "a=inactive") }
        return (lines.take(7) + sdp).joinToString(" | ")
    }

    private fun waitUntil(what: String, ms: Long = 15_000, cond: () -> Boolean) {
        if (FakeSipServer.waitFor(ms, cond)) return
        val sipLines = sip.log.takeLast(16).joinToString("\n  ") { m ->
            val lines = m.lineSequence().toList()
            lines.first() + " [" + (lines.firstOrNull { it.startsWith("CSeq", true) } ?: "") + "] " +
                (lines.firstOrNull { it.startsWith("a=send") || it.startsWith("a=recv") || it.startsWith("a=inactive") } ?: "")
        }
        throw AssertionError("timed out waiting for: $what\napp call=${g.phone.call.value}\npeer calls=${peerCalls.map { it.info }}\nlast SIP messages:\n  $sipLines")
    }

    private fun startPeer(): UserAgent {
        val engine = g.phone.engine
        val ua = UserAgent(
            SipAccount("1002", "acme.local", FakeSipServer.md5("1002:acme.local:peer-pw"), "Bob Peer", sip.url),
            { WebSocketTransport(sip.url, WebSocketTransport.client(OkHttpClient())) },
            { WebRtcSession(engine.factory) },
            object : UaListener {
                override fun onIncomingCall(call: Call) { peerCalls.add(call); peerIncoming.add(call) }
                override fun onTrace(outgoing: Boolean, text: String) {
                    Log.d("ZenSipPeer", (if (outgoing) "-> " else "<- ") + traceLine(text))
                }
            },
        )
        ua.start()
        waitUntil("peer registered") { ua.registration.state == RegState.REGISTERED }
        peer = ua
        return ua
    }

    private fun signIn() {
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("server")).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("server").performTextClearance()
        compose.onNodeWithTag("server").performTextInput("127.0.0.1:${api.port}")
        compose.onNodeWithTag("email").performTextClearance()
        compose.onNodeWithTag("email").performTextInput("alice@acme.local")
        compose.onNodeWithTag("password").performTextInput("right-pw")
        compose.onNodeWithTag("signin").performClick()
        // The appliance CA is unknown: the app shows its fingerprint and asks.
        compose.waitUntil(15_000) { compose.onAllNodes(hasTestTag("trust")).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("fingerprint").assertExists()
        compose.onNodeWithTag("trust").performClick()
        val ready = FakeSipServer.waitFor(20_000) { compose.onAllNodes(hasTestTag("phone_status") and hasText("Ready for calls", substring = true), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty() }
        assertTrue(
            "phone not ready: auth=${g.sessions.state.value} reg=${g.phone.registration.value} problem=${g.phone.problem.value} " +
                "ext=${g.phone.extension.value} requests=$requests sipLog=${sip.log.map { it.lineSequence().first() }}",
            ready,
        )
        assertTrue(sip.isRegistered("1001"))
        assertEquals(1, g.settings.trustedCas.size)
    }

    @Test fun wrongPasswordShowsTheServersMessage() {
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("server")).fetchSemanticsNodes().isNotEmpty() }
        g.sessions.trust(ca.certificate)
        compose.onNodeWithTag("server").performTextClearance()
        compose.onNodeWithTag("server").performTextInput("127.0.0.1:${api.port}")
        compose.onNodeWithTag("email").performTextClearance()
        compose.onNodeWithTag("email").performTextInput("alice@acme.local")
        compose.onNodeWithTag("password").performTextInput("wrong")
        compose.onNodeWithTag("signin").performClick()
        compose.waitUntil(15_000) { compose.onAllNodes(hasText("The e-mail or password is not correct")).fetchSemanticsNodes().isNotEmpty() }
    }

    @Test fun signInCallBothWaysAgentStateAndSignOut() {
        signIn()
        val b = startPeer()

        // ---- outgoing call from the keypad, answered by the peer, real audio both ways
        for (k in "1002") compose.onNodeWithTag("key_$k").performClick()
        compose.onNodeWithTag("dial").performClick()
        val atPeer = peerIncoming.poll(15, TimeUnit.SECONDS) ?: throw AssertionError("peer did not ring")
        assertEquals("1001", atPeer.info.peer)
        assertEquals("Alice Agent", atPeer.info.peerName)
        waitUntil("app sees ringing") { g.phone.call.value?.state == CallState.RINGING_OUT }
        atPeer.answer()
        waitUntil("app talking") { g.phone.call.value?.state == CallState.TALKING }
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("call_state"), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty() }
        val telecom = TelecomBridge.current != null
        Log.i("AppFlowTest", "Telecom self-managed connection: $telecom")

        var lastLog = 0L
        waitUntil("audio flowing (DTLS-SRTP up, packets both ways)", 20_000) {
            val q = runBlocking { g.phone.engine.current?.quality() }
            if (System.currentTimeMillis() - lastLog > 1000) {
                lastLog = System.currentTimeMillis()
                Log.i("AppFlowTest", "quality $q")
            }
            q != null && q.dtlsConnected && q.packetsIn > 25 && q.packetsOut > 25
        }
        val q = runBlocking { g.phone.engine.current?.quality() }!!
        assertNotNull(q.codec)
        Log.i("AppFlowTest", "codec ${q.codec}, MOS ${q.mos}, in ${q.packetsIn}, out ${q.packetsOut}")

        // ---- hold and resume (re-INVITE sendonly / sendrecv)
        compose.onNodeWithTag("hold").performClick()
        waitUntil("held") { g.phone.call.value?.held == true && atPeer.info.remoteHeld }
        val invites = sip.log.filter { it.startsWith("<- INVITE ") }
        assertTrue("an INVITE offered more than one audio stream", invites.all { it.split("\nm=audio").size == 2 })
        compose.onNodeWithTag("hold").performClick()
        waitUntil("resumed") { g.phone.call.value?.held == false && !atPeer.info.remoteHeld }

        // ---- mute, keypad tones
        compose.onNodeWithTag("mute").performClick()
        waitUntil("muted") { g.phone.call.value?.muted == true }
        compose.onNodeWithTag("keypad").performClick()
        compose.onNodeWithTag("key_5").performClick()

        // ---- hang up from the app
        compose.onNodeWithTag("hangup").performClick()
        waitUntil("peer sees the end") { atPeer.info.state == CallState.ENDED }
        assertEquals(EndResult.ANSWERED, atPeer.info.result)
        waitUntil("app idle") { g.phone.call.value == null }

        // ---- incoming call: the call screen opens, answer it there
        val toApp = b.call("1001")
        waitUntil("app rings") { g.phone.call.value?.state == CallState.INCOMING }
        assertEquals("1002", g.phone.call.value?.peer)
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("answer")).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("answer").performClick()
        waitUntil("talking on incoming") { g.phone.call.value?.state == CallState.TALKING && toApp.info.state == CallState.TALKING }
        toApp.hangup()
        waitUntil("app idle after remote hangup") { g.phone.call.value == null }

        // ---- a missed call: the peer gives up while it rings
        val missed = b.call("1001")
        waitUntil("rings again") { g.phone.call.value?.state == CallState.INCOMING }
        missed.hangup()
        waitUntil("missed logged") { g.phone.log.value.firstOrNull()?.result == "missed" }
        assertEquals(1, g.phone.missed.value)
        assertEquals(listOf("missed", "answered", "answered"), g.phone.log.value.take(3).map { it.result })

        // ---- recents shows them; tapping a row's call button dials
        compose.waitUntil(5_000) { compose.onAllNodes(hasTestTag("tab_recents")).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("tab_recents").performClick()
        compose.waitUntil(5_000) { compose.onAllNodes(hasTestTag("recent_1002")).fetchSemanticsNodes().isNotEmpty() }
        waitUntil("missed marked seen") { g.phone.missed.value == 0 }

        // ---- agent state through web-admin's ACD proxy
        compose.onNodeWithTag("tab_me").performClick()
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("state_available")).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("state_available").performScrollTo().performClick()
        waitUntil("state PUT") { requests.any { it.startsWith("PUT /api/v1/svc/acd/tenants/$tid/agents/me/state {\"state\":\"available\"}") } }
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("agent_state") and hasText("Available"), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("away_lunch").performScrollTo().performClick()
        waitUntil("away lunch") { requests.any { it.contains("{\"state\":\"away\",\"reason\":\"lunch\"}") } }

        // ---- sign out: token revoked, extension unregistered
        compose.onNodeWithTag("sign_out").performScrollTo().performClick()
        waitUntil("revoked") { requests.any { it.startsWith("POST /api/v1/auth/token/revoke") } }
        waitUntil("unregistered") { !sip.isRegistered("1001") }
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("signin")).fetchSemanticsNodes().isNotEmpty() }
        assertTrue(requests.filter { !it.startsWith("POST /api/v1/auth/token ") }.all { it.endsWith("Bearer test-token") })
    }
}
