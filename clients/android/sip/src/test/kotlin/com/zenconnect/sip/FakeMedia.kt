package com.zenconnect.sip

import java.util.concurrent.CopyOnWriteArrayList

/** SDP-only media for JVM tests: records what the user agent asked for. */
class FakeMedia(private val name: String) : MediaSession {
    val events = CopyOnWriteArrayList<String>()
    @Volatile var dtmfSupported = true
    @Volatile var closed = false

    private fun sdp(dir: String) = "v=0\r\no=$name 1 1 IN IP4 127.0.0.1\r\ns=-\r\nc=IN IP4 127.0.0.1\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\na=$dir\r\n"

    override suspend fun createOffer(hold: Boolean): String { events.add("offer hold=$hold"); return sdp(if (hold) "sendonly" else "sendrecv") }
    override suspend fun applyAnswer(sdp: String, provisional: Boolean) { events.add("answer ${sdpDirection(sdp)} provisional=$provisional") }
    override suspend fun answerOffer(sdp: String, hold: Boolean): String {
        val remote = sdpDirection(sdp)
        events.add("remote-offer $remote hold=$hold")
        val dir = when {
            remote == "sendonly" && hold -> "inactive"
            remote == "sendonly" -> "recvonly"
            remote == "inactive" -> "inactive"
            hold -> "sendonly"
            else -> "sendrecv"
        }
        return sdp(dir)
    }
    override fun setMuted(muted: Boolean) { events.add("muted=$muted") }
    override fun sendDtmf(tone: Char): Boolean { events.add("dtmf $tone"); return dtmfSupported }
    override fun close() { closed = true; events.add("closed") }
}
