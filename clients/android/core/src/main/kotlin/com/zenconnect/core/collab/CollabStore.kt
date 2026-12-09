package com.zenconnect.core.collab

import com.zenconnect.core.ApiException
import com.zenconnect.core.json
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.booleanOrNull
import okhttp3.OkHttpClient
import java.util.UUID

/** A message being sent (shown in the chat until the server has it). */
data class Pending(
    val clientId: String,
    val conversationId: String,
    val body: String,
    val replyTo: Message? = null,
    val attachments: List<Attachment> = emptyList(),
    val uploaded: List<ChatFile> = emptyList(),
    /** Why it failed (tap to retry), or null while sending. */
    val failed: String? = null,
    val createdAt: Long = System.currentTimeMillis(),
)

class Attachment(val filename: String, val contentType: String?, val bytes: ByteArray) {
    val isImage: Boolean get() = contentType?.startsWith("image/") == true
}

/** The messages of one conversation that the app has loaded (oldest first). */
data class ChatThread(
    val messages: List<Message> = emptyList(),
    val hasMore: Boolean = true,
    val loading: Boolean = false,
    val error: String? = null,
)

sealed class CollabEvent {
    /** A colleague's message (for notifications). Not sent for the conversation on screen. */
    data class NewMessage(val conversation: Conversation?, val message: Message, val mentioned: Boolean) : CollabEvent()
    data class ConversationRemoved(val conversationId: String) : CollabEvent()
}

/**
 * Everything the app shows about presence, people and team chat, kept current from the collab
 * live stream. Pure Kotlin so it is tested on the JVM; the Android app collects the StateFlows.
 *
 * Actions that can fail return a sentence fit to show the user, or null when they worked.
 */
