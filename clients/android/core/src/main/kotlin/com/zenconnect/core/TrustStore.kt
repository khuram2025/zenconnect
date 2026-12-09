package com.zenconnect.core

import okhttp3.OkHttpClient
import java.io.ByteArrayInputStream
import java.net.Socket
import java.security.KeyStore
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLEngine
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509ExtendedTrustManager
import javax.net.ssl.X509TrustManager

/**
 * On-site appliances usually have their own certificate authority (deploy/compose/certs.sh makes one).
 * The phone trusts the system's CAs (and user-installed ones, see network_security_config) plus any
 * CA the user chose to trust at sign-in after checking its fingerprint. Hostnames are still verified.
 */
object TrustStore {
    @Volatile private var extra: List<X509Certificate> = emptyList()
    @Volatile private var extraTm: X509TrustManager? = null
    private val seen = ConcurrentHashMap<String, List<X509Certificate>>()

    private val systemTm: X509TrustManager by lazy { trustManagerFor(null) }

    fun setTrusted(pems: List<String>) {
        val certs = pems.mapNotNull { runCatching { fromPem(it) }.getOrNull() }
        extra = certs
        extraTm = if (certs.isEmpty()) null else trustManagerFor(certs)
    }

    val trusted: List<X509Certificate> get() = extra

    /** The chain a server showed when we refused it, so the UI can offer to trust its CA. */
    fun lastSeenChain(host: String, port: Int): List<X509Certificate>? = seen["$host:$port"]

    fun client(base: OkHttpClient = OkHttpClient()): OkHttpClient {
        val tm = Manager()
        val ctx = SSLContext.getInstance("TLS")
        ctx.init(null, arrayOf(tm), null)
        return base.newBuilder()
            .sslSocketFactory(ctx.socketFactory, tm)
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .build()
    }

    private fun trustManagerFor(certs: List<X509Certificate>?): X509TrustManager {
        val tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
        if (certs == null) tmf.init(null as KeyStore?)
        else {
            val ks = KeyStore.getInstance(KeyStore.getDefaultType())
            ks.load(null, null)
            certs.forEachIndexed { i, c -> ks.setCertificateEntry("zc$i", c) }
            tmf.init(ks)
        }
        return tmf.trustManagers.filterIsInstance<X509TrustManager>().first()
    }

    /** The certificate to trust from a chain: its top (the CA, or the server's own if self-signed). */
    fun anchorOf(chain: List<X509Certificate>): X509Certificate = chain.last()

    fun fingerprint(c: X509Certificate): String =
        MessageDigest.getInstance("SHA-256").digest(c.encoded).joinToString(":") { "%02X".format(it) }

    fun toPem(c: X509Certificate): String =
        "-----BEGIN CERTIFICATE-----\n" + Base64.getMimeEncoder(64, "\n".toByteArray()).encodeToString(c.encoded) + "\n-----END CERTIFICATE-----\n"

    fun fromPem(pem: String): X509Certificate =
        CertificateFactory.getInstance("X.509").generateCertificate(ByteArrayInputStream(pem.toByteArray())) as X509Certificate

    fun describe(c: X509Certificate): String = c.subjectX500Principal.name.split(",").firstOrNull { it.trim().startsWith("CN=") }?.trim()?.removePrefix("CN=")
        ?: c.subjectX500Principal.name

    private class Manager : X509ExtendedTrustManager() {
        override fun getAcceptedIssuers(): Array<X509Certificate> = systemTm.acceptedIssuers + extra

        override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) = throw CertificateException("no client certs")
        override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String, socket: Socket?) = throw CertificateException("no client certs")
        override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String, engine: SSLEngine?) = throw CertificateException("no client certs")

        override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) =
            check(chain, authType, null, -1) { systemTm.checkServerTrusted(chain, authType) }

        // Android's network-security-config trust manager needs the hostname-aware variants.
        override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String, socket: Socket?) {
            val s = socket as? SSLSocket
            check(chain, authType, s?.handshakeSession?.peerHost ?: socket?.inetAddress?.hostAddress, s?.handshakeSession?.peerPort ?: socket?.port ?: -1) {
                val sys = systemTm
                if (sys is X509ExtendedTrustManager) sys.checkServerTrusted(chain, authType, socket) else sys.checkServerTrusted(chain, authType)
            }
        }

        override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String, engine: SSLEngine?) =
            check(chain, authType, engine?.peerHost, engine?.peerPort ?: -1) {
                val sys = systemTm
                if (sys is X509ExtendedTrustManager) sys.checkServerTrusted(chain, authType, engine) else sys.checkServerTrusted(chain, authType)
            }

        private fun check(chain: Array<X509Certificate>, authType: String, host: String?, port: Int, system: () -> Unit) {
            try {
                system()
                return
            } catch (e: CertificateException) {
                val tm = extraTm
                if (tm != null) {
                    try {
                        tm.checkServerTrusted(chain, authType)
                        return
                    } catch (_: CertificateException) {
                    }
                    // A pinned self-signed server certificate (chain of one, the same certificate).
                    if (extra.any { it == chain.first() }) return
                }
                if (host != null) seen["$host:$port"] = chain.toList()
                throw e
            }
        }
    }
}
