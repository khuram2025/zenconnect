package com.zenconnect.core

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import javax.net.ssl.SSLException

val json = Json { ignoreUnknownKeys = true; explicitNulls = false; encodeDefaults = true }

@Serializable
data class User(
    val id: String,
    @SerialName("tenant_id") val tenantId: String? = null,
    val email: String = "",
    @SerialName("display_name") val displayName: String = "",
    val roles: List<String> = emptyList(),
    val extension: String? = null,
)

@Serializable
data class Tenant(val id: String, val slug: String = "", val name: String = "", @SerialName("sip_domain") val sipDomain: String? = null)

@Serializable
data class TokenResponse(
    @SerialName("access_token") val accessToken: String,
    @SerialName("token_type") val tokenType: String = "Bearer",
    @SerialName("expires_in") val expiresIn: Long = 0,
    val user: User,
    val tenants: List<Tenant> = emptyList(),
)

@Serializable
data class Me(val user: User, val tenants: List<Tenant> = emptyList())

@Serializable
data class SipLogin(
    val extension: String,
    @SerialName("sip_domain") val sipDomain: String,
    val ha1: String,
    @SerialName("display_name") val displayName: String? = null,
    @SerialName("wss_url") val wssUrl: String? = null,
)

/** ACD's view of the signed-in agent (services/acd openapi AgentLive). */
@Serializable
data class AgentLive(
    @SerialName("agent_id") val agentId: String = "",
    val extension: String? = null,
    @SerialName("display_name") val displayName: String = "",
    val enabled: Boolean = true,
    val state: String = "logged_out",
    val reason: String? = null,
    @SerialName("pending_state") val pendingState: String? = null,
    val since: String? = null,
    @SerialName("queue_ids") val queueIds: List<String> = emptyList(),
    @SerialName("answered_today") val answeredToday: Int = 0,
)

@Serializable
data class StateResult(val ok: Boolean = true, val pending: Boolean = false, val agent: AgentLive? = null)

@Serializable
data class Problem(val title: String? = null, val status: Int? = null, val code: String? = null, val detail: String? = null)

/** An API error with a sentence fit to show the user. */
class ApiException(val status: Int, val code: String?, message: String) : IOException(message) {
    val unauthorized get() = status == 401
}

/** Thrown when the server's certificate is not trusted; [chain] lets the user decide to trust its CA. */
class UntrustedServerException(val chain: List<java.security.cert.X509Certificate>, cause: Throwable) :
    IOException("The server's certificate is not trusted", cause)

/**
 * The ZenConnect web API (services/web-admin) as a native client sees it: bearer token sign-in,
 * the softphone login, and other services through web-admin's /api/v1/svc/<service>/ proxy.
 */
class ZenApi(baseUrl: String, private val client: OkHttpClient, @Volatile var token: String? = null) {
    val base: HttpUrl = normalizeServer(baseUrl) ?: throw IllegalArgumentException("Not a valid server address")

    /** The SIP WebSocket the console proxies to Kamailio, used when the server names none. */
    fun defaultWssUrl(): String = "wss://${base.host}${if (base.port != 443) ":${base.port}" else ""}/sip/ws"

    suspend fun signIn(email: String, password: String, deviceName: String): TokenResponse {
        val body = buildJsonObject {
            put("email", email.trim())
            put("password", password)
            put("client", "android")
            put("device_name", deviceName.take(120))
        }
        val r: TokenResponse = call("POST", "auth/token", body.toString().toRequestBody(JSON), auth = false)
        token = r.accessToken
        return r
    }

    suspend fun me(): Me = call("GET", "auth/me")

    suspend fun signOut() {
        runCatching { callRaw("POST", "auth/token/revoke", "{}".toRequestBody(JSON)) }
        token = null
    }

    suspend fun sipLogin(tid: String): SipLogin = call("GET", "tenants/$tid/agent/sip")

    suspend fun agentMe(tid: String): AgentLive = call("GET", "svc/acd/tenants/$tid/agents/me")

    /** state: available | away | logged_out; reason (away): break, lunch, meeting, training, outbound, other. */
    suspend fun setAgentState(tid: String, state: String, reason: String? = null): StateResult {
        val body = buildJsonObject {
            put("state", state)
            if (state == "away" && reason != null) put("reason", reason)
        }
        return call("PUT", "svc/acd/tenants/$tid/agents/me/state", body.toString().toRequestBody(JSON))
    }

