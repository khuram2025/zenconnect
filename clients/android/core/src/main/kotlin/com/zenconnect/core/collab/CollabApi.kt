package com.zenconnect.core.collab

import com.zenconnect.core.ZenApi
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import okhttp3.HttpUrl
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.RequestBody.Companion.toRequestBody
import java.net.URLEncoder

/**
 * Presence, people and team chat (services/collab) through web-admin's proxy with the app's bearer
 * token: /api/v1/svc/collab/tenants/{tid}/... (services/collab/openapi.yaml).
 */
class CollabApi(val api: ZenApi, val tenantId: String) {
    private val p = "svc/collab/tenants/$tenantId"
    private val JSON = ZenApi.JSON

    private fun body(o: JsonObject) = o.toString().toRequestBody(JSON)

    /** The live stream (server-sent events) for this app. */
    fun streamUrl(client: String = "android"): HttpUrl = api.url("$p/stream", mapOf("client" to client))

    fun fileUrl(conversationId: String, fileId: String, download: Boolean = false): HttpUrl =
        api.url("$p/conversations/$conversationId/files/$fileId", if (download) mapOf("download" to "1") else emptyMap())

    // ---- me and presence

    suspend fun me(): CollabMe = api.call("GET", "$p/me")

    /** status: auto | available | busy | dnd | away | offline; minutes null = until changed. */
    suspend fun setStatus(status: String, minutes: Int? = null): CollabMe = api.call(
        "PUT", "$p/me/status",
        body(buildJsonObject { put("status", status); if (minutes != null) put("minutes", minutes) }),
    )

    suspend fun setStatusMessage(message: String, emoji: String?, minutes: Int? = null): CollabMe = api.call(
        "PUT", "$p/me/status_message",
        body(
            buildJsonObject {
                put("message", message)
                if (!emoji.isNullOrEmpty()) put("emoji", emoji)
                if (minutes != null) put("minutes", minutes)
            },
        ),
    )

    suspend fun clearStatusMessage(): CollabMe = api.call("DELETE", "$p/me/status_message")

    suspend fun updateProfile(title: String?, department: String?): CollabMe = api.call(
        "PATCH", "$p/me",
        body(buildJsonObject { if (title != null) put("title", title); if (department != null) put("department", department) }),
    )

    suspend fun reportActivity(connectionId: String?, idle: Boolean) {
        api.callRaw("POST", "$p/me/activity", body(buildJsonObject { if (connectionId != null) put("connection_id", connectionId); put("idle", idle) }))
    }

    suspend fun presence(): PresenceList = api.call("GET", "$p/presence")

    // ---- people

    suspend fun people(q: String? = null, limit: Int = 500): List<Person> =
        api.call<PeopleList>("GET", "$p/people", query = mapOf("q" to q?.takeIf { it.isNotBlank() }, "limit" to "$limit")).items

    /** Every extension (with its person, if any) and every person without one. */
    suspend fun directory(limit: Int = 1000): DirectoryPage = api.call("GET", "$p/directory", query = mapOf("limit" to "$limit"))

    suspend fun person(userId: String): Person = api.call("GET", "$p/people/$userId")

    suspend fun setFavorite(userId: String, favorite: Boolean) {
        api.callRaw(if (favorite) "PUT" else "DELETE", "$p/favorites/$userId")
    }

    // ---- conversations

    suspend fun conversations(includeHidden: Boolean = false): List<Conversation> =
        api.call<ConversationList>("GET", "$p/conversations", query = mapOf("include_hidden" to if (includeHidden) "true" else null, "limit" to "200")).items

    suspend fun conversation(id: String): Conversation = api.call("GET", "$p/conversations/$id")

