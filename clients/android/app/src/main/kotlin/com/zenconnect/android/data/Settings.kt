package com.zenconnect.android.data

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import com.zenconnect.core.Tenant
import com.zenconnect.core.User
import com.zenconnect.core.json
import kotlinx.serialization.Serializable
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** What survives a restart: the server, the signed-in session (token encrypted with a Keystore key), trusted CAs. */
@Serializable
data class Session(
    val server: String,
    val user: User,
    val tenant: Tenant,
)

class Settings(context: Context) {
    private val prefs = context.getSharedPreferences("zenconnect", Context.MODE_PRIVATE)

    var lastServer: String
        get() = prefs.getString("last_server", "") ?: ""
        set(v) = prefs.edit().putString("last_server", v).apply()

    var lastEmail: String
        get() = prefs.getString("last_email", "") ?: ""
        set(v) = prefs.edit().putString("last_email", v).apply()

    var session: Session?
        get() = prefs.getString("session", null)?.let { runCatching { json.decodeFromString<Session>(it) }.getOrNull() }
        set(v) = prefs.edit().apply { if (v == null) remove("session") else putString("session", json.encodeToString(Session.serializer(), v)) }.apply()

    var token: String?
        get() = prefs.getString("token", null)?.let { runCatching { decrypt(it) }.getOrNull() }
        set(v) = prefs.edit().apply { if (v == null) remove("token") else putString("token", encrypt(v)) }.apply()

    /** PEM certificates of CAs the user chose to trust. */
    var trustedCas: List<String>
        get() = prefs.getStringSet("trusted_cas", emptySet())!!.toList()
        set(v) = prefs.edit().putStringSet("trusted_cas", v.toSet()).apply()

    /** Keep the phone registered in the background for incoming calls. */
    var receiveCalls: Boolean
        get() = prefs.getBoolean("receive_calls", true)
        set(v) = prefs.edit().putBoolean("receive_calls", v).apply()

    var askedBattery: Boolean
        get() = prefs.getBoolean("asked_battery", false)
        set(v) = prefs.edit().putBoolean("asked_battery", v).apply()

    fun clearSession() {
        prefs.edit().remove("session").remove("token").apply()
    }

    // ---- token encryption (AES-GCM key in the Android Keystore, never leaves the device) ----

    private fun key(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getEntry(ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build(),
        )
        return gen.generateKey()
    }

    private fun encrypt(s: String): String {
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, key())
        val out = c.iv + c.doFinal(s.toByteArray())
        return Base64.encodeToString(out, Base64.NO_WRAP)
    }

    private fun decrypt(s: String): String {
        val raw = Base64.decode(s, Base64.NO_WRAP)
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, raw, 0, 12))
        return String(c.doFinal(raw, 12, raw.size - 12))
    }

    private companion object {
        const val ALIAS = "zenconnect-token"
    }
}
