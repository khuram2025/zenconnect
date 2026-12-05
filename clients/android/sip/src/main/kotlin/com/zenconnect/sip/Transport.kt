package com.zenconnect.sip

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.TimeUnit

/** A connection that carries SIP messages, one per frame (RFC 7118). */
interface SipTransport {
    interface Listener {
        fun onOpen()
        fun onMessage(text: String)
        fun onClosed(reason: String)
    }

    fun connect(listener: Listener)
    fun send(text: String): Boolean
    fun close()
}

fun interface SipTransportFactory {
    fun create(): SipTransport
}

/** SIP over WebSocket (subprotocol "sip"), the same path the browser phone uses through Kamailio. */
class WebSocketTransport(private val url: String, private val client: OkHttpClient) : SipTransport {
    @Volatile private var ws: WebSocket? = null
    @Volatile private var closed = false

    override fun connect(listener: SipTransport.Listener) {
        val req = Request.Builder().url(url).header("Sec-WebSocket-Protocol", "sip").build()
        ws = client.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) = listener.onOpen()
            override fun onMessage(webSocket: WebSocket, text: String) = listener.onMessage(text)
            override fun onMessage(webSocket: WebSocket, bytes: okio.ByteString) = listener.onMessage(bytes.utf8())
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
            }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (!closed) listener.onClosed("closed ($code${if (reason.isNotEmpty()) " $reason" else ""})")
            }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (!closed) listener.onClosed(describe(t, response))
            }
        })
    }

    override fun send(text: String): Boolean = ws?.send(text) ?: false

    override fun close() {
        closed = true
        ws?.close(1000, null)
        ws = null
    }

    companion object {
        /** OkHttp client tuned for a long-lived SIP socket: pings keep NAT bindings and detect dead links. */
        fun client(base: OkHttpClient = OkHttpClient()): OkHttpClient = base.newBuilder()
            .pingInterval(25, TimeUnit.SECONDS)
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.SECONDS)
            .build()

        fun describe(t: Throwable, response: Response?): String = when {
            response != null -> "HTTP ${response.code} from the phone system"
            t is javax.net.ssl.SSLPeerUnverifiedException || t is javax.net.ssl.SSLHandshakeException -> "certificate not trusted (${t.message})"
            t is java.net.UnknownHostException -> "unknown host ${t.message}"
            t is java.net.ConnectException -> "can't connect (${t.message})"
            t is java.net.SocketTimeoutException -> "timed out"
            else -> t.message ?: t.javaClass.simpleName
        }
    }
}
