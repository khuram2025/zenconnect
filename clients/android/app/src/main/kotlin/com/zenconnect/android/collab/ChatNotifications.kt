package com.zenconnect.android.collab

import android.Manifest
import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import androidx.core.app.RemoteInput
import androidx.core.content.ContextCompat
import com.zenconnect.android.R
import com.zenconnect.android.graph
import com.zenconnect.android.ui.MainActivity
import com.zenconnect.core.collab.CollabEvent
import com.zenconnect.core.collab.CollabStore
import com.zenconnect.core.collab.ConversationKind
import com.zenconnect.core.collab.MessageKind
import com.zenconnect.core.collab.MessageText
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Team chat notifications: one per conversation in MessagingStyle, with Reply (typed in the
 * notification) and Mark as read. Muted conversations notify only for mentions; while the
 * person's status is Do not disturb they arrive silently.
 */
object ChatNotifications {
    const val CH_CHAT = "team_chat"
    const val CH_MENTIONS = "team_chat_mentions"
    private const val KEY_REPLY = "reply"
    private const val GROUP = "com.zenconnect.android.CHAT"
    const val ACTION_REPLY = "com.zenconnect.android.CHAT_REPLY"
    const val ACTION_READ = "com.zenconnect.android.CHAT_READ"
    const val EXTRA_CONVERSATION = "conversation_id"

    private data class Line(val sender: String?, val senderName: String, val text: String, val at: Long)

    /** Recent lines per conversation, so a notification shows the last few messages. */
    private val lines = HashMap<String, MutableList<Line>>()

    fun createChannels(ctx: Context) {
        val nm = ctx.getSystemService(NotificationManager::class.java) ?: return
        nm.createNotificationChannels(
            listOf(
                NotificationChannel(CH_CHAT, ctx.getString(R.string.channel_chat), NotificationManager.IMPORTANCE_HIGH).apply {
                    description = ctx.getString(R.string.channel_chat_description)
                },
                NotificationChannel(CH_MENTIONS, ctx.getString(R.string.channel_mentions), NotificationManager.IMPORTANCE_HIGH).apply {
                    description = ctx.getString(R.string.channel_mentions_description)
                },
            ),
        )
    }

    private fun canPost(ctx: Context) = Build.VERSION.SDK_INT < 33 ||
        ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    private fun notifId(conversationId: String) = 1000 + (conversationId.hashCode() and 0x3fffffff) % 100_000

    fun onMessage(ctx: Context, store: CollabStore, e: CollabEvent.NewMessage, appVisible: Boolean) {
        val m = e.message
        val c = e.conversation
        if (m.kind == MessageKind.SYSTEM) return
        if (c != null && c.me.muted && !e.mentioned) return
        val sender = store.nameOf(m.senderId) ?: "Someone"
        val text = when {
            m.deleted -> return
            m.kind == MessageKind.CALL -> "📞 Shared a call"
            m.body.isNotBlank() -> MessageText.plain(m.body, store::nameOf)
            m.files.isNotEmpty() -> "📎 " + m.files.joinToString(", ") { it.filename }
            else -> return
        }
        val list = synchronized(lines) {
            lines.getOrPut(m.conversationId) { mutableListOf() }.also {
                it.add(Line(m.senderId, sender, text, System.currentTimeMillis()))
                while (it.size > 8) it.removeAt(0)
            }.toList()
        }
        // In the app already (another screen): a quiet heads-up is enough, the badge shows the rest.
        val dnd = store.me.value?.presence?.availability == "dnd"
        show(ctx, store, m.conversationId, list, mentioned = e.mentioned, silent = dnd || appVisible)
    }

