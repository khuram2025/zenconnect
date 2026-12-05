package com.zenconnect.android.media

import android.content.Context
import android.util.Log
import com.zenconnect.sip.MediaFactory
import com.zenconnect.sip.MediaSession
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import org.webrtc.AudioSource
import org.webrtc.AudioTrack
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.MediaStreamTrack
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RTCStatsReport
import org.webrtc.RtpReceiver
import org.webrtc.RtpTransceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.audio.JavaAudioDeviceModule
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlin.math.max
import kotlin.math.min

/** Call quality, worked out the same way as the browser phone (simplified E-model MOS). */
data class Quality(
    val codec: String?,
    val jitterMs: Int?,
    val lossPct: Double?,
    val rttMs: Int?,
    val mos: Double?,
    val packetsIn: Long,
    val packetsOut: Long,
    val dtlsConnected: Boolean,
) {
    val grade: String? get() = mos?.let { if (it >= 4.0) "Excellent" else if (it >= 3.6) "Good" else if (it >= 3.1) "Fair" else "Poor" }
}

/**
 * WebRTC audio for SIP calls: DTLS-SRTP, ICE (host candidates; the SIP edge's RTPEngine is ICE-lite),
 * Opus or G.711. Matches what JsSIP does in the browser, so the phone system needs no changes.
 */
class WebRtcEngine(context: Context) : MediaFactory {
    private val app = context.applicationContext
    val factory: PeerConnectionFactory
    private val adm: JavaAudioDeviceModule

    init {
        PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(app).createInitializationOptions())
        adm = JavaAudioDeviceModule.builder(app)
            .setUseHardwareAcousticEchoCanceler(true)
            .setUseHardwareNoiseSuppressor(true)
            .createAudioDeviceModule()
        factory = PeerConnectionFactory.builder().setAudioDeviceModule(adm).createPeerConnectionFactory()
    }

    @Volatile var current: WebRtcSession? = null
        private set

    override fun create(): MediaSession = WebRtcSession(factory).also { current = it }

    /** Mic muted for every call (the agent's "mute" button acts on the track; this is a hard stop). */
    fun setMicrophoneMute(mute: Boolean) = adm.setMicrophoneMute(mute)
}

class WebRtcSession(private val factory: PeerConnectionFactory) : MediaSession {
    private val gathered = CompletableDeferred<Unit>()
    private var gatherWaiter = CompletableDeferred<Unit>()
    @Volatile private var closed = false
    @Volatile var iceState: PeerConnection.IceConnectionState = PeerConnection.IceConnectionState.NEW
        private set
    @Volatile var connectionState: PeerConnection.PeerConnectionState = PeerConnection.PeerConnectionState.NEW
        private set

    private val source: AudioSource = factory.createAudioSource(MediaConstraints())
    private val track: AudioTrack = factory.createAudioTrack("zc-audio", source)
    private val pc: PeerConnection
    /** The audio transceiver in use. Made by our offer, or taken from the remote offer when we answer. */
    @Volatile private var transceiver: RtpTransceiver? = null
    private var prevLost = 0L
    private var prevReceived = 0L

