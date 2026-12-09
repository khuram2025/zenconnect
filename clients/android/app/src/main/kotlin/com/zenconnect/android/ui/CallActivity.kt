package com.zenconnect.android.ui

import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.CallSplit
import androidx.compose.material.icons.automirrored.filled.VolumeUp
import androidx.compose.material.icons.filled.Call
import androidx.compose.material.icons.filled.CallEnd
import androidx.compose.material.icons.filled.Dialpad
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.MicOff
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.zenconnect.android.graph
import com.zenconnect.sip.CallState
import com.zenconnect.sip.Direction
import kotlinx.coroutines.delay

/** Incoming and ongoing call screen; shows over the lock screen and closes when the call ends. */
class CallActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        if (Build.VERSION.SDK_INT >= 27) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        } else {
            @Suppress("DEPRECATION")
            window.addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON)
        }
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        handle(intent)
        setContent { ZenTheme { CallScreen(onDone = { finish() }) } }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handle(intent)
    }

    private fun handle(intent: Intent?) {
        if (intent?.action == ACTION_ANSWER) {
            graph.phone.answer()
        }
    }

    companion object {
        const val ACTION_ANSWER = "com.zenconnect.android.ANSWER"
    }
}

@Composable
fun CallScreen(onDone: () -> Unit) {
    val g = androidx.compose.ui.platform.LocalContext.current.graph
    val call by g.phone.call.collectAsState()
    val quality by g.phone.quality.collectAsState()
    val speaker by g.phone.speaker.collectAsState()
    val ended by g.phone.lastEnded.collectAsState()
    var showKeys by remember { mutableStateOf(false) }
    var showTransfer by remember { mutableStateOf(false) }
    var digits by remember { mutableStateOf("") }
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }

    LaunchedEffect(Unit) { while (true) { now = System.currentTimeMillis(); delay(1000) } }

    val c = call
    if (c == null) {
        // Show how it ended for a moment, then close.
        LaunchedEffect(Unit) { delay(1200); onDone() }
        Box(Modifier.fillMaxSize().background(Color(0xFF101828)), contentAlignment = Alignment.Center) {
            Text(ended?.let { endText(it.result?.name, it.reason) } ?: "Call ended", color = Color.White, fontSize = 20.sp, modifier = Modifier.testTag("call_ended"))
        }
        return
    }

    Column(
        Modifier.fillMaxSize().background(Color(0xFF101828)).padding(horizontal = 24.dp, vertical = 48.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Spacer(Modifier.height(32.dp))
        Text(c.peerName ?: c.peer, color = Color.White, fontSize = 30.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.testTag("call_peer"))
        if (c.peerName != null) Text(c.peer, color = Color.White.copy(alpha = 0.7f), fontSize = 16.sp)
        Spacer(Modifier.height(8.dp))
        val stateText = when (c.state) {
            CallState.DIALING -> "Calling…"
            CallState.RINGING_OUT -> "Ringing…"
            CallState.INCOMING -> "Incoming call"
            CallState.CONNECTING -> "Connecting…"
            CallState.TALKING -> buildString {
                append(formatDuration(((now - (c.answeredAt ?: now)) / 1000).coerceAtLeast(0)))
                if (c.held) append(" · On hold")
                if (c.remoteHeld) append(" · They put you on hold")
            }
            CallState.ENDED -> "Ended"
        }
        Text(stateText, color = Color.White.copy(alpha = 0.85f), fontSize = 18.sp, modifier = Modifier.testTag("call_state"))
        quality?.let { q ->
            if (c.state == CallState.TALKING && q.codec != null) {
                Text(
                    listOfNotNull(q.codec, q.grade?.let { "$it (MOS ${q.mos})" }, q.lossPct?.let { "loss $it%" }).joinToString(" · "),
                    color = Color.White.copy(alpha = 0.6f), fontSize = 13.sp, modifier = Modifier.testTag("call_quality"),
                )
            }
        }
        Spacer(Modifier.weight(1f))

        if (c.state == CallState.INCOMING) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceEvenly) {
                RoundButton(Icons.Filled.CallEnd, "Decline", Red, "decline") { g.phone.decline() }
                RoundButton(Icons.Filled.Call, "Answer", Green, "answer") { g.phone.answer() }
            }
        } else {
            AnimatedVisibility(showKeys && c.state == CallState.TALKING) {
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Text(digits, color = Color.White, fontSize = 24.sp)
                    Keypad(onKey = { digits += it; g.phone.dtmf(it) }, dark = true)
                    Spacer(Modifier.height(16.dp))
                }
            }
            val talking = c.state == CallState.TALKING
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceEvenly) {
                ToggleButton(if (c.muted) Icons.Filled.MicOff else Icons.Filled.Mic, if (c.muted) "Unmute" else "Mute", c.muted, "mute") { g.phone.setMuted(!c.muted) }
                ToggleButton(Icons.Filled.Dialpad, "Keypad", showKeys, "keypad", enabled = talking) { showKeys = !showKeys }
                ToggleButton(Icons.AutoMirrored.Filled.VolumeUp, "Speaker", speaker, "speaker") { g.phone.setSpeaker(!speaker) }
            }
            Spacer(Modifier.height(16.dp))
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceEvenly) {
                ToggleButton(Icons.Filled.Pause, if (c.held) "Resume" else "Hold", c.held, "hold", enabled = talking) { g.phone.setHold(!c.held) }
                ToggleButton(Icons.AutoMirrored.Filled.CallSplit, "Transfer", false, "transfer", enabled = talking) { showTransfer = true }
            }
            Spacer(Modifier.height(32.dp))
            RoundButton(Icons.Filled.CallEnd, "End", Red, "hangup") { g.phone.hangup() }
        }
    }

    if (showTransfer) {
        var target by remember { mutableStateOf("") }
        var err by remember { mutableStateOf<String?>(null) }
        var busy by remember { mutableStateOf(false) }
        AlertDialog(
            onDismissRequest = { showTransfer = false },
            title = { Text("Transfer call") },
            text = {
                Column {
                    Text("The caller goes straight to this extension or number, and the call ends here.")
                    OutlinedTextField(target, { target = it }, singleLine = true, label = { Text("Extension, number or name") },
                        modifier = Modifier.testTag("transfer_target"))
                    err?.let { Text(it, color = Red) }
                    TransferSuggestions(target) { target = it }
                }
            },
            confirmButton = {
                TextButton(enabled = !busy, onClick = {
                    busy = true
                    g.phone.transfer(target) { e -> busy = false; err = e; if (e == null) showTransfer = false }
                }, modifier = Modifier.testTag("transfer_go")) { Text("Transfer") }
            },
            dismissButton = { TextButton(onClick = { showTransfer = false }) { Text("Cancel") } },
        )
    }
}

