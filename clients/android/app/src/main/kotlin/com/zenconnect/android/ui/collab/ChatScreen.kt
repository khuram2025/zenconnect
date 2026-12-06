@file:OptIn(ExperimentalMaterial3Api::class, ExperimentalFoundationApi::class, ExperimentalLayoutApi::class)

package com.zenconnect.android.ui.collab

import android.content.ClipData
import android.content.ClipboardManager
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material.icons.automirrored.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.zenconnect.android.collab.ChatNotifications
import com.zenconnect.android.graph
import com.zenconnect.android.ui.Green
import com.zenconnect.android.ui.Red
import com.zenconnect.core.collab.Attachment
import com.zenconnect.core.collab.ChatFile
import com.zenconnect.core.collab.CollabStore
import com.zenconnect.core.collab.Conversation
import com.zenconnect.core.collab.ConversationKind
import com.zenconnect.core.collab.Message
import com.zenconnect.core.collab.MessageKind
import com.zenconnect.core.collab.MessageText
import com.zenconnect.core.collab.Pending
import com.zenconnect.core.collab.Person
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.longOrNull

private val QUICK_REACTIONS = listOf("👍", "❤️", "😂", "😮", "😢", "🙏", "✅")

/** One line of the chat list, oldest-first before the list is reversed for display. */
private sealed class ChatItem(val key: String) {
    class Day(val label: String, k: String) : ChatItem("d_$k")
    data object NewDivider : ChatItem("new")
    class Msg(val m: Message, val firstOfRun: Boolean, val lastOfRun: Boolean) : ChatItem(m.id)
    class Sending(val p: Pending) : ChatItem("p_" + p.clientId)
}

/**
 * One conversation: bubbles grouped by sender and day, replies, mentions, reactions, files and
 * images, call cards, read receipts, typing, and a composer with @mentions and attachments.
 */