    /** Click-to-call from the agent's desk phone (the phone system rings the desk phone, then dials). */
    suspend fun dialFromDeskPhone(tid: String, to: String): JsonObject {
        val body = buildJsonObject { put("to", to) }
        return call("POST", "tenants/$tid/agent/dial", body.toString().toRequestBody(JSON))
    }

    internal suspend inline fun <reified T> call(method: String, path: String, body: RequestBody? = null, auth: Boolean = true, query: Map<String, String?> = emptyMap()): T {
        val text = callRaw(method, path, body, auth, query)
        return try {
            json.decodeFromString<T>(text)
        } catch (e: Exception) {
            throw ApiException(0, "bad_response", "The server sent an answer this app does not understand.")
        }
    }

    suspend fun callRaw(method: String, path: String, body: RequestBody? = null, auth: Boolean = true, query: Map<String, String?> = emptyMap()): String =
        String(callBytes(method, path, body, auth, query))

    /** [path] is under /api/v1/ and may hold %-encoded segments; [query] values are encoded here. */
    fun url(path: String, query: Map<String, String?> = emptyMap()): HttpUrl {
        val b = base.newBuilder().addPathSegments("api/v1").addEncodedPathSegments(path)
        for ((k, v) in query) if (v != null) b.addQueryParameter(k, v)
        return b.build()
    }

    /** Builds an authorized request (also used for the collab live stream and file downloads). */
    fun request(url: HttpUrl, method: String = "GET", body: RequestBody? = null, auth: Boolean = true, accept: String = "application/json"): Request {
        val b = Request.Builder().url(url).method(method, if (method == "GET") null else body ?: ByteArray(0).toRequestBody(null))
            .header("Accept", accept)
            // web-admin refuses unsafe requests without a bearer token unless this header is set (CSRF guard).
            .header("X-Requested-With", "zenconnect")
        if (auth) token?.let { b.header("Authorization", "Bearer $it") }
        return b.build()
    }

    val http: OkHttpClient get() = client

    suspend fun callBytes(method: String, path: String, body: RequestBody? = null, auth: Boolean = true, query: Map<String, String?> = emptyMap()): ByteArray = withContext(Dispatchers.IO) {
        val url = url(path, query)
        val req = request(url, method, body, auth)
        try {
            client.newCall(req).execute().use { res ->
                val bytes = res.body?.bytes() ?: ByteArray(0)
                if (res.isSuccessful) return@withContext bytes
                val text = String(bytes)
                val p = runCatching { json.decodeFromString<Problem>(text) }.getOrNull()
                val msg = p?.detail ?: p?.title ?: when (res.code) {
                    401 -> "Your sign-in has ended. Sign in again."
                    403 -> "Your account is not allowed to do this."
                    404 -> "Not found on this server. Check the server address."
                    502, 503, 504 -> "The server is not answering right now. Try again in a moment."
                    else -> "The server answered ${res.code}."
                }
                throw ApiException(res.code, p?.code, msg)
            }
        } catch (e: ApiException) {
            throw e
        } catch (e: SSLException) {
            val chain = TrustStore.lastSeenChain(url.host, url.port)
            if (chain != null) throw UntrustedServerException(chain, e)
            throw ApiException(0, "tls", "Secure connection failed: ${e.message}")
        } catch (e: java.net.UnknownHostException) {
            throw ApiException(0, "network", "Can't find ${url.host}. Check the server address and your network.")
        } catch (e: java.net.ConnectException) {
            throw ApiException(0, "network", "Can't connect to ${url.host}:${url.port}. Is this phone on the office network?")
        } catch (e: java.net.SocketTimeoutException) {
            throw ApiException(0, "network", "The server did not answer in time.")
        } catch (e: IOException) {
            throw ApiException(0, "network", e.message ?: "Network error")
        }
    }

    companion object {
        val JSON = "application/json".toMediaType()

        /** "10.0.0.5:9443" or "https://pbx.example.com" -> https URL; plain http is refused. */
        fun normalizeServer(input: String): HttpUrl? {
            var s = input.trim().trimEnd('/')
            if (s.isEmpty()) return null
            if (!s.contains("://")) s = "https://$s"
            val u = s.toHttpUrlOrNull() ?: return null
            if (u.scheme != "https") return null
            return u.newBuilder().encodedPath("/").query(null).fragment(null).build()
        }
    }
}
