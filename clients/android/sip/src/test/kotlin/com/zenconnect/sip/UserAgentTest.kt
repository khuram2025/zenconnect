package com.zenconnect.sip

import com.zenconnect.fakesip.FakeSipServer
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/** Two or three user agents talking through the fake registrar/proxy over real WebSockets. */
class UserAgentTest {
    private lateinit var server: FakeSipServer
    private val agents = mutableListOf<Phone>()
    private val http = WebSocketTransport.client(OkHttpClient())

    inner class Phone(ext: String, password: String = "pw$ext", ha1: String? = null) : UaListener {
        val regs = CopyOnWriteArrayList<Registration>()
        val incoming = LinkedBlockingQueue<Call>()
        val medias = CopyOnWriteArrayList<FakeMedia>()
        val ended = LinkedBlockingQueue<CallInfo>()
        val ua: UserAgent

        init {
            val h = ha1 ?: server.addUser(ext, password)
            ua = UserAgent(
                SipAccount(ext, server.domain, h, "User $ext", server.url),
                { WebSocketTransport(server.url, http) },
                { FakeMedia(ext).also { medias.add(it) } },
                this,
            )
            agents.add(this)
        }

        override fun onRegistration(reg: Registration) { regs.add(reg); println("[${ua.account.extension}] $reg") }
        override fun onTrace(outgoing: Boolean, text: String) { if (System.getenv("SIP_DEBUG") != null) println("[${ua.account.extension}] ${if (outgoing) "->" else "<-"} ${text.lineSequence().first()}") }
        override fun onIncomingCall(call: Call) { incoming.add(call) }
        override fun onCallChanged(call: Call) { if (call.info.state == CallState.ENDED) ended.add(call.info) }

        fun start(): Phone { ua.start(); return this }
        fun awaitRegistered() = assertTrue("registered", waitUntil { ua.registration.state == RegState.REGISTERED })
        fun nextIncoming(): Call = incoming.poll(10, TimeUnit.SECONDS) ?: throw AssertionError("no incoming call")
        fun nextEnded(): CallInfo = ended.poll(10, TimeUnit.SECONDS) ?: throw AssertionError("call did not end")
    }

    private fun waitUntil(ms: Long = 10_000, cond: () -> Boolean) = FakeSipServer.waitFor(ms, cond)

    @Before fun setUp() { server = FakeSipServer().start() }

    @After fun tearDown() {
        runBlocking { agents.forEach { it.ua.shutdown() } }
        server.close()
        if (System.getenv("SIP_DEBUG") != null) server.log.forEach { println(if (it.contains("BYE") || it.contains("INVITE sip:1002")) it else it.lineSequence().take(2).joinToString(" | ")) }
    }

    private fun talking(a: Call, b: Call) {
        assertTrue("caller talking", waitUntil { a.info.state == CallState.TALKING })
        assertTrue("callee talking", waitUntil { b.info.state == CallState.TALKING })
    }

    @Test fun registersWithDigestFromHa1() {
        val a = Phone("1001").start()
        a.awaitRegistered()
        assertTrue(server.isRegistered("1001"))
        assertNotNull(server.log.firstOrNull { it.startsWith("<- REGISTER") && it.contains("Authorization: Digest") })
        // Contact and Via look like the browser phone's (JsSIP), which the edge expects.
        val reg = server.log.first { it.startsWith("<- REGISTER") }
        assertTrue(reg, Regex("Via: SIP/2.0/WSS [a-z0-9]+\\.invalid;branch=z9hG4bK").containsMatchIn(reg))
        assertTrue(reg, Regex("Contact: <sip:[a-z0-9]+@[a-z0-9]+\\.invalid;transport=ws>").containsMatchIn(reg))
    }

    @Test fun wrongPasswordFailsWithAuthError() {
        val bad = Phone("1001", ha1 = "0".repeat(32))
        server.addUser("1001", "right")
        bad.start()
        assertTrue(waitUntil { bad.ua.registration.state == RegState.FAILED })
        assertTrue(bad.ua.registration.authFailed)
    }

    @Test fun callAnswerHoldDtmfHangup() {
        val a = Phone("1001").start(); val b = Phone("1002").start()
        a.awaitRegistered(); b.awaitRegistered()
        val out = a.ua.call("10 02")
        val inc = b.nextIncoming()
        assertEquals("1001", inc.info.peer)
        assertEquals("User 1001", inc.info.peerName)
        assertTrue(waitUntil { out.info.state == CallState.RINGING_OUT })
        inc.answer()
        talking(out, inc)
        assertNotNull(out.info.answeredAt)

        out.setHold(true)
        assertTrue("held", waitUntil { out.info.held })
        assertTrue("remote held", waitUntil { inc.info.remoteHeld })
        assertTrue(b.medias.last().events.contains("remote-offer sendonly hold=false"))
        out.setHold(false)
        assertTrue(waitUntil { !out.info.held && !inc.info.remoteHeld })

        out.setMuted(true)
        assertTrue(waitUntil { out.info.muted })
        out.sendDtmf("1#")
        assertTrue(waitUntil { a.medias.last().events.containsAll(listOf("dtmf 1", "dtmf #")) })
        a.medias.last().dtmfSupported = false
        out.sendDtmf("5")
        assertNotNull(server.awaitLog { it.startsWith("<- INFO") && it.contains("Signal=5") })

        inc.hangup()
        val e1 = a.nextEnded(); val e2 = b.nextEnded()
        assertEquals(EndResult.ANSWERED, e1.result)
        assertEquals(EndResult.ANSWERED, e2.result)
        assertTrue(a.medias.last().closed && b.medias.last().closed)
    }

