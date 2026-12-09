@file:OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)

package com.zenconnect.android.ui.collab

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.*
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.zenconnect.android.graph
import com.zenconnect.android.ui.Amber
import com.zenconnect.android.ui.Green
import com.zenconnect.android.ui.Red
import com.zenconnect.core.collab.Availability
import com.zenconnect.core.collab.CollabStore
import com.zenconnect.core.collab.MessageText
import com.zenconnect.core.collab.Person
import com.zenconnect.core.collab.Presence
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit
import java.util.Locale

/** The collab store of the signed-in session, or null (signed out). */
@Composable
fun collabStore(): CollabStore? {
    val g = LocalContext.current.graph
    return g.collab.store.collectAsState().value
}

/** The current time, ticking every [periodMs] (call timers, "5 min ago"). */
@Composable
fun rememberNow(periodMs: Long = 1_000): Long {
    val now by produceState(System.currentTimeMillis(), periodMs) {
        while (true) {
            delay(periodMs)
            value = System.currentTimeMillis()
        }
    }
    return now
}

fun availabilityColor(a: String?): Color = when (a) {
    Availability.AVAILABLE -> Green
    Availability.BUSY, Availability.DND -> Red
    Availability.AWAY -> Amber
    else -> Color(0xFF9AA0A6)
}

fun availabilityName(a: String?): String = when (a) {
    Availability.AVAILABLE -> "Available"
    Availability.BUSY -> "Busy"
    Availability.DND -> "Do not disturb"
    Availability.AWAY -> "Away"
    else -> "Offline"
}

/** The coloured dot: green, red, red with a bar (do not disturb), amber, or a grey ring (offline). */
@Composable
fun PresenceDot(availability: String?, size: Dp = 12.dp, ring: Color = MaterialTheme.colorScheme.surface, modifier: Modifier = Modifier) {
    val c = availabilityColor(availability)
    Box(
        modifier.size(size).clip(CircleShape).background(ring).padding(size / 6),
        contentAlignment = Alignment.Center,
    ) {
        if (availability == Availability.OFFLINE || availability == null) {
            Box(Modifier.fillMaxSize().border(size / 6, c, CircleShape))
        } else {
            Box(Modifier.fillMaxSize().background(c, CircleShape), contentAlignment = Alignment.Center) {
                if (availability == Availability.DND) Box(Modifier.fillMaxWidth(0.6f).height(size / 7).background(Color.White, RoundedCornerShape(1.dp)))
            }
        }
    }
}

private val AVATAR_COLORS = listOf(
    Color(0xFF3B6FE0), Color(0xFF0F9D8F), Color(0xFF8E44AD), Color(0xFFD35400),
    Color(0xFF2E7D32), Color(0xFFC2185B), Color(0xFF5D4037), Color(0xFF00838F),
)

fun avatarColor(key: String): Color = AVATAR_COLORS[(key.hashCode() and 0x7fffffff) % AVATAR_COLORS.size]

/** Initials in a coloured circle, with the presence dot at the bottom right. */
@Composable
fun Avatar(
    name: String,
    key: String,
    size: Dp = 44.dp,
    availability: String? = null,
    showDot: Boolean = true,
    icon: androidx.compose.ui.graphics.vector.ImageVector? = null,
    modifier: Modifier = Modifier,
) {
    Box(modifier.size(size)) {
        Box(Modifier.fillMaxSize().clip(CircleShape).background(avatarColor(key)), contentAlignment = Alignment.Center) {
            if (icon != null) {
                Icon(icon, null, tint = Color.White, modifier = Modifier.size(size * 0.5f))
            } else {
                Text(MessageText.initials(name), color = Color.White, fontWeight = FontWeight.SemiBold, fontSize = (size.value * 0.38f).sp, maxLines = 1)
            }
        }
        if (showDot && icon == null) PresenceDot(availability, size = (size * 0.32f).coerceAtLeast(10.dp), modifier = Modifier.align(Alignment.BottomEnd))
    }
}

fun parseTime(s: String?): Long? = s?.let { runCatching { OffsetDateTime.parse(it).toInstant().toEpochMilli() }.getOrNull() }

fun formatElapsed(ms: Long): String {
    val s = (ms / 1000).coerceAtLeast(0)
    return if (s >= 3600) "%d:%02d:%02d".format(s / 3600, (s / 60) % 60, s % 60) else "%d:%02d".format(s / 60, s % 60)
}

fun agoText(ms: Long, now: Long): String {
    val m = ((now - ms) / 60_000).coerceAtLeast(0)
    return when {
        m < 1 -> "just now"
        m < 60 -> "$m min ago"
        m < 24 * 60 -> "${m / 60} h ago"
        m < 7 * 24 * 60 -> "${m / (24 * 60)} d ago"
        else -> DateTimeFormatter.ofPattern("d MMM", Locale.getDefault()).format(java.time.Instant.ofEpochMilli(ms).atZone(ZoneId.systemDefault()))
    }
}

