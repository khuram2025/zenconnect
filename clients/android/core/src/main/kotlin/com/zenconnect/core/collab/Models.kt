package com.zenconnect.core.collab

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject

// The collab service's JSON (services/collab/openapi.yaml, ADR 0015). Every field has a default so
// an older or newer server never breaks decoding.

/** availability: the coloured dot. */
object Availability {
    const val AVAILABLE = "available"
    const val BUSY = "busy"
    const val DND = "dnd"
    const val AWAY = "away"
    const val OFFLINE = "offline"

    /** Sort order for people lists: reachable first. */
    fun rank(a: String?): Int = when (a) {
        AVAILABLE -> 0
        BUSY -> 1
        AWAY -> 2
        DND -> 3
        else -> 4
    }
}

@Serializable
data class Presence(
    @SerialName("user_id") val userId: String = "",
    val extension: String? = null,
    val availability: String = Availability.OFFLINE,
    /** on_call, on_hold, ringing, wrap_up, idle, break */
    val activity: String? = null,
    val label: String = "",
    /** what the person picked: auto, available, busy, dnd, away, offline */
    val status: String = "auto",
    @SerialName("status_until") val statusUntil: String? = null,
    val message: String? = null,
    @SerialName("message_emoji") val messageEmoji: String? = null,
    @SerialName("message_until") val messageUntil: String? = null,
    @SerialName("agent_state") val agentState: String? = null,
    @SerialName("agent_reason") val agentReason: String? = null,
    val clients: List<String> = emptyList(),
    @SerialName("on_call_since") val onCallSince: String? = null,
    /** A phone is registered on the person's extension; with no app open this reads "Available on phone". */
    @SerialName("phone_online") val phoneOnline: Boolean? = null,
    val since: String? = null,
    @SerialName("last_seen_at") val lastSeenAt: String? = null,
)

@Serializable
data class ExtensionState(
    val extension: String = "",
    /** idle, ringing, on_call, on_hold */
    val state: String = "idle",
    @SerialName("user_id") val userId: String? = null,
    val since: String? = null,
    /** A phone is signed in on the extension; null while the phone system has not said. */
    val registered: Boolean? = null,
)

/** One line of the Team directory (GET directory): an extension, with its person if any, or a person without one. */
@Serializable
data class DirectoryEntry(
    @SerialName("user_id") val userId: String? = null,
    val extension: String? = null,
    val name: String = "",
    val label: String? = null,
    val email: String? = null,
    val title: String? = null,
    val department: String? = null,
    val favorite: Boolean = false,
    @SerialName("is_me") val isMe: Boolean = false,
    val presence: Presence? = null,
    val line: ExtensionState? = null,
) {
    /** Stable key: the person, else the extension. */
    val key: String get() = userId?.let { "u_$it" } ?: "x_$extension"
}

@Serializable
data class DirectoryPage(
    val items: List<DirectoryEntry> = emptyList(),
    val truncated: Boolean = false,
    @SerialName("registrations_known") val registrationsKnown: Boolean = false,
)

/**
 * Text for an extension nobody signs in with: its call, else whether a phone is signed in on it.
 * [known]: the server knows every registered phone, so a missing state means none.
 */
fun lineText(line: ExtensionState?, known: Boolean): String = when (line?.state) {
    "ringing" -> "Ringing"
    "on_hold" -> "On hold"
    "on_call" -> "On a call"
    else -> when (line?.registered ?: if (known) false else null) {
        true -> "Phone online"
        false -> "Phone offline"
        null -> "Phone"
    }
}

/** The dot for an extension nobody signs in with. */
fun lineAvailability(line: ExtensionState?, known: Boolean): String = when (line?.state) {
    "on_call", "on_hold" -> Availability.BUSY
    "ringing" -> Availability.AVAILABLE
    else -> if ((line?.registered ?: if (known) false else null) == true) Availability.AVAILABLE else Availability.OFFLINE
}

@Serializable
data class Person(
    @SerialName("user_id") val userId: String,
    @SerialName("display_name") val displayName: String = "",
    val email: String = "",
    val extension: String? = null,
    val roles: List<String> = emptyList(),
    val title: String? = null,
    val department: String? = null,
    val favorite: Boolean = false,
    val presence: Presence? = null,
) {
    val name: String get() = displayName.ifBlank { email.substringBefore('@').ifBlank { "Someone" } }
}

@Serializable
data class Profile(
    val status: String = "auto",
    @SerialName("status_until") val statusUntil: String? = null,
    val message: String = "",
    @SerialName("message_emoji") val messageEmoji: String = "",
    @SerialName("message_until") val messageUntil: String? = null,
    val title: String? = null,
    val department: String? = null,
    val prefs: JsonObject = JsonObject(emptyMap()),
)

