@file:OptIn(ExperimentalMaterial3Api::class, ExperimentalFoundationApi::class)

package com.zenconnect.android.ui.collab

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.zenconnect.android.graph
import com.zenconnect.android.ui.ContactsScreen
import com.zenconnect.android.ui.Green
import com.zenconnect.core.collab.Availability
import com.zenconnect.core.collab.Person
import com.zenconnect.core.collab.StreamState
import kotlinx.coroutines.launch

/**
 * The Team tab: colleagues with live presence (favourites first, then who's free), search, a
 * profile card, one-tap call and chat. A second page holds the phone's own contacts.
 */
@Composable
fun TeamScreen(onOpenChat: (String) -> Unit, onDial: (String) -> Unit) {
    var page by rememberSaveable { mutableStateOf(0) }
    Column(Modifier.fillMaxSize()) {
        SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) {
            SegmentedButton(selected = page == 0, onClick = { page = 0 }, shape = SegmentedButtonDefaults.itemShape(0, 2), modifier = Modifier.testTag("page_team")) { Text("Colleagues") }
            SegmentedButton(selected = page == 1, onClick = { page = 1 }, shape = SegmentedButtonDefaults.itemShape(1, 2), modifier = Modifier.testTag("page_contacts")) { Text("Phone contacts") }
        }
        if (page == 0) PeopleList(onOpenChat, onDial) else ContactsScreen(onPick = onDial)
    }
}

private enum class PeopleFilter(val label: String) { ALL("All"), AVAILABLE("Available"), FAVOURITES("Favourites") }

@Composable
private fun PeopleList(onOpenChat: (String) -> Unit, onDial: (String) -> Unit) {
    val ctx = LocalContext.current
    val g = ctx.graph
    val st = collabStore() ?: return
    val people by st.people.collectAsState()
    val presence by st.presence.collectAsState()
    val loaded by st.loaded.collectAsState()
    val stream by st.stream.collectAsState()
    val scope = rememberCoroutineScope()
    val now = rememberNow()
    var query by rememberSaveable { mutableStateOf("") }
    var filter by rememberSaveable { mutableStateOf(PeopleFilter.ALL) }
    var profile by remember { mutableStateOf<Person?>(null) }
    var refreshing by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val snack = remember { SnackbarHostState() }

    if (!loaded) {
        val s = stream
        if (s is StreamState.Unavailable) CollabProblem(s.reason) { scope.launch { error = st.refresh() } }
        else if (error != null) CollabProblem(error ?: "") { scope.launch { error = st.refresh() } }
        else Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
        LaunchedEffect(Unit) { if (!st.running) st.start() }
        return
    }

    fun presenceOf(p: Person) = presence[p.userId] ?: p.presence
    val q = query.trim().lowercase()
    val all = people.values.filter { p ->
        q.isEmpty() || p.name.lowercase().contains(q) || p.email.lowercase().contains(q) || (p.extension?.startsWith(q) == true) ||
            (p.title?.lowercase()?.contains(q) == true) || (p.department?.lowercase()?.contains(q) == true)
    }.filter { p ->
        when (filter) {
            PeopleFilter.ALL -> true
            PeopleFilter.AVAILABLE -> presenceOf(p)?.availability == Availability.AVAILABLE
            PeopleFilter.FAVOURITES -> p.favorite
        }
    }.sortedWith(compareBy<Person> { Availability.rank(presenceOf(it)?.availability) }.thenBy { it.name.lowercase() })
    val favourites = all.filter { it.favorite }
    val others = if (filter == PeopleFilter.FAVOURITES) emptyList() else all.filterNot { it.favorite }
    val freeCount = people.values.count { presenceOf(it)?.availability == Availability.AVAILABLE }

    fun chat(p: Person) {
        scope.launch {
            try {
                onOpenChat(st.openDirect(p.userId))
                profile = null
            } catch (e: Exception) {
                snack.showSnackbar(e.message ?: "Could not open the chat")
            }
        }
    }
    fun call(ext: String) {
        val err = g.phone.dial(ext)
        if (err != null) {
            onDial(ext)
            scope.launch { snack.showSnackbar(err) }
        }
        profile = null
    }

    Box(Modifier.fillMaxSize()) {
        Column(Modifier.fillMaxSize()) {
            OutlinedTextField(
                value = query, onValueChange = { query = it }, singleLine = true,
                leadingIcon = { Icon(Icons.Filled.Search, null) },
                trailingIcon = { if (query.isNotEmpty()) IconButton(onClick = { query = "" }) { Icon(Icons.Filled.Close, "Clear") } },
                placeholder = { Text("Search name, extension, team") },
                shape = RoundedCornerShape(28.dp),
                modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp).testTag("people_search"),
            )
            Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                for (f in PeopleFilter.entries) {
                    FilterChip(selected = filter == f, onClick = { filter = f }, label = { Text(f.label) }, modifier = Modifier.testTag("filter_${f.name.lowercase()}"))
                }
                Spacer(Modifier.weight(1f))
                Text("$freeCount free", style = MaterialTheme.typography.labelMedium, color = Green)
            }
            PullToRefreshBox(isRefreshing = refreshing, onRefresh = { scope.launch { refreshing = true; st.refresh()?.let { snack.showSnackbar(it) }; refreshing = false } }, modifier = Modifier.fillMaxSize()) {
                LazyColumn(Modifier.fillMaxSize().testTag("people_list")) {
                    if (favourites.isNotEmpty()) {
                        item(key = "h_fav") { Header("Favourites") }
                        items(favourites, key = { "f_" + it.userId }) { p -> PersonRow(p, presenceOf(p), now, onClick = { profile = p }, onChat = { chat(p) }, onCall = { call(it) }, onFavorite = { scope.launch { st.setFavorite(p.userId, !p.favorite) } }) }
                    }
                    if (others.isNotEmpty()) {
                        item(key = "h_all") { Header(if (favourites.isEmpty()) "Everyone" else "Everyone else") }
                        items(others, key = { "p_" + it.userId }) { p -> PersonRow(p, presenceOf(p), now, onClick = { profile = p }, onChat = { chat(p) }, onCall = { call(it) }, onFavorite = { scope.launch { st.setFavorite(p.userId, !p.favorite) } }) }
                    }
                    if (favourites.isEmpty() && others.isEmpty()) {
                        item(key = "empty") {
                            Text(
                                when {
                                    people.isEmpty() -> "No colleagues yet. People your admin adds appear here."
                                    filter == PeopleFilter.FAVOURITES && q.isEmpty() -> "Star colleagues you work with most to keep them here."
                                    else -> "No one matches"
                                },
                                color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(24.dp),
                            )
                        }
                    }
                    item(key = "bottom") { Spacer(Modifier.height(80.dp)) }
                }
            }
        }
        SnackbarHost(snack, Modifier.align(Alignment.BottomCenter))
    }
    profile?.let { p -> PersonSheet(p, onDismiss = { profile = null }, onChat = { chat(it) }, onCall = { call(it) }) }
}

