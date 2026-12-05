package com.zenconnect.sip

/**
 * A SIP request or response (RFC 3261). Header names are kept as sent; lookups are
 * case-insensitive and understand compact forms (i = Call-ID, v = Via, ...).
 * Comma-joined values of list headers (Via, Contact, Route, Record-Route) are split on parse.
 */
sealed class SipMessage {
    val headers: MutableList<Pair<String, String>> = mutableListOf()
    var body: String = ""

    fun header(name: String): String? {
        val n = canonical(name)
        return headers.firstOrNull { canonical(it.first) == n }?.second
    }

    fun headerValues(name: String): List<String> {
        val n = canonical(name)
        return headers.filter { canonical(it.first) == n }.map { it.second }
    }

    fun setHeader(name: String, value: String): SipMessage {
        removeHeader(name)
        headers.add(name to value)
        return this
    }

    fun addHeader(name: String, value: String): SipMessage {
        headers.add(name to value)
        return this
    }

    fun removeHeader(name: String) {
        val n = canonical(name)
        headers.removeAll { canonical(it.first) == n }
    }

    val callId: String get() = header("Call-ID") ?: ""
    val cseq: CSeq get() = CSeq.parse(header("CSeq") ?: "0 UNKNOWN")
    val from: NameAddr get() = NameAddr.parse(header("From") ?: "<sip:invalid>")
    val to: NameAddr get() = NameAddr.parse(header("To") ?: "<sip:invalid>")
    val topVia: Via? get() = header("Via")?.let { Via.parse(it) }
    val contentType: String? get() = header("Content-Type")?.substringBefore(';')?.trim()?.lowercase()
    val hasSdp: Boolean get() = body.isNotBlank() && (contentType == null || contentType == "application/sdp")

    protected abstract fun startLine(): String

    fun encode(): String {
        val sb = StringBuilder()
        sb.append(startLine()).append("\r\n")
        for ((k, v) in headers) {
            if (canonical(k) == "content-length") continue
            sb.append(k).append(": ").append(v).append("\r\n")
        }
        sb.append("Content-Length: ").append(body.toByteArray(Charsets.UTF_8).size).append("\r\n\r\n")
        sb.append(body)
        return sb.toString()
    }

    override fun toString(): String = encode()

    companion object {
        private val COMPACT = mapOf(
            "i" to "call-id", "m" to "contact", "e" to "content-encoding", "l" to "content-length",
            "c" to "content-type", "f" to "from", "s" to "subject", "k" to "supported", "t" to "to",
            "v" to "via", "r" to "refer-to", "b" to "referred-by", "o" to "event", "u" to "allow-events",
            "x" to "session-expires",
        )
        private val LIST_HEADERS = setOf("via", "contact", "route", "record-route")

        fun canonical(name: String): String {
            val l = name.trim().lowercase()
            return COMPACT[l] ?: l
        }

        /** Parses one SIP message (one WebSocket frame carries exactly one message, RFC 7118). */
        fun parse(text: String): SipMessage {
            val sep = text.indexOf("\r\n\r\n").let { if (it >= 0) it to 4 else text.indexOf("\n\n") to 2 }
            val head = if (sep.first >= 0) text.substring(0, sep.first) else text
            var body = if (sep.first >= 0) text.substring(sep.first + sep.second) else ""
            val rawLines = head.split("\r\n", "\n")
            // Unfold continuation lines (leading whitespace).
            val lines = mutableListOf<String>()
            for (l in rawLines) {
                if ((l.startsWith(" ") || l.startsWith("\t")) && lines.isNotEmpty()) {
                    lines[lines.size - 1] = lines.last() + " " + l.trim()
                } else lines.add(l)
            }
            if (lines.isEmpty() || lines[0].isBlank()) throw SipParseException("empty message")
            val start = lines[0].trim()
            val msg: SipMessage = if (start.startsWith("SIP/2.0 ")) {
                val parts = start.split(" ", limit = 3)
                val code = parts.getOrNull(1)?.toIntOrNull() ?: throw SipParseException("bad status line: $start")
                SipResponse(code, parts.getOrElse(2) { "" })
            } else {
                val parts = start.split(" ")
                if (parts.size != 3 || parts[2] != "SIP/2.0") throw SipParseException("bad request line: $start")
                SipRequest(parts[0], parts[1])
            }
            for (l in lines.drop(1)) {
                if (l.isBlank()) continue
                val i = l.indexOf(':')
                if (i <= 0) throw SipParseException("bad header line: $l")
                val name = l.substring(0, i).trim()
                val value = l.substring(i + 1).trim()
                if (canonical(name) in LIST_HEADERS) {
                    splitList(value).forEach { msg.headers.add(name to it) }
                } else msg.headers.add(name to value)
            }
            msg.header("Content-Length")?.trim()?.toIntOrNull()?.let { len ->
                val bytes = body.toByteArray(Charsets.UTF_8)
                if (len < bytes.size) body = String(bytes, 0, len, Charsets.UTF_8)
            }
            msg.body = body
            return msg
        }

        /** Splits a comma-separated header value, ignoring commas inside quotes and <>. */
        fun splitList(value: String): List<String> {
            val out = mutableListOf<String>()
            var quoted = false
            var angle = false
            var start = 0
            var i = 0
            while (i < value.length) {
                val c = value[i]
                when {
                    c == '\\' && quoted -> i++
                    c == '"' -> quoted = !quoted
                    !quoted && c == '<' -> angle = true
                    !quoted && c == '>' -> angle = false
                    !quoted && !angle && c == ',' -> {
                        value.substring(start, i).trim().takeIf { it.isNotEmpty() }?.let(out::add)
                        start = i + 1
                    }
                }
                i++
            }
            value.substring(start).trim().takeIf { it.isNotEmpty() }?.let(out::add)
            return out
        }
    }
}

