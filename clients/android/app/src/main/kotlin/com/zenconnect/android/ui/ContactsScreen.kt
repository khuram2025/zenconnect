package com.zenconnect.android.ui

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.provider.ContactsContract
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

data class PhoneContact(val name: String, val number: String, val label: String)

/** The phone's own contacts (agents often call customers saved on their work phone). */
@Composable
fun ContactsScreen(onPick: (String) -> Unit) {
    val ctx = LocalContext.current
    var granted by remember { mutableStateOf(ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_CONTACTS) == PackageManager.PERMISSION_GRANTED) }
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted = it }
    if (!granted) {
        Centered {
            Column(Modifier.padding(32.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text("Call people from your phone's contacts.", style = MaterialTheme.typography.bodyLarge)
                Text("ZenConnect only reads names and numbers on this phone; nothing is uploaded.", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Button(onClick = { ask.launch(Manifest.permission.READ_CONTACTS) }) { Text("Allow contacts") }
            }
        }
        return
    }
    var all by remember { mutableStateOf<List<PhoneContact>?>(null) }
    var query by remember { mutableStateOf("") }
    LaunchedEffect(Unit) { all = withContext(Dispatchers.IO) { loadContacts(ctx) } }
    Column(Modifier.fillMaxSize()) {
        OutlinedTextField(
            value = query, onValueChange = { query = it }, singleLine = true, placeholder = { Text("Search name or number") },
            modifier = Modifier.fillMaxWidth().padding(12.dp).testTag("contact_search"),
        )
        val list = all
        if (list == null) {
            Centered { Text("Loading…") }
            return@Column
        }
        val q = query.trim().lowercase()
        val shown = if (q.isEmpty()) list else list.filter { it.name.lowercase().contains(q) || it.number.filter(Char::isDigit).contains(q.filter(Char::isDigit).ifEmpty { "\u0000" }) }
        if (shown.isEmpty()) {
            Centered { Text(if (list.isEmpty()) "No contacts with phone numbers" else "No match", color = MaterialTheme.colorScheme.onSurfaceVariant) }
            return@Column
        }
        LazyColumn {
            items(shown, key = { it.name + it.number }) { c ->
                Column(Modifier.fillMaxWidth().clickable { onPick(c.number) }.padding(horizontal = 16.dp, vertical = 10.dp)) {
                    Text(c.name, fontWeight = FontWeight.Medium)
                    Text("${c.label} · ${c.number}", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                HorizontalDivider()
            }
        }
    }
}

private fun loadContacts(ctx: Context): List<PhoneContact> {
    val out = mutableListOf<PhoneContact>()
    val proj = arrayOf(
        ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME,
        ContactsContract.CommonDataKinds.Phone.NUMBER,
        ContactsContract.CommonDataKinds.Phone.TYPE,
        ContactsContract.CommonDataKinds.Phone.LABEL,
    )
    try {
        ctx.contentResolver.query(ContactsContract.CommonDataKinds.Phone.CONTENT_URI, proj, null, null, ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME + " COLLATE NOCASE ASC")?.use { c ->
            while (c.moveToNext()) {
                val name = c.getString(0) ?: continue
                val number = c.getString(1) ?: continue
                val label = ContactsContract.CommonDataKinds.Phone.getTypeLabel(ctx.resources, c.getInt(2), c.getString(3)).toString()
                out.add(PhoneContact(name, number, label))
            }
        }
    } catch (_: SecurityException) {
    }
    return out.distinctBy { it.name + it.number.filter(Char::isDigit) }
}