@Composable
private fun Header(text: String) {
    Text(text, style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.primary, modifier = Modifier.padding(start = 16.dp, top = 12.dp, bottom = 4.dp))
}

@Composable
private fun PersonRow(
    p: Person,
    pres: com.zenconnect.core.collab.Presence?,
    now: Long,
    onClick: () -> Unit,
    onChat: () -> Unit,
    onCall: (String) -> Unit,
    onFavorite: () -> Unit,
) {
    Row(
        Modifier.fillMaxWidth().combinedClickable(onClick = onClick, onLongClick = onFavorite).padding(horizontal = 16.dp, vertical = 8.dp).testTag("person_${p.extension ?: p.userId}"),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Avatar(p.name, p.userId, availability = pres?.availability)
        Spacer(Modifier.width(14.dp))
        Column(Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(p.name, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                if (p.favorite) Icon(Icons.Filled.Star, "Favourite", tint = com.zenconnect.android.ui.Amber, modifier = Modifier.padding(start = 4.dp).size(14.dp))
            }
            val line = presenceLine(pres, now) + (p.extension?.let { " · $it" } ?: "")
            Text(line, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.testTag("presence_${p.extension ?: p.userId}"))
            statusMessage(pres)?.let { Text(it, style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis) }
        }
        IconButton(onClick = onChat, modifier = Modifier.testTag("chat_${p.extension ?: p.userId}")) { Icon(Icons.AutoMirrored.Filled.Chat, "Message ${p.name}", tint = MaterialTheme.colorScheme.primary) }
        p.extension?.let { ext ->
            IconButton(onClick = { onCall(ext) }, modifier = Modifier.testTag("call_person_$ext")) { Icon(Icons.Filled.Call, "Call ${p.name}", tint = Green) }
        }
    }
}