    /** A direct chat returns the existing one if there is one. */
    suspend fun createConversation(kind: String, userIds: List<String>, title: String? = null, topic: String? = null): Conversation = api.call(
        "POST", "$p/conversations",
        body(
            buildJsonObject {
                put("kind", kind)
                putJsonArray("user_ids") { userIds.forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) } }
                if (!title.isNullOrBlank()) put("title", title.trim())
                if (!topic.isNullOrBlank()) put("topic", topic.trim())
            },
        ),
    )

    suspend fun updateConversation(id: String, title: String? = null, topic: String? = null): Conversation = api.call(
        "PATCH", "$p/conversations/$id",
        body(buildJsonObject { if (title != null) put("title", title); if (topic != null) put("topic", topic) }),
    )

    suspend fun updateMembership(id: String, muted: Boolean? = null, pinned: Boolean? = null, hidden: Boolean? = null): Conversation = api.call(
        "PATCH", "$p/conversations/$id/me",
        body(
            buildJsonObject {
                if (muted != null) put("muted", muted)
                if (pinned != null) put("pinned", pinned)
                if (hidden != null) put("hidden", hidden)
            },
        ),
    )

    suspend fun addMembers(id: String, userIds: List<String>): Conversation = api.call(
        "POST", "$p/conversations/$id/members",
        body(buildJsonObject { putJsonArray("user_ids") { userIds.forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) } } }),
    )

    /** Leave (yourself) or remove someone (owners). */
    suspend fun removeMember(id: String, userId: String) {
        api.callRaw("DELETE", "$p/conversations/$id/members/$userId")
    }

    suspend fun markRead(id: String, seq: Long) {
        api.callRaw("POST", "$p/conversations/$id/read", body(buildJsonObject { put("seq", seq) }))
    }

    suspend fun typing(id: String) {
        api.callRaw("POST", "$p/conversations/$id/typing")
    }

    // ---- messages

    suspend fun messages(id: String, before: Long? = null, after: Long? = null, limit: Int = 50): MessagePage =
        api.call("GET", "$p/conversations/$id/messages", query = mapOf("before" to before?.toString(), "after" to after?.toString(), "limit" to "$limit"))

    suspend fun send(
        id: String,
        body: String,
        clientId: String,
        replyTo: String? = null,
        fileIds: List<String> = emptyList(),
        kind: String = MessageKind.TEXT,
        meta: JsonObject? = null,
    ): Message = api.call(
        "POST", "$p/conversations/$id/messages",
        body(
            buildJsonObject {
                if (body.isNotEmpty()) put("body", body)
                put("client_id", clientId)
                if (replyTo != null) put("reply_to", replyTo)
                if (fileIds.isNotEmpty()) putJsonArray("file_ids") { fileIds.forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) } }
                if (kind != MessageKind.TEXT) put("kind", kind)
                if (meta != null) put("meta", meta)
            },
        ),
    )

    suspend fun edit(id: String, messageId: String, body: String): Message =
        api.call("PATCH", "$p/conversations/$id/messages/$messageId", body(buildJsonObject { put("body", body) }))

    suspend fun delete(id: String, messageId: String) {
        api.callRaw("DELETE", "$p/conversations/$id/messages/$messageId")
    }

    suspend fun react(id: String, messageId: String, emoji: String, on: Boolean) {
        api.callRaw(if (on) "PUT" else "DELETE", "$p/conversations/$id/messages/$messageId/reactions/${enc(emoji)}")
    }

    suspend fun upload(id: String, filename: String, contentType: String?, bytes: ByteArray): ChatFile = api.call(
        "POST", "$p/conversations/$id/files",
        bytes.toRequestBody((contentType ?: "application/octet-stream").toMediaTypeOrNull()),
        query = mapOf("filename" to filename),
    )

    suspend fun download(id: String, fileId: String): ByteArray = api.callBytes("GET", "$p/conversations/$id/files/$fileId")

    suspend fun search(q: String, conversationId: String? = null, limit: Int = 30): List<Message> =
        api.call<SearchResult>("GET", "$p/search", query = mapOf("q" to q, "conversation_id" to conversationId, "limit" to "$limit")).items

    private fun enc(s: String) = URLEncoder.encode(s, "UTF-8").replace("+", "%20")
}