    @SuppressLint("MissingPermission", "InlinedApi") // canPost() checks POST_NOTIFICATIONS; FLAG_MUTABLE is ignored before Android 12
    private fun show(ctx: Context, store: CollabStore, convId: String, list: List<Line>, mentioned: Boolean, silent: Boolean) {
        if (!canPost(ctx)) return
        val conv = store.conversations.value[convId]
        val group = conv != null && conv.kind != ConversationKind.DIRECT
        val title = conv?.let { store.titleOf(it) } ?: list.lastOrNull()?.senderName ?: "Team chat"
        val me = Person.Builder().setName("You").setKey(store.myId ?: "me").build()
        val style = NotificationCompat.MessagingStyle(me).setGroupConversation(group)
        if (group) style.conversationTitle = title
        for (l in list) {
            val p = if (l.sender != null && l.sender == store.myId) null
            else Person.Builder().setName(l.senderName).setKey(l.sender ?: l.senderName).build()
            style.addMessage(NotificationCompat.MessagingStyle.Message(l.text, l.at, p))
        }
        val id = notifId(convId)
        val open = PendingIntent.getActivity(
            ctx, id,
            Intent(ctx, MainActivity::class.java).putExtra(MainActivity.EXTRA_CHAT, convId).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val b = NotificationCompat.Builder(ctx, if (mentioned) CH_MENTIONS else CH_CHAT)
            .setSmallIcon(R.drawable.ic_stat_chat)
            .setStyle(style)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setContentIntent(open)
            .setAutoCancel(true)
            .setOnlyAlertOnce(false)
            .setSilent(silent)
            .setGroup(GROUP)
            .setNumber(conv?.me?.unread ?: list.size)
        if (conv?.canPost != false) {
            val remote = RemoteInput.Builder(KEY_REPLY).setLabel("Reply").build()
            val replyPi = PendingIntent.getBroadcast(
                ctx, id,
                Intent(ctx, ChatActionReceiver::class.java).setAction(ACTION_REPLY).putExtra(EXTRA_CONVERSATION, convId),
                // Mutable: the system adds the typed text to this intent.
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE,
            )
            b.addAction(
                NotificationCompat.Action.Builder(0, "Reply", replyPi)
                    .addRemoteInput(remote)
                    .setAllowGeneratedReplies(true)
                    .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_REPLY)
                    .setShowsUserInterface(false)
                    .build(),
            )
        }
        val readPi = PendingIntent.getBroadcast(
            ctx, id + 1,
            Intent(ctx, ChatActionReceiver::class.java).setAction(ACTION_READ).putExtra(EXTRA_CONVERSATION, convId),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        b.addAction(
            NotificationCompat.Action.Builder(0, "Mark as read", readPi)
                .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_MARK_AS_READ)
                .setShowsUserInterface(false)
                .build(),
        )
        NotificationManagerCompat.from(ctx).notify(id, b.build())
    }

    /** After replying from the notification: show the reply in it (Android expects that). */
    fun appendReply(ctx: Context, store: CollabStore, convId: String, text: String) {
        val list = synchronized(lines) {
            lines.getOrPut(convId) { mutableListOf() }.also { it.add(Line(store.myId, "You", text, System.currentTimeMillis())) }.toList()
        }
        show(ctx, store, convId, list, mentioned = false, silent = true)
    }

    fun cancel(ctx: Context, convId: String) {
        synchronized(lines) { lines.remove(convId) }
        NotificationManagerCompat.from(ctx).cancel(notifId(convId))
    }

    fun cancelAll(ctx: Context) {
        val ids = synchronized(lines) { lines.keys.toList().also { lines.clear() } }
        val nm = NotificationManagerCompat.from(ctx)
        ids.forEach { nm.cancel(notifId(it)) }
    }

    fun replyText(intent: Intent): String? = RemoteInput.getResultsFromIntent(intent)?.getCharSequence(KEY_REPLY)?.toString()
}

/** Reply and Mark as read from a chat notification. */
class ChatActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val conv = intent.getStringExtra(ChatNotifications.EXTRA_CONVERSATION) ?: return
        val store = context.graph.collab.store.value ?: return ChatNotifications.cancel(context, conv)
        when (intent.action) {
            ChatNotifications.ACTION_REPLY -> {
                val text = ChatNotifications.replyText(intent)?.trim().orEmpty()
                if (text.isEmpty()) return
                val p = store.send(conv, text) ?: return
                store.markRead(conv)
                ChatNotifications.appendReply(context, store, conv, text)
                // Keep the process alive until the message is on the server (or failed).
                val done = goAsync()
                CoroutineScope(Dispatchers.Main).launch {
                    try {
                        withTimeoutOrNull(9_000) { store.pending.first { ps -> ps.none { it.clientId == p.clientId && it.failed == null } } }
                    } finally {
                        done.finish()
                    }
                }
            }
            ChatNotifications.ACTION_READ -> {
                store.markRead(conv)
                ChatNotifications.cancel(context, conv)
            }
        }
    }
}
