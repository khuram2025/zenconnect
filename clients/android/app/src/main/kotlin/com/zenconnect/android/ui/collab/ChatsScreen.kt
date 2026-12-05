@file:OptIn(ExperimentalMaterial3Api::class, ExperimentalFoundationApi::class)

package com.zenconnect.android.ui.collab

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material.icons.automirrored.filled.*
import androidx.compose.material3.*
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.zenconnect.core.collab.Availability
import com.zenconnect.core.collab.Conversation
import com.zenconnect.core.collab.ConversationKind
import com.zenconnect.core.collab.Message
import com.zenconnect.core.collab.MessageText
import com.zenconnect.core.collab.Person
import com.zenconnect.core.collab.StreamState
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** The Chat tab: conversations with unread badges, search (titles and message text), new chat. */
@Composable
fun ChatsScreen(onOpenChat: (String, Long?) -> Unit) {
    val st = collabStore() ?: return
    val convs by st.conversations.collectAsState()
    val people by st.people.collectAsState()
    val presence by st.presence.collectAsState()
    val typing by st.typing.collectAsState()
    val loaded by st.loaded.collectAsState()
    val stream by st.stream.collectAsState()
    val scope = rememberCoroutineScope()
    var query by rememberSaveable { mutableStateOf("") }
    var newChat by remember { mutableStateOf(false) }
    var menuFor by remember { mutableStateOf<String?>(null) }
    var refreshing by remember { mutableStateOf(false) }
    var found by remember { mutableStateOf<List<Message>>(emptyList()) }
    var error by remember { mutableStateOf<String?>(null) }
    val snack = remember { SnackbarHostState() }

    if (!loaded) {
        val s = stream
        when {
            s is StreamState.Unavailable -> CollabProblem(s.reason) { scope.launch { error = st.refresh() } }
            error != null -> CollabProblem(error ?: "") { scope.launch { error = st.refresh() } }
            else -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
        }
        LaunchedEffect(Unit) { if (!st.running) st.start() }
        return
    }

    // Message search on the server once two characters are typed (debounced).
    LaunchedEffect(query) {
        val q = query.trim()
        if (q.length < 2) { found = emptyList(); return@LaunchedEffect }
        delay(350)
        found = st.search(q).getOrDefault(emptyList())
    }

    val q = query.trim().lowercase()
    val list = st.sorted(convs).filter { q.isEmpty() || st.titleOf(it).lowercase().contains(q) }
    val myId = st.myId

    Box(Modifier.fillMaxSize()) {
        Column(Modifier.fillMaxSize()) {
            OutlinedTextField(
                value = query, onValueChange = { query = it }, singleLine = true,
                leadingIcon = { Icon(Icons.Filled.Search, null) },
                trailingIcon = { if (query.isNotEmpty()) IconButton(onClick = { query = "" }) { Icon(Icons.Filled.Close, "Clear") } },
                placeholder = { Text("Search chats and messages") },
                shape = RoundedCornerShape(28.dp),
                modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp).testTag("chat_search"),
            )
            if (stream is StreamState.Down) {
                Surface(color = MaterialTheme.colorScheme.errorContainer, modifier = Modifier.fillMaxWidth()) {
                    Text("Reconnecting… new messages will appear when the connection is back.", style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp))
                }
            }
            PullToRefreshBox(isRefreshing = refreshing, onRefresh = { scope.launch { refreshing = true; st.refresh()?.let { snack.showSnackbar(it) }; refreshing = false } }, modifier = Modifier.fillMaxSize()) {
                LazyColumn(Modifier.fillMaxSize().testTag("chat_list")) {
                    if (list.isEmpty() && found.isEmpty()) {
                        item(key = "empty") {
                            Column(Modifier.fillMaxWidth().padding(32.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                                Icon(Icons.Filled.Forum, null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(56.dp))
                                Spacer(Modifier.height(12.dp))
                                Text(if (q.isEmpty()) "No chats yet" else "No chat matches", style = MaterialTheme.typography.titleMedium)
                                if (q.isEmpty()) {
                                    Text("Message a colleague or start a group for your team.", color = MaterialTheme.colorScheme.onSurfaceVariant)
                                    Spacer(Modifier.height(12.dp))
                                    Button(onClick = { newChat = true }) { Text("Start a chat") }
                                }
                            }
                        }
                    }
                    items(list, key = { it.id }) { c ->
                        val peer = c.peerId(myId ?: "")
                        val typers = typing[c.id]?.keys?.filter { it != myId }.orEmpty()
                        Box {
                            ConversationRow(
                                c, title = st.titleOf(c),
                                preview = if (typers.isNotEmpty()) typingText(typers.mapNotNull { st.nameOf(it) }) else st.previewOf(c),
                                typing = typers.isNotEmpty(),
                                peerAvailability = peer?.let { presence[it]?.availability ?: people[it]?.presence?.availability },
                                onClick = { onOpenChat(c.id, null) },
                                onLongClick = { menuFor = c.id },
                            )
                            DropdownMenu(expanded = menuFor == c.id, onDismissRequest = { menuFor = null }) {
                                DropdownMenuItem(
                                    text = { Text(if (c.me.pinned) "Unpin" else "Pin to top") },
                                    leadingIcon = { Icon(Icons.Filled.PushPin, null) },
                                    onClick = { menuFor = null; scope.launch { st.setMembership(c.id, pinned = !c.me.pinned)?.let { snack.showSnackbar(it) } } },
                                )
                                DropdownMenuItem(
                                    text = { Text(if (c.me.muted) "Unmute" else "Mute notifications") },
                                    leadingIcon = { Icon(if (c.me.muted) Icons.Filled.Notifications else Icons.Filled.NotificationsOff, null) },
                                    onClick = { menuFor = null; scope.launch { st.setMembership(c.id, muted = !c.me.muted)?.let { snack.showSnackbar(it) } } },
                                )
                                if (c.me.unread > 0 || c.me.mentionUnread > 0) {
                                    DropdownMenuItem(text = { Text("Mark as read") }, leadingIcon = { Icon(Icons.Filled.DoneAll, null) }, onClick = { menuFor = null; st.markRead(c.id) })
                                }
                                if (c.kind == ConversationKind.DIRECT) {
                                    DropdownMenuItem(
                                        text = { Text("Close chat") }, leadingIcon = { Icon(Icons.Filled.Close, null) },
                                        onClick = { menuFor = null; scope.launch { st.setMembership(c.id, hidden = true)?.let { snack.showSnackbar(it) } } },
                                    )
                                } else {
                                    DropdownMenuItem(
                                        text = { Text("Leave") }, leadingIcon = { Icon(Icons.AutoMirrored.Filled.ExitToApp, null) },
                                        onClick = { menuFor = null; scope.launch { myId?.let { st.removeMember(c.id, it) }?.let { snack.showSnackbar(it) } } },
                                    )
                                }
                            }
                        }
                    }
                    if (found.isNotEmpty()) {
                        item(key = "h_found") {
                            Text("Messages", style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.primary, modifier = Modifier.padding(start = 16.dp, top = 16.dp, bottom = 4.dp))
                        }
                        items(found, key = { "m_" + it.id }) { m ->
                            val c = convs[m.conversationId]
                            Column(Modifier.fillMaxWidth().clickable { onOpenChat(m.conversationId, m.seq) }.padding(horizontal = 16.dp, vertical = 8.dp)) {
                                Row {
                                    Text(
                                        (st.nameOf(m.senderId) ?: "Someone") + (c?.let { if (it.kind != ConversationKind.DIRECT) " in " + st.titleOf(it) else "" } ?: ""),
                                        fontWeight = FontWeight.Medium, modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(listTime(m.createdAt), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                }
                                Text(MessageText.plain(m.body, st::nameOf), maxLines = 2, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                        }
                    }
                    item(key = "bottom") { Spacer(Modifier.height(96.dp)) }
                }
            }
        }
        ExtendedFloatingActionButton(
            onClick = { newChat = true },
            icon = { Icon(Icons.Filled.Edit, null) },
            text = { Text("New chat") },
            modifier = Modifier.align(Alignment.BottomEnd).padding(16.dp).testTag("new_chat"),
        )
        SnackbarHost(snack, Modifier.align(Alignment.BottomCenter))
    }
    if (newChat) NewChatSheet(onDismiss = { newChat = false }, onOpened = { newChat = false; onOpenChat(it, null) })
}

fun typingText(names: List<String>): String = when (names.size) {
    0 -> ""
    1 -> "${names[0].substringBefore(' ')} is typing…"
    2 -> "${names[0].substringBefore(' ')} and ${names[1].substringBefore(' ')} are typing…"
    else -> "Several people are typing…"
}

@Composable
private fun ConversationRow(
    c: Conversation,
    title: String,
    preview: String,
    typing: Boolean,
    peerAvailability: String?,
    onClick: () -> Unit,
    onLongClick: () -> Unit,
) {
    val unread = if (c.me.muted) c.me.mentionUnread else c.me.unread
    val bold = c.me.unread > 0
    Row(
        Modifier.fillMaxWidth().combinedClickable(onClick = onClick, onLongClick = onLongClick).padding(horizontal = 16.dp, vertical = 10.dp).testTag("conversation_$title"),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        when (c.kind) {
            ConversationKind.DIRECT -> Avatar(title, c.peerIdKey(), size = 50.dp, availability = peerAvailability)
            ConversationKind.ANNOUNCEMENT -> Avatar(title, c.id, size = 50.dp, icon = Icons.Filled.Campaign)
            else -> Avatar(title, c.id, size = 50.dp, icon = Icons.Filled.Groups)
        }
        Spacer(Modifier.width(14.dp))
        Column(Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(title, fontWeight = if (bold) FontWeight.Bold else FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                Text(
                    listTime(c.lastMessageAt ?: c.createdAt), style = MaterialTheme.typography.labelSmall,
                    color = if (bold && !c.me.muted) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Spacer(Modifier.height(2.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    preview, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodyMedium,
                    color = when {
                        typing -> MaterialTheme.colorScheme.primary
                        bold -> MaterialTheme.colorScheme.onSurface
                        else -> MaterialTheme.colorScheme.onSurfaceVariant
                    },
                    fontWeight = if (bold) FontWeight.Medium else FontWeight.Normal,
                    modifier = Modifier.weight(1f),
                )
                if (c.me.muted) Icon(Icons.Filled.NotificationsOff, "Muted", tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(start = 4.dp).size(16.dp))
                if (c.me.pinned) Icon(Icons.Filled.PushPin, "Pinned", tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(start = 4.dp).size(16.dp))
                if (c.me.mentionUnread > 0) {
                    Box(Modifier.padding(start = 6.dp).size(22.dp).background(MaterialTheme.colorScheme.primary, CircleShape), contentAlignment = Alignment.Center) {
                        Text("@", color = MaterialTheme.colorScheme.onPrimary, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Bold)
                    }
                }
                if (unread > 0) {
                    Box(
                        Modifier.padding(start = 6.dp).heightIn(min = 22.dp).widthIn(min = 22.dp)
                            .background(if (c.me.muted) Color(0xFF9AA0A6) else MaterialTheme.colorScheme.primary, CircleShape).padding(horizontal = 6.dp)
                            .testTag("unread_$title"),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(if (unread > 99) "99+" else "$unread", color = MaterialTheme.colorScheme.onPrimary, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Bold)
                    }
                }
            }
        }
    }
}

private fun Conversation.peerIdKey(): String = members.joinToString { it.userId }.ifEmpty { id }

// ------------------------------------------------------------------------------------------------
// New chat: pick one person (direct chat) or several (group, or an announcement channel for leads)

@Composable
fun NewChatSheet(onDismiss: () -> Unit, onOpened: (String) -> Unit, initial: List<String> = emptyList(), addTo: Conversation? = null) {
    val st = collabStore() ?: return
    val people by st.people.collectAsState()
    val presence by st.presence.collectAsState()
    val me by st.me.collectAsState()
    val scope = rememberCoroutineScope()
    val now = rememberNow(30_000)
    var query by remember { mutableStateOf("") }
    val picked = remember { mutableStateListOf<String>().apply { addAll(initial) } }
    var title by remember { mutableStateOf("") }
    var announcement by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val lead = me?.user?.roles?.any { it == "supervisor" || it == "tenant_admin" } == true
    val existing = addTo?.members?.map { it.userId }?.toSet() ?: emptySet()
    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = sheet, modifier = Modifier.testTag("new_chat_sheet")) {
        Column(Modifier.fillMaxWidth().fillMaxHeight(0.92f)) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(if (addTo != null) "Add people" else "New chat", style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                val label = when {
                    addTo != null -> "Add"
                    picked.size <= 1 -> "Chat"
                    else -> "Create"
                }
                Button(
                    enabled = !busy && picked.isNotEmpty() && (addTo != null || picked.size == 1 || title.isNotBlank()),
                    onClick = {
                        busy = true
                        error = null
                        scope.launch {
                            try {
                                when {
                                    addTo != null -> { st.addMembers(addTo.id, picked.toList())?.let { throw IllegalStateException(it) }; onOpened(addTo.id) }
                                    picked.size == 1 && !announcement -> onOpened(st.openDirect(picked[0]))
                                    else -> onOpened(st.createGroup(title.trim(), picked.toList(), announcement))
                                }
                            } catch (e: Exception) {
                                error = e.message ?: "That did not work"
                            }
                            busy = false
                        }
                    },
                    modifier = Modifier.testTag("new_chat_go"),
                ) { Text(label) }
            }
            if (addTo == null && (picked.size > 1 || announcement)) {
                OutlinedTextField(
                    value = title, onValueChange = { title = it.take(80) }, singleLine = true,
                    label = { Text(if (announcement) "Channel name" else "Group name") },
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp).testTag("group_title"),
                )
            }
            if (addTo == null && lead) {
                Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text("Announcement channel")
                        Text("Only you and other owners post; everyone else reads and reacts.", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    Switch(checked = announcement, onCheckedChange = { announcement = it })
                }
            }
            error?.let { Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(horizontal = 16.dp)) }
            if (picked.isNotEmpty()) {
                Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp).horizontalScroll(androidx.compose.foundation.rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    for (id in picked) {
                        val n = people[id]?.name ?: "?"
                        InputChip(selected = true, onClick = { picked.remove(id) }, label = { Text(n.substringBefore(' ')) }, trailingIcon = { Icon(Icons.Filled.Close, "Remove", Modifier.size(16.dp)) })
                    }
                }
            }
            OutlinedTextField(
                value = query, onValueChange = { query = it }, singleLine = true,
                leadingIcon = { Icon(Icons.Filled.Search, null) }, placeholder = { Text("Search people") },
                shape = RoundedCornerShape(28.dp),
                modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp).testTag("new_chat_search"),
            )
            val q = query.trim().lowercase()
            val shown = people.values.filter { it.userId !in existing && (q.isEmpty() || it.name.lowercase().contains(q) || it.extension?.startsWith(q) == true || it.email.lowercase().contains(q)) }
                .sortedWith(compareByDescending<Person> { it.favorite }.thenBy { Availability.rank((presence[it.userId] ?: it.presence)?.availability) }.thenBy { it.name.lowercase() })
            LazyColumn(Modifier.fillMaxWidth().weight(1f)) {
                items(shown, key = { it.userId }) { p ->
                    val pres = presence[p.userId] ?: p.presence
                    val on = p.userId in picked
                    Row(
                        Modifier.fillMaxWidth().clickable { if (on) picked.remove(p.userId) else picked.add(p.userId) }.padding(horizontal = 16.dp, vertical = 8.dp).testTag("pick_${p.extension ?: p.userId}"),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Avatar(p.name, p.userId, size = 40.dp, availability = pres?.availability)
                        Spacer(Modifier.width(12.dp))
                        Column(Modifier.weight(1f)) {
                            Text(p.name, fontWeight = FontWeight.Medium)
                            Text(presenceLine(pres, now), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
                        }
                        Checkbox(checked = on, onCheckedChange = { if (it) picked.add(p.userId) else picked.remove(p.userId) })
                    }
                }
            }
        }
    }
}
