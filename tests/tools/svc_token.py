#!/usr/bin/env python3
"""Mint a service token from a hex Ed25519 seed, for tests (ADR 0025). Uses openssl to sign; no packages.

  svc_token.py <seed file or env file> <kid> <sub> <aud> <tid> [ttl seconds] [age seconds]

An env file is read for AI_GATEWAY_SIGNING_KEY; any other file must hold the hex seed alone.
age shifts iat back (an "age" larger than ttl gives an expired token). Prints the token only.
"""
import base64
import json
import os
import subprocess
import sys
import tempfile
import time

PKCS8 = bytes.fromhex("302e020100300506032b657004220420")


def b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def seed_from(path: str) -> bytes:
    text = open(path).read()
    for line in text.splitlines():
        if line.startswith("AI_GATEWAY_SIGNING_KEY="):
            return bytes.fromhex(line.split("=", 1)[1].strip())
    return bytes.fromhex(text.strip())


def main() -> None:
    if len(sys.argv) < 6:
        sys.exit(__doc__)
    path, kid, sub, aud, tid = sys.argv[1:6]
    ttl = int(sys.argv[6]) if len(sys.argv) > 6 else 60
    age = int(sys.argv[7]) if len(sys.argv) > 7 else 0
    iat = int(time.time()) - age
    head = b64(json.dumps({"alg": "EdDSA", "typ": "JWT", "kid": kid}).encode())
    body = b64(json.dumps({"iss": "zenconnect", "sub": sub, "aud": aud, "tid": tid, "iat": iat, "exp": iat + ttl,
                           "jti": os.urandom(8).hex()}).encode())
    signing = f"{head}.{body}".encode()
    with tempfile.TemporaryDirectory() as d:
        key, msg = os.path.join(d, "k.der"), os.path.join(d, "m")
        fd = os.open(key, os.O_WRONLY | os.O_CREAT, 0o600)
        with os.fdopen(fd, "wb") as f:
            f.write(PKCS8 + seed_from(path))
        with open(msg, "wb") as f:
            f.write(signing)
        sig = subprocess.run(["openssl", "pkeyutl", "-sign", "-rawin", "-keyform", "DER", "-inkey", key, "-in", msg],
                             check=True, capture_output=True).stdout
    print(f"{head}.{body}.{b64(sig)}")


if __name__ == "__main__":
    main()
