package com.zenconnect.sip

/**
 * The audio side of one call. On Android this is a WebRTC peer connection (DTLS-SRTP, Opus),
 * the same media the browser phone sends; tests use a fake. All SDP is complete (ICE candidates
 * gathered), because SIP does not trickle.
 */
interface MediaSession {
    /** A new offer. [hold] = offer sendonly (we put the other side on hold). */
    suspend fun createOffer(hold: Boolean): String

    /** Applies the answer to our last offer; [provisional] = early media from a 183 (a pranswer). */
    suspend fun applyAnswer(sdp: String, provisional: Boolean)

    /** Applies a remote offer and returns our answer. [hold] = we are holding, answer sendonly/inactive. */
    suspend fun answerOffer(sdp: String, hold: Boolean): String

    fun setMuted(muted: Boolean)

    /** RFC 4733 telephone-event; false if the media cannot send it (the caller then uses SIP INFO). */
    fun sendDtmf(tone: Char): Boolean

    fun close()
}

fun interface MediaFactory {
    fun create(): MediaSession
}

/** The media direction the far end asks for in an SDP, for showing "on hold by the other side". */
fun sdpDirection(sdp: String): String {
    var session = "sendrecv"
    var media: String? = null
    var inAudio = false
    var audioSeen = false
    var inSession = true
    for (raw in sdp.lines()) {
        val l = raw.trim()
        if (l.startsWith("m=")) {
            inSession = false
            // Only the first audio stream counts: it is the call's audio.
            if (audioSeen) inAudio = false else { inAudio = l.startsWith("m=audio"); audioSeen = inAudio }
            continue
        }
        val dir = when (l) { "a=sendrecv", "a=sendonly", "a=recvonly", "a=inactive" -> l.substring(2) else -> null } ?: continue
        if (inAudio) media = dir else if (inSession) session = dir
    }
    return media ?: session
}

/** Rewrites every direction attribute (and adds one where missing) — used by fakes and for hold offers. */
fun sdpWithDirection(sdp: String, direction: String): String {
    val eol = if (sdp.contains("\r\n")) "\r\n" else "\n"
    val out = mutableListOf<String>()
    var sawMedia = false
    var mediaHasDir = false
    fun closeMedia() { if (sawMedia && !mediaHasDir) out.add("a=$direction") }
    for (l in sdp.split(eol)) {
        if (l.startsWith("m=")) { closeMedia(); sawMedia = true; mediaHasDir = false; out.add(l); continue }
        if (l in setOf("a=sendrecv", "a=sendonly", "a=recvonly", "a=inactive")) {
            if (sawMedia) { out.add("a=$direction"); mediaHasDir = true }
            continue
        }
        if (l.isEmpty()) continue
        out.add(l)
    }
    closeMedia()
    return out.joinToString(eol) + eol
}