    init {
        val cfg = PeerConnection.RTCConfiguration(emptyList()).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            // BALANCED as in browsers (JsSIP): RTPEngine's answers carry no a=group:BUNDLE, and with
            // MAXBUNDLE WebRTC treats the offer's bundle as established and refuses such an answer.
            bundlePolicy = PeerConnection.BundlePolicy.BALANCED
            rtcpMuxPolicy = PeerConnection.RtcpMuxPolicy.REQUIRE
            continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_ONCE
            tcpCandidatePolicy = PeerConnection.TcpCandidatePolicy.DISABLED
        }
        pc = factory.createPeerConnection(cfg, Observer()) ?: throw IllegalStateException("WebRTC could not start")
    }

    /** For our own offer: reuse the call's transceiver, or add one carrying the microphone track. */
    private fun offerTransceiver(): RtpTransceiver = transceiver ?: pc.addTransceiver(
        MediaStreamTrack.MediaType.MEDIA_TYPE_AUDIO,
        RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.SEND_RECV, listOf("zc")),
    ).also {
        it.sender.setTrack(track, false)
        transceiver = it
    }

    /**
     * After setRemoteDescription(offer): the offer's audio m-line has its own transceiver. One added
     * earlier with addTransceiver is never matched to a remote offer (JSEP only reuses addTrack ones),
     * so take the one the offer made and put the microphone on it; otherwise we would answer with a
     * sender that has no track and the caller would hear nothing.
     */
    private fun answerTransceiver(): RtpTransceiver {
        val t = pc.transceivers.firstOrNull { it.mediaType == MediaStreamTrack.MediaType.MEDIA_TYPE_AUDIO && it.mid != null && !it.isStopped }
            ?: return offerTransceiver()
        if (t.sender.track() == null) t.sender.setTrack(track, false)
        transceiver = t
        return t
    }

    private inner class Observer : PeerConnection.Observer {
        override fun onSignalingChange(state: PeerConnection.SignalingState?) {}
        override fun onIceConnectionChange(state: PeerConnection.IceConnectionState?) { if (state != null) iceState = state }
        override fun onConnectionChange(newState: PeerConnection.PeerConnectionState?) { if (newState != null) connectionState = newState }
        override fun onIceConnectionReceivingChange(receiving: Boolean) {}
        override fun onIceGatheringChange(state: PeerConnection.IceGatheringState?) {
            if (state == PeerConnection.IceGatheringState.COMPLETE) gatherWaiter.complete(Unit)
        }
        override fun onIceCandidate(candidate: IceCandidate?) {}
        override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>?) {}
        override fun onAddStream(stream: MediaStream?) {}
        override fun onRemoveStream(stream: MediaStream?) {}
        override fun onDataChannel(channel: DataChannel?) {}
        override fun onRenegotiationNeeded() {}
        override fun onAddTrack(receiver: RtpReceiver?, streams: Array<out MediaStream>?) {}
    }

    private suspend fun create(offer: Boolean): SessionDescription = suspendCancellableCoroutine { cont ->
        val obs = object : SdpObserver {
            override fun onCreateSuccess(sdp: SessionDescription) = cont.resume(sdp)
            override fun onCreateFailure(error: String?) = cont.resumeWithException(IllegalStateException(error ?: "createOffer failed"))
            override fun onSetSuccess() {}
            override fun onSetFailure(error: String?) {}
        }
        // No OfferToReceiveAudio: with unified plan it adds a second, recvonly audio m-line whenever
        // our transceiver is sendonly (hold), which SIP peers read as "not on hold" or reject.
        val c = MediaConstraints()
        if (offer) pc.createOffer(obs, c) else pc.createAnswer(obs, c)
    }

    private suspend fun set(local: Boolean, sdp: SessionDescription) = suspendCancellableCoroutine<Unit> { cont ->
        val obs = object : SdpObserver {
            override fun onCreateSuccess(sdp: SessionDescription?) {}
            override fun onCreateFailure(error: String?) {}
            override fun onSetSuccess() = cont.resume(Unit)
            override fun onSetFailure(error: String?) = cont.resumeWithException(IllegalStateException(error ?: "set description failed"))
        }
        if (local) pc.setLocalDescription(obs, sdp) else pc.setRemoteDescription(obs, sdp)
    }

    /** SIP has no trickle ICE: wait for gathering (host candidates take milliseconds; cap at 3 s like JsSIP). */
    private suspend fun localSdp(): String {
        if (pc.iceGatheringState() != PeerConnection.IceGatheringState.COMPLETE) {
            withTimeoutOrNull(3000) { gatherWaiter.await() }
        }
        return pc.localDescription?.description ?: throw IllegalStateException("no local description")
    }

    private fun direction(t: RtpTransceiver, hold: Boolean) {
        val want = if (hold) RtpTransceiver.RtpTransceiverDirection.SEND_ONLY else RtpTransceiver.RtpTransceiverDirection.SEND_RECV
        if (t.direction == want) return
        val result = t.setDirection(want)
        Log.i("ZenMedia", "transceiver ${t.mid} direction -> $want ($result, now ${t.direction})")
    }

    override suspend fun createOffer(hold: Boolean): String {
        check(!closed) { "closed" }
        direction(offerTransceiver(), hold)
        gatherWaiter = CompletableDeferred()
        val sdp = create(true)
        set(true, sdp)
        return localSdp()
    }

    override suspend fun applyAnswer(sdp: String, provisional: Boolean) {
        check(!closed) { "closed" }
        set(false, SessionDescription(if (provisional) SessionDescription.Type.PRANSWER else SessionDescription.Type.ANSWER, sdp))
    }

    override suspend fun answerOffer(sdp: String, hold: Boolean): String {
        check(!closed) { "closed" }
        if (pc.signalingState() == PeerConnection.SignalingState.HAVE_LOCAL_OFFER) {
            // Glare: drop our pending offer and take theirs.
            set(true, SessionDescription(SessionDescription.Type.ROLLBACK, ""))
        }
        set(false, SessionDescription(SessionDescription.Type.OFFER, sdp))
        direction(answerTransceiver(), hold)
        gatherWaiter = CompletableDeferred()
        val answer = create(false)
        set(true, answer)
        return localSdp()
    }

    override fun setMuted(muted: Boolean) {
        if (!closed) track.setEnabled(!muted)
    }

    override fun sendDtmf(tone: Char): Boolean {
        if (closed) return false
        val d = transceiver?.sender?.dtmf() ?: return false
        if (!d.canInsertDtmf()) return false
        return d.insertDtmf(tone.toString(), 100, 70)
    }

    override fun close() {
        if (closed) return
        closed = true
        gathered.complete(Unit)
        try {
            pc.dispose()
            track.dispose()
            source.dispose()
        } catch (e: Exception) {
            Log.w("ZenMedia", "close", e)
        }
    }

    suspend fun quality(): Quality? {
        if (closed) return null
        val report = suspendCancellableCoroutine<RTCStatsReport> { cont -> pc.getStats { cont.resume(it) } }
        var codec: String? = null
        var jitter: Double? = null
        var rtt: Double? = null
        var lost = prevLost
        var received = prevReceived
        var sent = 0L
        var dtls = false
        val codecs = report.statsMap.values.filter { it.type == "codec" }.associate { it.id to (it.members["mimeType"] as? String) }
        for (s in report.statsMap.values) {
            val m = s.members
            when (s.type) {
                "inbound-rtp" -> if (m["kind"] == "audio") {
                    (m["jitter"] as? Number)?.let { jitter = it.toDouble() * 1000 }
                    lost = (m["packetsLost"] as? Number)?.toLong() ?: lost
                    received = (m["packetsReceived"] as? Number)?.toLong() ?: received
                    codecs[m["codecId"] as? String]?.let { codec = it.substringAfter('/') }
                }
                "outbound-rtp" -> if (m["kind"] == "audio") sent = (m["packetsSent"] as? Number)?.toLong() ?: sent
                "remote-inbound-rtp" -> (m["roundTripTime"] as? Number)?.let { rtt = it.toDouble() * 1000 }
                "transport" -> if (m["dtlsState"] == "connected") dtls = true
                "candidate-pair" -> if (rtt == null && (m["nominated"] == true || m["state"] == "succeeded")) {
                    (m["currentRoundTripTime"] as? Number)?.let { rtt = it.toDouble() * 1000 }
                }
            }
        }
        val dLost = max(0, lost - prevLost)
        val dRecv = max(0, received - prevReceived)
        prevLost = lost
        prevReceived = received
        val loss = if (dLost + dRecv > 0) dLost * 100.0 / (dLost + dRecv) else if (received == 0L) null else 0.0
        val mos = if (jitter != null && loss != null) estimateMos(rtt ?: 40.0, jitter!!, loss) else null
        return Quality(
            codec = codec?.let { CODEC_NAMES[it.lowercase()] ?: it },
            jitterMs = jitter?.toInt(),
            lossPct = loss?.let { Math.round(it * 10) / 10.0 },
            rttMs = rtt?.toInt(),
            mos = mos,
            packetsIn = received,
            packetsOut = sent,
            dtlsConnected = dtls,
        )
    }

    companion object {
        private val CODEC_NAMES = mapOf("opus" to "Opus", "pcma" to "G.711 A-law", "pcmu" to "G.711 µ-law", "g722" to "G.722", "g729" to "G.729")

        /** Simplified ITU-T G.107 E-model, the same formula as the web console's sip-utils. */
        fun estimateMos(rttMs: Double, jitterMs: Double, lossPct: Double): Double {
            val effLatency = rttMs / 2 + jitterMs * 2 + 10
            var r = if (effLatency < 160) 93.2 - effLatency / 40 else 93.2 - (effLatency - 120) / 10
            r -= lossPct * 2.5
            r = min(100.0, max(0.0, r))
            val mos = 1 + 0.035 * r + 0.000007 * r * (r - 60) * (100 - r)
            return Math.round(min(4.5, max(1.0, mos)) * 10) / 10.0
        }
    }
}