@Composable
fun ChatScreen(conversationId: String, jumpToSeq: Long?, onBack: () -> Unit, onOpenChat: (String) -> Unit, onDial: (String) -> Unit) {
    val ctx = LocalContext.current
    val g = ctx.graph
    val st = collabStore() ?: return
    val convs by st.conversations.collectAsState()
    val threads by st.threads.collectAsState()
    val pendingAll by st.pending.collectAsState()
    val presence by st.presence.collectAsState()
    val people by st.people.collectAsState()
    val typingAll by st.typing.collectAsState()
    val me by st.me.collectAsState()
    val scope = rememberCoroutineScope()
    val snack = remember { SnackbarHostState() }
    val now = rememberNow()
    val conv = convs[conversationId]
    val thread = threads[conversationId]
    val myId = me?.user?.userId

    BackHandler(onBack = onBack)

    // Focused while on screen and the app is in front: arriving messages are read, not notified.
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    DisposableEffect(conversationId, lifecycle) {
        val obs = LifecycleEventObserver { _, e ->
            when (e) {
                Lifecycle.Event.ON_RESUME -> { st.focused = conversationId; ChatNotifications.cancel(ctx, conversationId) }
                Lifecycle.Event.ON_PAUSE -> if (st.focused == conversationId) st.focused = null
                else -> Unit
            }
        }
        lifecycle.addObserver(obs)
        if (lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
            st.focused = conversationId
            ChatNotifications.cancel(ctx, conversationId)
        }
        onDispose {
            lifecycle.removeObserver(obs)
            if (st.focused == conversationId) st.focused = null
        }
    }
    LaunchedEffect(conversationId) {
        st.open(conversationId)?.let { snack.showSnackbar(it) }
    }

    // Where "New messages" goes: fixed when the chat opens.
    val firstUnread = remember(conversationId) { conv?.let { if (it.me.unread > 0) it.me.lastReadSeq + 1 else null } }

    val peerId = conv?.peerId(myId ?: "")
    val peer = peerId?.let { people[it] }
    val peerPresence = peerId?.let { presence[it] ?: people[it]?.presence }
    val typers = typingAll[conversationId]?.keys?.filter { it != myId }.orEmpty()
    val isLead = me?.user?.roles?.any { it == "supervisor" || it == "tenant_admin" } == true
    val canModerate = conv != null && conv.kind != ConversationKind.DIRECT && (conv.me.role == "owner" || isLead)

    var replyTo by remember(conversationId) { mutableStateOf<Message?>(null) }
    var editing by remember(conversationId) { mutableStateOf<Message?>(null) }
    var actionsFor by remember { mutableStateOf<Message?>(null) }
    var showInfo by remember { mutableStateOf(false) }
    var profile by remember { mutableStateOf<Person?>(null) }
    var highlight by remember { mutableStateOf<Long?>(null) }

    val rows = remember(thread, pendingAll, firstUnread) {
        buildItems(thread?.messages.orEmpty(), pendingAll.filter { it.conversationId == conversationId }, firstUnread, myId)
    }
    val listState = rememberLazyListState()

    // Older pages load when the top comes into view (the list is reversed: top = last index).
    LaunchedEffect(listState, conversationId) {
        snapshotFlow { listState.layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: 0 }
            .distinctUntilChanged()
            .collect { last -> if (last >= listState.layoutInfo.totalItemsCount - 4) st.loadOlder(conversationId) }
    }
    // A new message of mine, or one arriving while at the bottom: stay at the bottom.
    val newest = rows.lastOrNull()?.key
    LaunchedEffect(newest) {
        if (listState.firstVisibleItemIndex <= 2) listState.animateScrollToItem(0)
    }
    // From search: bring the message into view (loading older pages if needed).
    LaunchedEffect(jumpToSeq, thread?.messages?.size) {
        val seq = jumpToSeq ?: return@LaunchedEffect
        val idx = rows.indexOfFirst { it is ChatItem.Msg && it.m.seq == seq }
        if (idx >= 0) {
            listState.scrollToItem(rows.size - 1 - idx)
            highlight = seq
        } else if (thread != null && thread.hasMore && !thread.loading && (thread.messages.firstOrNull()?.seq ?: 0) > seq) {
            st.loadOlder(conversationId)
        }
    }

    fun call(ext: String) {
        val err = g.phone.dial(ext)
        if (err != null) {
            onDial(ext)
            scope.launch { snack.showSnackbar(err) }
        }
    }

    Scaffold(
        topBar = {
            TopAppBar(
                navigationIcon = { IconButton(onClick = onBack, modifier = Modifier.testTag("chat_back")) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back") } },
                title = {
                    Row(Modifier.clickable { showInfo = true }, verticalAlignment = Alignment.CenterVertically) {
                        val title = conv?.let { st.titleOf(it) } ?: ""
                        when (conv?.kind) {
                            ConversationKind.DIRECT -> Avatar(title, peerId ?: conversationId, size = 38.dp, availability = peerPresence?.availability)
                            ConversationKind.ANNOUNCEMENT -> Avatar(title, conversationId, size = 38.dp, icon = Icons.Filled.Campaign)
                            else -> Avatar(title, conversationId, size = 38.dp, icon = Icons.Filled.Groups)
                        }
                        Spacer(Modifier.width(10.dp))
                        Column {
                            Text(title, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.testTag("chat_title"))
                            val sub = when {
                                typers.isNotEmpty() -> typingText(typers.mapNotNull { st.nameOf(it) })
                                conv == null -> ""
                                conv.kind == ConversationKind.DIRECT -> presenceLine(peerPresence, now) + (statusMessage(peerPresence)?.let { " · $it" } ?: "")
                                else -> "${conv.members.size} members" + (conv.topic?.takeIf { it.isNotBlank() }?.let { " · $it" } ?: "")
                            }
                            Text(
                                sub, style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis,
                                color = if (typers.isNotEmpty()) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.testTag("chat_subtitle"),
                            )
                        }
                    }
                },
                actions = {
                    peer?.let { pp -> pp.extension?.let { ext -> IconButton(onClick = { call(ext) }, modifier = Modifier.testTag("chat_call")) { Icon(Icons.Filled.Call, "Call ${pp.name}", tint = Green) } } }
                    IconButton(onClick = { showInfo = true }, modifier = Modifier.testTag("chat_info")) { Icon(Icons.Filled.Info, "Details") }
                },
            )
        },
        bottomBar = {
            if (conv != null && !conv.canPost) {
                Surface(tonalElevation = 2.dp, modifier = Modifier.fillMaxWidth().navigationBarsPadding()) {
                    Text("Only the channel's owners post here. You can react to posts.", modifier = Modifier.padding(16.dp), color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium)
                }
            } else {
                Composer(
                    st, conversationId, conv, replyTo, editing,
                    onCancelReply = { replyTo = null },
                    onCancelEdit = { editing = null },
                    onError = { scope.launch { snack.showSnackbar(it) } },
                    onSent = { replyTo = null; editing = null },
                )
            }
        },
        snackbarHost = { SnackbarHost(snack) },
    ) { pad ->
        Box(Modifier.padding(pad).fillMaxSize()) {
            if (thread == null || (thread.messages.isEmpty() && thread.loading)) {
                CircularProgressIndicator(Modifier.align(Alignment.Center))
            } else if (thread.messages.isEmpty() && rows.isEmpty()) {
                Column(Modifier.align(Alignment.Center).padding(32.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                    Text(if (conv?.kind == ConversationKind.DIRECT) "Say hello to ${conv?.let { st.titleOf(it) } ?: ""}" else "No messages yet", style = MaterialTheme.typography.titleMedium)
                    thread.error?.let { Text(it, color = Red) }
                }
            }
            // The last message of mine that others have read up to, for "Seen".
            val mineLast = thread?.messages?.lastOrNull { it.senderId == myId && it.kind != MessageKind.SYSTEM }
            LazyColumn(
                state = listState, reverseLayout = true,
                modifier = Modifier.fillMaxSize().testTag("messages"),
                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 8.dp),
            ) {
                items(rows.asReversed(), key = { it.key }) { item ->
                    when (item) {
                        is ChatItem.Day -> DayChip(item.label)
                        is ChatItem.NewDivider -> NewDivider()
                        is ChatItem.Sending -> PendingBubble(item.p, onRetry = { st.retry(item.p.clientId) }, onDiscard = { st.discard(item.p.clientId) })
                        is ChatItem.Msg -> {
                            val m = item.m
                            if (m.kind == MessageKind.SYSTEM) {
                                SystemLine(st.systemText(m))
                            } else {
                                MessageBubble(
                                    st, conv, m, mine = m.senderId == myId, myId = myId,
                                    showName = item.firstOfRun && conv?.kind != ConversationKind.DIRECT && m.senderId != myId,
                                    showAvatar = item.lastOfRun && conv?.kind != ConversationKind.DIRECT && m.senderId != myId,
                                    showTime = item.lastOfRun,
                                    highlighted = highlight == m.seq,
                                    receipt = if (m.id == mineLast?.id && conv != null) receiptText(conv, m, myId) else null,
                                    presenceOf = { id -> presence[id]?.availability ?: people[id]?.presence?.availability },
                                    onLongPress = { actionsFor = m },
                                    onReact = { e -> scope.launch { st.toggleReaction(conversationId, m.id, e)?.let { snack.showSnackbar(it) } } },
                                    onOpenFile = { f -> scope.launch { openChatFile(ctx, st, conversationId, f)?.let { snack.showSnackbar(it) } } },
                                    onTapSender = { id -> people[id]?.let { profile = it } },
                                    onJump = { seq ->
                                        val idx = rows.indexOfFirst { it is ChatItem.Msg && it.m.seq == seq }
                                        if (idx >= 0) scope.launch { listState.animateScrollToItem(rows.size - 1 - idx); highlight = seq }
                                    },
                                    onCall = { call(it) },
                                )
                            }
                        }
                    }
                }
                if (thread?.loading == true && thread.messages.isNotEmpty()) {
                    item(key = "loading_older") { Box(Modifier.fillMaxWidth().padding(8.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp) } }
                }
            }
        }
    }

    actionsFor?.let { m ->
        MessageActions(
            m, myId = myId, mine = m.senderId == myId, canModerate = canModerate, canPost = conv?.canPost != false,
            onDismiss = { actionsFor = null },
            onReact = { e -> actionsFor = null; scope.launch { st.toggleReaction(conversationId, m.id, e)?.let { snack.showSnackbar(it) } } },
            onReply = { actionsFor = null; editing = null; replyTo = m },
            onCopy = {
                actionsFor = null
                ctx.getSystemService(ClipboardManager::class.java)?.setPrimaryClip(ClipData.newPlainText("message", MessageText.plain(m.body, st::nameOf)))
            },
            onEdit = { actionsFor = null; replyTo = null; editing = m },
            onDelete = { actionsFor = null; scope.launch { st.delete(conversationId, m.id)?.let { snack.showSnackbar(it) } } },
        )
    }
    if (showInfo && conv != null) {
        ChatInfoSheet(st, conv, onDismiss = { showInfo = false }, onOpenChat = { showInfo = false; onOpenChat(it) }, onCall = { showInfo = false; call(it) }, onLeft = { showInfo = false; onBack() })
    }
    profile?.let { p ->
        PersonSheet(p, onDismiss = { profile = null }, onChat = { who ->
            profile = null
            scope.launch { runCatching { st.openDirect(who.userId) }.onSuccess(onOpenChat).onFailure { snack.showSnackbar(it.message ?: "Could not open the chat") } }
        }, onCall = { profile = null; call(it) })
    }
}

private fun buildItems(messages: List<Message>, pending: List<Pending>, firstUnread: Long?, myId: String?): List<ChatItem> {
    val out = ArrayList<ChatItem>(messages.size + pending.size + 8)
    var lastDay: String? = null
    var dividerDone = false
    for ((i, m) in messages.withIndex()) {
        val at = parseTime(m.createdAt) ?: 0L
        val day = dayLabel(at)
        if (day != lastDay) {
            out.add(ChatItem.Day(day, "$day-${m.seq}"))
            lastDay = day
        }
        if (!dividerDone && firstUnread != null && m.seq >= firstUnread && m.senderId != myId && m.kind != MessageKind.SYSTEM) {
            out.add(ChatItem.NewDivider)
            dividerDone = true
        }
        val prev = messages.getOrNull(i - 1)
        val next = messages.getOrNull(i + 1)
        fun sameRun(a: Message?, b: Message?): Boolean {
            if (a == null || b == null || a.kind == MessageKind.SYSTEM || b.kind == MessageKind.SYSTEM || a.senderId != b.senderId) return false
            val ta = parseTime(a.createdAt) ?: return false
            val tb = parseTime(b.createdAt) ?: return false
            return kotlin.math.abs(tb - ta) < 5 * 60_000 && dayLabel(ta) == dayLabel(tb)
        }
        out.add(ChatItem.Msg(m, firstOfRun = !sameRun(prev, m), lastOfRun = !sameRun(m, next)))
    }
    for (p in pending.sortedBy { it.createdAt }) out.add(ChatItem.Sending(p))
    return out
}

private fun receiptText(c: Conversation, m: Message, myId: String?): String {
    val others = c.members.filter { it.userId != myId }
    val seen = others.filter { it.lastReadSeq >= m.seq }
    return when {
        others.isEmpty() -> "Sent"
        c.kind == ConversationKind.DIRECT -> if (seen.isNotEmpty()) "Seen" else "Sent"
        seen.size == others.size -> "Seen by everyone"
        seen.isNotEmpty() -> "Seen by ${seen.size}"
        else -> "Sent"
    }
}

@Composable
private fun DayChip(label: String) {
    Box(Modifier.fillMaxWidth().padding(vertical = 8.dp), contentAlignment = Alignment.Center) {
        Surface(shape = RoundedCornerShape(12.dp), color = MaterialTheme.colorScheme.surfaceVariant) {
            Text(label, style = MaterialTheme.typography.labelMedium, modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp))
        }
    }
}

