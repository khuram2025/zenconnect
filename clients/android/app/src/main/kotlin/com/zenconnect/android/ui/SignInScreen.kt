package com.zenconnect.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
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
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import com.zenconnect.android.graph
import com.zenconnect.core.ApiException
import com.zenconnect.core.TrustStore
import com.zenconnect.core.UntrustedServerException
import com.zenconnect.core.ZenApi
import kotlinx.coroutines.launch
import java.security.cert.X509Certificate

@Composable
fun SignInScreen() {
    val ctx = LocalContext.current
    val g = ctx.graph
    val scope = rememberCoroutineScope()
    var server by remember { mutableStateOf(g.settings.lastServer) }
    var email by remember { mutableStateOf(g.settings.lastEmail) }
    var password by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    val reason by g.sessions.signedOutReason.collectAsState()
    var error by remember { mutableStateOf<String?>(null) }
    var untrusted by remember { mutableStateOf<X509Certificate?>(null) }

    fun submit() {
        if (busy) return
        error = null
        if (ZenApi.normalizeServer(server) == null) {
            error = "Enter the server address your admin gave you, for example 10.0.0.5:9443 or pbx.example.com (https only)."
            return
        }
        if (email.isBlank() || password.isEmpty()) {
            error = "Enter your e-mail and password."
            return
        }
        busy = true
        scope.launch {
            try {
                g.sessions.signIn(server, email, password)
            } catch (e: UntrustedServerException) {
                untrusted = TrustStore.anchorOf(e.chain)
            } catch (e: ApiException) {
                error = if (e.status == 404) "This server has no ZenConnect sign-in for apps. Check the address (it is the web console's address)." else e.message
            } catch (e: Exception) {
                error = e.message ?: "Sign-in failed"
            } finally {
                busy = false
            }
        }
    }

    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).imePadding().padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Spacer(Modifier.height(32.dp))
        Text("ZenConnect", style = MaterialTheme.typography.headlineLarge, fontWeight = FontWeight.SemiBold)
        Text("Sign in with the account you use for the web console.", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Spacer(Modifier.height(8.dp))
        OutlinedTextField(
            value = server, onValueChange = { server = it.trim() }, label = { Text("Server") },
            placeholder = { Text("10.0.0.5:9443") }, singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Next),
            modifier = Modifier.fillMaxWidth().testTag("server"),
        )
        OutlinedTextField(
            value = email, onValueChange = { email = it }, label = { Text("E-mail") }, singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email, imeAction = ImeAction.Next),
            modifier = Modifier.fillMaxWidth().testTag("email"),
        )
        OutlinedTextField(
            value = password, onValueChange = { password = it }, label = { Text("Password") }, singleLine = true,
            visualTransformation = PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Done),
            keyboardActions = androidx.compose.foundation.text.KeyboardActions(onDone = { submit() }),
            modifier = Modifier.fillMaxWidth().testTag("password"),
        )
        (error ?: reason)?.let { Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.testTag("signin_error")) }
        Button(onClick = { submit() }, enabled = !busy, modifier = Modifier.fillMaxWidth().height(52.dp).testTag("signin")) {
            if (busy) CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp) else Text("Sign in")
        }
    }

    untrusted?.let { cert ->
        AlertDialog(
            onDismissRequest = { untrusted = null },
            title = { Text("Trust this server?") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("The server's certificate is issued by \"${TrustStore.describe(cert)}\", which this phone does not know. On-site ZenConnect systems usually have their own certificate authority.")
                    Text("Only trust it if this SHA-256 fingerprint matches the one your admin gave you:")
                    Text(TrustStore.fingerprint(cert), fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall, modifier = Modifier.testTag("fingerprint"))
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    g.sessions.trust(cert)
                    untrusted = null
                    submit()
                }, modifier = Modifier.testTag("trust")) { Text("Trust and sign in") }
            },
            dismissButton = { TextButton(onClick = { untrusted = null }) { Text("Cancel") } },
        )
    }
}

@Composable
fun Centered(content: @Composable () -> Unit) {
    Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) { content() }
}
