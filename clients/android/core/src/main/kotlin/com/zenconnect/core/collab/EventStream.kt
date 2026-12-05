package com.zenconnect.core.collab

import com.zenconnect.core.json
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.job
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.coroutineContext

/** One `data: {"type": ..., "data": {...}}` frame of the collab stream. */
data class StreamFrame(val type: String, val data: JsonObject)

sealed class StreamState {
    data object Connecting : StreamState()
    data class Open(val connectionId: String?) : StreamState()
    /** Dropped; the next try is in [retryInMs]. */
    data class Down(val reason: String, val retryInMs: Long) : StreamState()
    /** The server has no collab service (404) or refused this person (403): tried again slowly. */
    data class Unavailable(val reason: String, val retryInMs: Long) : StreamState()
    /** The bearer token is no longer accepted: the stream stops. */
    data object Unauthorized : StreamState()
}

/**
 * Reads a server-sent event stream (the subset collab uses: `data:`, `retry:`, comments) and
 * reconnects after a drop: the server's `retry` (3 s) at first, backing off to a minute while it
 * keeps failing. [run] returns only when its coroutine is cancelled or the token is refused.
 */
class EventStream(
    http: OkHttpClient,
    private val request: () -> Request?,
    private val onFrame: suspend (StreamFrame) -> Unit,
    private val onState: (StreamState) -> Unit,
    /** Silence longer than this (the server pings every 25 s) means the connection is dead. */
    readTimeoutMs: Long = 70_000,
    private val maxBackoffMs: Long = 60_000,
) {
    private val client = http.newBuilder().readTimeout(readTimeoutMs, TimeUnit.MILLISECONDS).retryOnConnectionFailure(true).build()

    @Volatile var retryMs: Long = 3_000
        private set

    suspend fun run() {
        var failures = 0
        while (coroutineContext.isActive) {
            val req = request() ?: return
            onState(StreamState.Connecting)
            val outcome = try {
                readOnce(req) { failures = 0 }
            } catch (e: CancellationException) {
                throw e
            } catch (e: IOException) {
                Outcome.Dropped(e.message ?: "Connection lost")
            }
            val wait = when (outcome) {
                is Outcome.Unauthorized -> {
                    onState(StreamState.Unauthorized)
                    return
                }
                is Outcome.Unavailable -> {
                    val w = maxBackoffMs
                    onState(StreamState.Unavailable(outcome.reason, w))
                    w
                }
                is Outcome.Dropped -> {
                    failures++
                    val w = if (failures <= 1) retryMs else (retryMs shl (failures - 1).coerceAtMost(5)).coerceAtMost(maxBackoffMs)
                    onState(StreamState.Down(outcome.reason, w))
                    w
                }
            }
            delay(wait)
        }
    }

    private sealed class Outcome {
        data object Unauthorized : Outcome()
        data class Unavailable(val reason: String) : Outcome()
        data class Dropped(val reason: String) : Outcome()
    }

    private suspend fun readOnce(req: Request, onOpen: () -> Unit): Outcome = withContext(Dispatchers.IO) {
        val call = client.newCall(req)
        val reg = coroutineContext.job.invokeOnCompletion { call.cancel() }
        try {
            call.execute().use { res ->
                when {
                    res.code == 401 -> return@withContext Outcome.Unauthorized
                    res.code == 404 -> return@withContext Outcome.Unavailable("Team chat is not set up on this server yet.")
                    res.code == 403 -> return@withContext Outcome.Unavailable("Your account can't use team chat.")
                    !res.isSuccessful -> return@withContext Outcome.Dropped("The server answered ${res.code}.")
                    res.header("Content-Type")?.startsWith("text/event-stream") != true ->
                        return@withContext Outcome.Dropped("The server did not open a live stream.")
                }
                onOpen()
                onState(StreamState.Open(null))
                val src = res.body!!.source()
                val data = StringBuilder()
                while (coroutineContext.isActive) {
                    val line = src.readUtf8Line() ?: break
                    when {
                        line.isEmpty() -> {
                            if (data.isNotEmpty()) {
                                parse(data.toString())?.let { f ->
                                    if (f.type == "hello") onState(StreamState.Open(f.data["connection_id"]?.jsonPrimitive?.content))
                                    onFrame(f)
                                }
                                data.setLength(0)
                            }
                        }
                        line.startsWith(":") -> Unit
                        line.startsWith("data:") -> {
                            if (data.isNotEmpty()) data.append('\n')
                            data.append(line.removePrefix("data:").removePrefix(" "))
                        }
                        line.startsWith("retry:") -> line.removePrefix("retry:").trim().toLongOrNull()?.let { if (it in 100..600_000) retryMs = it }
                        else -> Unit // event:, id: are not used by collab
                    }
                }
                Outcome.Dropped("The live stream ended")
            }
        } finally {
            reg.dispose()
        }
    }

    companion object {
        fun parse(text: String): StreamFrame? = runCatching {
            val o = json.parseToJsonElement(text).jsonObject
            val type = o["type"]?.jsonPrimitive?.content ?: return null
            val data = (o["data"] as? JsonObject) ?: JsonObject(emptyMap())
            StreamFrame(type, data)
        }.getOrNull()
    }
}