class SipRequest(val method: String, var uri: String) : SipMessage() {
    override fun startLine() = "$method $uri SIP/2.0"
}

class SipResponse(val status: Int, val reason: String) : SipMessage() {
    override fun startLine() = "SIP/2.0 $status $reason"
}

class SipParseException(msg: String) : Exception(msg)

data class CSeq(val number: Long, val method: String) {
    override fun toString() = "$number $method"

    companion object {
        fun parse(v: String): CSeq {
            val p = v.trim().split(Regex("\\s+"))
            return CSeq(p.getOrNull(0)?.toLongOrNull() ?: 0, p.getOrElse(1) { "" }.uppercase())
        }
    }
}

/** Header parameters (;name=value or ;flag), order kept. */
class Params(private val items: MutableList<Pair<String, String?>> = mutableListOf()) {
    operator fun get(name: String): String? = items.firstOrNull { it.first.equals(name, true) }?.second
    fun has(name: String) = items.any { it.first.equals(name, true) }
    operator fun set(name: String, value: String?) {
        val i = items.indexOfFirst { it.first.equals(name, true) }
        if (i >= 0) items[i] = name to value else items.add(name to value)
    }
    fun remove(name: String) { items.removeAll { it.first.equals(name, true) } }
    fun copy() = Params(items.toMutableList())
    override fun toString() = items.joinToString("") { (k, v) -> if (v == null) ";$k" else ";$k=$v" }

    companion object {
        fun parse(s: String): Params {
            val p = Params()
            splitParams(s).forEach { part ->
                if (part.isBlank()) return@forEach
                val eq = part.indexOf('=')
                if (eq < 0) p.items.add(part.trim() to null) else p.items.add(part.substring(0, eq).trim() to part.substring(eq + 1).trim())
            }
            return p
        }

        /** Splits on ';' outside quotes. */
        internal fun splitParams(s: String): List<String> {
            val out = mutableListOf<String>()
            var quoted = false
            val cur = StringBuilder()
            for (c in s) {
                if (c == '"') quoted = !quoted
                if (c == ';' && !quoted) { out.add(cur.toString()); cur.clear() } else cur.append(c)
            }
            out.add(cur.toString())
            return out
        }
    }
}