@Composable
private fun NewDivider() {
    Row(Modifier.fillMaxWidth().padding(vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        HorizontalDivider(Modifier.weight(1f), color = MaterialTheme.colorScheme.primary)
        Text("New messages", color = MaterialTheme.colorScheme.primary, style = MaterialTheme.typography.labelMedium, modifier = Modifier.padding(horizontal = 8.dp))
        HorizontalDivider(Modifier.weight(1f), color = MaterialTheme.colorScheme.primary)
    }
}

@Composable
private fun SystemLine(text: String) {
    Text(
        text, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp), textAlign = androidx.compose.ui.text.style.TextAlign.Center,
    )
}

/** Body text with mentions, **bold**, _italic_, `code` and tappable links. */
@Composable
fun richText(body: String, nameOf: (String) -> String?, myId: String?, onMine: Boolean): AnnotatedString {
    val accent = if (onMine) MaterialTheme.colorScheme.onPrimary else MaterialTheme.colorScheme.primary
    val meBg = if (onMine) Color.White.copy(alpha = 0.25f) else MaterialTheme.colorScheme.primaryContainer
    return remember(body, onMine, accent) {
        buildAnnotatedString {
            for (p in MessageText.parse(body, nameOf)) {
                when (p) {
                    is MessageText.Piece.Mention -> withStyle(SpanStyle(color = accent, fontWeight = FontWeight.SemiBold, background = if (p.userId == myId) meBg else Color.Unspecified)) { append(p.text) }
                    is MessageText.Piece.Link -> withLink(LinkAnnotation.Url(p.url, TextLinkStyles(SpanStyle(color = accent, textDecoration = TextDecoration.Underline)))) { append(p.url) }
                    is MessageText.Piece.Plain -> withStyle(
                        SpanStyle(
                            fontWeight = if (p.bold) FontWeight.Bold else null,
                            fontStyle = if (p.italic) FontStyle.Italic else null,
                            fontFamily = if (p.code) FontFamily.Monospace else null,
                            background = if (p.code) Color.Black.copy(alpha = 0.08f) else Color.Unspecified,
                        ),
                    ) { append(p.text) }
                }
            }
        }
    }
}