/** Colleagues with their presence, so the agent transfers to someone who is free. */
@Composable
private fun TransferSuggestions(query: String, onPick: (String) -> Unit) {
    val st = com.zenconnect.android.ui.collab.collabStore() ?: return
    val people by st.people.collectAsState()
    val presence by st.presence.collectAsState()
    val q = query.trim().lowercase()
    val list = people.values.filter { it.extension != null && (q.isEmpty() || it.name.lowercase().contains(q) || it.extension!!.startsWith(q)) }
        .sortedWith(compareBy({ com.zenconnect.core.collab.Availability.rank((presence[it.userId] ?: it.presence)?.availability) }, { !it.favorite }, { it.name.lowercase() }))
        .take(5)
    if (list.isEmpty()) return
    Spacer(Modifier.height(8.dp))
    for (p in list) {
        val pres = presence[p.userId] ?: p.presence
        Row(
            Modifier.fillMaxWidth().clickable { onPick(p.extension!!) }.padding(vertical = 6.dp).testTag("transfer_to_${p.extension}"),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            com.zenconnect.android.ui.collab.Avatar(p.name, p.userId, size = 32.dp, availability = pres?.availability)
            Spacer(Modifier.size(10.dp))
            Column(Modifier.weight(1f)) {
                Text(p.name + " · " + p.extension, fontWeight = FontWeight.Medium)
                Text(pres?.label?.ifBlank { null } ?: com.zenconnect.android.ui.collab.availabilityName(pres?.availability), fontSize = 12.sp, color = Color.Gray)
            }
        }
    }
}

private fun endText(result: String?, reason: String?): String = when (result) {
    "BUSY" -> "Busy"
    "NO_ANSWER" -> "No answer"
    "DECLINED" -> "Declined"
    "FAILED" -> reason ?: "Call failed"
    "MISSED" -> "Missed call"
    else -> reason ?: "Call ended"
}

@Composable
private fun RoundButton(icon: ImageVector, label: String, color: Color, tag: String, onClick: () -> Unit) {
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
        FilledIconButton(onClick = onClick, modifier = Modifier.size(72.dp).testTag(tag), colors = IconButtonDefaults.filledIconButtonColors(containerColor = color, contentColor = Color.White)) {
            Icon(icon, label, Modifier.size(32.dp))
        }
        Text(label, color = Color.White, fontSize = 13.sp, modifier = Modifier.padding(top = 6.dp))
    }
}

@Composable
private fun ToggleButton(icon: ImageVector, label: String, on: Boolean, tag: String, enabled: Boolean = true, onClick: () -> Unit) {
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
        FilledIconButton(
            onClick = onClick, enabled = enabled, modifier = Modifier.size(64.dp).testTag(tag),
            colors = IconButtonDefaults.filledIconButtonColors(
                containerColor = if (on) Color.White else Color.White.copy(alpha = 0.12f),
                contentColor = if (on) Color(0xFF101828) else Color.White,
                disabledContainerColor = Color.White.copy(alpha = 0.05f),
                disabledContentColor = Color.White.copy(alpha = 0.3f),
            ),
        ) { Icon(icon, label) }
        Text(label, color = Color.White.copy(alpha = if (enabled) 1f else 0.4f), fontSize = 13.sp, modifier = Modifier.padding(top = 6.dp))
    }
}