/** sip:user@host:port;params (headers after ? are kept verbatim). */
data class SipUri(
    val scheme: String = "sip",
    val user: String?,
    val host: String,
    val port: Int? = null,
    val params: Params = Params(),
    val headers: String? = null,
) {
    override fun toString(): String = buildString {
        append(scheme).append(':')
        if (user != null) append(user).append('@')
        append(host)
        if (port != null) append(':').append(port)
        append(params.toString())
        if (headers != null) append('?').append(headers)
    }

    companion object {
        fun parse(s: String): SipUri {
            var rest = s.trim()
            val colon = rest.indexOf(':')
            if (colon <= 0) throw SipParseException("bad uri: $s")
            val scheme = rest.substring(0, colon).lowercase()
            rest = rest.substring(colon + 1)
            var headers: String? = null
            rest.indexOf('?').takeIf { it >= 0 }?.let { headers = rest.substring(it + 1); rest = rest.substring(0, it) }
            val semi = rest.indexOf(';')
            val params = if (semi >= 0) Params.parse(rest.substring(semi + 1)) else Params()
            if (semi >= 0) rest = rest.substring(0, semi)
            val at = rest.lastIndexOf('@')
            val user = if (at >= 0) rest.substring(0, at) else null
            var hostPort = if (at >= 0) rest.substring(at + 1) else rest
            var port: Int? = null
            if (hostPort.startsWith("[")) {
                val end = hostPort.indexOf(']')
                if (end > 0 && hostPort.length > end + 2 && hostPort[end + 1] == ':') {
                    port = hostPort.substring(end + 2).toIntOrNull()
                    hostPort = hostPort.substring(0, end + 1)
                }
            } else if (hostPort.count { it == ':' } == 1) {
                port = hostPort.substringAfter(':').toIntOrNull()
                hostPort = hostPort.substringBefore(':')
            }
            return SipUri(scheme, user, hostPort, port, params, headers)
        }
    }
}

/** "Display Name" <uri>;params, or a bare uri;params. */
data class NameAddr(val display: String?, val uri: SipUri, val params: Params = Params()) {
    val tag: String? get() = params["tag"]

    fun withTag(tag: String): NameAddr = copy(params = params.copy().also { it["tag"] = tag })

    override fun toString(): String = buildString {
        if (!display.isNullOrEmpty()) append('"').append(display.replace("\\", "\\\\").replace("\"", "\\\"")).append("\" ")
        append('<').append(uri.toString()).append('>')
        append(params.toString())
    }

    companion object {
        fun parse(s: String): NameAddr {
            val v = s.trim()
            val lt = v.indexOf('<')
            if (lt >= 0) {
                val gt = v.indexOf('>', lt)
                if (gt < 0) throw SipParseException("bad name-addr: $s")
                var display = v.substring(0, lt).trim()
                if (display.startsWith("\"") && display.endsWith("\"") && display.length >= 2) {
                    display = display.substring(1, display.length - 1).replace("\\\"", "\"").replace("\\\\", "\\")
                }
                val uri = SipUri.parse(v.substring(lt + 1, gt))
                val rest = v.substring(gt + 1).trim().removePrefix(";")
                return NameAddr(display.ifEmpty { null }, uri, if (rest.isEmpty()) Params() else Params.parse(rest))
            }
            // addr-spec form: parameters after the URI belong to the header (RFC 3261 20.10).
            val semi = v.indexOf(';')
            val uriPart = if (semi >= 0) v.substring(0, semi) else v
            val params = if (semi >= 0) Params.parse(v.substring(semi + 1)) else Params()
            return NameAddr(null, SipUri.parse(uriPart), params)
        }
    }
}

data class Via(val transport: String, val sentBy: String, val params: Params) {
    val branch: String? get() = params["branch"]
    override fun toString() = "SIP/2.0/$transport $sentBy$params"

    companion object {
        fun parse(s: String): Via {
            val v = s.trim()
            val sp = v.indexOf(' ')
            val proto = v.substring(0, sp).split('/')
            val rest = v.substring(sp + 1).trim()
            val semi = rest.indexOf(';')
            val sentBy = (if (semi >= 0) rest.substring(0, semi) else rest).trim()
            return Via(proto.getOrElse(2) { "WSS" }, sentBy, if (semi >= 0) Params.parse(rest.substring(semi + 1)) else Params())
        }
    }
}