/** "On a call · 3:12", "At lunch", "Offline · last seen 2 h ago". */
fun presenceLine(p: Presence?, now: Long): String {
    if (p == null) return "Offline"
    val base = p.label.ifBlank { availabilityName(p.availability) }
    val since = parseTime(p.onCallSince)
    return when {
        since != null && (p.activity == "on_call" || p.activity == "on_hold") -> "$base · ${formatElapsed(now - since)}"
        p.availability == Availability.OFFLINE -> parseTime(p.lastSeenAt)?.let { "$base · last seen ${agoText(it, now)}" } ?: base
        else -> base
    }
}

/** Status message with its emoji, if any. */
fun statusMessage(p: Presence?): String? {
    p ?: return null
    val m = p.message?.takeIf { it.isNotBlank() }
    val e = p.messageEmoji?.takeIf { it.isNotBlank() }
    return when {
        m != null && e != null -> "$e $m"
        else -> m ?: e
    }
}

/** Time for chat lists: 14:05 today, Yesterday, Mon, 3 Dec. */
fun listTime(iso: String?): String {
    val t = parseTime(iso) ?: return ""
    val z = ZoneId.systemDefault()
    val d = java.time.Instant.ofEpochMilli(t).atZone(z)
    val today = java.time.LocalDate.now(z)
    val days = ChronoUnit.DAYS.between(d.toLocalDate(), today)
    return when {
        days <= 0 -> DateTimeFormatter.ofPattern("HH:mm").format(d)
        days == 1L -> "Yesterday"
        days < 7 -> DateTimeFormatter.ofPattern("EEE", Locale.getDefault()).format(d)
        else -> DateTimeFormatter.ofPattern("d MMM", Locale.getDefault()).format(d)
    }
}

fun clockTime(ms: Long): String = DateTimeFormatter.ofPattern("HH:mm").format(java.time.Instant.ofEpochMilli(ms).atZone(ZoneId.systemDefault()))

fun dayLabel(ms: Long): String {
    val z = ZoneId.systemDefault()
    val d = java.time.Instant.ofEpochMilli(ms).atZone(z).toLocalDate()
    val days = ChronoUnit.DAYS.between(d, java.time.LocalDate.now(z))
    return when (days) {
        0L -> "Today"
        1L -> "Yesterday"
        else -> DateTimeFormatter.ofPattern(if (days < 300) "EEEE d MMMM" else "d MMMM yyyy", Locale.getDefault()).format(d)
    }
}

// ------------------------------------------------------------------------------------------------
// My status picker

private data class StatusChoice(val status: String, val label: String, val hint: String)

private val STATUS_CHOICES = listOf(
    StatusChoice("auto", "Automatic", "Follows your apps and calls"),
    StatusChoice("available", "Available", "Colleagues see you free to talk"),
    StatusChoice("busy", "Busy", "Messages still notify you"),
    StatusChoice("dnd", "Do not disturb", "Chat notifications arrive silently"),
    StatusChoice("away", "Away", "Shown as away"),
    StatusChoice("offline", "Appear offline", "Colleagues see you offline"),
)

private val DURATIONS = listOf<Pair<String, Int?>>(
    "Until I change it" to null, "30 minutes" to 30, "1 hour" to 60, "2 hours" to 120, "4 hours" to 240, "Today" to -1, "This week" to -7,
)

private val QUICK_MESSAGES = listOf(
    "📅" to "In a meeting", "🍽️" to "At lunch", "🚗" to "Commuting", "🏠" to "Working remotely", "🤒" to "Out sick", "🌴" to "On holiday",
)

private val EMOJIS = listOf("💬", "📅", "🍽️", "🚗", "🏠", "🎧", "☕", "🤒", "🌴", "🎯", "🔕", "✈️")

/** Minutes until the end of today (or of this week) for the "clear after" choices. */
private fun minutesFor(choice: Int?): Int? = when (choice) {
    null -> null
    -1 -> {
        val now = java.time.ZonedDateTime.now()
        ChronoUnit.MINUTES.between(now, now.toLocalDate().plusDays(1).atStartOfDay(now.zone)).toInt().coerceAtLeast(1)
    }
    -7 -> {
        val now = java.time.ZonedDateTime.now()
        val end = now.toLocalDate().with(java.time.temporal.TemporalAdjusters.next(java.time.DayOfWeek.MONDAY)).atStartOfDay(now.zone)
        ChronoUnit.MINUTES.between(now, end).toInt().coerceIn(1, 44640)
    }
    else -> choice
}

