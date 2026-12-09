package com.zenconnect.core

import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import java.io.File
import java.net.InetAddress

class ZenApiTest {
    private lateinit var server: MockWebServer
    private lateinit var ca: HeldCertificate

    @Before fun setUp() {
        // An appliance-style private CA and a server certificate for 127.0.0.1 / localhost.
        ca = HeldCertificate.Builder().certificateAuthority(0).commonName("ZenConnect test CA").build()
        val host = InetAddress.getByName("localhost").canonicalHostName
        val leaf = HeldCertificate.Builder().signedBy(ca).addSubjectAlternativeName("localhost")
            .addSubjectAlternativeName("127.0.0.1").addSubjectAlternativeName(host).build()
        server = MockWebServer()
        server.useHttps(HandshakeCertificates.Builder().heldCertificate(leaf, ca.certificate).build().sslSocketFactory(), false)
        server.start(InetAddress.getByName("127.0.0.1"), 0)
        TrustStore.setTrusted(emptyList())
    }

    @After fun tearDown() {
        server.shutdown()
        TrustStore.setTrusted(emptyList())
    }

    private fun api() = ZenApi("127.0.0.1:${server.port}", TrustStore.client(OkHttpClient()))

    private val tokenJson = """{"access_token":"tok123","token_type":"Bearer","expires_in":2592000,
        "user":{"id":"u1","tenant_id":"t1","email":"alice@acme.local","display_name":"Alice","roles":["agent"],"sip_subscriber_id":"s1","extension":"1001"},
        "tenants":[{"id":"t1","slug":"acme","name":"Acme","sip_domain":"acme.local"}]}"""

    @Test fun untrustedCaIsReportedWithItsChainThenTrusted() = runBlocking {
        server.enqueue(MockResponse().setBody(tokenJson))
        try {
            api().signIn("alice@acme.local", "pw", "Pixel")
            fail("should not trust an unknown CA")
        } catch (e: UntrustedServerException) {
            val anchor = TrustStore.anchorOf(e.chain)
            assertEquals(ca.certificate, anchor)
            assertEquals("ZenConnect test CA", TrustStore.describe(anchor))
            assertEquals(95, TrustStore.fingerprint(anchor).length)
            TrustStore.setTrusted(listOf(TrustStore.toPem(anchor)))
        }
        val a = api()
        val r = a.signIn("alice@acme.local", "pw", "Pixel")
        assertEquals("tok123", r.accessToken)
        assertEquals("1001", r.user.extension)
        assertEquals("t1", r.user.tenantId)
        val req = server.takeRequest()
        assertEquals("/api/v1/auth/token", req.path)
        val body = req.body.readUtf8()
        assertTrue(body, body.contains("\"client\":\"android\"") && body.contains("\"device_name\":\"Pixel\""))
        assertNull(req.getHeader("Authorization"))
        assertEquals("zenconnect", req.getHeader("X-Requested-With"))
    }

    @Test fun bearerTokenAndProblemDetails() = runBlocking {
        TrustStore.setTrusted(listOf(TrustStore.toPem(ca.certificate)))
        val a = api()
        a.token = "tok123"
        server.enqueue(MockResponse().setBody("""{"extension":"1001","sip_domain":"acme.local","ha1":"abc","display_name":"Alice","wss_url":null}"""))
        val sip = a.sipLogin("t1")
        assertEquals("acme.local", sip.sipDomain)
        assertNull(sip.wssUrl)
        assertEquals("wss://127.0.0.1:${server.port}/sip/ws", a.defaultWssUrl())
        val req = server.takeRequest()
        assertEquals("Bearer tok123", req.getHeader("Authorization"))
        assertEquals("/api/v1/tenants/t1/agent/sip", req.path)

        server.enqueue(MockResponse().setResponseCode(400).setHeader("Content-Type", "application/problem+json")
            .setBody("""{"title":"Bad request","status":400,"detail":"Your account has no extension. Ask an admin to link one in Users."}"""))
        try {
            a.sipLogin("t1"); fail()
        } catch (e: ApiException) {
            assertEquals(400, e.status)
            assertEquals("Your account has no extension. Ask an admin to link one in Users.", e.message)
        }

        server.enqueue(MockResponse().setBody("""{"ok":true,"pending":true,"agent":{"agent_id":"a1","state":"on_call","pending_state":"away","answered_today":4}}"""))
        val st = a.setAgentState("t1", "away", "lunch")
        assertTrue(st.pending)
        server.takeRequest() // the 400
        val put = server.takeRequest()
        assertEquals("PUT", put.method)
        assertEquals("/api/v1/svc/acd/tenants/t1/agents/me/state", put.path)
        assertEquals("""{"state":"away","reason":"lunch"}""", put.body.readUtf8())
    }

    @Test fun normalizesServerAddresses() {
        assertEquals("https://10.0.0.5:9443/", ZenApi.normalizeServer("10.0.0.5:9443")?.toString())
        assertEquals("https://pbx.example.com/", ZenApi.normalizeServer(" https://pbx.example.com/app/ ")?.toString())
        assertNull(ZenApi.normalizeServer("http://pbx.example.com"))
        assertNull(ZenApi.normalizeServer(""))
    }

    @Test fun callLogKeepsMissedCount() {
        val f = File.createTempFile("calls", ".json")
        f.delete()
        val log = CallLog(f, max = 3)
        log.add(CallLogEntry("1", true, "1002", at = 1000, result = "missed"))
        log.add(CallLogEntry("2", false, "1003", at = 2000, seconds = 30, result = "answered"))
        assertEquals(1, log.unseenMissed)
        log.markSeen(1500)
        assertEquals(0, log.unseenMissed)
        log.add(CallLogEntry("3", true, "1004", at = 3000, result = "missed"))
        log.add(CallLogEntry("4", true, "1005", at = 4000, result = "answered"))
        val again = CallLog(f, max = 3)
        assertEquals(listOf("4", "3", "2"), again.entries.map { it.id })
        assertEquals(1, again.unseenMissed)
    }
}
