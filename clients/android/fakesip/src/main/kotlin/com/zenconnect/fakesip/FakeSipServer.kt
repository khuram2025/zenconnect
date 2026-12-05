package com.zenconnect.fakesip

import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import java.security.MessageDigest
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * Registrar + stateless-ish proxy for SIP over WebSocket. It parses just enough SIP to route;
 * it deliberately does not share code with the app's SIP stack, so a bug there is not mirrored here.
 */
class FakeSipServer(val domain: String = "acme.local") : AutoCloseable {
    private val server = MockWebServer()
    private val lock = Any()
    private val users = HashMap<String, String>() // extension -> HA1
    private val bindings = HashMap<String, Conn>() // extension -> connection
    private val hosts = HashMap<String, Conn>() // .invalid host from Via/Contact -> connection
    private val forwarded = HashMap<String, Fwd>() // our branch -> where the request came from
    private val byOrigBranch = HashMap<String, Fwd>() // caller's INVITE branch -> forwarded INVITE
    private val ids = AtomicInteger()
    private val nonce = "fake" + System.nanoTime()

    /** Every message seen, "<- " = received from a client, "-> " = sent to a client. */
    val log = CopyOnWriteArrayList<String>()

    /** Optional hook to rewrite or drop (return null) a message before it is forwarded. */
    @Volatile var interceptor: ((String) -> String?)? = null

    /** Answer REGISTER with this status instead of 200 (e.g. 403); null = normal. */
    @Volatile var registerFailure: Int? = null

    private class Conn(val id: Int, val ws: WebSocket)
    private data class Fwd(val from: Conn, val to: Conn, val origVia: List<String>, val ourBranch: String, val request: Map<String, String>)

    fun addUser(extension: String, password: String): String {
        val ha1 = md5("$extension:$domain:$password")
        synchronized(lock) { users[extension] = ha1 }
        return ha1
    }

