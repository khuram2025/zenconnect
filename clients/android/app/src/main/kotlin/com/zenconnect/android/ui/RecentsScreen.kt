package com.zenconnect.android.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.CallMade
import androidx.compose.material.icons.automirrored.filled.CallMissed
import androidx.compose.material.icons.automirrored.filled.CallReceived
import androidx.compose.material.icons.filled.Call
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.zenconnect.android.graph
import com.zenconnect.core.CallLogEntry
import java.text.DateFormat
import java.util.Date

@Composable
fun RecentsScreen(onDial: (String) -> Unit) {
    val g = LocalContext.current.graph
    val log by g.phone.log.collectAsState()
    if (log.isEmpty()) {
        Centered { Text("No calls yet", color = MaterialTheme.colorScheme.onSurfaceVariant) }
        return
    }
    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            SectionTitle("Recent calls on this phone")
            Spacer(Modifier.weight(1f))
            TextButton(onClick = { g.phone.clearLog() }) { Text("Clear") }
        }
        LazyColumn(Modifier.fillMaxSize()) {
            items(log, key = { it.id }) { e ->
                RecentRow(e, onDial)
                HorizontalDivider()
            }
        }
    }
}

@Composable
private fun RecentRow(e: CallLogEntry, onDial: (String) -> Unit) {
    val g = LocalContext.current.graph
    val missed = e.missed
    val icon = when {
        missed -> Icons.AutoMirrored.Filled.CallMissed
        e.incoming -> Icons.AutoMirrored.Filled.CallReceived
        else -> Icons.AutoMirrored.Filled.CallMade
    }
    val detail = buildString {
        append(DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(e.at)))
        append(" · ")
        append(
            when (e.result) {
                "answered" -> formatDuration(e.seconds)
                "missed" -> e.reason ?: "Missed"
                "declined" -> "Declined"
                "no_answer" -> "No answer"
                "busy" -> "Busy"
                "cancelled" -> "Cancelled"
                else -> e.reason ?: "Failed"
            },
        )
    }
    Row(
        Modifier.fillMaxWidth().clickable { onDial(e.peer) }.padding(horizontal = 16.dp, vertical = 10.dp).testTag("recent_${e.peer}"),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(icon, null, tint = if (missed) Red else MaterialTheme.colorScheme.onSurfaceVariant)
        Spacer(Modifier.width(16.dp))
        Column(Modifier.weight(1f)) {
            Text(e.peerName ?: e.peer, fontWeight = FontWeight.Medium, color = if (missed) Red else MaterialTheme.colorScheme.onSurface)
            Text((if (e.peerName != null) "${e.peer} · " else "") + detail, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        IconButton(onClick = { if (g.phone.dial(e.peer) != null) onDial(e.peer) }, modifier = Modifier.testTag("call_${e.peer}")) { Icon(Icons.Filled.Call, "Call ${e.peer}", tint = Green) }
    }
}

fun formatDuration(s: Long): String = if (s >= 3600) "%d:%02d:%02d".format(s / 3600, (s / 60) % 60, s % 60) else "%d:%02d".format(s / 60, s % 60)