@Serializable
data class CollabMe(
    val user: Person,
    val profile: Profile = Profile(),
    val presence: Presence = Presence(),
)

@Serializable
data class PresenceList(
    val items: List<Presence> = emptyList(),
    val extensions: List<ExtensionState> = emptyList(),
    @SerialName("registrations_known") val registrationsKnown: Boolean = false,
)

@Serializable
data class PeopleList(val items: List<Person> = emptyList())

@Serializable
data class Member(
    @SerialName("user_id") val userId: String,
    val role: String = "member",
    @SerialName("last_read_seq") val lastReadSeq: Long = 0,
    @SerialName("last_read_at") val lastReadAt: String? = null,
)

@Serializable
data class MyMembership(
    val role: String = "member",
    @SerialName("last_read_seq") val lastReadSeq: Long = 0,
    val muted: Boolean = false,
    val pinned: Boolean = false,
    val hidden: Boolean = false,
    val unread: Int = 0,
    @SerialName("mention_unread") val mentionUnread: Int = 0,
)

@Serializable
data class LastMessage(
    val id: String = "",
    val seq: Long = 0,
    @SerialName("sender_id") val senderId: String? = null,
    val kind: String = "text",
    val preview: String = "",
    @SerialName("has_files") val hasFiles: Boolean = false,
    val deleted: Boolean = false,
    @SerialName("created_at") val createdAt: String? = null,
)

object ConversationKind {
    const val DIRECT = "direct"
    const val GROUP = "group"
    const val ANNOUNCEMENT = "announcement"
}

@Serializable
data class Conversation(
    val id: String,
    val kind: String = ConversationKind.DIRECT,
    val title: String? = null,
    val topic: String? = null,
    @SerialName("created_by") val createdBy: String? = null,
    @SerialName("created_at") val createdAt: String? = null,
    @SerialName("updated_at") val updatedAt: String? = null,
    @SerialName("last_seq") val lastSeq: Long = 0,
    @SerialName("last_message_at") val lastMessageAt: String? = null,
    @SerialName("last_message") val lastMessage: LastMessage? = null,
    val members: List<Member> = emptyList(),
    val me: MyMembership = MyMembership(),
) {
    /** The other person of a direct chat. */
    fun peerId(myId: String): String? = if (kind == ConversationKind.DIRECT) members.firstOrNull { it.userId != myId }?.userId else null

    /** Only owners post in announcement channels. */
    val canPost: Boolean get() = kind != ConversationKind.ANNOUNCEMENT || me.role == "owner"

    /** Sort key: activity time, ISO-8601 sorts as text. */
    val activityAt: String get() = lastMessageAt ?: updatedAt ?: createdAt ?: ""
}

@Serializable
data class ConversationList(val items: List<Conversation> = emptyList())

@Serializable
data class ChatFile(
    val id: String,
    val filename: String = "file",
    @SerialName("content_type") val contentType: String = "application/octet-stream",
    val size: Long = 0,
    val width: Int? = null,
    val height: Int? = null,
) {
    val isImage: Boolean get() = contentType in setOf("image/png", "image/jpeg", "image/gif", "image/webp")
}

@Serializable
data class ReplyRef(
    val id: String = "",
    @SerialName("sender_id") val senderId: String? = null,
    val preview: String = "",
    val deleted: Boolean = false,
)

@Serializable
data class Reaction(val emoji: String, @SerialName("user_ids") val userIds: List<String> = emptyList())

object MessageKind {
    const val TEXT = "text"
    const val SYSTEM = "system"
    const val CALL = "call"
}

@Serializable
data class Message(
    val id: String,
    @SerialName("conversation_id") val conversationId: String = "",
    val seq: Long = 0,
    @SerialName("sender_id") val senderId: String? = null,
    val kind: String = MessageKind.TEXT,
    val body: String = "",
    @SerialName("reply_to") val replyTo: ReplyRef? = null,
    val mentions: List<String> = emptyList(),
    val meta: JsonObject = JsonObject(emptyMap()),
    @SerialName("client_id") val clientId: String? = null,
    val files: List<ChatFile> = emptyList(),
    val reactions: List<Reaction> = emptyList(),
    @SerialName("created_at") val createdAt: String? = null,
    @SerialName("edited_at") val editedAt: String? = null,
    @SerialName("deleted_at") val deletedAt: String? = null,
) {
    val deleted: Boolean get() = deletedAt != null
}

@Serializable
data class MessagePage(val items: List<Message> = emptyList(), @SerialName("has_more") val hasMore: Boolean = false)

@Serializable
data class SearchResult(val items: List<Message> = emptyList())
