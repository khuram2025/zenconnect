#!/usr/bin/env python3
"""SIP-over-TLS call with SDES-SRTP media, for the Phase 1 SRTP check.

Places an authenticated call over TLS (port 5061) to an echo extension, offering
RTP/SAVP with an AES_CM_128_HMAC_SHA1_80 key, sends real SRTP packets (libsrtp via
pylibsrtp) to the address in the answer and decrypts what comes back with the key
from the answer's a=crypto line. Prints a JSON summary.

usage: srtp_call.py --host IP --user 1000 --domain acme.local --password-file F --dest 9196
"""
import argparse
import base64
import hashlib
import json
import os
import random
import re
import socket
import ssl
import struct
import threading
import time

from pylibsrtp import Policy, Session


def md5(s):
    return hashlib.md5(s.encode()).hexdigest()


class SipTls:
    def __init__(self, host, port):
        ctx = ssl.create_default_context()
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE  # dev self-signed certificate
        raw = socket.create_connection((host, port), timeout=10)
        self.s = ctx.wrap_socket(raw, server_hostname=host)
        self.tls_version = self.s.version()
        self.local = self.s.getsockname()
        self.buf = b""

    def send(self, msg):
        self.s.sendall(msg.replace("\n", "\r\n").encode())

    def recv(self, timeout=10):
        self.s.settimeout(timeout)
        while True:
            if b"\r\n\r\n" in self.buf:
                head, rest = self.buf.split(b"\r\n\r\n", 1)
                m = re.search(rb"(?im)^(?:Content-Length|l)\s*:\s*(\d+)", head)
                n = int(m.group(1)) if m else 0
                if len(rest) >= n:
                    self.buf = rest[n:]
                    return head.decode(), rest[:n].decode()
            if self.buf.startswith(b"\r\n"):  # keepalive CRLFs
                self.buf = self.buf.lstrip(b"\r\n")
                continue
            chunk = self.s.recv(65535)
            if not chunk:
                raise ConnectionError("TLS connection closed")
            self.buf += chunk


def hdr(head, name):
    m = re.search(rf"(?im)^{name}\s*:\s*(.+)$", head)
    return m.group(1).strip() if m else None


def all_hdr(head, name):
    return [m.strip() for m in re.findall(rf"(?im)^{name}\s*:\s*(.+)$", head)]


