package com.zenconnect.sip

/** The SIP login for the signed-in user's own extension (web-admin GET /tenants/{tid}/agent/sip). */
data class SipAccount(
    val extension: String,
    val domain: String,
    /** md5(extension:domain:password), so the plain password never reaches the phone. */
    val ha1: String,
    val displayName: String?,
    val wssUrl: String,
    val authUser: String = extension,
    val userAgent: String = "ZenConnect-Android",
)

enum class RegState { OFF, CONNECTING, REGISTERED, FAILED }

data class Registration(val state: RegState, val reason: String? = null, val authFailed: Boolean = false)

enum class Direction { INCOMING, OUTGOING }

enum class CallState {
    /** Outgoing: INVITE sent, nothing back yet. */
    DIALING,
    /** Outgoing: the other side is ringing (180/183). */
    RINGING_OUT,
    /** Incoming: ringing here. */
    INCOMING,
    /** Incoming: answered, waiting for the ACK. */
    CONNECTING,
    TALKING,
    ENDED,
}

enum class EndResult { ANSWERED, MISSED, DECLINED, NO_ANSWER, BUSY, FAILED, CANCELLED }

data class CallInfo(
    val id: String,
    val direction: Direction,
    val peer: String,
    val peerName: String?,
    val state: CallState,
    val startedAt: Long,
    val answeredAt: Long? = null,
    val endedAt: Long? = null,
    val muted: Boolean = false,
    /** We put the other side on hold. */
    val held: Boolean = false,
    /** The other side put us on hold. */
    val remoteHeld: Boolean = false,
    val result: EndResult? = null,
    val reason: String? = null,
    val sipCode: Int? = null,
    /** The network is playing its own audio before the answer (183 with SDP): no local ringback. */
    val earlyMedia: Boolean = false,
) {
    val durationSeconds: Long get() = if (answeredAt == null) 0 else ((endedAt ?: System.currentTimeMillis()) - answeredAt) / 1000
}

/** Called on the user agent's own thread; hand work off quickly. */
interface UaListener {
    fun onRegistration(reg: Registration) {}
    fun onIncomingCall(call: Call) {}
    fun onCallChanged(call: Call) {}
    fun onTrace(outgoing: Boolean, text: String) {}
}

sealed class TransferResult {
    data object Accepted : TransferResult()
    data class Refused(val reason: String) : TransferResult()
}

/** Who a P-Asserted-Identity / Remote-Party-ID header names (the phone system sends it after a transfer). */
fun parseIdentity(header: String?): Pair<String, String?>? {
    if (header.isNullOrBlank()) return null
    return try {
        val na = NameAddr.parse(SipMessage.splitList(header).first())
        val user = na.uri.user ?: na.uri.host.takeIf { na.uri.scheme == "tel" } ?: return null
        user to na.display?.takeIf { it.isNotBlank() && it != user }
    } catch (_: Exception) {
        null
    }
}
