#!/usr/bin/env python3
"""Signing keys of services that sign their own AI gateway tokens (ADR 0025).

Each service keeps its private key in its env file (AI_GATEWAY_SIGNING_KEY = hex Ed25519 seed,
AI_GATEWAY_SIGNING_KID = key id, 600) and its public keys in secrets/ai-gateway-callers/<service>.json
(644). The gateway accepts keys from <service>.json only for subject service:<service> and re-reads the
directory when it changes, so rotation needs no gateway restart.

  caller-keys.py ensure <service> <env file>   create the key if missing; publish the current public key
  caller-keys.py rotate <service> <env file>   new key; the old public key stays valid until "retire"
  caller-keys.py retire <service> <env file>   drop every public key except the current one
  caller-keys.py show   <service> <env file>   print the current key id and the published key ids

Never prints a private key.
"""
import base64
import json
import os
import re
import subprocess
import sys
import time

CALLERS = "secrets/ai-gateway-callers"  # beside the env files; set from the env file's folder in main()
PKCS8 = bytes.fromhex("302e020100300506032b657004220420")


def public_x(seed: bytes) -> str:
    pub = subprocess.run(["openssl", "pkey", "-inform", "DER", "-pubout", "-outform", "DER"], input=PKCS8 + seed,
                         check=True, capture_output=True).stdout[-32:]
    return base64.urlsafe_b64encode(pub).rstrip(b"=").decode()


def read_env(path):
    return open(path).read().splitlines() if os.path.exists(path) else []


def current(lines, service):
    vals = dict(l.split("=", 1) for l in lines if "=" in l and not l.startswith("#"))
    seed = vals.get("AI_GATEWAY_SIGNING_KEY", "").strip()
    if not re.fullmatch(r"[0-9a-fA-F]{64}", seed):
        return None, None
    return bytes.fromhex(seed), vals.get("AI_GATEWAY_SIGNING_KID", "").strip() or service


def write(path, text, mode):
    tmp = path + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    with os.fdopen(fd, "w") as f:
        f.write(text)
    os.chmod(tmp, mode)
    os.replace(tmp, path)


def set_key(path, lines, seed, kid):
    keep = [l for l in lines if not l.startswith(("AI_GATEWAY_SIGNING_KEY=", "AI_GATEWAY_SIGNING_KID="))]
    keep += [f"AI_GATEWAY_SIGNING_KEY={seed.hex()}", f"AI_GATEWAY_SIGNING_KID={kid}"]
    write(path, "\n".join(keep) + "\n", 0o600)


def published(service):
    p = os.path.join(CALLERS, service + ".json")
    return json.load(open(p)).get("keys", []) if os.path.exists(p) else []


def publish(service, keys):
    os.makedirs(CALLERS, exist_ok=True)
    write(os.path.join(CALLERS, service + ".json"), json.dumps({"keys": keys}), 0o644)


def jwk(seed, kid):
    return {"kty": "OKP", "crv": "Ed25519", "x": public_x(seed), "kid": kid, "alg": "EdDSA", "use": "sig"}


def main():
    if len(sys.argv) != 4 or sys.argv[1] not in ("ensure", "rotate", "retire", "show"):
        sys.exit(__doc__)
    cmd, service, envf = sys.argv[1:]
    global CALLERS
    CALLERS = os.path.join(os.path.dirname(os.path.abspath(envf)), "ai-gateway-callers")
    if not re.fullmatch(r"[a-z][a-z0-9-]{1,40}", service):
        sys.exit("service name: lower case letters, digits and -")
    lines = read_env(envf)
    seed, kid = current(lines, service)
    keys = published(service)
    if cmd == "show":
        print(f"{service}: signing with {kid or 'none'}; published {[k['kid'] for k in keys]}")
        return
    if seed is None and cmd != "ensure":
        sys.exit(f"{service}: no signing key yet; run ensure first")
    if cmd == "ensure":
        if seed is None:
            seed, kid = os.urandom(32), service
            set_key(envf, lines, seed, kid)
            print(f"created the AI gateway signing key for {service} ({envf})")
        mine = jwk(seed, kid)
        if mine not in keys:
            keys = [k for k in keys if k.get("kid") != kid] + [mine]
            publish(service, keys)
    elif cmd == "rotate":
        new_kid = f"{service}-{time.strftime('%Y%m%d%H%M%S', time.gmtime())}"
        new_seed = os.urandom(32)
        publish(service, [k for k in keys if k.get("kid") != new_kid] + [jwk(new_seed, new_kid)])
        set_key(envf, lines, new_seed, new_kid)
        print(f"{service}: now signs with {new_kid}; restart it (docker compose up -d {service}), then retire the old key")
    elif cmd == "retire":
        mine = jwk(seed, kid)
        gone = [k["kid"] for k in keys if k != mine]
        publish(service, [mine])
        print(f"{service}: retired {gone or 'nothing'}; only {kid} is accepted now")


if __name__ == "__main__":
    main()
