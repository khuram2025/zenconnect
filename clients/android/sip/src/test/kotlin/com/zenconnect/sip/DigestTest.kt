package com.zenconnect.sip

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DigestTest {
    @Test fun rfc2617Example() {
        // RFC 2617 section 3.5.
        val ch = Digest.parseChallenge(
            "Digest realm=\"testrealm@host.com\", qop=\"auth,auth-int\", nonce=\"dcd98b7102dd2f0e8b11d0f600bfb0c093\", opaque=\"5ccc069c403ebaf9f0171e9517f40e41\"",
        )!!
        val ha1 = Digest.md5Hex("Mufasa:testrealm@host.com:Circle Of Life")
        val h = Digest.authorization(ch, "Mufasa", ha1, "GET", "/dir/index.html", 1, cnonce = "0a4f113b")!!
        assertTrue(h, h.contains("response=\"6629fae49393a05397450978507c4ef1\""))
        assertTrue(h.contains("nc=00000001"))
        assertTrue(h.contains("opaque=\"5ccc069c403ebaf9f0171e9517f40e41\""))
    }

    @Test fun noQopAndUnsupportedAlgorithm() {
        val ch = Digest.parseChallenge("Digest realm=\"acme.local\", nonce=\"n1\"")!!
        val ha1 = Digest.md5Hex("1001:acme.local:secret")
        val expected = Digest.md5Hex("$ha1:n1:" + Digest.md5Hex("REGISTER:sip:acme.local"))
        assertTrue(Digest.authorization(ch, "1001", ha1, "REGISTER", "sip:acme.local", 1)!!.contains(expected))
        assertNull(Digest.authorization(ch.copy(algorithm = "SHA-256"), "1001", ha1, "REGISTER", "sip:acme.local", 1))
        assertEquals(true, Digest.parseChallenge("Digest realm=\"r\", nonce=\"n\", stale=TRUE")!!.stale)
    }
}
