package com.zenconnect.sip

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SipMessageTest {
    @Test fun parsesRequestWithCompactAndListHeaders() {
        val text = "INVITE sip:1002@acme.local SIP/2.0\r\n" +
            "v: SIP/2.0/WSS a.invalid;branch=z9hG4bK1, SIP/2.0/UDP 10.0.0.1:5060;branch=z9hG4bK2;rport=5060\r\n" +
            "f: \"Alice, Sales\" <sip:1001@acme.local>;tag=abc\r\n" +
            "t: <sip:1002@acme.local>\r\n" +
            "i: call-1\r\n" +
            "CSeq: 7 INVITE\r\n" +
            "Record-Route: <sip:10.0.0.5;lr;r2=on>,<sip:10.0.0.5:8443;transport=ws;lr>\r\n" +
            "c: application/sdp\r\n" +
            "l: 4\r\n\r\nv=0\r\nextra"
        val m = SipMessage.parse(text) as SipRequest
        assertEquals("INVITE", m.method)
        assertEquals(2, m.headerValues("Via").size)
        assertEquals("z9hG4bK1", m.topVia?.branch)
        assertEquals("Alice, Sales", m.from.display)
        assertEquals("abc", m.from.tag)
        assertNull(m.to.tag)
        assertEquals("call-1", m.callId)
        assertEquals(CSeq(7, "INVITE"), m.cseq)
        assertEquals(2, m.headerValues("Record-Route").size)
        assertEquals("v=0\r", m.body.substring(0, 4))
        assertTrue(m.hasSdp)
    }

    @Test fun parsesResponseAndRoundTrips() {
        val r = SipResponse(180, "Ringing")
        r.addHeader("Via", "SIP/2.0/WSS a.invalid;branch=z9hG4bKx")
        r.addHeader("To", "<sip:1002@acme.local>;tag=t1")
        r.body = "hello"
        val back = SipMessage.parse(r.encode()) as SipResponse
        assertEquals(180, back.status)
        assertEquals("Ringing", back.reason)
        assertEquals("t1", back.to.tag)
        assertEquals("hello", back.body)
        assertTrue(r.encode().contains("Content-Length: 5\r\n"))
    }

    @Test fun parsesUrisAndNameAddrs() {
        val u = SipUri.parse("sip:alice@10.0.0.1:5061;transport=tls;lr")
        assertEquals("alice", u.user)
        assertEquals("10.0.0.1", u.host)
        assertEquals(5061, u.port)
        assertEquals("tls", u.params["transport"])
        assertTrue(u.params.has("lr"))
        assertEquals("sip:alice@10.0.0.1:5061;transport=tls;lr", u.toString())
        val bare = NameAddr.parse("sip:1001@acme.local;tag=xyz")
        assertEquals("xyz", bare.tag)
        assertEquals("1001", bare.uri.user)
        val v6 = SipUri.parse("sip:[2001:db8::1]:5060")
        assertEquals("[2001:db8::1]", v6.host)
        assertEquals(5060, v6.port)
    }

    @Test fun identityFromPai() {
        assertEquals("1003" to "Carol", parseIdentity("\"Carol\" <sip:1003@acme.local>"))
        assertEquals("+97145559001" to null, parseIdentity("<sip:+97145559001@acme.local;user=phone>"))
        assertNull(parseIdentity(null))
        assertEquals("+441632960010" to null, parseIdentity("<tel:+441632960010>"))
    }

    @Test fun sdpDirections() {
        val sdp = "v=0\r\nm=audio 9 RTP/AVP 0\r\na=sendonly\r\n"
        assertEquals("sendonly", sdpDirection(sdp))
        assertEquals("sendrecv", sdpDirection("v=0\r\nm=audio 9 RTP/AVP 0\r\n"))
        // A second audio m-line (as WebRTC adds with OfferToReceiveAudio on hold) does not count.
        assertEquals("sendonly", sdpDirection("v=0\r\nm=audio 9 RTP/AVP 0\r\na=sendonly\r\nm=audio 9 RTP/AVP 0\r\na=recvonly\r\n"))
        assertEquals("inactive", sdpDirection("v=0\r\na=inactive\r\nm=audio 9 RTP/AVP 0\r\nm=video 9 RTP/AVP 96\r\na=sendrecv\r\n"))
        assertEquals("inactive", sdpDirection(sdpWithDirection(sdp, "inactive")))
        assertEquals("sendonly", sdpDirection(sdpWithDirection("v=0\r\nm=audio 9 RTP/AVP 0\r\n", "sendonly")))
    }
}