    @Test fun callerCancelsWhileRinging() {
        val a = Phone("1001").start(); val b = Phone("1002").start()
        a.awaitRegistered(); b.awaitRegistered()
        val out = a.ua.call("1002")
        b.nextIncoming()
        assertTrue(waitUntil { out.info.state == CallState.RINGING_OUT })
        out.hangup()
        assertEquals(EndResult.CANCELLED, a.nextEnded().result)
        assertEquals(EndResult.MISSED, b.nextEnded().result)
    }

    @Test fun callerHangsUpBeforeRingingStillCancels() {
        val a = Phone("1001").start(); val b = Phone("1002").start()
        a.awaitRegistered(); b.awaitRegistered()
        val out = a.ua.call("1002")
        b.nextIncoming()
        // Straight away, before 180 Ringing reaches the caller: the CANCEL must still go out.
        out.hangup()
        assertEquals(EndResult.CANCELLED, a.nextEnded().result)
        assertEquals(EndResult.MISSED, b.nextEnded().result)
    }

    @Test fun calleeDeclines() {
        val a = Phone("1001").start(); val b = Phone("1002").start()
        a.awaitRegistered(); b.awaitRegistered()
        a.ua.call("1002")
        b.nextIncoming().decline()
        assertEquals(EndResult.DECLINED, a.nextEnded().result)
        assertEquals(EndResult.DECLINED, b.nextEnded().result)
    }

    @Test fun secondCallerGetsBusyAndShowsAsMissed() {
        val a = Phone("1001").start(); val b = Phone("1002").start(); val c = Phone("1003").start()
        a.awaitRegistered(); b.awaitRegistered(); c.awaitRegistered()
        val out = a.ua.call("1002")
        val inc = b.nextIncoming()
        inc.answer()
        talking(out, inc)
        c.ua.call("1002")
        val busy = c.nextEnded()
        assertEquals(EndResult.BUSY, busy.result)
        val missed = b.nextEnded()
        assertEquals(EndResult.MISSED, missed.result)
        assertEquals("1003", missed.peer)
        assertEquals(CallState.TALKING, inc.info.state)
    }

    @Test fun unknownNumberFails() {
        val a = Phone("1001").start()
        a.awaitRegistered()
        a.ua.call("9999")
        val e = a.nextEnded()
        assertEquals(EndResult.FAILED, e.result)
        assertEquals("Number not found", e.reason)
        assertEquals(404, e.sipCode)
    }

    @Test fun transferRefusedKeepsCall() {
        val a = Phone("1001").start(); val b = Phone("1002").start()
        a.awaitRegistered(); b.awaitRegistered()
        val out = a.ua.call("1002")
        val inc = b.nextIncoming(); inc.answer()
        talking(out, inc)
        val result = LinkedBlockingQueue<TransferResult>()
        out.transfer("1003") { result.add(it) }
        val r = result.poll(10, TimeUnit.SECONDS)
        assertTrue(r is TransferResult.Refused)
        assertNotNull(server.log.firstOrNull { it.startsWith("<- REFER") && it.contains("Refer-To: <sip:1003@acme.local>") })
        assertEquals(CallState.TALKING, out.info.state)
    }

    @Test fun identityUpdateAfterTransferIsShown() {
        val a = Phone("1001").start(); val b = Phone("1002").start()
        a.awaitRegistered(); b.awaitRegistered()
        // The phone system names the new party in an in-dialog UPDATE (P-Asserted-Identity), as FreeSWITCH does after a transfer.
        server.interceptor = { msg ->
            if (msg.startsWith("SIP/2.0 200") && msg.contains("CSeq: ") && msg.contains(" INVITE") && !msg.contains("P-Asserted-Identity"))
                msg.replaceFirst("\r\nCall-ID", "\r\nP-Asserted-Identity: \"Carol\" <sip:1003@acme.local>\r\nCall-ID")
            else msg
        }
        val out = a.ua.call("1002")
        val inc = b.nextIncoming(); inc.answer()
        talking(out, inc)
        assertTrue(waitUntil { out.info.peer == "1003" && out.info.peerName == "Carol" })
    }

    @Test fun reconnectsAndRegistersAgainAfterTheSocketDrops() {
        val a = Phone("1001").start()
        a.awaitRegistered()
        val before = server.count { it.startsWith("<- REGISTER") }
        server.dropConnections()
        assertTrue(waitUntil { a.ua.registration.state != RegState.REGISTERED })
        assertTrue("re-registered", waitUntil(15_000) { a.ua.registration.state == RegState.REGISTERED && server.isRegistered("1001") })
        assertTrue(server.count { it.startsWith("<- REGISTER") } > before)
    }

    @Test fun stopUnregisters() {
        val a = Phone("1001").start()
        a.awaitRegistered()
        runBlocking { a.ua.stop() }
        assertTrue(waitUntil { !server.isRegistered("1001") })
        assertEquals(RegState.OFF, a.ua.registration.state)
        assertNotNull(server.log.firstOrNull { it.startsWith("<- REGISTER") && it.contains("Expires: 0") })
    }
}
