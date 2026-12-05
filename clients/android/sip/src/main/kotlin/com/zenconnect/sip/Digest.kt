package com.zenconnect.sip

import java.security.MessageDigest
import java.security.SecureRandom

/** HTTP Digest (RFC 2617 / RFC 3261 22.4) computed from HA1, so the plain SIP password is never needed. */
object Digest {
    data class Challenge(
        val realm: String,
        val nonce: String,
        val opaque: String?,
        val algorithm: String,
        val qop: List<String>,
        val stale: Boolean,
    )

    fun parseChallenge(header: String): Challenge? {
        val h = header.trim()
        if (!h.regionMatches(0, "Digest", 0, 6, ignoreCase = true)) return null
        val p = parseParams(h.substring(6))
        return Challenge(
            realm = p["realm"] ?: return null,
            nonce = p["nonce"] ?: return null,
            opaque = p["opaque"],
            algorithm = p["algorithm"] ?: "MD5",
            qop = p["qop"]?.split(',')?.map { it.trim().lowercase() }?.filter { it.isNotEmpty() } ?: emptyList(),
            stale = p["stale"].equals("true", ignoreCase = true),
        )
    }

    /** key=value or key="quoted value" pairs separated by commas. */
    internal fun parseParams(s: String): Map<String, String> {
        val out = mutableMapOf<String, String>()
        var i = 0
        while (i < s.length) {
            while (i < s.length && (s[i] == ',' || s[i].isWhitespace())) i++
            val eq = s.indexOf('=', i)
            if (eq < 0) break
            val key = s.substring(i, eq).trim().lowercase()
            i = eq + 1
            while (i < s.length && s[i].isWhitespace()) i++
            val value: String
            if (i < s.length && s[i] == '"') {
                val sb = StringBuilder()
                i++
                while (i < s.length && s[i] != '"') {
                    if (s[i] == '\\' && i + 1 < s.length) i++
                    sb.append(s[i]); i++
                }
                i++
                value = sb.toString()
            } else {
                val end = s.indexOf(',', i).let { if (it < 0) s.length else it }
                value = s.substring(i, end).trim()
                i = end
            }
            out[key] = value
        }
        return out
    }

    fun md5Hex(s: String): String =
        MessageDigest.getInstance("MD5").digest(s.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }

    private val random = SecureRandom()

    fun cnonce(): String = ByteArray(12).also(random::nextBytes).joinToString("") { "%02x".format(it) }

    /**
     * Builds the Authorization / Proxy-Authorization value. Returns null for algorithms other than
     * MD5 (HA1 is an MD5 hash) or a qop the server insists on that we do not support.
     */
    fun authorization(
        c: Challenge,
        username: String,
        ha1: String,
        method: String,
        uri: String,
        nc: Int,
        cnonce: String = cnonce(),
    ): String? {
        if (!c.algorithm.equals("MD5", ignoreCase = true)) return null
        val qop = when {
            c.qop.isEmpty() -> null
            "auth" in c.qop -> "auth"
            else -> return null
        }
        val ha2 = md5Hex("$method:$uri")
        val ncHex = "%08x".format(nc)
        val response = if (qop == null) md5Hex("$ha1:${c.nonce}:$ha2") else md5Hex("$ha1:${c.nonce}:$ncHex:$cnonce:$qop:$ha2")
        return buildString {
            append("Digest username=\"").append(username).append('"')
            append(", realm=\"").append(c.realm).append('"')
            append(", nonce=\"").append(c.nonce).append('"')
            append(", uri=\"").append(uri).append('"')
            append(", response=\"").append(response).append('"')
            append(", algorithm=MD5")
            if (c.opaque != null) append(", opaque=\"").append(c.opaque).append('"')
            if (qop != null) append(", qop=").append(qop).append(", nc=").append(ncHex).append(", cnonce=\"").append(cnonce).append('"')
        }
    }
}