@Composable
private fun MessageBubble(
    st: CollabStore,
    conv: Conversation?,
    m: Message,
    mine: Boolean,
    myId: String?,
    showName: Boolean,
    showAvatar: Boolean,
    showTime: Boolean,
    highlighted: Boolean,
    receipt: String?,
    presenceOf: (String) -> String?,
    onLongPress: () -> Unit,
    onReact: (String) -> Unit,
    onOpenFile: (ChatFile) -> Unit,
    onTapSender: (String) -> Unit,
    onJump: (Long) -> Unit,
    onCall: (String) -> Unit,
) {
    val group = conv?.kind != ConversationKind.DIRECT
    val bg = when {
        mine -> MaterialTheme.colorScheme.primary
        else -> MaterialTheme.colorScheme.surfaceVariant
    }
    val fg = if (mine) MaterialTheme.colorScheme.onPrimary else MaterialTheme.colorScheme.onSurface
    val shape = RoundedCornerShape(
        topStart = 18.dp, topEnd = 18.dp,
        bottomStart = if (!mine && showTime) 4.dp else 18.dp,
        bottomEnd = if (mine && showTime) 4.dp else 18.dp,
    )
    Row(
        Modifier.fillMaxWidth().padding(top = if (showName || (!group && showTime)) 4.dp else 1.dp, bottom = 1.dp)
            .background(if (highlighted) MaterialTheme.colorScheme.tertiaryContainer.copy(alpha = 0.5f) else Color.Transparent, RoundedCornerShape(8.dp)),
        horizontalArrangement = if (mine) Arrangement.End else Arrangement.Start,
        verticalAlignment = Alignment.Bottom,
    ) {
        val sid = m.senderId
        if (group && !mine) {
            Box(Modifier.width(36.dp)) {
                if (showAvatar && sid != null) {
                    val n = st.nameOf(sid) ?: "?"
                    Avatar(n, sid, size = 30.dp, availability = presenceOf(sid), modifier = Modifier.clickable { onTapSender(sid) })
                }
            }
        }
        Column(horizontalAlignment = if (mine) Alignment.End else Alignment.Start, modifier = Modifier.widthIn(max = 300.dp)) {
            if (showName && sid != null) {
                Text(
                    st.nameOf(sid) ?: "Someone", style = MaterialTheme.typography.labelMedium, color = avatarColor(sid),
                    fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(start = 12.dp, bottom = 2.dp).clickable { onTapSender(sid) },
                )
            }
            Surface(
                color = bg, contentColor = fg, shape = shape,
                modifier = Modifier.clip(shape).combinedClickable(onClick = {}, onLongClick = onLongPress).testTag("msg_${m.seq}"),
            ) {
                Column(Modifier.padding(horizontal = 12.dp, vertical = 8.dp)) {
                    if (m.deleted) {
                        Text("This message was deleted", fontStyle = FontStyle.Italic, color = fg.copy(alpha = 0.7f))
                        return@Column
                    }
                    m.replyTo?.let { r ->
                        Row(
                            Modifier.padding(bottom = 6.dp).clip(RoundedCornerShape(8.dp)).background(fg.copy(alpha = 0.10f))
                                .clickable { m.replyTo?.id?.let { rid -> st.threads.value[m.conversationId]?.messages?.firstOrNull { it.id == rid }?.seq?.let(onJump) } }
                                .height(IntrinsicSize.Min),
                        ) {
                            Box(Modifier.width(3.dp).fillMaxHeight().background(if (mine) fg else MaterialTheme.colorScheme.primary))
                            Column(Modifier.padding(horizontal = 8.dp, vertical = 4.dp)) {
                                Text(if (r.senderId == myId) "You" else st.nameOf(r.senderId) ?: "Someone", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold)
                                Text(if (r.deleted) "Deleted message" else MessageText.plain(r.preview, st::nameOf), style = MaterialTheme.typography.bodySmall, maxLines = 2, overflow = TextOverflow.Ellipsis)
                            }
                        }
                    }
                    if (m.kind == MessageKind.CALL) CallCard(m, fg, onCall)
                    for (f in m.files) {
                        if (f.isImage) {
                            ChatImage(st, m.conversationId, f, Modifier.padding(bottom = 4.dp).widthIn(max = 260.dp).clip(RoundedCornerShape(12.dp)).clickable { onOpenFile(f) })
                        } else {
                            Row(
                                Modifier.padding(bottom = 4.dp).clip(RoundedCornerShape(10.dp)).background(fg.copy(alpha = 0.10f)).clickable { onOpenFile(f) }.padding(8.dp).testTag("file_${f.filename}"),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Icon(Icons.AutoMirrored.Filled.InsertDriveFile, null, modifier = Modifier.size(28.dp))
                                Spacer(Modifier.width(8.dp))
                                Column(Modifier.widthIn(max = 200.dp)) {
                                    Text(f.filename, maxLines = 1, overflow = TextOverflow.Ellipsis, fontWeight = FontWeight.Medium)
                                    Text(MessageText.fileSize(f.size), style = MaterialTheme.typography.labelSmall)
                                }
                                Spacer(Modifier.width(8.dp))
                                Icon(Icons.Filled.Download, "Download", modifier = Modifier.size(20.dp))
                            }
                        }
                    }
                    if (m.body.isNotBlank()) {
                        val big = m.body.trim().let { it.length <= 8 && it.codePoints().count() <= 3 && it.none { c -> c.isLetterOrDigit() } }
                        Text(richText(m.body, st::nameOf, myId, mine), style = if (big) MaterialTheme.typography.displaySmall else MaterialTheme.typography.bodyLarge)
                    }
                    if (showTime || m.editedAt != null) {
                        Text(
                            (if (m.editedAt != null) "edited · " else "") + (parseTime(m.createdAt)?.let { clockTime(it) } ?: ""),
                            style = MaterialTheme.typography.labelSmall, color = fg.copy(alpha = 0.7f), modifier = Modifier.align(Alignment.End).padding(top = 2.dp),
                        )
                    }
                }
            }
            if (m.reactions.isNotEmpty()) {
                Row(Modifier.padding(top = 2.dp).horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    for (r in m.reactions) {
                        val minePick = myId != null && myId in r.userIds
                        Surface(
                            shape = RoundedCornerShape(12.dp),
                            color = if (minePick) MaterialTheme.colorScheme.primaryContainer else MaterialTheme.colorScheme.surface,
                            border = androidx.compose.foundation.BorderStroke(1.dp, if (minePick) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.outlineVariant),
                            modifier = Modifier.clip(RoundedCornerShape(12.dp)).clickable { onReact(r.emoji) }.testTag("reaction_${m.seq}_${r.emoji}"),
                        ) {
                            Text("${r.emoji} ${r.userIds.size}", style = MaterialTheme.typography.labelMedium, modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp))
                        }
                    }
                }
            }
            receipt?.let {
                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(top = 2.dp, end = 4.dp)) {
                    Icon(if (it == "Sent") Icons.Filled.Done else Icons.Filled.DoneAll, null, modifier = Modifier.size(14.dp), tint = if (it == "Sent") MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.primary)
                    Spacer(Modifier.width(2.dp))
                    Text(it, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.testTag("receipt"))
                }
            }
        }
    }
}