class CollabStore(
    val api: CollabApi,
    private val http: OkHttpClient,
    private val scope: CoroutineScope,
    private val client: String = "android",
    private val onUnauthorized: () -> Unit = {},
    private val now: () -> Long = System::currentTimeMillis,
) {
    private val _stream = MutableStateFlow<StreamState?>(null)
    /** null until started. */
    val stream: StateFlow<StreamState?> = _stream

    private val _me = MutableStateFlow<CollabMe?>(null)
    val me: StateFlow<CollabMe?> = _me

    private val _people = MutableStateFlow<Map<String, Person>>(emptyMap())
    val people: StateFlow<Map<String, Person>> = _people

    private val _presence = MutableStateFlow<Map<String, Presence>>(emptyMap())
    val presence: StateFlow<Map<String, Presence>> = _presence

    private val _extensions = MutableStateFlow<Map<String, ExtensionState>>(emptyMap())
    /** Line state of every busy extension (BLF), people or not, and of idle ones whose phone registration is known. */
    val extensions: StateFlow<Map<String, ExtensionState>> = _extensions
    private val _registrationsKnown = MutableStateFlow(false)
    /** The server knows every registered phone: an extension missing from [extensions] has none signed in. */
    val registrationsKnown: StateFlow<Boolean> = _registrationsKnown
    private val _directory = MutableStateFlow<List<DirectoryEntry>?>(null)
    /** The Team directory: every extension and every person (null: this server has no directory yet). */
    val directory: StateFlow<List<DirectoryEntry>?> = _directory

    private val _conversations = MutableStateFlow<Map<String, Conversation>>(emptyMap())
    val conversations: StateFlow<Map<String, Conversation>> = _conversations

    private val _threads = MutableStateFlow<Map<String, ChatThread>>(emptyMap())
    val threads: StateFlow<Map<String, ChatThread>> = _threads

    private val _pending = MutableStateFlow<List<Pending>>(emptyList())
    val pending: StateFlow<List<Pending>> = _pending

    /** conversation id -> (user id -> typing shown until, epoch ms). */
    private val _typing = MutableStateFlow<Map<String, Map<String, Long>>>(emptyMap())
    val typing: StateFlow<Map<String, Map<String, Long>>> = _typing

    private val _unread = MutableStateFlow(0)
    /** Unread messages in conversations that are not muted, plus mentions in muted ones. */
    val unreadTotal: StateFlow<Int> = _unread

    private val _loaded = MutableStateFlow(false)
    /** The first lists have arrived. */
    val loaded: StateFlow<Boolean> = _loaded

    private val _events = MutableSharedFlow<CollabEvent>(extraBufferCapacity = 64)
    val events: SharedFlow<CollabEvent> = _events

    /** The conversation the user is looking at (app in front): its messages are read as they arrive. */
    @Volatile var focused: String? = null
        set(v) {
            field = v
            if (v != null) markRead(v)
        }

    @Volatile var connectionId: String? = null
        private set

    private var streamJob: Job? = null
    @Volatile private var idle = false
    @Volatile private var lastRefresh = 0L
    private val lastTyping = HashMap<String, Long>()

    val myId: String? get() = _me.value?.user?.userId

    // ---------------------------------------------------------------- lifecycle

    /** Opens the live stream (marks this app online) and loads the lists. */
    fun start() {
        if (streamJob?.isActive == true) return
        val es = EventStream(
            http,
            request = { api.api.token?.let { api.api.request(api.streamUrl(client), accept = "text/event-stream") } },
            onFrame = { apply(it) },
            onState = { s ->
                _stream.value = s
                if (s == StreamState.Unauthorized) onUnauthorized()
            },
        )
        streamJob = scope.launch { es.run() }
        scope.launch { refresh() }
    }

    /** Closes the stream (the server shows this app gone after its grace period). Data stays. */
    fun stop() {
        streamJob?.cancel()
        streamJob = null
        connectionId = null
        _stream.value = null
    }

    val running: Boolean get() = streamJob?.isActive == true

    /** Sign-out: drop everything. */
    fun clear() {
        stop()
        _me.value = null
        _people.value = emptyMap()
        _presence.value = emptyMap()
        _extensions.value = emptyMap()
        _registrationsKnown.value = false
        _directory.value = null
        _conversations.value = emptyMap()
        _threads.value = emptyMap()
        _pending.value = emptyList()
        _typing.value = emptyMap()
        _unread.value = 0
        _loaded.value = false
    }

    /** Reloads me, people, presence and conversations, and catches up open threads. */
    suspend fun refresh(): String? = guard {
        lastRefresh = now()
        coroutineScope {
            val me = async { api.me() }
            val people = async { api.people() }
            val pres = async { api.presence() }
            val convs = async { api.conversations() }
            // Older servers have no directory: the Team tab then lists people only.
            val dir = async { runCatching { api.directory() }.getOrNull() }
            _me.value = me.await()
            val p = pres.await()
            _presence.value = p.items.associateBy { it.userId } + (_me.value?.presence?.let { mapOf(it.userId to it) } ?: emptyMap())
            _extensions.value = p.extensions.filter { it.state != "idle" || it.registered != null }.associateBy { it.extension }
            _registrationsKnown.value = p.registrationsKnown
            _directory.value = dir.await()?.items
            _people.value = people.await().associateBy { it.userId }
            _conversations.value = convs.await().associateBy { it.id }
        }
        recount()
        _loaded.value = true
        for (id in _threads.value.keys) catchUp(id)
        focused?.let { markRead(it) }
    }

    /** Tells the server this app is idle (screen off, in the background) or in use again. */
    fun setIdle(idle: Boolean) {
        if (this.idle == idle) return
        this.idle = idle
        val c = connectionId ?: return
        scope.launch { guard { api.reportActivity(c, idle) } }
    }

    // ---------------------------------------------------------------- live events

    /** Applies one stream frame (public for tests). */
    suspend fun apply(f: StreamFrame) {
        val d = f.data
        when (f.type) {
            "hello" -> {
                connectionId = d.str("connection_id")
                if (idle) connectionId?.let { c -> scope.launch { guard { api.reportActivity(c, true) } } }
                // A reconnect: reload what may have changed while the stream was down.
                if (now() - lastRefresh > 2_000) scope.launch { refresh() }
            }
            "presence.changed" -> decode<Presence>(d)?.let { p ->
                _presence.update { it + (p.userId to p) }
                _me.update { m -> if (m != null && m.user.userId == p.userId) m.copy(presence = p) else m }
            }
            "extension.changed" -> decode<ExtensionState>(d)?.let { e ->
                _extensions.update { if (e.state == "idle" && e.registered == null) it - e.extension else it + (e.extension to e) }
            }
            "person.updated" -> d.str("user_id")?.let { id -> scope.launch { guard { val p = api.person(id); _people.update { it + (id to p) } } } }
            "me.updated" -> decode<CollabMe>(d)?.let { m ->
                _me.value = m
                _presence.update { it + (m.presence.userId to m.presence) }
            }
            "favorite.changed" -> {
                val id = d.str("user_id") ?: return
                val fav = d["favorite"]?.jsonPrimitive?.booleanOrNull ?: return
                _people.update { ps -> ps[id]?.let { ps + (id to it.copy(favorite = fav)) } ?: ps }
                _directory.update { d -> d?.map { if (it.userId == id) it.copy(favorite = fav) else it } }
            }
            "conversation.created", "conversation.updated" -> d.str("conversation_id")?.let { id -> scope.launch { reloadConversation(id) } }
            "conversation.removed" -> d.str("conversation_id")?.let { removeLocally(it) }
            "message.created" -> decode<Message>(d["message"])?.let { onMessage(it) }
            "message.updated", "message.deleted" -> decode<Message>(d["message"])?.let { onMessageChanged(it) }
            "reaction.changed" -> {
                val conv = d.str("conversation_id") ?: return
                val mid = d.str("message_id") ?: return
                val reactions = decode<List<Reaction>>(d["reactions"]) ?: emptyList()
                updateMessage(conv, mid) { it.copy(reactions = reactions) }
            }
            "read.updated" -> {
                val conv = d.str("conversation_id") ?: return
                val uid = d.str("user_id") ?: return
                val seq = d["last_read_seq"]?.jsonPrimitive?.longOrNull ?: return
                val at = d.str("last_read_at")
                updateConversation(conv) { c ->
                    val members = c.members.map { if (it.userId == uid && seq > it.lastReadSeq) it.copy(lastReadSeq = seq, lastReadAt = at) else it }
                    if (uid == myId && seq > c.me.lastReadSeq) {
                        val caughtUp = seq >= c.lastSeq
                        c.copy(
                            members = members,
                            me = c.me.copy(
                                lastReadSeq = seq,
                                unread = if (caughtUp) 0 else unreadAfter(conv, seq) ?: c.me.unread,
                                mentionUnread = if (caughtUp) 0 else c.me.mentionUnread,
                            ),
                        )
                    } else {
                        c.copy(members = members)
                    }
                }
            }
            "typing" -> {
                val conv = d.str("conversation_id") ?: return
                val uid = d.str("user_id") ?: return
                if (uid == myId) return
                val until = now() + 6_000
                _typing.update { it + (conv to ((it[conv] ?: emptyMap()) + (uid to until))) }
                scope.launch {
                    delay(6_100)
                    _typing.update { t ->
                        val left = (t[conv] ?: emptyMap()).filterValues { it > now() }
                        if (left.isEmpty()) t - conv else t + (conv to left)
                    }
                }
            }
        }
    }

    private suspend fun onMessage(m: Message) {
        val conv = m.conversationId
        val mine = m.senderId != null && m.senderId == myId
        // Into the thread if it is loaded; the pending copy of our own message goes away.
        _threads.update { ts -> ts[conv]?.let { t -> ts + (conv to t.copy(messages = merge(t.messages, listOf(m)))) } ?: ts }
        if (mine && m.clientId != null) _pending.update { ps -> ps.filterNot { it.clientId == m.clientId } }
        _typing.update { t -> t[conv]?.let { u -> if (m.senderId in u) t + (conv to (u - m.senderId!!)) else t } ?: t }

        val known = _conversations.value[conv]
        if (known == null) {
            reloadConversation(conv)
        } else {
            val counts = !mine && m.kind != MessageKind.SYSTEM
            val mentioned = counts && myId != null && myId in m.mentions
            val onScreen = focused == conv
            updateConversation(conv) { c ->
                if (m.seq <= c.lastSeq && c.lastMessage?.id == m.id) return@updateConversation c
                c.copy(
                    lastSeq = maxOf(c.lastSeq, m.seq),
                    lastMessageAt = m.createdAt ?: c.lastMessageAt,
                    lastMessage = if (m.seq >= c.lastSeq) m.toLast() else c.lastMessage,
                    me = c.me.copy(
                        hidden = false,
                        lastReadSeq = if (mine) maxOf(c.me.lastReadSeq, m.seq) else c.me.lastReadSeq,
                        unread = if (counts && !onScreen) c.me.unread + 1 else c.me.unread,
                        mentionUnread = if (mentioned && !onScreen) c.me.mentionUnread + 1 else c.me.mentionUnread,
                    ),
                )
            }
            if (counts && onScreen) markRead(conv)
        }
        if (!mine && m.kind != MessageKind.SYSTEM && focused != conv) {
            _events.tryEmit(CollabEvent.NewMessage(_conversations.value[conv], m, myId != null && myId in m.mentions))
        }
    }

    private fun onMessageChanged(m: Message) {
        val conv = m.conversationId
        _threads.update { ts -> ts[conv]?.let { t -> ts + (conv to t.copy(messages = merge(t.messages, listOf(m)))) } ?: ts }
        updateConversation(conv) { c -> if (c.lastMessage?.id == m.id) c.copy(lastMessage = m.toLast()) else c }
    }

    private fun Message.toLast() = LastMessage(
        id = id, seq = seq, senderId = senderId, kind = kind, preview = body.take(160),
        hasFiles = files.isNotEmpty(), deleted = deleted, createdAt = createdAt,
    )

    private fun unreadAfter(conv: String, seq: Long): Int? {
        val t = _threads.value[conv] ?: return null
        if (t.hasMore && (t.messages.firstOrNull()?.seq ?: Long.MAX_VALUE) > seq + 1) return null
        return t.messages.count { it.seq > seq && it.senderId != myId && it.kind != MessageKind.SYSTEM && !it.deleted }
    }

    // ---------------------------------------------------------------- conversations

    /** Conversations to list: pinned first, newest activity first. */
    fun sorted(all: Map<String, Conversation> = _conversations.value): List<Conversation> =
        all.values.filter { !it.me.hidden }.sortedWith(compareByDescending<Conversation> { it.me.pinned }.thenByDescending { it.activityAt })

    fun nameOf(userId: String?): String? = userId?.let { id -> _people.value[id]?.name ?: _me.value?.user?.takeIf { it.userId == id }?.name }

    /** What a conversation is called: the other person, the group's title, or its members. */
    fun titleOf(c: Conversation): String {
        if (c.kind == ConversationKind.DIRECT) return nameOf(c.peerId(myId ?: "")) ?: c.title ?: "Chat"
        c.title?.takeIf { it.isNotBlank() }?.let { return it }
        val names = c.members.filter { it.userId != myId }.mapNotNull { nameOf(it.userId)?.substringBefore(' ') }
        return names.take(3).joinToString(", ").ifEmpty { "Group" } + if (names.size > 3) " +${names.size - 3}" else ""
    }

    /** "You: hi", "Bob: see file", "📎 report.pdf" for the chats list. */
    fun previewOf(c: Conversation): String {
        val m = c.lastMessage ?: return c.topic ?: ""
        if (m.deleted) return "Message deleted"
        val text = when (m.kind) {
            MessageKind.CALL -> "📞 Shared a call"
            MessageKind.SYSTEM -> MessageText.plain(m.preview, ::nameOf).ifEmpty { "Group updated" }
            else -> MessageText.plain(m.preview, ::nameOf).ifEmpty { if (m.hasFiles) "📎 File" else "" }
        }
        val who = when {
            m.kind == MessageKind.SYSTEM -> null
            m.senderId == myId -> "You"
            c.kind != ConversationKind.DIRECT -> nameOf(m.senderId)?.substringBefore(' ')
            else -> null
        }
        return if (who != null) "$who: $text" else text
    }

    /** "Bob added Cara and Dan", "You renamed the group to “Night shift”". */
    fun systemText(m: Message): String {
        fun who(id: String?) = if (id != null && id == myId) "You" else nameOf(id) ?: "Someone"
        fun s(k: String) = (m.meta[k] as? kotlinx.serialization.json.JsonPrimitive)?.takeIf { it.isString }?.content
        val actor = who(m.senderId)
        return when (s("action")) {
            "created" -> "$actor created " + (s("title")?.let { "“$it”" } ?: "this group")
            "renamed" -> "$actor renamed the group to “${s("title") ?: ""}”"
            "topic_changed" -> s("topic")?.takeIf { it.isNotBlank() }?.let { "$actor set the topic: $it" } ?: "$actor cleared the topic"
            "members_added" -> {
                val ids = (m.meta["user_ids"] as? kotlinx.serialization.json.JsonArray)?.mapNotNull { (it as? kotlinx.serialization.json.JsonPrimitive)?.content }.orEmpty()
                "$actor added " + ids.map { who(it) }.let { if (it.size <= 1) it.joinToString() else it.dropLast(1).joinToString(", ") + " and " + it.last() }
            }
            "member_removed" -> "$actor removed ${who(s("user_id"))}"
            "member_left" -> "${who(s("user_id") ?: m.senderId)} left"
            else -> "Group updated"
        }
    }

    suspend fun reloadConversation(id: String) {
        try {
            val c = api.conversation(id)
            _conversations.update { it + (id to c) }
            recount()
        } catch (e: ApiException) {
            if (e.status == 404) removeLocally(id) else handle(e)
        }
    }

    private fun removeLocally(id: String) {
        _conversations.update { it - id }
        _threads.update { it - id }
        _pending.update { ps -> ps.filterNot { it.conversationId == id } }
        recount()
        _events.tryEmit(CollabEvent.ConversationRemoved(id))
    }

    private fun updateConversation(id: String, fn: (Conversation) -> Conversation) {
        _conversations.update { cs -> cs[id]?.let { cs + (id to fn(it)) } ?: cs }
        recount()
    }

    private fun recount() {
        _unread.value = _conversations.value.values.sumOf { if (it.me.muted) it.me.mentionUnread else it.me.unread }
    }

    /** The direct chat with [userId], created if needed. Returns its id, or throws with a message. */
    suspend fun openDirect(userId: String): String {
        val me = myId
        sorted(_conversations.value).firstOrNull { it.kind == ConversationKind.DIRECT && it.peerId(me ?: "") == userId }?.let { return it.id }
        _conversations.value.values.firstOrNull { it.kind == ConversationKind.DIRECT && it.peerId(me ?: "") == userId }?.let { c ->
            if (c.me.hidden) setMembership(c.id, hidden = false)
            return c.id
        }
        val c = wrap { api.createConversation(ConversationKind.DIRECT, listOf(userId)) }
        _conversations.update { it + (c.id to c) }
        recount()
        return c.id
    }

    suspend fun createGroup(title: String, userIds: List<String>, announcement: Boolean = false, topic: String? = null): String {
        val c = wrap { api.createConversation(if (announcement) ConversationKind.ANNOUNCEMENT else ConversationKind.GROUP, userIds, title, topic) }
        _conversations.update { it + (c.id to c) }
        recount()
        return c.id
    }

    suspend fun setMembership(id: String, muted: Boolean? = null, pinned: Boolean? = null, hidden: Boolean? = null): String? = guard {
        updateConversation(id) { c -> c.copy(me = c.me.copy(muted = muted ?: c.me.muted, pinned = pinned ?: c.me.pinned, hidden = hidden ?: c.me.hidden)) }
        val c = api.updateMembership(id, muted, pinned, hidden)
        _conversations.update { it + (id to c) }
        recount()
    }

    suspend fun rename(id: String, title: String?, topic: String?): String? = guard {
        val c = api.updateConversation(id, title, topic)
        _conversations.update { it + (id to c) }
    }

    suspend fun addMembers(id: String, userIds: List<String>): String? = guard {
        val c = api.addMembers(id, userIds)
        _conversations.update { it + (id to c) }
    }

    suspend fun removeMember(id: String, userId: String): String? = guard {
        api.removeMember(id, userId)
        if (userId == myId) removeLocally(id) else reloadConversation(id)
    }

    // ---------------------------------------------------------------- messages

    /** Loads the newest page of a conversation if it is not loaded yet. */
    suspend fun open(id: String): String? {
        if (_threads.value[id]?.messages?.isNotEmpty() == true) {
            catchUp(id)
            return null
        }
        _threads.update { it + (id to (it[id] ?: ChatThread()).copy(loading = true, error = null)) }
        return guard({ msg -> _threads.update { it + (id to (it[id] ?: ChatThread()).copy(loading = false, error = msg)) } }) {
            val page = api.messages(id)
            _threads.update { ts ->
                val t = ts[id] ?: ChatThread()
                ts + (id to t.copy(messages = merge(t.messages, page.items), hasMore = page.hasMore, loading = false, error = null))
            }
            if (_conversations.value[id] == null) reloadConversation(id)
            if (focused == id) markRead(id)
        }
    }

    suspend fun loadOlder(id: String): String? {
        val t = _threads.value[id] ?: return open(id)
        if (!t.hasMore || t.loading) return null
        val first = t.messages.firstOrNull()?.seq ?: return open(id)
        _threads.update { it + (id to t.copy(loading = true)) }
        return guard({ msg -> _threads.update { it + (id to (it[id] ?: t).copy(loading = false, error = msg)) } }) {
            val page = api.messages(id, before = first)
            _threads.update { ts ->
                val cur = ts[id] ?: t
                ts + (id to cur.copy(messages = merge(cur.messages, page.items), hasMore = page.hasMore, loading = false))
            }
        }
    }

    /** After a reconnect: fetch what a loaded thread missed (or reload it when it missed a lot). */
    private suspend fun catchUp(id: String) {
        val t = _threads.value[id] ?: return
        val last = t.messages.lastOrNull()?.seq ?: return
        guard {
            val page = api.messages(id, after = last, limit = 200)
            if (page.hasMore) {
                val fresh = api.messages(id)
                _threads.update { it + (id to ChatThread(fresh.items, fresh.hasMore)) }
            } else if (page.items.isNotEmpty()) {
                _threads.update { ts -> ts[id]?.let { ts + (id to it.copy(messages = merge(it.messages, page.items))) } ?: ts }
            }
        }
    }

    /** Marks everything up to the newest message read (only moves forward). */
    fun markRead(id: String) {
        val c = _conversations.value[id] ?: return
        val seq = maxOf(c.lastSeq, _threads.value[id]?.messages?.lastOrNull()?.seq ?: 0)
        if (seq <= 0 || (seq <= c.me.lastReadSeq && c.me.unread == 0 && c.me.mentionUnread == 0)) return
        updateConversation(id) { it.copy(me = it.me.copy(lastReadSeq = maxOf(it.me.lastReadSeq, seq), unread = 0, mentionUnread = 0)) }
        scope.launch { guard { api.markRead(id, seq) } }
    }

    /** Call while the user types; sent at most every 3 s per conversation. */
    fun typing(id: String) {
        val t = now()
        synchronized(lastTyping) {
            if (t - (lastTyping[id] ?: 0) < 3_000) return
            lastTyping[id] = t
        }
        scope.launch { guard { api.typing(id) } }
    }

    /** Sends a message (shown at once as pending; retried with the same client id). */
    fun send(id: String, body: String, replyTo: Message? = null, attachments: List<Attachment> = emptyList()): Pending? {
        val text = body.trim()
        if (text.isEmpty() && attachments.isEmpty()) return null
        val p = Pending(UUID.randomUUID().toString(), id, text, replyTo, attachments, createdAt = now())
        _pending.update { it + p }
        synchronized(lastTyping) { lastTyping.remove(id) }
        scope.launch { deliver(p) }
        return p
    }

    fun retry(clientId: String) {
        val p = _pending.value.firstOrNull { it.clientId == clientId } ?: return
        val again = p.copy(failed = null)
        _pending.update { ps -> ps.map { if (it.clientId == clientId) again else it } }
        scope.launch { deliver(again) }
    }

    fun discard(clientId: String) = _pending.update { ps -> ps.filterNot { it.clientId == clientId } }

    private suspend fun deliver(p0: Pending) {
        var p = p0
        val err = guard {
            // Upload what is not uploaded yet (a retry keeps the files that already went up).
            for (a in p.attachments.drop(p.uploaded.size)) {
                val f = api.upload(p.conversationId, a.filename, a.contentType, a.bytes)
                p = p.copy(uploaded = p.uploaded + f)
                val cur = p
                _pending.update { ps -> ps.map { if (it.clientId == cur.clientId) cur else it } }
            }
            val m = api.send(p.conversationId, p.body, p.clientId, p.replyTo?.id, p.uploaded.map { it.id })
            onMessage(m)
            _pending.update { ps -> ps.filterNot { it.clientId == p.clientId } }
        }
        if (err != null) {
            val failed = p.copy(failed = err)
            _pending.update { ps -> ps.map { if (it.clientId == failed.clientId) failed else it } }
        }
    }

    suspend fun edit(id: String, messageId: String, body: String): String? = guard {
        val m = api.edit(id, messageId, body.trim())
        onMessageChanged(m)
    }

    suspend fun delete(id: String, messageId: String): String? = guard {
        api.delete(id, messageId)
        updateMessage(id, messageId) { it.copy(body = "", files = emptyList(), deletedAt = it.deletedAt ?: java.time.Instant.ofEpochMilli(now()).toString()) }
    }

    /** Adds my reaction, or takes it back if I already reacted with [emoji]. */
    suspend fun toggleReaction(id: String, messageId: String, emoji: String): String? {
        val me = myId ?: return "Not connected"
        val m = _threads.value[id]?.messages?.firstOrNull { it.id == messageId } ?: return null
        val on = m.reactions.none { it.emoji == emoji && me in it.userIds }
        updateMessage(id, messageId) { msg ->
            val rs = msg.reactions.toMutableList()
            val i = rs.indexOfFirst { it.emoji == emoji }
            if (on) {
                if (i < 0) rs.add(Reaction(emoji, listOf(me))) else rs[i] = rs[i].copy(userIds = rs[i].userIds + me)
            } else if (i >= 0) {
                val left = rs[i].userIds - me
                if (left.isEmpty()) rs.removeAt(i) else rs[i] = rs[i].copy(userIds = left)
            }
            msg.copy(reactions = rs)
        }
        return guard { api.react(id, messageId, emoji, on) }
    }

    private fun updateMessage(conv: String, mid: String, fn: (Message) -> Message) {
        _threads.update { ts ->
            val t = ts[conv] ?: return@update ts
            ts + (conv to t.copy(messages = t.messages.map { if (it.id == mid) fn(it) else it }))
        }
    }

    suspend fun search(q: String, conversationId: String? = null): Result<List<Message>> = try {
        Result.success(api.search(q, conversationId))
    } catch (e: ApiException) {
        handle(e)
        Result.failure(e)
    }

    // ---------------------------------------------------------------- me and people

    suspend fun setStatus(status: String, minutes: Int? = null): String? = guard { applyMe(api.setStatus(status, minutes)) }

    suspend fun setStatusMessage(message: String, emoji: String?, minutes: Int?): String? = guard {
        applyMe(if (message.isBlank() && emoji.isNullOrBlank()) api.clearStatusMessage() else api.setStatusMessage(message.trim(), emoji, minutes))
    }

    suspend fun updateProfile(title: String?, department: String?): String? = guard { applyMe(api.updateProfile(title, department)) }

    private fun applyMe(m: CollabMe) {
        _me.value = m
        _presence.update { it + (m.presence.userId to m.presence) }
    }

    suspend fun setFavorite(userId: String, favorite: Boolean): String? {
        val before = _people.value[userId]
        _people.update { ps -> ps[userId]?.let { ps + (userId to it.copy(favorite = favorite)) } ?: ps }
        return guard({ before?.let { b -> _people.update { it + (userId to b) } } }) { api.setFavorite(userId, favorite) }
    }

    fun presenceOf(userId: String?): Presence? = userId?.let { _presence.value[it] ?: _people.value[it]?.presence }

    // ---------------------------------------------------------------- helpers

    private fun merge(old: List<Message>, add: List<Message>): List<Message> {
        if (add.isEmpty()) return old
        val byId = LinkedHashMap<String, Message>(old.size + add.size)
        for (m in old) byId[m.id] = m
        for (m in add) byId[m.id] = m
        return byId.values.sortedBy { it.seq }
    }

    private fun handle(e: ApiException) {
        if (e.unauthorized) onUnauthorized()
    }

    private suspend fun <T> wrap(block: suspend () -> T): T = try {
        block()
    } catch (e: ApiException) {
        handle(e)
        throw e
    }

    /** Runs [block]; returns null, or the error's sentence after [onError]. */
    private suspend fun guard(onError: (String) -> Unit = {}, block: suspend () -> Unit): String? = try {
        block()
        null
    } catch (e: ApiException) {
        handle(e)
        val msg = e.message ?: "Something went wrong"
        onError(msg)
        msg
    }

    private fun JsonObject.str(k: String): String? = (this[k] as? kotlinx.serialization.json.JsonPrimitive)?.takeIf { it.isString }?.content

    private inline fun <reified T> decode(e: kotlinx.serialization.json.JsonElement?): T? =
        e?.let { runCatching { json.decodeFromJsonElement<T>(it) }.getOrNull() }
}
