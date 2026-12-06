package com.zenconnect.core.collab

import com.zenconnect.core.TrustStore
import com.zenconnect.core.ZenApi
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonObject
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.net.InetAddress
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * The collab client against a fake collab API behind web-admin's proxy paths, including the live
 * stream: frames the test queues are served as server-sent events.
 */
class CollabStoreTest {
    private lateinit var server: MockWebServer
    private lateinit var scope: CoroutineScope
    private val requests = CopyOnWriteArrayList<Pair<String, String>>()
    private val frames = LinkedBlockingQueue<String>()
    private val streams = AtomicInteger()
    @Volatile private var streamCode = 200
    @Volatile private var failSends = 0
    private var unauthorized = 0

    private val tid = "11111111-2222-3333-4444-555555555555"
    private val me = "aaaaaaaa-0000-0000-0000-000000000001"
    private val bob = "bbbbbbbb-0000-0000-0000-000000000002"
    private val cara = "cccccccc-0000-0000-0000-000000000003"
    private val c1 = "c1c1c1c1-0000-0000-0000-000000000001"
    private val base get() = "/api/v1/svc/collab/tenants/$tid"

    private fun person(id: String, name: String, ext: String, fav: Boolean = false, avail: String = "available") =
        """{"user_id":"$id","display_name":"$name","email":"${name.lowercase()}@acme.local","extension":"$ext","roles":["agent"],"favorite":$fav,
            "presence":{"user_id":"$id","availability":"$avail","label":"Available","status":"auto","clients":["web"],"since":"2026-12-05T10:00:00Z"}}"""

    private fun msg(seq: Long, from: String, body: String, clientId: String? = null, conv: String = c1) =
        """{"id":"m$seq-0000-0000-0000-000000000000","conversation_id":"$conv","seq":$seq,"sender_id":"$from","kind":"text","body":"$body",
            "mentions":${if (body.contains("<@$me>")) "[\"$me\"]" else "[]"},"meta":{},"client_id":${clientId?.let { "\"$it\"" } ?: "null"},
            "files":[],"reactions":[],"created_at":"2026-12-05T10:0$seq:00Z"}"""

    private val conv1 = """{"id":"$c1","kind":"direct","created_at":"2026-12-05T09:00:00Z","last_seq":2,"last_message_at":"2026-12-05T10:02:00Z",
        "last_message":{"id":"m2","seq":2,"sender_id":"$bob","kind":"text","preview":"hello <@$me>","has_files":false,"deleted":false},
        "members":[{"user_id":"$me","role":"member","last_read_seq":1},{"user_id":"$bob","role":"member","last_read_seq":2}],
        "me":{"role":"member","last_read_seq":1,"muted":false,"pinned":false,"hidden":false,"unread":1,"mention_unread":1}}"""