/** A call shared by a colleague: who, which queue, how long, and a button to call back. */
@Composable
private fun CallCard(m: Message, fg: Color, onCall: (String) -> Unit) {
    fun s(k: String) = (m.meta[k] as? JsonPrimitive)?.takeIf { it.isString }?.content
    val number = s("number")
    val name = s("name")
    val dur = (m.meta["duration_sec"] as? JsonPrimitive)?.longOrNull
    Column(Modifier.padding(bottom = 4.dp).clip(RoundedCornerShape(10.dp)).background(fg.copy(alpha = 0.10f)).padding(10.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Icon(if (s("direction") == "inbound") Icons.AutoMirrored.Filled.CallReceived else Icons.AutoMirrored.Filled.CallMade, null)
            Spacer(Modifier.width(8.dp))
            Column {
                Text(name ?: number ?: "A call", fontWeight = FontWeight.SemiBold)
                Text(
                    listOfNotNull(
                        if (name != null) number else null,
                        s("queue")?.let { "Queue $it" },
                        dur?.let { formatElapsed(it * 1000) },
                    ).joinToString(" · "),
                    style = MaterialTheme.typography.labelSmall,
                )
            }
        }
        if (number != null) {
            TextButton(onClick = { onCall(number) }, contentPadding = PaddingValues(horizontal = 0.dp)) {
                Icon(Icons.Filled.Call, null, tint = fg, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(6.dp))
                Text("Call back", color = fg)
            }
        }
    }
}