@Composable
fun StatusSheet(onDismiss: () -> Unit) {
    val st = collabStore() ?: return
    val me by st.me.collectAsState()
    val scope = rememberCoroutineScope()
    val now = rememberNow(30_000)
    var error by remember { mutableStateOf<String?>(null) }
    var duration by remember { mutableStateOf<Int?>(null) }
    var message by remember(me?.profile?.message) { mutableStateOf(me?.profile?.message ?: "") }
    var emoji by remember(me?.profile?.messageEmoji) { mutableStateOf(me?.profile?.messageEmoji ?: "") }
    var clearAfter by remember { mutableStateOf<Int?>(null) }
    var saving by remember { mutableStateOf(false) }
    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = sheet, modifier = Modifier.testTag("status_sheet")) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).padding(bottom = 24.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            val p = me?.presence
            Row(verticalAlignment = Alignment.CenterVertically) {
                Avatar(me?.user?.name ?: "", me?.user?.userId ?: "me", size = 48.dp, availability = p?.availability)
                Spacer(Modifier.width(12.dp))
                Column(Modifier.weight(1f)) {
                    Text(me?.user?.name ?: "", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                    Text(presenceLine(p, now), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.testTag("my_presence"))
                    parseTime(me?.profile?.statusUntil)?.let { Text("Until ${clockTime(it)}", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
                }
            }
            HorizontalDivider()
            Text("Status", style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.primary)
            val picked = me?.profile?.status ?: "auto"
            for (c in STATUS_CHOICES) {
                Row(
                    Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp))
                        .background(if (picked == c.status) MaterialTheme.colorScheme.secondaryContainer else Color.Transparent)
                        .clickable(enabled = !saving) {
                            saving = true
                            scope.launch {
                                error = st.setStatus(c.status, if (c.status == "auto") null else minutesFor(duration))
                                saving = false
                            }
                        }
                        .padding(horizontal = 12.dp, vertical = 10.dp)
                        .testTag("status_${c.status}"),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (c.status == "auto") Icon(Icons.Filled.Autorenew, null, Modifier.size(14.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                    else PresenceDot(c.status, size = 14.dp, ring = Color.Transparent)
                    Spacer(Modifier.width(14.dp))
                    Column(Modifier.weight(1f)) {
                        Text(c.label, fontWeight = FontWeight.Medium)
                        Text(c.hint, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    if (picked == c.status) Icon(Icons.Filled.Check, null, tint = MaterialTheme.colorScheme.primary)
                }
            }
            Text("Keep it for", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                for ((label, v) in DURATIONS) FilterChip(selected = duration == v, onClick = { duration = v }, label = { Text(label) })
            }
            HorizontalDivider()
            Text("Status message", style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.primary)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                for ((e, m) in QUICK_MESSAGES) AssistChip(onClick = { emoji = e; message = m }, label = { Text("$e $m") })
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                var emojiMenu by remember { mutableStateOf(false) }
                Box {
                    OutlinedButton(onClick = { emojiMenu = true }, contentPadding = PaddingValues(0.dp), modifier = Modifier.size(56.dp)) {
                        Text(emoji.ifEmpty { "🙂" }, fontSize = 22.sp)
                    }
                    DropdownMenu(expanded = emojiMenu, onDismissRequest = { emojiMenu = false }) {
                        FlowRow(Modifier.width(220.dp).padding(8.dp)) {
                            for (e in EMOJIS) Text(e, fontSize = 24.sp, modifier = Modifier.clickable { emoji = e; emojiMenu = false }.padding(6.dp))
                        }
                        DropdownMenuItem(text = { Text("No emoji") }, onClick = { emoji = ""; emojiMenu = false })
                    }
                }
                Spacer(Modifier.width(8.dp))
                OutlinedTextField(
                    value = message, onValueChange = { message = it.take(140) }, singleLine = true,
                    placeholder = { Text("What's your status?") }, modifier = Modifier.weight(1f).testTag("status_message"),
                )
            }
            Text("Clear after", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                for ((label, v) in DURATIONS.take(6)) FilterChip(selected = clearAfter == v, onClick = { clearAfter = v }, label = { Text(if (v == null) "Never" else label) })
            }
            error?.let { Text(it, color = Red, style = MaterialTheme.typography.bodySmall) }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (!me?.profile?.message.isNullOrBlank() || !me?.profile?.messageEmoji.isNullOrBlank()) {
                    OutlinedButton(enabled = !saving, onClick = {
                        saving = true
                        scope.launch { error = st.setStatusMessage("", null, null); if (error == null) { message = ""; emoji = "" }; saving = false }
                    }) { Text("Clear message") }
                }
                Spacer(Modifier.weight(1f))
                Button(enabled = !saving, onClick = {
                    saving = true
                    scope.launch {
                        error = st.setStatusMessage(message, emoji, minutesFor(clearAfter))
                        saving = false
                        if (error == null) onDismiss()
                    }
                }, modifier = Modifier.testTag("status_message_save")) { Text("Save") }
            }
        }
    }
}

// ------------------------------------------------------------------------------------------------
// A colleague's profile card

@Composable
fun PersonSheet(person: Person, onDismiss: () -> Unit, onChat: (Person) -> Unit, onCall: (String) -> Unit) {
    val st = collabStore() ?: return
    val presence by st.presence.collectAsState()
    val people by st.people.collectAsState()
    val p = people[person.userId] ?: person
    val pres = presence[p.userId] ?: p.presence
    val now = rememberNow()
    val scope = rememberCoroutineScope()
    ModalBottomSheet(onDismissRequest = onDismiss, modifier = Modifier.testTag("person_sheet")) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 24.dp).padding(bottom = 28.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            Avatar(p.name, p.userId, size = 88.dp, availability = pres?.availability)
            Spacer(Modifier.height(12.dp))
            Text(p.name, style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.SemiBold)
            listOfNotNull(p.title, p.department).filter { it.isNotBlank() }.takeIf { it.isNotEmpty() }?.let {
                Text(it.joinToString(" · "), color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            Spacer(Modifier.height(6.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                PresenceDot(pres?.availability, size = 12.dp, ring = Color.Transparent)
                Spacer(Modifier.width(6.dp))
                Text(presenceLine(pres, now), style = MaterialTheme.typography.bodyMedium)
            }
            statusMessage(pres)?.let {
                Spacer(Modifier.height(6.dp))
                Surface(shape = RoundedCornerShape(12.dp), color = MaterialTheme.colorScheme.surfaceVariant) {
                    Text(it, modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp), style = MaterialTheme.typography.bodyMedium)
                }
            }
            pres?.agentState?.let { a ->
                Text(
                    "Contact center: " + a.replace('_', ' ') + (pres?.agentReason?.let { " ($it)" } ?: ""),
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(top = 4.dp),
                )
            }
            Spacer(Modifier.height(20.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(28.dp)) {
                p.extension?.let { ext ->
                    RoundAction(Icons.Filled.Call, "Call", Green, "person_call") { onCall(ext) }
                }
                RoundAction(Icons.AutoMirrored.Filled.Chat, "Message", MaterialTheme.colorScheme.primary, "person_chat") { onChat(p) }
                RoundAction(if (p.favorite) Icons.Filled.Star else Icons.Filled.StarBorder, if (p.favorite) "Favourite" else "Add favourite", Amber, "person_favorite") {
                    scope.launch { st.setFavorite(p.userId, !p.favorite) }
                }
            }
            Spacer(Modifier.height(20.dp))
            Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                p.extension?.let { InfoRow(Icons.Filled.Dialpad, "Extension", it) }
                if (p.email.isNotBlank()) InfoRow(Icons.Filled.Email, "Email", p.email)
                if (pres != null && pres.clients.isNotEmpty()) InfoRow(Icons.Filled.Devices, "Signed in on", pres.clients.joinToString(", ") { clientName(it) })
            }
        }
    }
}

fun clientName(c: String) = when (c) {
    "web" -> "Web"
    "desktop" -> "Desktop"
    "chrome" -> "Chrome"
    "android" -> "Android"
    "ios" -> "iPhone"
    else -> c
}

@Composable
private fun InfoRow(icon: androidx.compose.ui.graphics.vector.ImageVector, label: String, value: String) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Icon(icon, null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(20.dp))
        Spacer(Modifier.width(14.dp))
        Column {
            Text(label, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(value, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

@Composable
fun RoundAction(icon: androidx.compose.ui.graphics.vector.ImageVector, label: String, color: Color, tag: String, onClick: () -> Unit) {
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
        FilledTonalIconButton(onClick = onClick, modifier = Modifier.size(56.dp).testTag(tag)) {
            Icon(icon, label, tint = color)
        }
        Spacer(Modifier.height(4.dp))
        Text(label, style = MaterialTheme.typography.labelMedium)
    }
}

/** Shown in the team and chat tabs when the server has no team chat or it can't be reached. */
@Composable
fun CollabProblem(text: String, onRetry: (() -> Unit)? = null) {
    Column(Modifier.fillMaxSize().padding(32.dp), verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
        Icon(Icons.Filled.CloudOff, null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(48.dp))
        Spacer(Modifier.height(12.dp))
        Text(text, color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodyLarge)
        if (onRetry != null) TextButton(onClick = onRetry) { Text("Try again") }
    }
}
