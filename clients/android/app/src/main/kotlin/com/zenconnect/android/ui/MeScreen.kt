package com.zenconnect.android.ui

import android.annotation.SuppressLint
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.width
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Card
import androidx.compose.material3.OutlinedTextField
import com.zenconnect.android.ui.collab.Avatar
import com.zenconnect.android.ui.collab.availabilityName
import com.zenconnect.android.ui.collab.collabStore
import com.zenconnect.android.ui.collab.statusMessage
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.zenconnect.android.BuildConfig
import com.zenconnect.android.data.AuthState
import com.zenconnect.android.graph
import com.zenconnect.android.phone.Notifications
import com.zenconnect.sip.RegState
import kotlinx.coroutines.launch

private val REASONS = listOf("break" to "Break", "lunch" to "Lunch", "meeting" to "Meeting", "training" to "Training", "other" to "Other")

@OptIn(ExperimentalLayoutApi::class)
@SuppressLint("BatteryLife")
@Composable
fun MeScreen(onPresence: () -> Unit = {}) {
    val ctx = LocalContext.current
    val g = ctx.graph
    val scope = rememberCoroutineScope()
    val auth by g.sessions.state.collectAsState()
    val session = (auth as? AuthState.SignedIn)?.session ?: return
    val agent by g.sessions.agent.collectAsState()
    val agentProblem by g.sessions.agentProblem.collectAsState()
    val reg by g.phone.registration.collectAsState()
    val ext by g.phone.extension.collectAsState()
    var note by remember { mutableStateOf<String?>(null) }
    var receive by remember { mutableStateOf(g.settings.receiveCalls) }
    LaunchedEffect(Unit) { g.sessions.refreshAgent() }

    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        PresenceCard(onPresence)

        // ---- contact-center status
        Card(Modifier.fillMaxWidth()) {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("Agent status", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                val a = agent
                when {
                    a != null -> {
                        val label = when (a.state) {
                            "available" -> "Available"
                            "away" -> "Away" + (a.reason?.let { " · ${it.replaceFirstChar(Char::uppercase)}" } ?: "")
                            "on_call" -> "On a call"
                            "reserved" -> "Ringing"
                            "wrap_up" -> "Wrap-up"
                            else -> "Logged out"
                        }
                        Text(label, style = MaterialTheme.typography.headlineSmall, modifier = Modifier.testTag("agent_state"))
                        a.pendingState?.let { Text("Changes to ${it.replace('_', ' ')} after this call", style = MaterialTheme.typography.bodySmall) }
                        Text("Answered today: ${a.answeredToday}", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            FilterChip(selected = a.state == "available", onClick = { scope.launch { note = g.sessions.setAgentState("available") } }, label = { Text("Available") }, modifier = Modifier.testTag("state_available"))
                            FilterChip(selected = a.state == "logged_out", onClick = { scope.launch { note = g.sessions.setAgentState("logged_out") } }, label = { Text("Log out of queues") }, modifier = Modifier.testTag("state_logged_out"))
                        }
                        Text("Away", style = MaterialTheme.typography.labelLarge)
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            for ((code, name) in REASONS) {
                                FilterChip(selected = a.state == "away" && a.reason == code, onClick = { scope.launch { note = g.sessions.setAgentState("away", code) } }, label = { Text(name) }, modifier = Modifier.testTag("away_$code"))
                            }
                        }
                    }
                    agentProblem == null -> Text("Loading…")
                    else -> Text(agentProblem ?: "", color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                note?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.primary) }
            }
        }

        // ---- phone
        Card(Modifier.fillMaxWidth()) {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("Phone", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                Text("Extension ${ext ?: session.user.extension ?: "not linked"} · ${session.tenant.sipDomain ?: session.tenant.name}")
                Text(
                    when (reg.state) { RegState.REGISTERED -> "Registered, ready for calls"; RegState.CONNECTING -> "Connecting…"; RegState.FAILED -> reg.reason ?: "Offline"; RegState.OFF -> "Off" },
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text("Receive calls in the background")
                        Text("Keeps a small notification while ZenConnect listens for calls.", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    Switch(checked = receive, onCheckedChange = { on ->
                        receive = on
                        g.settings.receiveCalls = on
                        if (on) g.phone.start() else scope.launch { g.phone.stop() }
                        g.collab.onBackgroundModeChanged()
                    }, modifier = Modifier.testTag("receive_calls"))
                }
                if (reg.state != RegState.REGISTERED && receive) TextButton(onClick = { g.phone.retry() }) { Text("Reconnect now") }

                val pm = ctx.getSystemService(PowerManager::class.java)
                if (pm != null && !pm.isIgnoringBatteryOptimizations(ctx.packageName)) {
                    Text("Battery saving can stop calls from ringing when the phone is idle.", style = MaterialTheme.typography.bodySmall)
                    OutlinedButton(onClick = {
                        runCatching { ctx.startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:${ctx.packageName}"))) }
                    }) { Text("Let ZenConnect run in the background") }
                }
                if (!Notifications.canUseFullScreen(ctx) && Build.VERSION.SDK_INT >= 34) {
                    Text("Allow full-screen calls so incoming calls show on the lock screen.", style = MaterialTheme.typography.bodySmall)
                    OutlinedButton(onClick = {
                        runCatching { ctx.startActivity(Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, Uri.parse("package:${ctx.packageName}"))) }
                    }) { Text("Allow full-screen calls") }
                }
            }
        }

        // ---- account
        Card(Modifier.fillMaxWidth()) {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text("Account", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                Text(session.user.email)
                Text(session.server, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Text("App ${BuildConfig.VERSION_NAME}", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Spacer(Modifier.padding(4.dp))
                OutlinedButton(onClick = { g.sessions.signOutFromUser() }, modifier = Modifier.testTag("sign_out")) { Text("Sign out") }
            }
        }
    }
}

/** My presence for colleagues (team chat): status, status message, title and team. */
@Composable
private fun PresenceCard(onPresence: () -> Unit) {
    val st = collabStore() ?: return
    val me by st.me.collectAsState()
    val scope = rememberCoroutineScope()
    val m = me ?: return
    var editing by remember { mutableStateOf(false) }
    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("Status for colleagues", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
            Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth().clickable(onClick = onPresence).testTag("me_presence")) {
                Avatar(m.user.name, m.user.userId, size = 44.dp, availability = m.presence.availability)
                Spacer(Modifier.width(12.dp))
                Column(Modifier.weight(1f)) {
                    Text(m.presence.label.ifBlank { availabilityName(m.presence.availability) }, style = MaterialTheme.typography.titleSmall)
                    Text(statusMessage(m.presence) ?: "Add a status message", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                TextButton(onClick = onPresence) { Text("Change") }
            }
            val role = listOfNotNull(m.profile.title ?: m.user.title, m.profile.department ?: m.user.department).filter { it.isNotBlank() }
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(if (role.isEmpty()) "Add your job title and team so colleagues know who you are." else role.joinToString(" · "), style = MaterialTheme.typography.bodySmall, modifier = Modifier.weight(1f))
                TextButton(onClick = { editing = true }) { Text(if (role.isEmpty()) "Add" else "Edit") }
            }
        }
    }
    if (editing) {
        var title by remember { mutableStateOf(m.profile.title ?: m.user.title ?: "") }
        var dept by remember { mutableStateOf(m.profile.department ?: m.user.department ?: "") }
        var err by remember { mutableStateOf<String?>(null) }
        AlertDialog(
            onDismissRequest = { editing = false },
            title = { Text("About you") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(title, { title = it.take(80) }, label = { Text("Job title") }, singleLine = true)
                    OutlinedTextField(dept, { dept = it.take(80) }, label = { Text("Team or department") }, singleLine = true)
                    err?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                }
            },
            confirmButton = {
                TextButton(onClick = { scope.launch { err = st.updateProfile(title.trim(), dept.trim()); if (err == null) editing = false } }) { Text("Save") }
            },
            dismissButton = { TextButton(onClick = { editing = false }) { Text("Cancel") } },
        )
    }
}