@Composable
private fun PendingBubble(p: Pending, onRetry: () -> Unit, onDiscard: () -> Unit) {
    Column(Modifier.fillMaxWidth().padding(vertical = 2.dp), horizontalAlignment = Alignment.End) {
        Surface(
            color = MaterialTheme.colorScheme.primary.copy(alpha = if (p.failed != null) 0.45f else 0.7f),
            contentColor = MaterialTheme.colorScheme.onPrimary,
            shape = RoundedCornerShape(18.dp),
            modifier = Modifier.widthIn(max = 300.dp).clip(RoundedCornerShape(18.dp)).combinedClickable(onClick = { if (p.failed != null) onRetry() }, onLongClick = onDiscard).testTag("pending"),
        ) {
            Column(Modifier.padding(horizontal = 12.dp, vertical = 8.dp)) {
                for (a in p.attachments) Text("📎 ${a.filename}", style = MaterialTheme.typography.bodyMedium)
                if (p.body.isNotBlank()) Text(p.body, style = MaterialTheme.typography.bodyLarge)
            }
        }
        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(top = 2.dp, end = 4.dp)) {
            if (p.failed != null) {
                Icon(Icons.Filled.Error, null, tint = Red, modifier = Modifier.size(14.dp))
                Spacer(Modifier.width(4.dp))
                Text("Not sent: ${p.failed}. Tap to retry, hold to discard.", style = MaterialTheme.typography.labelSmall, color = Red)
            } else {
                Icon(Icons.Filled.Schedule, null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(14.dp))
                Spacer(Modifier.width(4.dp))
                Text(if (p.attachments.isNotEmpty()) "Uploading…" else "Sending…", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

// ------------------------------------------------------------------------------------------------
// Composer: text with @mentions, reply/edit bar, attachments

@Composable
private fun Composer(
    st: CollabStore,
    conversationId: String,
    conv: Conversation?,
    replyTo: Message?,
    editing: Message?,
    onCancelReply: () -> Unit,
    onCancelEdit: () -> Unit,
    onError: (String) -> Unit,
    onSent: () -> Unit,
) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    val people by st.people.collectAsState()
    val myId = st.myId
    var value by remember(conversationId) { mutableStateOf(TextFieldValue("")) }
    val picked = remember(conversationId) { mutableStateMapOf<String, String>() }
    val attachments = remember(conversationId) { mutableStateListOf<Attachment>() }

    LaunchedEffect(editing?.id) {
        val e = editing ?: return@LaunchedEffect
        val (text, names) = MessageText.decodeMentions(e.body, st::nameOf)
        picked.clear()
        picked.putAll(names)
        value = TextFieldValue(text, TextRange(text.length))
    }

    val pick = rememberLauncherForActivityResult(ActivityResultContracts.GetMultipleContents()) { uris ->
        scope.launch {
            for (u in uris.take(10 - attachments.size)) {
                readPicked(ctx, u).onSuccess { attachments.add(it) }.onFailure { onError(it.message ?: "Could not attach that file") }
            }
        }
    }

    // Members who can be mentioned: everyone in the conversation but me.
    val members = conv?.members?.mapNotNull { m -> if (m.userId == myId) null else people[m.userId] }.orEmpty()
    val mq = MessageText.mentionQuery(value.text, value.selection.start)
    val suggestions = if (mq == null || conv?.kind == ConversationKind.DIRECT) emptyList()
    else members.filter { it.name.lowercase().startsWith(mq.second.lowercase()) || it.name.lowercase().split(' ').any { w -> w.startsWith(mq.second.lowercase()) } }.take(6)

    fun send() {
        val text = value.text
        val body = MessageText.encodeMentions(text, picked)
        val e = editing
        if (e != null) {
            if (body.isBlank()) return
            scope.launch { st.edit(conversationId, e.id, body)?.let(onError) }
        } else {
            if (body.isBlank() && attachments.isEmpty()) return
            st.send(conversationId, body, replyTo, attachments.toList())
        }
        value = TextFieldValue("")
        picked.clear()
        attachments.clear()
        onSent()
    }

    Surface(tonalElevation = 3.dp, modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.navigationBarsPadding().imePadding()) {
            if (suggestions.isNotEmpty() && mq != null) {
                Column(Modifier.fillMaxWidth().padding(horizontal = 8.dp).testTag("mention_list")) {
                    for (p in suggestions) {
                        Row(
                            Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).clickable {
                                val start = mq.first
                                val end = value.selection.start
                                val insert = "@${p.name} "
                                val t = value.text.substring(0, start) + insert + value.text.substring(end)
                                picked[p.name] = p.userId
                                value = TextFieldValue(t, TextRange(start + insert.length))
                            }.padding(horizontal = 8.dp, vertical = 6.dp).testTag("mention_${p.extension ?: p.userId}"),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Avatar(p.name, p.userId, size = 28.dp, availability = st.presenceOf(p.userId)?.availability)
                            Spacer(Modifier.width(10.dp))
                            Text(p.name, fontWeight = FontWeight.Medium)
                        }
                    }
                    HorizontalDivider()
                }
            }
            val bar: Pair<String, String>? = when {
                editing != null -> "Editing message" to MessageText.plain(editing.body, st::nameOf)
                replyTo != null -> ("Replying to " + (if (replyTo.senderId == myId) "yourself" else st.nameOf(replyTo.senderId) ?: "message")) to
                    (MessageText.plain(replyTo.body, st::nameOf).ifEmpty { if (replyTo.files.isNotEmpty()) "📎 " + replyTo.files.first().filename else "" })
                else -> null
            }
            bar?.let { (title, text) ->
                Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 4.dp, top = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                    Icon(if (editing != null) Icons.Filled.Edit else Icons.AutoMirrored.Filled.Reply, null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(8.dp))
                    Column(Modifier.weight(1f)) {
                        Text(title, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
                        Text(text, style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    IconButton(onClick = {
                        if (editing != null) { value = TextFieldValue(""); picked.clear(); onCancelEdit() } else onCancelReply()
                    }) { Icon(Icons.Filled.Close, "Cancel") }
                }
            }
            if (attachments.isNotEmpty()) {
                Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 6.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    for (a in attachments.toList()) {
                        Box {
                            if (a.isImage) {
                                val bmp = remember(a) { decodeScaled(a.bytes, 256)?.asImageBitmap() }
                                if (bmp != null) Image(bmp, a.filename, contentScale = ContentScale.Crop, modifier = Modifier.size(64.dp).clip(RoundedCornerShape(10.dp)))
                                else AttachmentChip(a)
                            } else {
                                AttachmentChip(a)
                            }
                            Box(
                                Modifier.align(Alignment.TopEnd).size(22.dp).clip(CircleShape).background(MaterialTheme.colorScheme.inverseSurface).clickable { attachments.remove(a) },
                                contentAlignment = Alignment.Center,
                            ) { Icon(Icons.Filled.Close, "Remove ${a.filename}", tint = MaterialTheme.colorScheme.inverseOnSurface, modifier = Modifier.size(14.dp)) }
                        }
                    }
                }
            }
            Row(Modifier.fillMaxWidth().padding(horizontal = 6.dp, vertical = 6.dp), verticalAlignment = Alignment.Bottom) {
                if (editing == null) {
                    IconButton(onClick = { pick.launch("*/*") }, modifier = Modifier.testTag("attach")) { Icon(Icons.Filled.AttachFile, "Attach a file") }
                }
                TextField(
                    value = value,
                    onValueChange = {
                        if (it.text.isNotEmpty() && it.text != value.text) st.typing(conversationId)
                        value = it
                    },
                    placeholder = { Text(if (editing != null) "Edit message" else "Message") },
                    maxLines = 6,
                    shape = RoundedCornerShape(24.dp),
                    colors = TextFieldDefaults.colors(
                        focusedIndicatorColor = Color.Transparent, unfocusedIndicatorColor = Color.Transparent, disabledIndicatorColor = Color.Transparent,
                    ),
                    keyboardOptions = androidx.compose.foundation.text.KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                    modifier = Modifier.weight(1f).testTag("composer"),
                )
                Spacer(Modifier.width(4.dp))
                val canSend = value.text.isNotBlank() || (editing == null && attachments.isNotEmpty())
                FilledIconButton(onClick = { send() }, enabled = canSend, modifier = Modifier.size(48.dp).testTag("send")) {
                    Icon(if (editing != null) Icons.Filled.Check else Icons.AutoMirrored.Filled.Send, if (editing != null) "Save" else "Send")
                }
            }
        }
    }
}

@Composable
private fun AttachmentChip(a: Attachment) {
    Row(
        Modifier.height(64.dp).clip(RoundedCornerShape(10.dp)).background(MaterialTheme.colorScheme.surfaceVariant).padding(horizontal = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(Icons.AutoMirrored.Filled.InsertDriveFile, null)
        Spacer(Modifier.width(6.dp))
        Column(Modifier.widthIn(max = 140.dp)) {
            Text(a.filename, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodySmall)
            Text(MessageText.fileSize(a.bytes.size.toLong()), style = MaterialTheme.typography.labelSmall)
        }
        Spacer(Modifier.width(18.dp))
    }
}

// ------------------------------------------------------------------------------------------------
// Long-press actions on a message

@Composable
private fun MessageActions(
    m: Message,
    myId: String?,
    mine: Boolean,
    canModerate: Boolean,
    canPost: Boolean,
    onDismiss: () -> Unit,
    onReact: (String) -> Unit,
    onReply: () -> Unit,
    onCopy: () -> Unit,
    onEdit: () -> Unit,
    onDelete: () -> Unit,
) {
    var confirmDelete by remember { mutableStateOf(false) }
    ModalBottomSheet(onDismissRequest = onDismiss, modifier = Modifier.testTag("message_actions")) {
        Column(Modifier.fillMaxWidth().padding(bottom = 24.dp)) {
            if (!m.deleted) {
                Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), horizontalArrangement = Arrangement.SpaceEvenly) {
                    for (e in QUICK_REACTIONS) {
                        val picked = myId != null && m.reactions.any { it.emoji == e && myId in it.userIds }
                        Box(
                            Modifier.size(46.dp).clip(CircleShape)
                                .background(if (picked) MaterialTheme.colorScheme.primaryContainer else MaterialTheme.colorScheme.surfaceVariant)
                                .clickable { onReact(e) }.testTag("react_$e"),
                            contentAlignment = Alignment.Center,
                        ) { Text(e, fontSize = 22.sp) }
                    }
                }
                HorizontalDivider()
                if (canPost) ActionRow(Icons.AutoMirrored.Filled.Reply, "Reply", "action_reply", onReply)
                if (m.body.isNotBlank()) ActionRow(Icons.Filled.ContentCopy, "Copy text", "action_copy", onCopy)
                if (mine && m.kind == MessageKind.TEXT && m.body.isNotBlank()) ActionRow(Icons.Filled.Edit, "Edit", "action_edit", onEdit)
                if (mine || canModerate) ActionRow(Icons.Filled.Delete, "Delete", "action_delete", { confirmDelete = true }, tint = Red)
            }
            parseTime(m.createdAt)?.let {
                Text(
                    "Sent ${dayLabel(it).lowercase().replaceFirstChar(Char::uppercase)} at ${clockTime(it)}" + (parseTime(m.editedAt)?.let { e -> " · edited ${clockTime(e)}" } ?: ""),
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(horizontal = 24.dp, vertical = 8.dp),
                )
            }
        }
    }
    if (confirmDelete) {
        AlertDialog(
            onDismissRequest = { confirmDelete = false },
            title = { Text("Delete this message?") },
            text = { Text("It is removed for everyone in the chat.") },
            confirmButton = { TextButton(onClick = { confirmDelete = false; onDelete() }, modifier = Modifier.testTag("confirm_delete")) { Text("Delete", color = Red) } },
            dismissButton = { TextButton(onClick = { confirmDelete = false }) { Text("Cancel") } },
        )
    }
}

@Composable
private fun ActionRow(icon: androidx.compose.ui.graphics.vector.ImageVector, label: String, tag: String, onClick: () -> Unit, tint: Color = Color.Unspecified) {
    Row(Modifier.fillMaxWidth().clickable(onClick = onClick).padding(horizontal = 24.dp, vertical = 14.dp).testTag(tag), verticalAlignment = Alignment.CenterVertically) {
        Icon(icon, null, tint = if (tint == Color.Unspecified) MaterialTheme.colorScheme.onSurfaceVariant else tint)
        Spacer(Modifier.width(20.dp))
        Text(label, color = if (tint == Color.Unspecified) MaterialTheme.colorScheme.onSurface else tint)
    }
}

// ------------------------------------------------------------------------------------------------
// Conversation details: members with presence, mute/pin, rename, add people, leave

@Composable
private fun ChatInfoSheet(st: CollabStore, conv: Conversation, onDismiss: () -> Unit, onOpenChat: (String) -> Unit, onCall: (String) -> Unit, onLeft: () -> Unit) {
    val people by st.people.collectAsState()
    val presence by st.presence.collectAsState()
    val me by st.me.collectAsState()
    val scope = rememberCoroutineScope()
    val now = rememberNow(30_000)
    var error by remember { mutableStateOf<String?>(null) }
    var renaming by remember { mutableStateOf(false) }
    var adding by remember { mutableStateOf(false) }
    var profile by remember { mutableStateOf<Person?>(null) }
    val myId = me?.user?.userId
    val owner = conv.me.role == "owner"
    val direct = conv.kind == ConversationKind.DIRECT

    if (direct) {
        val peer = conv.peerId(myId ?: "")?.let { people[it] }
        if (peer != null) {
            PersonSheet(peer, onDismiss = onDismiss, onChat = { onDismiss() }, onCall = onCall)
            return
        }
    }
    ModalBottomSheet(onDismissRequest = onDismiss, modifier = Modifier.testTag("chat_info_sheet")) {
        LazyColumn(Modifier.fillMaxWidth().padding(bottom = 24.dp)) {
            item {
                Column(Modifier.fillMaxWidth().padding(horizontal = 24.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                    Avatar(st.titleOf(conv), conv.id, size = 72.dp, icon = if (conv.kind == ConversationKind.ANNOUNCEMENT) Icons.Filled.Campaign else Icons.Filled.Groups)
                    Spacer(Modifier.height(8.dp))
                    Text(st.titleOf(conv), style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold)
                    conv.topic?.takeIf { it.isNotBlank() }?.let { Text(it, color = MaterialTheme.colorScheme.onSurfaceVariant) }
                    Text(
                        (if (conv.kind == ConversationKind.ANNOUNCEMENT) "Announcement channel" else "Group") + " · ${conv.members.size} members",
                        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    error?.let { Text(it, color = Red) }
                }
            }
            item {
                Row(Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text("Mute notifications", modifier = Modifier.weight(1f))
                    Switch(checked = conv.me.muted, onCheckedChange = { v -> scope.launch { error = st.setMembership(conv.id, muted = v) } }, modifier = Modifier.testTag("mute_switch"))
                }
                Row(Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text("Pin to top", modifier = Modifier.weight(1f))
                    Switch(checked = conv.me.pinned, onCheckedChange = { v -> scope.launch { error = st.setMembership(conv.id, pinned = v) } })
                }
                if (conv.kind == ConversationKind.GROUP || owner) {
                    ActionRow(Icons.Filled.Edit, "Rename or set topic", "rename", { renaming = true })
                    ActionRow(Icons.Filled.PersonAdd, "Add people", "add_people", { adding = true })
                }
                HorizontalDivider()
                Text("Members", style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.primary, modifier = Modifier.padding(start = 24.dp, top = 12.dp, bottom = 4.dp))
            }
            val members = conv.members.sortedWith(compareBy({ it.role != "owner" }, { people[it.userId]?.name ?: if (it.userId == myId) me?.user?.name else "" }))
            items(members, key = { it.userId }) { mem ->
                val p = people[mem.userId] ?: if (mem.userId == myId) me?.user else null
                val pres = presence[mem.userId] ?: p?.presence
                Row(
                    Modifier.fillMaxWidth().clickable(enabled = p != null && mem.userId != myId) { profile = p }.padding(horizontal = 24.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Avatar(p?.name ?: "?", mem.userId, size = 40.dp, availability = pres?.availability)
                    Spacer(Modifier.width(12.dp))
                    Column(Modifier.weight(1f)) {
                        Text((p?.name ?: "Former member") + if (mem.userId == myId) " (you)" else "", fontWeight = FontWeight.Medium)
                        Text(presenceLine(pres, now), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
                    }
                    if (mem.role == "owner") Text("Owner", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
                    if (owner && mem.userId != myId) {
                        IconButton(onClick = { scope.launch { error = st.removeMember(conv.id, mem.userId) } }) { Icon(Icons.Filled.PersonRemove, "Remove ${p?.name ?: ""}") }
                    }
                }
            }
            item {
                HorizontalDivider()
                ActionRow(Icons.AutoMirrored.Filled.ExitToApp, "Leave", "leave", {
                    scope.launch {
                        val e = myId?.let { st.removeMember(conv.id, it) }
                        if (e == null) onLeft() else error = e
                    }
                }, tint = Red)
            }
        }
    }
    if (renaming) {
        var title by remember { mutableStateOf(conv.title ?: "") }
        var topic by remember { mutableStateOf(conv.topic ?: "") }
        AlertDialog(
            onDismissRequest = { renaming = false },
            title = { Text("Group details") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(title, { title = it.take(80) }, label = { Text("Name") }, singleLine = true)
                    OutlinedTextField(topic, { topic = it.take(250) }, label = { Text("Topic") })
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    renaming = false
                    scope.launch { error = st.rename(conv.id, title.trim().takeIf { it.isNotEmpty() && it != conv.title }, topic.trim().takeIf { it != (conv.topic ?: "") }) }
                }) { Text("Save") }
            },
            dismissButton = { TextButton(onClick = { renaming = false }) { Text("Cancel") } },
        )
    }
    if (adding) NewChatSheet(onDismiss = { adding = false }, onOpened = { adding = false }, addTo = conv)
    profile?.let { p ->
        PersonSheet(p, onDismiss = { profile = null }, onChat = { who ->
            profile = null
            scope.launch { runCatching { st.openDirect(who.userId) }.onSuccess(onOpenChat).onFailure { error = it.message } }
        }, onCall = { profile = null; onCall(it) })
    }
}
