package com.zenconnect.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Chat
import androidx.compose.material.icons.filled.Groups
import androidx.compose.material.icons.filled.Dialpad
import androidx.compose.material.icons.filled.History
import androidx.compose.material.icons.filled.Person
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.zenconnect.android.data.AuthState
import com.zenconnect.android.graph
import com.zenconnect.sip.RegState
import com.zenconnect.android.ui.collab.Avatar
import com.zenconnect.android.ui.collab.ChatScreen
import com.zenconnect.android.ui.collab.ChatsScreen
import com.zenconnect.android.ui.collab.StatusSheet
import com.zenconnect.android.ui.collab.TeamScreen
import com.zenconnect.android.ui.collab.availabilityName
import com.zenconnect.android.ui.collab.statusMessage

@Composable
fun HomeScreen(dialRequest: MutableState<String?>, tabRequest: MutableState<String?>, chatRequest: MutableState<String?>) {
    val g = LocalContext.current.graph
    var tab by rememberSaveable { mutableStateOf("keypad") }
    var number by rememberSaveable { mutableStateOf("") }
    var openChat by rememberSaveable { mutableStateOf<String?>(null) }
    var jumpSeq by rememberSaveable { mutableStateOf<Long?>(null) }
    var statusSheet by remember { mutableStateOf(false) }
    val missed by g.phone.missed.collectAsState()
    val call by g.phone.call.collectAsState()
    val collab by g.collab.store.collectAsState()
    val unread = collab?.unreadTotal?.collectAsState()?.value ?: 0

    LaunchedEffect(dialRequest.value) {
        dialRequest.value?.let { number = it; tab = "keypad"; openChat = null; dialRequest.value = null }
    }
    LaunchedEffect(tabRequest.value) {
        tabRequest.value?.let { tab = it; openChat = null; tabRequest.value = null }
    }
    LaunchedEffect(chatRequest.value) {
        chatRequest.value?.let { tab = "chat"; openChat = it; jumpSeq = null; chatRequest.value = null }
    }
    LaunchedEffect(tab) { if (tab == "recents") g.phone.markMissedSeen() }

    val chatId = openChat
    if (chatId != null) {
        ChatScreen(
            chatId, jumpSeq,
            onBack = { openChat = null; jumpSeq = null },
            onOpenChat = { openChat = it; jumpSeq = null },
            onDial = { number = it; tab = "keypad"; openChat = null },
        )
        return
    }

    Scaffold(
        topBar = { StatusBar(onPresence = { statusSheet = true }) },
        bottomBar = {
            NavigationBar {
                NavigationBarItem(selected = tab == "keypad", onClick = { tab = "keypad" }, icon = { Icon(Icons.Filled.Dialpad, null) }, label = { Text("Keypad") }, modifier = Modifier.testTag("tab_keypad"))
                NavigationBarItem(
                    selected = tab == "recents", onClick = { tab = "recents" },
                    icon = { BadgedBox(badge = { if (missed > 0) Badge { Text("$missed") } }) { Icon(Icons.Filled.History, null) } },
                    label = { Text("Recents") }, modifier = Modifier.testTag("tab_recents"),
                )
                NavigationBarItem(selected = tab == "team", onClick = { tab = "team" }, icon = { Icon(Icons.Filled.Groups, null) }, label = { Text("Team") }, modifier = Modifier.testTag("tab_team"))
                NavigationBarItem(
                    selected = tab == "chat", onClick = { tab = "chat" },
                    icon = { BadgedBox(badge = { if (unread > 0) Badge(Modifier.testTag("chat_badge")) { Text(if (unread > 99) "99+" else "$unread") } }) { Icon(Icons.AutoMirrored.Filled.Chat, null) } },
                    label = { Text("Chat") }, modifier = Modifier.testTag("tab_chat"),
                )
                NavigationBarItem(selected = tab == "me", onClick = { tab = "me" }, icon = { Icon(Icons.Filled.Person, null) }, label = { Text("Me") }, modifier = Modifier.testTag("tab_me"))
            }
        },
    ) { pad ->
        Column(Modifier.padding(pad).fillMaxSize()) {
            call?.let { c ->
                // A call is in progress: a bar that returns to the call screen.
                Surface(color = Green, modifier = Modifier.fillMaxWidth().clickable { g.phone.showCallScreen() }.testTag("return_to_call")) {
                    Text("Return to call with ${c.peerName ?: c.peer}", color = Color.White, modifier = Modifier.padding(12.dp), fontWeight = FontWeight.Medium)
                }
            }
            when (tab) {
                "keypad" -> KeypadScreen(number, onNumber = { number = it })
                "recents" -> RecentsScreen(onDial = { number = it; tab = "keypad" })
                "team", "contacts" -> TeamScreen(onOpenChat = { openChat = it; jumpSeq = null }, onDial = { number = it; tab = "keypad" })
                "chat" -> ChatsScreen(onOpenChat = { id, seq -> openChat = id; jumpSeq = seq })
                else -> MeScreen(onPresence = { statusSheet = true })
            }
        }
    }
    if (statusSheet) StatusSheet(onDismiss = { statusSheet = false })
}

@Composable
fun StatusBar(onPresence: () -> Unit = {}) {
    val g = LocalContext.current.graph
    val auth by g.sessions.state.collectAsState()
    val reg by g.phone.registration.collectAsState()
    val ext by g.phone.extension.collectAsState()
    val problem by g.phone.problem.collectAsState()
    val collab by g.collab.store.collectAsState()
    val me = collab?.me?.collectAsState()?.value
    val user = (auth as? AuthState.SignedIn)?.session?.user
    val (color, text) = when (reg.state) {
        RegState.REGISTERED -> Green to "Ready for calls"
        RegState.CONNECTING -> Amber to "Connecting…"
        RegState.FAILED -> Red to (reg.reason ?: "Offline")
        RegState.OFF -> Color.Gray to (problem ?: "Phone off")
    }
    val name = user?.displayName?.ifBlank { null } ?: user?.email ?: "ZenConnect"
    Surface(tonalElevation = 2.dp) {
        Row(
            Modifier.fillMaxWidth().statusBarsPadding().padding(top = 8.dp, start = 16.dp, end = 16.dp, bottom = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            // My presence: tap to change status or set a status message.
            Box(Modifier.clickable(onClick = onPresence).testTag("my_avatar")) {
                Avatar(name, me?.user?.userId ?: user?.id ?: "me", size = 40.dp, availability = me?.presence?.availability, showDot = me != null)
            }
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f).clickable { if (reg.state != RegState.REGISTERED) g.phone.retry() else onPresence() }) {
                Text(name, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (me != null) {
                    val line = (me.presence.label.ifBlank { availabilityName(me.presence.availability) }) + (statusMessage(me.presence)?.let { " · $it" } ?: "")
                    Text(line, style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.testTag("my_status_line"))
                }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Box(Modifier.size(8.dp).background(color, CircleShape))
                    Spacer(Modifier.width(6.dp))
                    Text(
                        (ext?.let { "Ext $it · " } ?: "") + text,
                        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.testTag("phone_status"),
                    )
                }
            }
        }
    }
}

@Composable
fun SectionTitle(text: String) {
    Text(text, style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.primary, modifier = Modifier.padding(start = 16.dp, top = 16.dp, bottom = 4.dp))
}

