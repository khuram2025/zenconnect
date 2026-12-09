package com.zenconnect.android

import android.Manifest
import android.app.NotificationManager
import android.os.Build
import android.util.Log
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextClearance
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import com.zenconnect.android.collab.ChatNotifications
import com.zenconnect.android.ui.MainActivity
import com.zenconnect.core.TrustStore
import com.zenconnect.fakesip.FakeSipServer
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.After
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.net.InetAddress
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * Presence and team chat on an emulator against a fake web API whose collab routes keep state and
 * serve the live stream: colleagues with presence, favourites, a direct chat (send, receive, read),
 * a group mention that notifies and badges the Chat tab, and picking a status.
 */
@OptIn(ExperimentalTestApi::class)
@RunWith(AndroidJUnit4::class)
class CollabFlowTest {
    @get:Rule(order = 0)
    val permissions: GrantPermissionRule = GrantPermissionRule.grant(
        *buildList {
            add(Manifest.permission.RECORD_AUDIO)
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
    private val frames = LinkedBlockingQueue<String>()
    private val streams = AtomicInteger()
    private val g get() = (InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as ZenApp).graph

    private val tid = "11111111-2222-3333-4444-555555555555"
    private val me = "aaaaaaaa-0000-4000-8000-000000000001"
    private val bob = "bbbbbbbb-0000-4000-8000-000000000002"
    private val cara = "cccccccc-0000-4000-8000-000000000003"
    private val dm = "d0d0d0d0-0000-4000-8000-000000000001"
    private val grp = "e0e0e0e0-0000-4000-8000-000000000001"
    private val base = "/api/v1/svc/collab/tenants/$tid"

    // Server-side state of the fake collab service.
    @Volatile private var dmExists = false
    @Volatile private var dmSeq = 0L
    private val dmMessages = CopyOnWriteArrayList<String>()
    @Volatile private var bobFavorite = false
    @Volatile private var myStatus = "auto"

    private fun presence(id: String, avail: String, label: String, activity: String? = null) =
        """{"user_id":"$id","availability":"$avail","activity":${activity?.let { "\"$it\"" } ?: "null"},"label":"$label","status":"auto","clients":["web"],"since":"2026-12-05T10:00:00Z"}"""

    private fun person(id: String, name: String, ext: String, fav: Boolean, pres: String) =
        """{"user_id":"$id","display_name":"$name","email":"${name.substringBefore(' ').lowercase()}@acme.local","extension":"$ext","roles":["agent"],"title":"Agent","department":"Support","favorite":$fav,"presence":$pres}"""

    private fun msg(conv: String, seq: Long, from: String, body: String, clientId: String? = null, mentions: List<String> = emptyList()) =
        """{"id":"${"%08d".format(seq)}-${conv.substring(0, 4)}-4000-8000-000000000000","conversation_id":"$conv","seq":$seq,"sender_id":"$from","kind":"text","body":"$body","mentions":[${mentions.joinToString(",") { "\"$it\"" }}],"meta":{},"client_id":${clientId?.let { "\"$it\"" } ?: "null"},"files":[],"reactions":[],"created_at":"${java.time.Instant.now()}"}"""

    private fun dmJson(): String {
        val last = dmMessages.lastOrNull()
        return """{"id":"$dm","kind":"direct","created_at":"2026-12-05T09:00:00Z","last_seq":$dmSeq,"last_message_at":${if (last != null) "\"${java.time.Instant.now()}\"" else "null"},
            "members":[{"user_id":"$me","role":"member","last_read_seq":$dmSeq},{"user_id":"$bob","role":"member","last_read_seq":$dmSeq}],
            "me":{"role":"member","last_read_seq":$dmSeq,"muted":false,"pinned":false,"hidden":false,"unread":0,"mention_unread":0}}""".replace("\n", " ")
    }

    private val grpJson = """{"id":"$grp","kind":"group","title":"Night shift","created_at":"2026-12-05T09:00:00Z","last_seq":1,"last_message_at":"2026-12-05T09:00:00Z",
        "members":[{"user_id":"$me","role":"member","last_read_seq":1},{"user_id":"$bob","role":"owner","last_read_seq":1},{"user_id":"$cara","role":"member","last_read_seq":1}],
        "me":{"role":"member","last_read_seq":1,"muted":false,"pinned":false,"hidden":false,"unread":0,"mention_unread":0}}""".replace("\n", " ")

    @Before fun setUp() {
        runBlocking { g.sessions.signOut("test reset") }
        g.settings.trustedCas = emptyList()
        TrustStore.setTrusted(emptyList())
        sip = FakeSipServer("acme.local").start()
        val ha1 = sip.addUser("1001", "agent-pw")

        ca = HeldCertificate.Builder().certificateAuthority(0).commonName("ZenConnect Appliance CA").build()
        val leaf = HeldCertificate.Builder().signedBy(ca).addSubjectAlternativeName("127.0.0.1").addSubjectAlternativeName("localhost").build()
        api = MockWebServer()
        api.useHttps(HandshakeCertificates.Builder().heldCertificate(leaf, ca.certificate).build().sslSocketFactory(), false)
        val user = """{"id":"u1","tenant_id":"$tid","email":"alice@acme.local","display_name":"Alice Agent","roles":["agent"],"extension":"1001"}"""
        val tenants = """[{"id":"$tid","slug":"acme","name":"Acme","sip_domain":"acme.local"}]"""
        api.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path ?: ""
                val body = request.body.readUtf8()
                requests.add("${request.method} $path $body")
                fun json(s: String, code: Int = 200) = MockResponse().setResponseCode(code).setHeader("Content-Type", "application/json").setBody(s)
                val authed = request.getHeader("Authorization") == "Bearer test-token"
                if (path == "/api/v1/auth/token" && request.method == "POST") {
                    return json("""{"access_token":"test-token","token_type":"Bearer","expires_in":2592000,"user":$user,"tenants":$tenants}""")
                }
                if (!authed) return MockResponse().setResponseCode(401)
                return when {
                    path == "/api/v1/auth/token/revoke" -> MockResponse().setResponseCode(204)
                    path == "/api/v1/tenants/$tid/agent/sip" -> json("""{"extension":"1001","sip_domain":"acme.local","ha1":"$ha1","display_name":"Alice Agent","wss_url":"${sip.url}"}""")
                    path.startsWith("/api/v1/svc/acd/") -> MockResponse().setResponseCode(404)
                    path.startsWith("$base/stream") -> {
                        val n = streams.incrementAndGet()
                        val sb = StringBuilder("retry: 200\n\n")
                        if (n == 1) sb.append("data: {\"type\":\"hello\",\"data\":{\"connection_id\":\"conn1\",\"user_id\":\"$me\",\"client\":\"android\"}}\n\n")
                        frames.poll(2, TimeUnit.SECONDS)?.let { sb.append("data: ").append(it).append("\n\n") }
                        while (true) sb.append("data: ").append(frames.poll() ?: break).append("\n\n")
                        sb.append(": ping\n\n")
                        MockResponse().setHeader("Content-Type", "text/event-stream").setBody(sb.toString())
                    }
                    path == "$base/me" -> json(meJson())
                    path == "$base/me/status" -> {
                        myStatus = Regex("\"status\":\"(\\w+)\"").find(body)!!.groupValues[1]
                        json(meJson())
                    }
                    path == "$base/me/activity" -> MockResponse().setResponseCode(204)
                    path == "$base/presence" -> json("""{"items":[],"extensions":[]}""")
                    path.startsWith("$base/people") -> json(
                        """{"items":[${person(bob, "Bob Builder", "1002", bobFavorite, presence(bob, "available", "Available"))},${person(cara, "Cara Lead", "1003", false, presence(cara, "away", "At lunch"))}]}""",
                    )
                    path == "$base/favorites/$bob" -> { bobFavorite = request.method == "PUT"; MockResponse().setResponseCode(204) }
                    path.startsWith("$base/conversations?") -> json("""{"items":[${listOfNotNull(if (dmExists) dmJson() else null, grpJson).joinToString(",")}]}""")
                    path == "$base/conversations" && request.method == "POST" -> { val was = dmExists; dmExists = true; json(dmJson(), if (was) 200 else 201) }
                    path == "$base/conversations/$dm" -> if (dmExists) json(dmJson()) else MockResponse().setResponseCode(404)
                    path == "$base/conversations/$grp" -> json(grpJson)
                    path.startsWith("$base/conversations/") && path.endsWith("/read") -> MockResponse().setResponseCode(204)
                    path.startsWith("$base/conversations/") && path.endsWith("/typing") -> MockResponse().setResponseCode(204)
                    path.startsWith("$base/conversations/$dm/messages?") -> json("""{"items":[${dmMessages.joinToString(",")}],"has_more":false}""")
                    path.startsWith("$base/conversations/$grp/messages?") -> json("""{"items":[],"has_more":false}""")
                    path == "$base/conversations/$dm/messages" && request.method == "POST" -> {
                        val cid = Regex("\"client_id\":\"([^\"]+)\"").find(body)!!.groupValues[1]
                        val text = Regex("\"body\":\"([^\"]*)\"").find(body)!!.groupValues[1]
                        val m = msg(dm, ++dmSeq, me, text, cid)
                        dmMessages.add(m)
                        frames.add("""{"type":"message.created","data":{"conversation_id":"$dm","message":$m}}""")
                        json(m, 201)
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        api.start(InetAddress.getByName("127.0.0.1"), 0)
    }

    private fun meJson(): String {
        val avail = if (myStatus == "auto") "available" else myStatus
        val label = when (myStatus) { "dnd" -> "Do not disturb"; "busy" -> "Busy"; "away" -> "Away"; else -> "Available" }
        val p = """{"user_id":"$me","availability":"$avail","label":"$label","status":"$myStatus","clients":["android"]}"""
        return """{"user":${person(me, "Alice Agent", "1001", false, p)},"profile":{"status":"$myStatus","message":"","message_emoji":""},"presence":$p}"""
    }

    @After fun tearDown() {
        runCatching { runBlocking { g.sessions.signOut("test done") } }
        sip.close()
        api.shutdown()
    }

    private fun waitFor(what: String, ms: Long = 15_000, cond: () -> Boolean) {
        val end = System.currentTimeMillis() + ms
        while (System.currentTimeMillis() < end) {
            if (runCatching(cond).getOrDefault(false)) return
            Thread.sleep(100)
        }
        Log.e("CollabFlowTest", "requests: " + requests.joinToString("\n"))
        throw AssertionError("timed out waiting for: $what (store=${g.collab.store.value?.stream?.value})")
    }

    /** Screenshots for reviewers (pulled into the CI artifact as app/build/screenshots). */
    private fun shot(name: String) {
        compose.waitForIdle()
        Thread.sleep(400)
        val bmp = InstrumentationRegistry.getInstrumentation().uiAutomation.takeScreenshot() ?: return
        val dir = java.io.File(g.app.getExternalFilesDir(null), "screenshots").apply { mkdirs() }
        java.io.File(dir, "$name.png").outputStream().use { bmp.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it) }
    }

    private fun back() = androidx.test.uiautomator.UiDevice.getInstance(InstrumentationRegistry.getInstrumentation()).pressBack()

    /**
     * Closes a ModalBottomSheet with the back key. A back press that lands while the sheet is
     * still animating open is dropped, so wait for idle first and press again every 2 s until
     * the sheet is gone.
     */
    private fun closeSheet(tag: String) {
        compose.waitForIdle()
        var lastPress = 0L
        waitFor("$tag closed") {
            if (!tagShown(tag)) return@waitFor true
            val now = System.currentTimeMillis()
            if (now - lastPress > 2_000) { lastPress = now; back() }
            false
        }
    }

    private fun tagShown(tag: String) = compose.onAllNodes(hasTestTag(tag), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
    private fun textShown(tag: String, text: String) = compose.onAllNodes(hasTestTag(tag) and hasText(text, substring = true), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
    private fun sent(prefix: String) = requests.filter { it.startsWith(prefix) }

    private fun signIn() {
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("server")).fetchSemanticsNodes().isNotEmpty() }
        g.sessions.trust(ca.certificate)
        compose.onNodeWithTag("server").performTextClearance()
        compose.onNodeWithTag("server").performTextInput("127.0.0.1:${api.port}")
        compose.onNodeWithTag("email").performTextClearance()
        compose.onNodeWithTag("email").performTextInput("alice@acme.local")
        compose.onNodeWithTag("password").performTextInput("right-pw")
        compose.onNodeWithTag("signin").performClick()
        waitFor("signed in") { tagShown("tab_team") }
    }

    @Test fun presenceFavouritesDirectChatMentionsAndStatus() {
        signIn()
        // The stream opens with client=android: this phone shows online to colleagues.
        waitFor("stream open") { sent("GET $base/stream?client=android").isNotEmpty() }
        waitFor("my status in the header") { textShown("my_status_line", "Available") }

        // ---- Team: colleagues with presence, live updates, favourites
        compose.onNodeWithTag("tab_team").performClick()
        waitFor("Bob listed") { textShown("presence_1002", "Available") }
        assertTrue(textShown("presence_1003", "At lunch"))
        frames.add("""{"type":"presence.changed","data":${presence(bob, "busy", "On a call", "on_call")}}""")
        waitFor("Bob on a call") { textShown("presence_1002", "On a call") }
        shot("1-team")
        compose.onNodeWithTag("person_1003").performClick()
        waitFor("profile card") { tagShown("person_call") }
        shot("2-profile")
        closeSheet("person_sheet")
        compose.onNodeWithTag("person_1002").performTouchInput { longClick() }
        waitFor("favourite saved") { sent("PUT $base/favorites/$bob").isNotEmpty() }
        compose.onNodeWithTag("filter_favourites").performClick()
        waitFor("favourites filter") { tagShown("person_1002") && !tagShown("person_1003") }
        compose.onNodeWithTag("filter_all").performClick()

        // ---- Direct chat with Bob: created, send, receive, read
        compose.onNodeWithTag("chat_1002").performClick()
        waitFor("direct chat created") { sent("POST $base/conversations ").any { it.contains("\"kind\":\"direct\"") && it.contains(bob) } }
        waitFor("chat open") { textShown("chat_title", "Bob Builder") }
        compose.onNodeWithTag("composer").performTextInput("Hello Bob, can you take the Acme callback?")
        compose.onNodeWithTag("send").performClick()
        waitFor("sent") { sent("POST $base/conversations/$dm/messages").any { it.contains("Hello Bob, can you take the Acme callback?") && it.contains("client_id") } }
        waitFor("my bubble") { tagShown("msg_1") && !tagShown("pending") }

        frames.add("""{"type":"typing","data":{"conversation_id":"$dm","user_id":"$bob"}}""")
        waitFor("typing shown") { textShown("chat_subtitle", "typing") }
        val reply = msg(dm, ++dmSeq, bob, "Sure, on it")
        dmMessages.add(reply)
        frames.add("""{"type":"message.created","data":{"conversation_id":"$dm","message":$reply}}""")
        waitFor("Bob's reply shown") { tagShown("msg_2") }
        waitFor("read on screen") { sent("POST $base/conversations/$dm/read").any { it.contains("\"seq\":2") } }
        frames.add("""{"type":"read.updated","data":{"conversation_id":"$dm","user_id":"$bob","last_read_seq":2,"last_read_at":"${java.time.Instant.now()}"}}""")
        compose.onNodeWithTag("composer").performTextInput("Thanks! **Priority** customer, ticket `ACME-42`")
        shot("3-chat")
        compose.onNodeWithTag("composer").performTextClearance()

        // ---- A mention in a group while on another screen: unread badge and a notification
        compose.onNodeWithTag("chat_back").performClick()
        waitFor("home again") { tagShown("tab_chat") }
        compose.onNodeWithTag("tab_chat").performClick()
        waitFor("chat list") { tagShown("conversation_Night shift") }
        val mention = msg(grp, 2, cara, "<@$me> can you cover the queue at 6?", mentions = listOf(me))
        frames.add("""{"type":"message.created","data":{"conversation_id":"$grp","message":$mention}}""")
        waitFor("unread badge") { tagShown("unread_Night shift") && tagShown("chat_badge") }
        val nm = g.app.getSystemService(NotificationManager::class.java)
        waitFor("mention notification") { nm.activeNotifications.any { it.notification.channelId == ChatNotifications.CH_MENTIONS } }
        shot("4-chats")
        compose.onNodeWithTag("conversation_Night shift").performClick()
        waitFor("group open") { textShown("chat_title", "Night shift") }
        waitFor("group read") { sent("POST $base/conversations/$grp/read").isNotEmpty() }
        waitFor("notification cleared") { nm.activeNotifications.none { it.notification.channelId == ChatNotifications.CH_MENTIONS } }
        compose.onNodeWithTag("chat_back").performClick()

        // ---- My status: Do not disturb from the header
        waitFor("home") { tagShown("my_avatar") }
        compose.onNodeWithTag("my_avatar").performClick()
        waitFor("status sheet") { tagShown("status_dnd") }
        compose.onNodeWithTag("status_dnd").performClick()
        waitFor("status saved") { sent("PUT $base/me/status").any { it.contains("\"status\":\"dnd\"") } }
        waitFor("header shows DND") { textShown("my_status_line", "Do not disturb") }
        shot("5-status")
    }
}