    fun start(): FakeSipServer {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse =
                MockResponse().setHeader("Sec-WebSocket-Protocol", "sip").withWebSocketUpgrade(Listener())
        }
        server.start()
        return this
    }

    /** ws://host:port/ — on the emulator use the host as the test sees it. */
    val url: String get() = "ws://${server.hostName}:${server.port}/"

    fun isRegistered(ext: String) = synchronized(lock) { bindings.containsKey(ext) }

    fun awaitRegistered(ext: String, timeoutMs: Long = 10_000): Boolean = waitFor(timeoutMs) { isRegistered(ext) }

    /** Waits until a logged message matches. */
    fun awaitLog(timeoutMs: Long = 10_000, pred: (String) -> Boolean): String? {
        val end = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < end) {
            log.firstOrNull(pred)?.let { return it }
            Thread.sleep(20)
        }
        return null
    }

    fun count(pred: (String) -> Boolean) = log.count(pred)

    /** Closes every client connection (as if the network dropped). */
    fun dropConnections() {
        val all = synchronized(lock) { hosts.values.toSet() + bindings.values.toSet() }
        all.forEach { runCatching { it.ws.close(1001, "dropped") } }
        synchronized(lock) { bindings.clear(); hosts.clear() }
    }

    override fun close() {
        runCatching { dropConnections() }
        runCatching { server.shutdown() }
    }

    private inner class Listener : WebSocketListener() {
        private var conn: Conn? = null
        override fun onOpen(webSocket: WebSocket, response: Response) {
            conn = Conn(ids.incrementAndGet(), webSocket)
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            val c = conn ?: Conn(ids.incrementAndGet(), webSocket).also { conn = it }
            log.add("<- $text")
            try {
                synchronized(lock) { handle(c, text) }
            } catch (e: Exception) {
                log.add("!! ${e.javaClass.simpleName}: ${e.message}")
            }
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = forget()
        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = forget()
        private fun forget() {
            val c = conn ?: return
            synchronized(lock) {
                bindings.entries.removeIf { it.value === c }
                hosts.entries.removeIf { it.value === c }
            }
        }
    }

    // ------------------------------------------------------------------ minimal SIP parsing

    private class Msg(val start: String, val headers: MutableList<Pair<String, String>>, var body: String) {
        val isResponse get() = start.startsWith("SIP/2.0")
        val method get() = start.substringBefore(' ')
        var uri: String
            get() = start.split(' ')[1]
            set(v) { startLine = "$method $v SIP/2.0" }
        var startLine = start
        val status get() = start.split(' ')[1].toInt()
        fun h(n: String) = headers.firstOrNull { it.first.equals(n, true) }?.second
        fun all(n: String) = headers.filter { it.first.equals(n, true) }.map { it.second }
        fun remove(n: String) = headers.removeAll { it.first.equals(n, true) }
        fun encode(): String {
            val sb = StringBuilder(startLine).append("\r\n")
            headers.filter { !it.first.equals("Content-Length", true) }.forEach { sb.append(it.first).append(": ").append(it.second).append("\r\n") }
            sb.append("Content-Length: ").append(body.toByteArray().size).append("\r\n\r\n").append(body)
            return sb.toString()
        }
    }

    private val compact = mapOf("v" to "Via", "f" to "From", "t" to "To", "i" to "Call-ID", "m" to "Contact", "l" to "Content-Length", "c" to "Content-Type")

    private fun parse(text: String): Msg {
        val i = text.indexOf("\r\n\r\n")
        val head = if (i >= 0) text.substring(0, i) else text
        val body = if (i >= 0) text.substring(i + 4) else ""
        val lines = head.split("\r\n")
        val hs = mutableListOf<Pair<String, String>>()
        for (l in lines.drop(1)) {
            val k = l.substringBefore(':').trim()
            val v = l.substringAfter(':').trim()
            val name = compact[k.lowercase()] ?: k
            if (name.equals("Via", true) || name.equals("Record-Route", true) || name.equals("Route", true)) {
                v.split(Regex(",(?=(?:[^\"]*\"[^\"]*\")*[^\"]*$)")).forEach { hs.add(name to it.trim()) }
            } else hs.add(name to v)
        }
        return Msg(lines[0], hs, body)
    }

    private fun send(c: Conn, m: Msg) {
        var text: String? = m.encode()
        interceptor?.let { text = it(text!!) }
        val t = text ?: return
        log.add("-> $t")
        c.ws.send(t)
    }

    private fun reply(c: Conn, req: Msg, code: Int, reason: String, extra: List<Pair<String, String>> = emptyList(), toTag: Boolean = false) {
        val hs = mutableListOf<Pair<String, String>>()
        req.all("Via").forEach { hs.add("Via" to it) }
        hs.add("From" to req.h("From")!!)
        val to = req.h("To")!!
        hs.add("To" to if (toTag && !to.contains("tag=")) "$to;tag=srv${ids.incrementAndGet()}" else to)
        hs.add("Call-ID" to req.h("Call-ID")!!)
        hs.add("CSeq" to req.h("CSeq")!!)
        hs.addAll(extra)
        send(c, Msg("SIP/2.0 $code $reason", hs, ""))
    }

    private fun viaHost(via: String) = via.trim().split(' ').getOrNull(1)?.substringBefore(';')?.substringBefore(':')
    private fun branchOf(via: String) = Regex("branch=([^;]+)").find(via)?.groupValues?.get(1)
    private fun userOf(uri: String) = uri.substringAfter("sip:").substringBefore('@').substringBefore(';')
    private fun hostOf(uri: String) = uri.substringAfter("sip:").substringAfter('@').substringBefore(';').substringBefore('>').substringBefore(':')

    private fun handle(c: Conn, text: String) {
        if (text.isBlank()) return
        val m = parse(text)
        // A client's own Via host / Contact host identify its connection (responses carry other Vias).
        if (!m.isResponse) m.all("Via").firstOrNull()?.let { viaHost(it) }?.let { hosts[it] = c }
        m.h("Contact")?.let { ct -> Regex("<([^>]+)>").find(ct)?.groupValues?.get(1)?.let { hosts[hostOf(it)] = c } }
        if (m.isResponse) return onResponse(m)
        when {
            m.method == "REGISTER" -> onRegister(c, m)
            m.method == "ACK" && byOrigBranch.containsKey(branchOf(m.all("Via").first())) -> Unit // ACK for a non-2xx we relayed
            m.method == "CANCEL" -> onCancel(c, m)
            m.method == "OPTIONS" && m.h("To")?.contains("tag=") != true && userOf(m.uri) == m.uri.removePrefix("sip:") -> reply(c, m, 200, "OK")
            m.h("To")?.contains("tag=") == true -> inDialog(c, m)
            m.method == "INVITE" -> onInvite(c, m)
            else -> reply(c, m, 405, "Method Not Allowed")
        }
    }

    private fun authOk(m: Msg, header: String, ext: String): Boolean {
        val h = m.h(header) ?: return false
        val p = Regex("(\\w+)=(?:\"([^\"]*)\"|([^,\\s]+))").findAll(h).associate { it.groupValues[1].lowercase() to (it.groupValues[2].ifEmpty { it.groupValues[3] }) }
        val ha1 = users[ext] ?: return false
        if (p["username"] != ext || p["nonce"] != nonce || p["realm"] != domain) return false
        val ha2 = md5("${m.method}:${p["uri"]}")
        val expected = if (p["qop"] != null) md5("$ha1:$nonce:${p["nc"]}:${p["cnonce"]}:${p["qop"]}:$ha2") else md5("$ha1:$nonce:$ha2")
        return expected == p["response"]
    }

    private fun challenge(c: Conn, m: Msg, proxy: Boolean) {
        val h = "Digest realm=\"$domain\", nonce=\"$nonce\", qop=\"auth\", algorithm=MD5"
        reply(c, m, if (proxy) 407 else 401, if (proxy) "Proxy Authentication Required" else "Unauthorized",
            listOf((if (proxy) "Proxy-Authenticate" else "WWW-Authenticate") to h), toTag = true)
    }

    private fun onRegister(c: Conn, m: Msg) {
        val ext = userOf(m.h("To")!!.substringAfter('<').substringBefore('>'))
        if (!authOk(m, "Authorization", ext)) return challenge(c, m, proxy = false)
        registerFailure?.let { return reply(c, m, it, "Forbidden", toTag = true) }
        val contact = m.h("Contact") ?: ""
        val expires = Regex("expires=(\\d+)").find(contact)?.groupValues?.get(1)?.toInt() ?: m.h("Expires")?.toIntOrNull() ?: 300
        if (expires == 0) bindings.remove(ext) else bindings[ext] = c
        val uri = Regex("<([^>]+)>").find(contact)?.groupValues?.get(1) ?: ""
        reply(c, m, 200, "OK", if (expires == 0) emptyList() else listOf("Contact" to "<$uri>;expires=$expires"), toTag = true)
    }

    private fun onInvite(c: Conn, m: Msg) {
        val caller = userOf(m.h("From")!!.substringAfter('<').substringBefore('>'))
        if (!authOk(m, "Proxy-Authorization", caller)) return challenge(c, m, proxy = true)
        val target = userOf(m.uri)
        val to = bindings[target] ?: return reply(c, m, 404, "Not Found", toTag = true)
        reply(c, m, 100, "Trying")
        val origVia = m.all("Via")
        val branch = "z9hG4bKfwd" + ids.incrementAndGet()
        m.remove("Proxy-Authorization")
        m.headers.add(0, "Via" to "SIP/2.0/WSS fake.invalid;branch=$branch")
        m.headers.add(1, "Record-Route" to "<sip:fake.invalid;lr>")
        val contactOfTarget = "sip:$target@$domain"
        m.uri = contactOfTarget
        val fwd = Fwd(c, to, origVia, branch, mapOf("uri" to contactOfTarget, "from" to m.h("From")!!, "to" to m.h("To")!!, "callid" to m.h("Call-ID")!!, "cseq" to m.h("CSeq")!!))
        forwarded[branch] = fwd
        branchOf(origVia.first())?.let { byOrigBranch[it] = fwd }
        send(to, m)
    }

    private fun onCancel(c: Conn, m: Msg) {
        val fwd = byOrigBranch[branchOf(m.all("Via").first()) ?: ""] ?: return reply(c, m, 481, "Call/Transaction Does Not Exist")
        reply(c, m, 200, "OK")
        val r = fwd.request
        val hs = mutableListOf("Via" to "SIP/2.0/WSS fake.invalid;branch=${fwd.ourBranch}", "Max-Forwards" to "70", "From" to r["from"]!!, "To" to r["to"]!!,
            "Call-ID" to r["callid"]!!, "CSeq" to "${r["cseq"]!!.substringBefore(' ')} CANCEL")
        send(fwd.to, Msg("CANCEL ${r["uri"]} SIP/2.0", hs, ""))
    }

    private fun inDialog(c: Conn, m: Msg) {
        val target = hosts[hostOf(m.uri)]
        if (target == null) {
            if (m.method != "ACK") reply(c, m, 404, "Not Found")
            return
        }
        m.remove("Route")
        if (m.method == "ACK") {
            send(target, m)
            return
        }
        val branch = "z9hG4bKfwd" + ids.incrementAndGet()
        val origVia = m.all("Via")
        m.headers.add(0, "Via" to "SIP/2.0/WSS fake.invalid;branch=$branch")
        forwarded[branch] = Fwd(c, target, origVia, branch, emptyMap())
        send(target, m)
    }

    private fun onResponse(m: Msg) {
        val top = m.all("Via").firstOrNull() ?: return
        val branch = branchOf(top) ?: return
        val fwd = forwarded[branch] ?: return
        val idx = m.headers.indexOfFirst { it.first.equals("Via", true) }
        m.headers.removeAt(idx)
        if (m.status == 100) return
        send(fwd.from, m)
    }

    companion object {
        fun md5(s: String): String = MessageDigest.getInstance("MD5").digest(s.toByteArray()).joinToString("") { "%02x".format(it) }

        fun waitFor(timeoutMs: Long, cond: () -> Boolean): Boolean {
            val end = System.currentTimeMillis() + timeoutMs
            while (System.currentTimeMillis() < end) {
                if (cond()) return true
                TimeUnit.MILLISECONDS.sleep(20)
            }
            return cond()
        }
    }
}