    @Before fun setUp() {
        val ca = HeldCertificate.Builder().certificateAuthority(0).commonName("test CA").build()
        val leaf = HeldCertificate.Builder().signedBy(ca).addSubjectAlternativeName("127.0.0.1").addSubjectAlternativeName("localhost").build()
        server = MockWebServer()
        server.useHttps(HandshakeCertificates.Builder().heldCertificate(leaf, ca.certificate).build().sslSocketFactory(), false)
        TrustStore.setTrusted(listOf(TrustStore.toPem(ca.certificate)))
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path!!
                val body = request.body.readUtf8()
                requests.add("${request.method} $path" to body)
                fun ok(s: String, code: Int = 200) = MockResponse().setResponseCode(code).setHeader("Content-Type", "application/json").setBody(s)
                if (request.getHeader("Authorization") != "Bearer tok") return MockResponse().setResponseCode(401)
                return when {
                    path.startsWith("$base/stream") -> {
                        if (streamCode != 200) return MockResponse().setResponseCode(streamCode)
                        val n = streams.incrementAndGet()
                        val sb = StringBuilder("retry: 100\n\n")
                        if (n == 1) sb.append("data: {\"type\":\"hello\",\"data\":{\"connection_id\":\"conn$n\",\"user_id\":\"$me\",\"client\":\"android\"}}\n\n")
                        // Serve queued frames, waiting a little for the test to queue some.
                        // One line per frame, as the server writes them (a line break would end the data field).
                        frames.poll(1, TimeUnit.SECONDS)?.let { sb.append("data: ").append(it.replace("\n", " ")).append("\n\n") }
                        while (true) sb.append("data: ").append((frames.poll() ?: break).replace("\n", " ")).append("\n\n")
                        sb.append(": ping\n\n")
                        MockResponse().setHeader("Content-Type", "text/event-stream").setBody(sb.toString())
                    }
                    path == "$base/me" -> ok("""{"user":${person(me, "Alice", "1001")},"profile":{"status":"auto","message":"","message_emoji":""},
                        "presence":{"user_id":"$me","availability":"available","label":"Available","status":"auto","clients":["android"]}}""")
                    path == "$base/me/status" -> ok("""{"user":${person(me, "Alice", "1001")},"profile":{"status":"dnd"},
                        "presence":{"user_id":"$me","availability":"dnd","label":"Do not disturb","status":"dnd","clients":["android"]}}""")
                    path == "$base/me/activity" -> MockResponse().setResponseCode(204)
                    path.startsWith("$base/people") -> ok("""{"items":[${person(bob, "Bob", "1002", fav = true)},${person(cara, "Cara", "1003", avail = "offline")}]}""")
                    path == "$base/presence" -> ok("""{"items":[],"extensions":[{"extension":"1002","state":"on_call","user_id":"$bob"},{"extension":"1009","state":"idle"},
                        {"extension":"1100","state":"idle","user_id":null,"registered":true}],"registrations_known":true}""")
                    path.startsWith("$base/directory") -> ok("""{"items":[{"user_id":"$me","extension":"1001","name":"Alice","is_me":true},
                        {"user_id":"$bob","extension":"1002","name":"Bob","favorite":true},{"user_id":null,"extension":"1100","name":"Reception","line":{"extension":"1100","state":"idle","registered":true}}],
                        "truncated":false,"registrations_known":true}""")
                    path.startsWith("$base/favorites/") -> MockResponse().setResponseCode(204)
                    path.startsWith("$base/conversations?") -> ok("""{"items":[$conv1]}""")
                    path == "$base/conversations" && request.method == "POST" -> ok(conv1, 200)
                    path == "$base/conversations/$c1" -> ok(conv1)
                    path == "$base/conversations/$c1/read" -> MockResponse().setResponseCode(204)
                    path == "$base/conversations/$c1/typing" -> MockResponse().setResponseCode(204)
                    path.startsWith("$base/conversations/$c1/messages?") -> ok("""{"items":[${msg(1, me, "hi")},${msg(2, bob, "hello <@$me>")}],"has_more":false}""")
                    path == "$base/conversations/$c1/messages" && request.method == "POST" -> {
                        if (failSends > 0) { failSends--; return MockResponse().setResponseCode(503) }
                        val cid = Regex("\"client_id\":\"([^\"]+)\"").find(body)!!.groupValues[1]
                        val text = Regex("\"body\":\"([^\"]*)\"").find(body)?.groupValues?.get(1) ?: ""
                        ok(msg(3, me, text, cid), 201)
                    }
                    path.startsWith("$base/conversations/$c1/messages/") && path.contains("/reactions/") -> MockResponse().setResponseCode(204)
                    path.startsWith("$base/conversations/$c1/files?") -> ok("""{"id":"f1f1f1f1-0000-0000-0000-000000000001","filename":"a.png","content_type":"image/png","size":4}""", 201)
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        server.start(InetAddress.getByName("127.0.0.1"), 0)
        scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    }

    @After fun tearDown() {
        scope.cancel()
        server.shutdown()
        TrustStore.setTrusted(emptyList())
    }

    private fun store(): CollabStore {
        val http = TrustStore.client(OkHttpClient())
        val api = ZenApi("127.0.0.1:${server.port}", http, "tok")
        return CollabStore(CollabApi(api, tid), http, scope, onUnauthorized = { unauthorized++ })
    }

    private fun waitFor(what: String, ms: Long = 5_000, cond: () -> Boolean) {
        val end = System.currentTimeMillis() + ms
        while (!cond()) {
            if (System.currentTimeMillis() > end) throw AssertionError("timed out waiting for: $what")
            Thread.sleep(20)
        }
    }

    private fun sent(prefix: String) = requests.filter { it.first.startsWith(prefix) }

    @Test fun loadsListsAndFollowsTheLiveStream() {
        val s = store()
        s.start()
        waitFor("lists") { s.loaded.value }
        assertEquals(setOf(bob, cara), s.people.value.keys)
        assertTrue(s.people.value[bob]!!.favorite)
        assertEquals("on_call", s.extensions.value["1002"]?.state)
        assertNull("idle extensions are not kept", s.extensions.value["1009"])
        // The Team directory: phone-only extensions too, and phone registration.
        assertEquals(listOf("u_$me", "u_$bob", "x_1100"), s.directory.value?.map { it.key })
        assertTrue(s.registrationsKnown.value)
        assertEquals(true, s.extensions.value["1100"]?.registered)
        assertEquals("Phone online", lineText(s.extensions.value["1100"], true))
        assertEquals("Phone offline", lineText(null, true))
        assertEquals("available", lineAvailability(s.extensions.value["1100"], true))
        assertEquals(1, s.unreadTotal.value)
        assertEquals("hello @Alice", s.previewOf(s.conversations.value[c1]!!))
        assertEquals("Bob", s.titleOf(s.conversations.value[c1]!!))
        waitFor("hello") { s.connectionId != null }
        assertTrue(sent("GET $base/stream?client=android").isNotEmpty())

        // presence changes arrive on the stream
        frames.add("""{"type":"presence.changed","data":{"user_id":"$cara","availability":"busy","activity":"on_call","label":"On a call","status":"auto","clients":["web"]}}""")
        waitFor("cara busy") { s.presenceOf(cara)?.availability == "busy" }
        assertEquals("On a call", s.presenceOf(cara)?.label)

        // idle goes to the server with this app's connection
        s.setIdle(true)
        waitFor("activity") { sent("POST $base/me/activity").isNotEmpty() }
        val act = sent("POST $base/me/activity").first().second
        assertTrue(act, act.contains("\"idle\":true") && act.contains("\"connection_id\":\"conn"))

        frames.add("""{"type":"favorite.changed","data":{"user_id":"$cara","favorite":true}}""")
        waitFor("fav") { s.people.value[cara]?.favorite == true }
        frames.add("""{"type":"extension.changed","data":{"extension":"1002","state":"idle","user_id":"$bob"}}""")
        waitFor("bob idle") { s.extensions.value["1002"] == null }
        frames.add("""{"type":"extension.changed","data":{"extension":"1100","state":"ringing","user_id":null,"registered":true}}""")
        waitFor("reception ringing") { s.extensions.value["1100"]?.state == "ringing" }
        assertEquals("Ringing", lineText(s.extensions.value["1100"], true))
        frames.add("""{"type":"extension.changed","data":{"extension":"1100","state":"idle","user_id":null,"registered":false}}""")
        waitFor("reception phone off") { s.extensions.value["1100"]?.registered == false }
        assertEquals("offline", lineAvailability(s.extensions.value["1100"], true))
        s.stop()
    }

    @Test fun incomingMessagesCountUnreadNotifyAndReadWhenOnScreen() = runBlocking {
        val s = store()
        s.start()
        waitFor("lists") { s.loaded.value }
        waitFor("hello") { s.connectionId != null }
        val event = scope.launch { s.events.first { it is CollabEvent.NewMessage } }
        frames.add("""{"type":"message.created","data":{"conversation_id":"$c1","message":${msg(3, bob, "are you there <@$me>?")}}}""")
        waitFor("unread 2") { s.unreadTotal.value == 2 }
        assertEquals(2, s.conversations.value[c1]!!.me.mentionUnread)
        withTimeout(3_000) { event.join() }

        // typing shows, then a message from the typist clears it
        frames.add("""{"type":"typing","data":{"conversation_id":"$c1","user_id":"$bob"}}""")
        waitFor("typing") { s.typing.value[c1]?.containsKey(bob) == true }

        // opening the chat loads it and marks it read up to the newest message
        assertNull(s.open(c1))
        s.focused = c1
        waitFor("read") { sent("POST $base/conversations/$c1/read").isNotEmpty() }
        assertEquals("""{"seq":3}""", sent("POST $base/conversations/$c1/read").last().second)
        assertEquals(0, s.unreadTotal.value)

        // on screen: a new message is read at once and does not notify
        frames.add("""{"type":"message.created","data":{"conversation_id":"$c1","message":${msg(4, bob, "ok")}}}""")
        waitFor("seq 4 read") { sent("POST $base/conversations/$c1/read").any { it.second == """{"seq":4}""" } }
        assertEquals(0, s.unreadTotal.value)
        assertEquals(listOf(1L, 2L, 4L), s.threads.value[c1]!!.messages.map { it.seq })
        assertTrue(s.typing.value[c1]?.containsKey(bob) != true)
        s.focused = null

        // reactions from others
        frames.add("""{"type":"reaction.changed","data":{"conversation_id":"$c1","message_id":"m4-0000-0000-0000-000000000000","reactions":[{"emoji":"👍","user_ids":["$bob"]}],"user_id":"$bob","emoji":"👍","added":true}}""")
        waitFor("reaction") { s.threads.value[c1]!!.messages.last().reactions.isNotEmpty() }

        // read on another device of mine clears unread here
        frames.add("""{"type":"message.created","data":{"conversation_id":"$c1","message":${msg(5, bob, "ping")}}}""")
        waitFor("unread again") { s.unreadTotal.value == 1 }
        frames.add("""{"type":"read.updated","data":{"conversation_id":"$c1","user_id":"$me","last_read_seq":5}}""")
        waitFor("read elsewhere") { s.unreadTotal.value == 0 }
        s.stop()
    }

    @Test fun sendingIsOptimisticRetriedAndNotDuplicated() = runBlocking {
        val s = store()
        s.start()
        waitFor("lists") { s.loaded.value }
        s.open(c1)
        failSends = 1
        val p = s.send(c1, "  hello bob  ")!!
        assertEquals("hello bob", p.body)
        waitFor("failed") { s.pending.value.firstOrNull()?.failed != null }
        s.retry(p.clientId)
        waitFor("sent") { s.pending.value.isEmpty() }
        val posts = sent("POST $base/conversations/$c1/messages")
        assertEquals(2, posts.size)
        assertTrue("same client id on retry", posts.all { it.second.contains("\"client_id\":\"${p.clientId}\"") })
        assertEquals(3L, s.threads.value[c1]!!.messages.last().seq)
        // The stream's copy of the same message does not add a second one.
        frames.add("""{"type":"message.created","data":{"conversation_id":"$c1","message":${msg(3, me, "hello bob", p.clientId)}}}""")
        Thread.sleep(1_500)
        assertEquals(3, s.threads.value[c1]!!.messages.size)
        assertEquals(1, s.unreadTotal.value) // my own message does not count

        // a file goes up first, then the message names it
        s.send(c1, "", attachments = listOf(Attachment("a.png", "image/png", byteArrayOf(1, 2, 3, 4))))
        waitFor("file sent") { s.pending.value.isEmpty() && sent("POST $base/conversations/$c1/messages").size == 3 }
        val up = sent("POST $base/conversations/$c1/files?filename=a.png")
        assertEquals(1, up.size)
        assertTrue(sent("POST $base/conversations/$c1/messages").last().second.contains("\"file_ids\":[\"f1f1f1f1-0000-0000-0000-000000000001\"]"))

        // reactions toggle: PUT then DELETE, emoji URL-encoded
        val mid = s.threads.value[c1]!!.messages.first().id
        assertNull(s.toggleReaction(c1, mid, "👍"))
        assertEquals(listOf(me), s.threads.value[c1]!!.messages.first().reactions.single().userIds)
        assertNull(s.toggleReaction(c1, mid, "👍"))
        assertTrue(s.threads.value[c1]!!.messages.first().reactions.isEmpty())
        assertEquals(listOf("PUT", "DELETE"), sent("").filter { it.first.contains("/reactions/") }.map { it.first.substringBefore(' ') })
        assertTrue(sent("PUT $base/conversations/$c1/messages/$mid/reactions/%F0%9F%91%8D").isNotEmpty())
        s.stop()
    }

    @Test fun statusFavouritesAndDirectChats() = runBlocking {
        val s = store()
        s.start()
        waitFor("lists") { s.loaded.value }
        assertNull(s.setStatus("dnd", 60))
        assertEquals("""{"status":"dnd","minutes":60}""", sent("PUT $base/me/status").single().second)
        assertEquals("dnd", s.me.value!!.presence.availability)
        assertEquals("dnd", s.presenceOf(me)?.availability)

        assertNull(s.setFavorite(cara, true))
        assertTrue(s.people.value[cara]!!.favorite)
        assertTrue(sent("PUT $base/favorites/$cara").isNotEmpty())

        // the direct chat with Bob already exists locally: no POST
        assertEquals(c1, s.openDirect(bob))
        assertTrue(sent("POST $base/conversations").none { !it.first.contains("/conversations/") })
        s.stop()
    }

    @Test fun streamStatesForMissingServiceAndEndedSignIn() {
        streamCode = 404
        val s = store()
        s.start()
        waitFor("unavailable") { s.stream.value is StreamState.Unavailable }
        s.stop()

        streamCode = 401
        val s2 = store()
        s2.start()
        waitFor("unauthorized") { s2.stream.value == StreamState.Unauthorized }
        assertTrue(unauthorized >= 1)
        assertFalse(s2.running)
    }

    @Test fun parsesFrames() {
        val f = EventStream.parse("""{"type":"typing","data":{"conversation_id":"x","user_id":"y"}}""")!!
        assertEquals("typing", f.type)
        assertEquals(2, f.data.size)
        assertNull(EventStream.parse("not json"))
        assertEquals(JsonObject(emptyMap()), EventStream.parse("""{"type":"x"}""")!!.data)
        assertNotNull(EventStream.parse("""{"type":"hello","data":{"connection_id":"c"}}"""))
    }
}
