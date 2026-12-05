package com.zenconnect.sip

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import java.security.SecureRandom
import java.util.concurrent.Executors
import kotlin.coroutines.resume

/**
 * A SIP user agent for one extension over a WebSocket (RFC 7118), shaped like the browser phone
 * (JsSIP) so the edge treats both the same: Via SIP/2.0/WSS <random>.invalid, Contact
 * sip:<random>@<random>.invalid;transport=ws, digest auth from HA1, one call at a time.
 *
 * Every state change runs on one thread ([dispatcher]); public methods post to it and return.
 */
class UserAgent(
    val account: SipAccount,
    private val transportFactory: SipTransportFactory,
    private val mediaFactory: MediaFactory,
    private val listener: UaListener,
    dispatcher: CoroutineDispatcher? = null,
    private val registerExpires: Int = 300,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    private val ownExecutor = if (dispatcher == null) Executors.newSingleThreadExecutor { r -> Thread(r, "sip-ua").apply { isDaemon = true } } else null
    private val dispatcher: CoroutineDispatcher = dispatcher ?: ownExecutor!!.asCoroutineDispatcher()
    internal val scope = CoroutineScope(SupervisorJob() + this.dispatcher)

    private val viaHost = "${rand(12)}.invalid"
    private val contactUri = "sip:${rand(8)}@$viaHost;transport=ws"
    private val aor = "sip:${account.extension}@${account.domain}"

    @Volatile var registration: Registration = Registration(RegState.OFF)
        private set

    private var started = false
    private var transport: SipTransport? = null
    private var transportOpen = false
    private var connectAttempt = 0
    private var reconnectJob: Job? = null
    private var refreshJob: Job? = null
    private val clientTx = HashMap<String, ClientTx>()
    private val calls = LinkedHashMap<String, Call>()

    // Registration dialog-ish state (same Call-ID for every REGISTER, RFC 3261 10.2).
    private val regCallId = rand(22)
    private val regTag = rand(10)
    private var regCSeq = 0L
    private val nonceCount = HashMap<String, Int>()

    /** Calls that are not over yet (at most one in this phone). */
    val activeCalls: List<Call> get() = synchronized(calls) { calls.values.filter { it.info.state != CallState.ENDED } }

    // -----------------------------------------------------------------------------------------
    // Lifecycle
    // -----------------------------------------------------------------------------------------

    fun start() {
        scope.launch {
            if (started) return@launch
            started = true
            connect()
        }
    }

    /** Unregisters (best effort, up to 3 s), ends calls and closes the socket. */
    suspend fun stop() {
        withContext(dispatcher) {
            if (!started) return@withContext
            started = false
            reconnectJob?.cancel()
            refreshJob?.cancel()
            for (c in calls.values.toList()) c.terminateLocally()
            if (transportOpen && registration.state == RegState.REGISTERED) {
                withTimeoutOrNull(3000) {
                    // Cancellable, so the 3 s cap holds even if the registrar never answers.
                    suspendCancellableCoroutine { cont -> register(0) { if (cont.isActive) cont.resume(Unit) } }
                }
            }
            transport?.close()
            transport = null
            transportOpen = false
            failAllTx()
            setReg(Registration(RegState.OFF))
        }
    }

    /** Stops and frees the thread. */
    suspend fun shutdown() {
        stop()
        scope.cancel()
        ownExecutor?.shutdown()
    }

    /** Drops the socket and connects again now (network changed, app came back). */
    fun reconnectNow() {
        scope.launch {
            if (!started) return@launch
            reconnectJob?.cancel()
            connectAttempt = 0
            if (transportOpen && registration.state == RegState.REGISTERED) {
                // Re-register on the live socket; if the socket is dead OkHttp's ping will drop it.
                register(registerExpires)
            } else {
                transport?.close()
                transport = null
                transportOpen = false
                connect()
            }
        }
    }

    private fun connect() {
        if (!started) return
        setReg(Registration(RegState.CONNECTING, registration.reason.takeIf { registration.state == RegState.FAILED }))
        val t = transportFactory.create()
        transport = t
        t.connect(object : SipTransport.Listener {
            override fun onOpen() { scope.launch { if (transport === t) onTransportOpen() } }
            override fun onMessage(text: String) { scope.launch { if (transport === t) this@UserAgent.onMessage(text) } }
            override fun onClosed(reason: String) { scope.launch { if (transport === t) onTransportClosed(reason) } }
        })
    }

    private fun onTransportOpen() {
        transportOpen = true
        connectAttempt = 0
        register(registerExpires)
    }

    private fun onTransportClosed(reason: String) {
        transport = null
        transportOpen = false
        refreshJob?.cancel()
        failAllTx()
        // A call can't continue on a new socket: the edge routes the dialog to the old connection.
        for (c in calls.values.toList()) c.end(if (c.info.answeredAt != null) EndResult.ANSWERED else EndResult.FAILED, "Connection to the phone system lost")
        if (!started) return
        setReg(Registration(RegState.FAILED, "Can't reach the phone system: $reason. Retrying…"))
        scheduleReconnect()
    }

    private fun scheduleReconnect() {
        reconnectJob?.cancel()
        val wait = listOf(1, 2, 4, 8, 15, 30)[connectAttempt.coerceAtMost(5)] * 1000L
        connectAttempt++
        reconnectJob = scope.launch {
            delay(wait)
            if (started && transport == null) connect()
        }
    }

    private fun setReg(r: Registration) {
        if (r == registration) return
        registration = r
        listener.onRegistration(r)
    }

    // -----------------------------------------------------------------------------------------
    // Registration
    // -----------------------------------------------------------------------------------------

    private fun register(expires: Int, authAttempt: Int = 0, auth: Pair<String, String>? = null, done: (() -> Unit)? = null) {
        val req = SipRequest("REGISTER", "sip:${account.domain}")
        req.addHeader("Max-Forwards", "70")
        req.addHeader("To", "<$aor>")
        req.addHeader("From", "${fromName()}<$aor>;tag=$regTag")
        req.addHeader("Call-ID", regCallId)
        req.addHeader("CSeq", "${++regCSeq} REGISTER")
        req.addHeader("Contact", "<$contactUri>;+sip.ice;expires=$expires")
        req.addHeader("Expires", expires.toString())
        req.addHeader("Allow", ALLOW)
        req.addHeader("Supported", "path,gruu")
        req.addHeader("User-Agent", account.userAgent)
        if (auth != null) req.addHeader(auth.first, auth.second)
        sendRequest(req) { r ->
            when {
                r.status < 200 -> Unit
                r.status in 200..299 -> {
                    if (expires == 0) {
                        done?.invoke()
                        return@sendRequest
                    }
                    val granted = grantedExpires(r) ?: expires
                    setReg(Registration(RegState.REGISTERED))
                    refreshJob?.cancel()
                    val refreshIn = (granted - (granted / 10).coerceIn(5, 30)).coerceAtLeast(5)
                    refreshJob = scope.launch {
                        delay(refreshIn * 1000L)
                        if (started && transportOpen) register(registerExpires)
                    }
                    done?.invoke()
                }
                r.status == 401 || r.status == 407 -> {
                    val h = authorize(req, r, authAttempt)
                    if (h != null) register(expires, authAttempt + 1, h, done)
                    else {
                        done?.invoke()
                        if (expires != 0) {
                            setReg(Registration(RegState.FAILED, "The phone system did not accept your extension's login.", authFailed = true))
                            retryRegisterLater(60)
                        }
                    }
                }
                r.status == 423 -> {
                    val min = r.header("Min-Expires")?.trim()?.toIntOrNull() ?: (expires * 2)
                    register(min, authAttempt, auth, done)
                }
                else -> {
                    done?.invoke()
                    if (expires != 0) {
                        setReg(Registration(RegState.FAILED, "Could not register (${r.status} ${r.reason}). Retrying…"))
                        retryRegisterLater(30)
                    }
                }
            }
        }
    }

    private fun retryRegisterLater(seconds: Int) {
        refreshJob?.cancel()
        refreshJob = scope.launch {
            delay(seconds * 1000L)
            if (started && transportOpen) register(registerExpires)
        }
    }

    private fun grantedExpires(r: SipResponse): Int? {
        for (c in r.headerValues("Contact")) {
            val na = runCatching { NameAddr.parse(c) }.getOrNull() ?: continue
            if (na.uri.toString().substringBefore(';') == contactUri.substringBefore(';')) {
                na.params["expires"]?.toIntOrNull()?.let { return it }
            }
        }
        return r.header("Expires")?.trim()?.toIntOrNull()
    }

    /** Answers a 401/407 for [req]; null when we already tried with this nonce (wrong credentials). */
    private fun authorize(req: SipRequest, r: SipResponse, attempt: Int): Pair<String, String>? {
        val proxy = r.status == 407
        val ch = Digest.parseChallenge(r.header(if (proxy) "Proxy-Authenticate" else "WWW-Authenticate") ?: return null) ?: return null
        if (attempt >= 1 && !ch.stale) return null
        if (attempt >= 3) return null
        val nc = (nonceCount[ch.nonce] ?: 0) + 1
        nonceCount[ch.nonce] = nc
        val v = Digest.authorization(ch, account.authUser, account.ha1, req.method, req.uri, nc) ?: return null
        return (if (proxy) "Proxy-Authorization" else "Authorization") to v
    }

    private fun fromName(): String = account.displayName?.takeIf { it.isNotBlank() }?.let { "\"${it.replace("\"", "")}\" " } ?: ""

    // -----------------------------------------------------------------------------------------
    // Transactions
    // -----------------------------------------------------------------------------------------

    private inner class ClientTx(val req: SipRequest, val branch: String, val onResponse: (SipResponse) -> Unit) {
        var timer: Job? = null
        var provisional = false
        var final = false
    }

    /** Sends [req] with a fresh Via; [onResponse] gets every response (or a made-up 408/503). */
    private fun sendRequest(req: SipRequest, branch: String = "z9hG4bK" + rand(16), onResponse: (SipResponse) -> Unit) {
        req.removeHeader("Via")
        req.headers.add(0, "Via" to "SIP/2.0/WSS $viaHost;branch=$branch")
        val tx = ClientTx(req, branch, onResponse)
        clientTx[branch] = tx
        tx.timer = scope.launch {
            delay(32_000)
            if (!tx.provisional && !tx.final) {
                clientTx.remove(branch)
                onResponse(fake(req, 408, "Request Timeout"))
            }
        }
        if (!send(req)) {
            clientTx.remove(branch)
            tx.timer?.cancel()
            scope.launch { onResponse(fake(req, 503, "Not connected")) }
        }
    }

    private fun fake(req: SipRequest, code: Int, reason: String) = SipResponse(code, reason).also {
        it.addHeader("Call-ID", req.callId)
        it.addHeader("CSeq", req.cseq.toString())
        it.addHeader("From", req.header("From") ?: "")
        it.addHeader("To", req.header("To") ?: "")
    }

    private fun failAllTx() {
        val all = clientTx.values.toList()
        clientTx.clear()
        for (tx in all) {
            tx.timer?.cancel()
            if (!tx.final) tx.onResponse(fake(tx.req, 503, "Connection lost"))
        }
    }

    private fun send(m: SipMessage): Boolean {
        val t = transport ?: return false
        if (!transportOpen) return false
        val text = m.encode()
        listener.onTrace(true, text)
        return t.send(text)
    }

    private fun onMessage(text: String) {
        if (text.isBlank()) return // CRLF keep-alive
        listener.onTrace(false, text)
        val m = try {
            SipMessage.parse(text)
        } catch (e: SipParseException) {
            return
        }
        when (m) {
            is SipResponse -> onResponse(m)
            is SipRequest -> onRequest(m)
        }
    }

    private fun onResponse(r: SipResponse) {
        val branch = r.topVia?.branch
        val tx = branch?.let { clientTx[it] }
        if (tx == null) {
            // A 2xx retransmission for an INVITE we already ACKed: ACK it again.
            if (r.status in 200..299 && r.cseq.method == "INVITE") calls[r.callId]?.onStray2xx(r)
            return
        }
        if (r.status < 200) {
            tx.provisional = true
            tx.timer?.cancel()
        } else {
            tx.final = true
            tx.timer?.cancel()
            clientTx.remove(branch)
            // ACK for a non-2xx final response to INVITE is part of the transaction (RFC 3261 17.1.1.3).
            if (tx.req.method == "INVITE" && r.status >= 300) sendNon2xxAck(tx.req, r)
        }
        tx.onResponse(r)
    }

    private fun sendNon2xxAck(invite: SipRequest, r: SipResponse) {
        val ack = SipRequest("ACK", invite.uri)
        ack.addHeader("Via", invite.header("Via")!!)
        ack.addHeader("Max-Forwards", "70")
        ack.addHeader("From", invite.header("From")!!)
        ack.addHeader("To", r.header("To") ?: invite.header("To")!!)
        ack.addHeader("Call-ID", invite.callId)
        ack.addHeader("CSeq", "${invite.cseq.number} ACK")
        invite.headerValues("Route").forEach { ack.addHeader("Route", it) }
        send(ack)
    }

    /** A response to an incoming request: Via, From, To (+our tag), Call-ID and CSeq copied. */
    internal fun response(req: SipRequest, code: Int, reason: String, toTag: String? = null): SipResponse {
        val r = SipResponse(code, reason)
        req.headerValues("Via").forEach { r.addHeader("Via", it) }
        r.addHeader("From", req.header("From") ?: "")
        val to = req.header("To") ?: ""
        r.addHeader("To", if (toTag != null && code > 100 && !to.contains(";tag=")) "$to;tag=$toTag" else to)
        r.addHeader("Call-ID", req.callId)
        r.addHeader("CSeq", req.header("CSeq") ?: "")
        r.addHeader("Server", account.userAgent)
        return r
    }

    internal fun reply(req: SipRequest, code: Int, reason: String, toTag: String? = null) {
        send(response(req, code, reason, toTag))
    }

    private fun onRequest(req: SipRequest) {
        val toTag = req.to.tag
        if (req.method == "ACK") {
            calls[req.callId]?.onAck(req)
            return
        }
        if (req.method == "CANCEL") {
            val c = calls[req.callId]
            if (c == null) reply(req, 481, "Call/Transaction Does Not Exist") else c.onCancel(req)
            return
        }
        if (toTag != null) {
            val c = calls[req.callId]
            if (c == null || c.localTag != toTag) {
                reply(req, 481, "Call/Transaction Does Not Exist")
                return
            }
            c.onInDialogRequest(req)
            return
        }
        when (req.method) {
            "INVITE" -> onNewInvite(req)
            "OPTIONS" -> send(response(req, 200, "OK", rand(10)).also { it.addHeader("Allow", ALLOW); it.addHeader("Accept", "application/sdp") })
            "MESSAGE", "NOTIFY" -> reply(req, 200, "OK", rand(10))
            else -> reply(req, 405, "Method Not Allowed", rand(10))
        }
    }

    private fun onNewInvite(req: SipRequest) {
        calls[req.callId]?.let { existing ->
            existing.onInviteRetransmit(req)
            return
        }
        val busy = calls.values.any { it.info.state != CallState.ENDED }
        val c = Call(Direction.INCOMING, req.callId, rand(10))
        c.setupIncoming(req)
        synchronized(calls) { calls[req.callId] = c }
        if (busy) {
            // One call at a time, like the browser phone: the second caller hears busy and it shows as missed.
            reply(req, 486, "Busy Here", c.localTag)
            c.end(EndResult.MISSED, "You were on another call", 486)
            return
        }
        reply(req, 100, "Trying")
        c.sendRinging()
        listener.onIncomingCall(c)
    }

    // -----------------------------------------------------------------------------------------
    // Calls
    // -----------------------------------------------------------------------------------------

    /** Dials [target] (an extension or a phone number) on our own domain. */
    fun call(target: String): Call {
        val clean = target.filter { !it.isWhitespace() && it != '(' && it != ')' && it != '-' }
        val c = Call(Direction.OUTGOING, rand(22), rand(10), peer = clean)
        scope.launch {
            synchronized(calls) { calls[c.callId] = c }
            if (calls.values.any { it !== c && it.info.state != CallState.ENDED }) {
                c.end(EndResult.FAILED, "Finish the current call first")
                return@launch
            }
            if (registration.state != RegState.REGISTERED) {
                c.end(EndResult.FAILED, "The phone is not connected")
                return@launch
            }
            c.startOutgoing(clean)
        }
        return c
    }

    inner class Call internal constructor(
        val direction: Direction,
        val callId: String,
        internal val localTag: String,
        peer: String = "",
    ) {
        @Volatile var info: CallInfo = CallInfo(callId, direction, peer, null, if (direction == Direction.OUTGOING) CallState.DIALING else CallState.INCOMING, clock())
            private set

        private var media: MediaSession? = null
        private var invite: SipRequest? = null // the dialog-creating INVITE (ours or theirs)
        private var remoteTag: String? = null
        private var localAddr: NameAddr? = null
        private var remoteAddr: NameAddr? = null
        private var remoteTarget: String? = null
        private var routeSet: List<String> = emptyList()
        private var localCSeq = (1..9000).random().toLong()
        private var lastAck: SipRequest? = null
        private var cancelWanted = false
        private var cancelled = false
        private var gotProvisional = false
        private var earlyAnswer = false
        private var inviteAuthTries = 0
        private var pending2xx: SipResponse? = null
        private var pending2xxCSeq = 0L
        private var retransmitJob: Job? = null
        private var awaitingAckAnswer = false
        private var reinviteBusy = false
        private var holdWanted = false
        private var transferCallback: ((TransferResult) -> Unit)? = null

        private fun update(f: (CallInfo) -> CallInfo) {
            val n = f(info)
            if (n == info) return
            info = n
            listener.onCallChanged(this)
        }

        // ---------------- public controls (thread-safe) ----------------

        fun answer() = scope.launch { doAnswer() }

        fun decline() = scope.launch {
            val inv = invite ?: return@launch
            if (info.state != CallState.INCOMING) return@launch
            reply(inv, 603, "Decline", localTag)
            end(EndResult.DECLINED, null, 603)
        }

        fun hangup() = scope.launch { terminateLocally() }

        fun setMuted(muted: Boolean) = scope.launch {
            if (info.state == CallState.ENDED) return@launch
            media?.setMuted(muted)
            update { it.copy(muted = muted) }
        }

        fun setHold(hold: Boolean) = scope.launch {
            if (info.state != CallState.TALKING) return@launch
            holdWanted = hold
            if (!reinviteBusy && hold != info.held) reinvite()
        }

        fun sendDtmf(digits: String) = scope.launch {
            if (info.state != CallState.TALKING) return@launch
            for (d in digits) {
                if (d !in "0123456789*#ABCDabcd") continue
                if (media?.sendDtmf(d) == true) continue
                val info = inDialogRequest("INFO")
                info.addHeader("Content-Type", "application/dtmf-relay")
                info.body = "Signal=$d\r\nDuration=160\r\n"
                sendRequest(info) {}
            }
        }

        /** Blind transfer (REFER); on success the call ends here, as in the browser phone. */
        fun transfer(target: String, onResult: (TransferResult) -> Unit) = scope.launch {
            if (info.state != CallState.TALKING) {
                onResult(TransferResult.Refused("No call to transfer"))
                return@launch
            }
            val clean = target.filter { !it.isWhitespace() && it != '-' && it != '(' && it != ')' }
            val refer = inDialogRequest("REFER")
            refer.addHeader("Refer-To", "<sip:$clean@${account.domain}>")
            refer.addHeader("Referred-By", "<$aor>")
            transferCallback = onResult
            sendRequest(refer) { r ->
                if (r.status < 200) return@sendRequest
                val cb = transferCallback
                transferCallback = null
                if (r.status in 200..299) {
                    cb?.invoke(TransferResult.Accepted)
                    terminateLocally(EndResult.ANSWERED, "Transferred to $clean")
                } else cb?.invoke(TransferResult.Refused("The transfer was refused (${r.status} ${r.reason})"))
            }
        }

        // ---------------- outgoing ----------------

        internal suspend fun startOutgoing(target: String) {
            val m = mediaFactory.create()
            media = m
            val offer = try {
                m.createOffer(false)
            } catch (e: Exception) {
                end(EndResult.FAILED, "Audio could not start: ${e.message ?: e.javaClass.simpleName}")
                return
            }
            if (info.state == CallState.ENDED) return
            localAddr = NameAddr(account.displayName?.takeIf { it.isNotBlank() }, SipUri.parse(aor)).withTag(localTag)
            remoteAddr = NameAddr(null, SipUri.parse("sip:$target@${account.domain}"))
            sendInvite(offer, null)
        }

        private fun sendInvite(sdp: String, auth: Pair<String, String>?) {
            val req = SipRequest("INVITE", "sip:${info.peer}@${account.domain}")
            req.addHeader("Max-Forwards", "70")
            req.addHeader("To", remoteAddr.toString())
            req.addHeader("From", localAddr.toString())
            req.addHeader("Call-ID", callId)
            req.addHeader("CSeq", "${++localCSeq} INVITE")
            req.addHeader("Contact", "<$contactUri>")
            req.addHeader("Allow", ALLOW)
            req.addHeader("Supported", "replaces")
            req.addHeader("User-Agent", account.userAgent)
            if (auth != null) req.addHeader(auth.first, auth.second)
            req.addHeader("Content-Type", "application/sdp")
            req.body = sdp
            invite = req
            sendRequest(req) { r -> scope.launch { onInviteResponse(req, r, sdp) } }
        }

        private suspend fun onInviteResponse(req: SipRequest, r: SipResponse, offer: String) {
            if (req !== invite) return
            if (info.state == CallState.ENDED) {
                // Hung up before any provisional response: CANCEL is allowed only now (RFC 3261 9.1).
                if (r.status in 100..199 && cancelWanted) {
                    cancelWanted = false
                    sendCancel(req)
                    return
                }
                // We hung up before the answer: confirm and end the dialog it created.
                if (r.status in 200..299) {
                    learnDialog(r, uac = true)
                    sendAck(r.cseq.number)
                    sendRequest(inDialogRequest("BYE")) {}
                }
                return
            }
            when {
                r.status < 200 -> {
                    gotProvisional = true
                    if (r.status > 100) {
                        identityFrom(r)
                        if (info.state == CallState.DIALING) update { it.copy(state = CallState.RINGING_OUT) }
                        if (r.hasSdp && !earlyAnswer) {
                            // Early media (183 with SDP): the network plays ringback or an announcement.
                            try {
                                media?.applyAnswer(r.body, provisional = true)
                                earlyAnswer = true
                                update { it.copy(earlyMedia = true) }
                            } catch (_: Exception) {
                            }
                        }
                    }
                }
                r.status in 200..299 -> {
                    learnDialog(r, uac = true)
                    identityFrom(r)
                    var mediaOk = true
                    if (r.hasSdp) {
                        try {
                            media?.applyAnswer(r.body, provisional = false)
                        } catch (e: Exception) {
                            listener.onTrace(false, "# answer not applied: ${e.message}")
                            mediaOk = false
                        }
                    }
                    sendAck(r.cseq.number)
                    if (!mediaOk) {
                        sendRequest(inDialogRequest("BYE")) {}
                        end(EndResult.FAILED, "The other side's audio could not be used")
                        return
                    }
                    update { it.copy(state = CallState.TALKING, answeredAt = clock()) }
                }
                (r.status == 401 || r.status == 407) && inviteAuthTries < 2 -> {
                    inviteAuthTries++
                    val h = authorize(req, r, inviteAuthTries - 1)
                    if (h == null) end(EndResult.FAILED, "The phone system did not accept your extension's login", r.status)
                    else sendInvite(offer, h)
                }
                else -> {
                    val (res, why) = failure(r.status, r.reason)
                    end(res, why, r.status)
                }
            }
        }

        private fun failure(code: Int, reason: String): Pair<EndResult, String?> = when (code) {
            486, 600 -> EndResult.BUSY to "Busy"
            480, 408 -> EndResult.NO_ANSWER to "No answer"
            487 -> if (cancelled) EndResult.CANCELLED to "Cancelled" else EndResult.NO_ANSWER to "No answer"
            603 -> EndResult.DECLINED to "Declined"
            404, 604 -> EndResult.FAILED to "Number not found"
            484 -> EndResult.FAILED to "Incomplete number"
            403 -> EndResult.FAILED to "Not allowed to call this number"
            503 -> EndResult.FAILED to if (reason.isNotBlank()) "Service unavailable ($reason)" else "Service unavailable"
            else -> EndResult.FAILED to "Call failed ($code ${reason.trim()})"
        }

        private fun sendCancel(inv: SipRequest) {
            cancelled = true
            val c = SipRequest("CANCEL", inv.uri)
            c.addHeader("Max-Forwards", "70")
            c.addHeader("To", inv.header("To")!!)
            c.addHeader("From", inv.header("From")!!)
            c.addHeader("Call-ID", callId)
            c.addHeader("CSeq", "${inv.cseq.number} CANCEL")
            inv.headerValues("Route").forEach { c.addHeader("Route", it) }
            sendRequest(c, branch = inv.topVia?.branch ?: ("z9hG4bK" + rand(16))) {}
        }

        private fun learnDialog(r: SipResponse, uac: Boolean) {
            if (uac) {
                remoteTag = r.to.tag
                remoteAddr = r.to
                routeSet = r.headerValues("Record-Route").reversed()
                r.header("Contact")?.let { remoteTarget = runCatching { NameAddr.parse(it).uri.toString() }.getOrNull() }
            }
        }

        private fun sendAck(cseq: Long, sdp: String? = null) {
            val ack = SipRequest("ACK", remoteTarget ?: invite!!.uri)
            ack.addHeader("Via", "SIP/2.0/WSS $viaHost;branch=z9hG4bK${rand(16)}")
            ack.addHeader("Max-Forwards", "70")
            routeSet.forEach { ack.addHeader("Route", it) }
            ack.addHeader("From", localAddr.toString())
            ack.addHeader("To", remoteAddr.toString())
            ack.addHeader("Call-ID", callId)
            ack.addHeader("CSeq", "$cseq ACK")
            if (sdp != null) { ack.addHeader("Content-Type", "application/sdp"); ack.body = sdp }
            lastAck = ack
            send(ack)
        }

        internal fun onStray2xx(r: SipResponse) {
            val a = lastAck ?: return
            if (a.cseq.number == r.cseq.number) send(a)
        }

        // ---------------- incoming ----------------

        internal fun setupIncoming(req: SipRequest) {
            invite = req
            remoteAddr = req.from
            remoteTag = req.from.tag
            localAddr = req.to.withTag(localTag)
            routeSet = req.headerValues("Record-Route")
            req.header("Contact")?.let { remoteTarget = runCatching { NameAddr.parse(it).uri.toString() }.getOrNull() }
            val from = req.from
            var peer = from.uri.user ?: "unknown"
            var name = from.display?.takeIf { it.isNotBlank() && it != peer }
            parseIdentity(req.header("P-Asserted-Identity") ?: req.header("Remote-Party-ID"))?.let { (p, n) -> peer = p; name = n ?: name }
            info = info.copy(peer = peer, peerName = name)
        }

        internal fun sendRinging() {
            val inv = invite ?: return
            val r = response(inv, 180, "Ringing", localTag)
            inv.headerValues("Record-Route").forEach { r.addHeader("Record-Route", it) }
            r.addHeader("Contact", "<$contactUri>")
            send(r)
        }

        internal fun onInviteRetransmit(req: SipRequest) {
            if (info.state == CallState.INCOMING) sendRinging()
        }

        private suspend fun doAnswer() {
            val inv = invite ?: return
            if (info.state != CallState.INCOMING) return
            update { it.copy(state = CallState.CONNECTING) }
            val m = mediaFactory.create()
            media = m
            val sdp = try {
                if (inv.hasSdp) m.answerOffer(inv.body, false) else m.createOffer(false).also { awaitingAckAnswer = true }
            } catch (e: Exception) {
                reply(inv, 488, "Not Acceptable Here", localTag)
                end(EndResult.FAILED, "Audio could not start: ${e.message ?: e.javaClass.simpleName}", 488)
                return
            }
            if (info.state == CallState.ENDED) return
            send2xx(inv, sdp)
        }

        /** 200 OK with SDP to an INVITE, retransmitted until the ACK comes (RFC 3261 13.3.1.4). */
        private fun send2xx(req: SipRequest, sdp: String) {
            val r = response(req, 200, "OK", localTag)
            req.headerValues("Record-Route").forEach { r.addHeader("Record-Route", it) }
            r.addHeader("Contact", "<$contactUri>")
            r.addHeader("Allow", ALLOW)
            r.addHeader("Supported", "replaces")
            r.addHeader("Content-Type", "application/sdp")
            r.body = sdp
            pending2xx = r
            pending2xxCSeq = req.cseq.number
            send(r)
            retransmitJob?.cancel()
            retransmitJob = scope.launch {
                var wait = 500L
                var total = 0L
                while (total < 32_000) {
                    delay(wait)
                    total += wait
                    if (pending2xx !== r) return@launch
                    send(r)
                    wait = (wait * 2).coerceAtMost(4000)
                }
                if (pending2xx === r) {
                    pending2xx = null
                    sendRequest(inDialogRequest("BYE")) {}
                    end(if (info.answeredAt != null) EndResult.ANSWERED else EndResult.FAILED, "The phone system did not confirm the call")
                }
            }
        }

        internal fun onAck(ack: SipRequest) {
            val r = pending2xx ?: return
            if (ack.cseq.number != pending2xxCSeq) return
            pending2xx = null
            retransmitJob?.cancel()
            scope.launch {
                if (awaitingAckAnswer) {
                    awaitingAckAnswer = false
                    if (ack.hasSdp) runCatching { media?.applyAnswer(ack.body, provisional = false) }
                }
                if (info.state == CallState.CONNECTING) update { it.copy(state = CallState.TALKING, answeredAt = clock()) }
            }
        }

        internal fun onCancel(req: SipRequest) {
            val inv = invite
            reply(req, 200, "OK", localTag)
            if (inv != null && info.state == CallState.INCOMING) {
                reply(inv, 487, "Request Terminated", localTag)
                end(EndResult.MISSED, null, 487)
            }
        }

        // ---------------- in-dialog ----------------

        internal fun inDialogRequest(method: String): SipRequest {
            val req = SipRequest(method, remoteTarget ?: invite?.uri ?: "sip:${account.domain}")
            req.addHeader("Max-Forwards", "70")
            routeSet.forEach { req.addHeader("Route", it) }
            req.addHeader("From", localAddr.toString())
            req.addHeader("To", remoteAddr.toString())
            req.addHeader("Call-ID", callId)
            req.addHeader("CSeq", "${++localCSeq} $method")
            if (method == "INVITE" || method == "UPDATE" || method == "REFER") req.addHeader("Contact", "<$contactUri>")
            req.addHeader("User-Agent", account.userAgent)
            return req
        }

        internal fun onInDialogRequest(req: SipRequest) {
            when (req.method) {
                "BYE" -> {
                    reply(req, 200, "OK")
                    end(if (info.answeredAt != null || info.state == CallState.CONNECTING) EndResult.ANSWERED else EndResult.MISSED, null)
                }
                "INVITE" -> scope.launch { onReinvite(req) }
                "UPDATE" -> scope.launch { onUpdate(req) }
                "NOTIFY" -> {
                    reply(req, 200, "OK")
                    // REFER progress (message/sipfrag): a final failure means the transfer did not happen.
                    if (req.header("Event")?.startsWith("refer", true) == true) {
                        val code = req.body.trim().removePrefix("SIP/2.0 ").take(3).toIntOrNull()
                        if (code != null && code >= 300) transferCallback?.invoke(TransferResult.Refused("The transfer failed ($code)"))
                    }
                }
                "INFO", "OPTIONS", "MESSAGE" -> reply(req, 200, "OK")
                "REFER" -> reply(req, 603, "Decline")
                else -> reply(req, 405, "Method Not Allowed")
            }
        }

        private suspend fun onReinvite(req: SipRequest) {
            if (info.state == CallState.ENDED) { reply(req, 481, "Call/Transaction Does Not Exist"); return }
            if (reinviteBusy || pending2xx != null) { reply(req, 491, "Request Pending"); return }
            identityFrom(req)
            req.header("Contact")?.let { c -> runCatching { NameAddr.parse(c).uri.toString() }.getOrNull()?.let { remoteTarget = it } }
            val m = media ?: run { reply(req, 488, "Not Acceptable Here"); return }
            reinviteBusy = true
            try {
                val sdp = if (req.hasSdp) {
                    val dir = sdpDirection(req.body)
                    val ans = m.answerOffer(req.body, info.held)
                    update { it.copy(remoteHeld = dir == "sendonly" || dir == "inactive") }
                    ans
                } else {
                    awaitingAckAnswer = true
                    m.createOffer(info.held)
                }
                send2xx(req, sdp)
            } catch (e: Exception) {
                listener.onTrace(true, "# re-INVITE not accepted: $e")
                reply(req, 488, "Not Acceptable Here")
            } finally {
                reinviteBusy = false
            }
        }

        private suspend fun onUpdate(req: SipRequest) {
            identityFrom(req)
            if (!req.hasSdp) { reply(req, 200, "OK"); return }
            val m = media ?: run { reply(req, 488, "Not Acceptable Here"); return }
            try {
                val dir = sdpDirection(req.body)
                val ans = m.answerOffer(req.body, info.held)
                update { it.copy(remoteHeld = dir == "sendonly" || dir == "inactive") }
                val r = response(req, 200, "OK")
                r.addHeader("Contact", "<$contactUri>")
                r.addHeader("Content-Type", "application/sdp")
                r.body = ans
                send(r)
            } catch (e: Exception) {
                reply(req, 488, "Not Acceptable Here")
            }
        }

        private fun identityFrom(m: SipMessage) {
            val (peer, name) = parseIdentity(m.header("P-Asserted-Identity") ?: m.header("Remote-Party-ID")) ?: return
            if (peer == info.peer && name == info.peerName) return
            update { it.copy(peer = peer, peerName = name) }
        }

        /** Local hold/resume: re-INVITE with a sendonly (hold) or sendrecv offer. */
        private fun reinvite() {
            val m = media ?: return
            val target = holdWanted
            reinviteBusy = true
            scope.launch {
                val offer = try {
                    m.createOffer(target)
                } catch (e: Exception) {
                    listener.onTrace(true, "# re-INVITE offer failed: $e")
                    reinviteBusy = false
                    holdWanted = info.held
                    return@launch
                }
                val req = inDialogRequest("INVITE")
                req.addHeader("Allow", ALLOW)
                req.addHeader("Content-Type", "application/sdp")
                req.body = offer
                sendRequest(req) { r ->
                    if (r.status < 200) return@sendRequest
                    scope.launch {
                        if (r.status in 200..299) {
                            if (r.hasSdp) runCatching { m.applyAnswer(r.body, provisional = false) }
                                .onFailure { listener.onTrace(false, "# re-INVITE answer not applied: $it") }
                            sendAckInDialog(r.cseq.number)
                            reinviteBusy = false
                            update { it.copy(held = target) }
                            if (holdWanted != target && info.state == CallState.TALKING) reinvite()
                        } else if (r.status == 491) {
                            delay((1000L..2000L).random())
                            reinviteBusy = false
                            if (info.state == CallState.TALKING && holdWanted != info.held) reinvite()
                        } else {
                            reinviteBusy = false
                            holdWanted = info.held
                            if (r.status == 481 || r.status == 408) {
                                end(EndResult.ANSWERED, "The call was lost", r.status)
                            }
                        }
                    }
                }
            }
        }

        private fun sendAckInDialog(cseq: Long) = sendAck(cseq)

        // ---------------- ending ----------------

        /** Hang up whatever state the call is in. */
        internal fun terminateLocally(result: EndResult? = null, reason: String? = null) {
            when (info.state) {
                CallState.ENDED -> return
                CallState.INCOMING -> {
                    invite?.let { reply(it, 486, "Busy Here", localTag) }
                    end(result ?: EndResult.DECLINED, reason, 486)
                }
                CallState.DIALING, CallState.RINGING_OUT -> {
                    val inv = invite
                    if (inv != null && gotProvisional) sendCancel(inv) else cancelWanted = true
                    cancelled = true
                    end(result ?: EndResult.CANCELLED, reason ?: "Cancelled")
                }
                CallState.CONNECTING, CallState.TALKING -> {
                    pending2xx = null
                    retransmitJob?.cancel()
                    sendRequest(inDialogRequest("BYE")) {}
                    end(result ?: EndResult.ANSWERED, reason)
                }
            }
        }

        internal fun end(result: EndResult, reason: String?, code: Int? = null) {
            if (info.state == CallState.ENDED) return
            retransmitJob?.cancel()
            media?.close()
            media = null
            update { it.copy(state = CallState.ENDED, endedAt = clock(), result = result, reason = reason, sipCode = code) }
            // Keep the dialog around for late responses (200 after CANCEL, BYE retransmissions).
            scope.launch {
                delay(32_000)
                synchronized(calls) { if (calls[callId] === this@Call) calls.remove(callId) }
            }
        }
    }

    companion object {
        const val ALLOW = "INVITE,ACK,CANCEL,BYE,UPDATE,INFO,NOTIFY,OPTIONS,REFER,MESSAGE"
        private val random = SecureRandom()
        private const val CHARS = "abcdefghijklmnopqrstuvwxyz0123456789"
        fun rand(n: Int) = buildString { repeat(n) { append(CHARS[random.nextInt(CHARS.length)]) } }
    }
}

typealias Call = UserAgent.Call