def digest(chal, user, realm_pw, method, uri):
    params = dict(re.findall(r'(\w+)="?([^",]+)"?', chal))
    realm, nonce = params["realm"], params["nonce"]
    ha1 = md5(f"{user}:{realm}:{realm_pw}")
    ha2 = md5(f"{method}:{uri}")
    cnonce, nc = os.urandom(8).hex(), "00000001"
    if "qop" in params:
        resp = md5(f"{ha1}:{nonce}:{nc}:{cnonce}:auth:{ha2}")
        extra = f', qop=auth, nc={nc}, cnonce="{cnonce}"'
    else:
        resp = md5(f"{ha1}:{nonce}:{ha2}")
        extra = ""
    op = f', opaque="{params["opaque"]}"' if "opaque" in params else ""
    return (f'Digest username="{user}", realm="{realm}", nonce="{nonce}", uri="{uri}", '
            f'response="{resp}", algorithm=MD5{extra}{op}')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", required=True)
    ap.add_argument("--port", type=int, default=5061)
    ap.add_argument("--user", required=True)
    ap.add_argument("--domain", required=True)
    ap.add_argument("--password-file", required=True)
    ap.add_argument("--dest", default="9196")
    ap.add_argument("--packets", type=int, default=150)
    a = ap.parse_args()
    password = open(a.password_file).read().strip()

    sip = SipTls(a.host, a.port)
    lip, lport = sip.local[0], sip.local[1]
    media = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    media.bind((lip, 0))
    mport = media.getsockname()[1]

    key = os.urandom(30)  # 16-byte master key + 14-byte salt
    tx = Session(policy=Policy(key=key, ssrc_type=Policy.SSRC_ANY_OUTBOUND))
    sdp = (f"v=0\no=t 1 1 IN IP4 {lip}\ns=-\nc=IN IP4 {lip}\nt=0 0\n"
           f"m=audio {mport} RTP/SAVP 8 101\na=rtpmap:8 PCMA/8000\na=rtpmap:101 telephone-event/8000\n"
           f"a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:{base64.b64encode(key).decode()}\na=ptime:20\na=sendrecv\n")
    sdp = sdp.replace("\n", "\r\n")

    call_id = f"{os.urandom(8).hex()}@zen-srtp-test"
    ftag = os.urandom(4).hex()
    ruri = f"sip:{a.dest}@{a.domain}"
    contact = f"<sip:{a.user}@{lip}:{lport};transport=tls>"

    def invite(cseq, auth=None):
        br = "z9hG4bK" + os.urandom(6).hex()
        lines = [f"INVITE {ruri} SIP/2.0", f"Via: SIP/2.0/TLS {lip}:{lport};branch={br};rport",
                 "Max-Forwards: 70", f"From: <sip:{a.user}@{a.domain}>;tag={ftag}", f"To: <{ruri}>",
                 f"Call-ID: {call_id}", f"CSeq: {cseq} INVITE", f"Contact: {contact}",
                 "User-Agent: ZenConnect-SRTP-Test", "Content-Type: application/sdp"]
        if auth:
            lines.append(f"Proxy-Authorization: {auth}")
        lines.append(f"Content-Length: {len(sdp)}")
        sip.s.sendall(("\r\n".join(lines) + "\r\n\r\n" + sdp).encode())
        return br

    def final(expect_cseq):
        while True:
            head, body = sip.recv(20)
            code = int(head.split()[1])
            if code >= 200 and f"{expect_cseq} INVITE" in (hdr(head, "CSeq") or ""):
                return code, head, body

    br = invite(1)
    code, head, body = final(1)
    if code == 407:
        sip.send(f"ACK {ruri} SIP/2.0\nVia: SIP/2.0/TLS {lip}:{lport};branch={br};rport\nMax-Forwards: 70\n"
                 f"From: <sip:{a.user}@{a.domain}>;tag={ftag}\nTo: {hdr(head, 'To')}\nCall-ID: {call_id}\n"
                 f"CSeq: 1 ACK\nContent-Length: 0\n\n")
        auth = digest(hdr(head, "Proxy-Authenticate"), a.user, password, "INVITE", ruri)
        invite(2, auth)
        code, head, body = final(2)

    out = {"tls": sip.tls_version, "final_response": code}
    if code != 200:
        print(json.dumps(out))
        return 1

    to = hdr(head, "To")
    rcontact = re.search(r"<([^>]+)>", hdr(head, "Contact")).group(1)
    routes = []
    for rr in all_hdr(head, "Record-Route"):
        routes += [x.strip() for x in rr.split(",")]
    routes.reverse()
    route_hdr = f"Route: {', '.join(routes)}\n" if routes else ""

    def in_dialog(method, cseq):
        br = "z9hG4bK" + os.urandom(6).hex()
        sip.send(f"{method} {rcontact} SIP/2.0\nVia: SIP/2.0/TLS {lip}:{lport};branch={br};rport\n"
                 f"Max-Forwards: 70\n{route_hdr}From: <sip:{a.user}@{a.domain}>;tag={ftag}\nTo: {to}\n"
                 f"Call-ID: {call_id}\nCSeq: {cseq} {method}\nContent-Length: 0\n\n")

    in_dialog("ACK", 2)

    rproto = re.search(r"(?m)^m=audio (\d+) (\S+)", body)
    rip = re.search(r"(?m)^c=IN IP4 (\S+)", body).group(1)
    rport = int(rproto.group(1))
    crypto = re.search(r"(?m)^a=crypto:\d+ (\S+) inline:([A-Za-z0-9+/=]+)", body)
    out.update({"answer_protocol": rproto.group(2), "answer_media": f"{rip}:{rport}",
                "answer_crypto": crypto.group(1) if crypto else None})
    if not crypto:
        in_dialog("BYE", 3)
        print(json.dumps(out))
        return 1
    rx = Session(policy=Policy(key=base64.b64decode(crypto.group(2))[:30], ssrc_type=Policy.SSRC_ANY_INBOUND))

    stats = {"ok": 0, "bad": 0}
    stop = threading.Event()

    def receiver():
        media.settimeout(0.5)
        while not stop.is_set():
            try:
                pkt, _ = media.recvfrom(4096)
            except socket.timeout:
                continue
            if len(pkt) < 12 or (pkt[1] & 0x7F) in (72, 73, 200, 201):  # skip RTCP
                continue
            try:
                rx.unprotect(pkt)
                stats["ok"] += 1
            except Exception:
                stats["bad"] += 1

    t = threading.Thread(target=receiver, daemon=True)
    t.start()
    ssrc, seq, ts = random.getrandbits(32), random.getrandbits(16), random.getrandbits(32)
    payload = b"\xd5" * 160  # PCMA silence
    for i in range(a.packets):
        rtp = struct.pack("!BBHII", 0x80, 8, (seq + i) & 0xFFFF, (ts + 160 * i) & 0xFFFFFFFF, ssrc) + payload
        media.sendto(tx.protect(rtp), (rip, rport))
        time.sleep(0.02)
    time.sleep(1)
    stop.set()
    t.join()

    in_dialog("BYE", 3)
    try:
        while True:
            h, _ = sip.recv(5)
            if "3 BYE" in (hdr(h, "CSeq") or "") and h.startswith("SIP/2.0 "):
                out["bye_response"] = int(h.split()[1])
                break
    except Exception:
        out["bye_response"] = None
    out.update({"srtp_sent": a.packets, "srtp_received_decrypted": stats["ok"], "srtp_received_bad": stats["bad"]})
    print(json.dumps(out))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
