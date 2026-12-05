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
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Contacts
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

@Composable
fun HomeScreen(dialRequest: MutableState<String?>, tabRequest: MutableState<String?>) {
    val g = LocalContext.current.graph
    var tab by rememberSaveable { mutableStateOf("keypad") }
    var number by rememberSaveable { mutableStateOf("") }
    val missed by g.phone.missed.collectAsState()
    val call by g.phone.call.collectAsState()

    LaunchedEffect(dialRequest.value) {
        dialRequest.value?.let { number = it; tab = "keypad"; dialRequest.value = null }
    }
    LaunchedEffect(tabRequest.value) {
        tabRequest.value?.let { tab = it; tabRequest.value = null }
    }
    LaunchedEffect(tab) { if (tab == "recents") g.phone.markMissedSeen() }

    Scaffold(
        topBar = { StatusBar() },
        bottomBar = {
            NavigationBar {
                NavigationBarItem(selected = tab == "keypad", onClick = { tab = "keypad" }, icon = { Icon(Icons.Filled.Dialpad, null) }, label = { Text("Keypad") }, modifier = Modifier.testTag("tab_keypad"))
                NavigationBarItem(
                    selected = tab == "recents", onClick = { tab = "recents" },
                    icon = { BadgedBox(badge = { if (missed > 0) Badge { Text("$missed") } }) { Icon(Icons.Filled.History, null) } },
                    label = { Text("Recents") }, modifier = Modifier.testTag("tab_recents"),
                )
                NavigationBarItem(selected = tab == "contacts", onClick = { tab = "contacts" }, icon = { Icon(Icons.Filled.Contacts, null) }, label = { Text("Contacts") }, modifier = Modifier.testTag("tab_contacts"))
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
                "contacts" -> ContactsScreen(onPick = { number = it; tab = "keypad" })
                else -> MeScreen()
            }
        }
    }
}

@Composable
fun StatusBar() {
    val g = LocalContext.current.graph
    val auth by g.sessions.state.collectAsState()
    val reg by g.phone.registration.collectAsState()
    val ext by g.phone.extension.collectAsState()
    val problem by g.phone.problem.collectAsState()
    val user = (auth as? AuthState.SignedIn)?.session?.user
    val (color, text) = when (reg.state) {
        RegState.REGISTERED -> Green to "Ready for calls"
        RegState.CONNECTING -> Amber to "Connecting…"
        RegState.FAILED -> Red to (reg.reason ?: "Offline")
        RegState.OFF -> Color.Gray to (problem ?: "Phone off")
    }
    Surface(tonalElevation = 2.dp) {
        Row(
            Modifier.fillMaxWidth().padding(top = 36.dp, start = 16.dp, end = 16.dp, bottom = 12.dp).clickable { if (reg.state != RegState.REGISTERED) g.phone.retry() },
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f)) {
                Text(user?.displayName?.ifBlank { null } ?: user?.email ?: "ZenConnect", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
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

