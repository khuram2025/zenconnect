package com.zenconnect.android.ui

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.combinedClickable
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
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Backspace
import androidx.compose.material.icons.filled.Call
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.zenconnect.android.graph
import com.zenconnect.core.cleanDialString

private val KEYS = listOf(
    listOf('1' to "", '2' to "ABC", '3' to "DEF"),
    listOf('4' to "GHI", '5' to "JKL", '6' to "MNO"),
    listOf('7' to "PQRS", '8' to "TUV", '9' to "WXYZ"),
    listOf('*' to "", '0' to "+", '#' to ""),
)

@Composable
fun KeypadScreen(number: String, onNumber: (String) -> Unit) {
    val g = LocalContext.current.graph
    var error by remember { mutableStateOf<String?>(null) }
    Column(Modifier.fillMaxSize().padding(horizontal = 24.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Spacer(Modifier.weight(1f))
        Text(
            number.ifEmpty { " " },
            fontSize = if (number.length > 12) 28.sp else 36.sp, fontWeight = FontWeight.Light, textAlign = TextAlign.Center,
            maxLines = 1, modifier = Modifier.fillMaxWidth().testTag("number"),
        )
        Text(error ?: " ", color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall, modifier = Modifier.testTag("dial_error"))
        Spacer(Modifier.height(8.dp))
        Keypad(onKey = { error = null; onNumber(number + it) }, onLong = { if (it == '0') onNumber(number + "+") })
        Spacer(Modifier.height(16.dp))
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceEvenly, verticalAlignment = Alignment.CenterVertically) {
            Spacer(Modifier.size(56.dp))
            FilledIconButton(
                onClick = { error = g.phone.dial(cleanDialString(number)) },
                modifier = Modifier.size(72.dp).testTag("dial"),
                colors = IconButtonDefaults.filledIconButtonColors(containerColor = Green, contentColor = Color.White),
            ) { Icon(Icons.Filled.Call, "Call", Modifier.size(32.dp)) }
            IconButton(onClick = { onNumber(number.dropLast(1)) }, modifier = Modifier.size(56.dp).testTag("backspace")) {
                Icon(Icons.AutoMirrored.Filled.Backspace, "Delete")
            }
        }
        Spacer(Modifier.weight(1f))
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
fun Keypad(onKey: (Char) -> Unit, onLong: (Char) -> Unit = {}, dark: Boolean = false) {
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        for (row in KEYS) {
            Row(horizontalArrangement = Arrangement.spacedBy(24.dp)) {
                for ((k, letters) in row) {
                    Surface(
                        shape = CircleShape,
                        color = if (dark) Color.White.copy(alpha = 0.12f) else MaterialTheme.colorScheme.surfaceVariant,
                        modifier = Modifier.size(72.dp).clip(CircleShape)
                            .combinedClickable(onClick = { onKey(k) }, onLongClick = { onLong(k) })
                            .testTag("key_$k"),
                    ) {
                        Box(contentAlignment = Alignment.Center) {
                            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                                Text(k.toString(), fontSize = 28.sp, color = if (dark) Color.White else MaterialTheme.colorScheme.onSurface)
                                if (letters.isNotEmpty()) Text(letters, fontSize = 10.sp, color = if (dark) Color.White.copy(alpha = 0.7f) else MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                        }
                    }
                }
            }
        }
    }
}
