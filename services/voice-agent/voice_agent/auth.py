"""Tokens (ADR 0003 section 5) and media stream tokens.

- Incoming REST calls carry EdDSA JWTs from web-admin; `JwtVerifier` checks them against the JWKS.
- Outgoing calls to ai-gateway and conv-intel carry a short-lived service JWT (sub service:voice-agent).
  Until web-admin issues service credentials, the runtime mints them with a dev Ed25519 key
  (`SERVICE_SIGNING_KEY_FILE`, the same hex-seed format as ai-gateway's devtoken) or uses a static
  token from the environment.
- Media streams use an HMAC token the runtime mints in `voice.cmd.session_open`, bound to the
  session, call and tenant, valid for 60 seconds: FreeSWITCH cannot hold a JWT key.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import aiohttp
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey


def b64url(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def b64url_decode(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


class AuthError(Exception):
    pass


# --- outgoing service tokens ----------------------------------------------------------------


class StaticToken:
    def __init__(self, token: str | None):
        self.token = token or None

    def get(self, audience: str, tenant_id: str | None) -> str | None:
        return self.token


class Ed25519Minter:
    """Mints service JWTs: iss zenconnect, sub service:<name>, aud, tid, 5-minute lifetime, cached."""

    def __init__(self, seed_hex: str, kid: str = "dev", subject: str = "service:voice-agent", ttl_s: int = 300):
        self.key = Ed25519PrivateKey.from_private_bytes(bytes.fromhex(seed_hex.strip()))
        self.kid = kid
        self.subject = subject
        self.ttl_s = min(ttl_s, 300)
        self._cache: dict[tuple[str, str | None], tuple[str, float]] = {}

    @classmethod
    def from_file(cls, path: str, **kw: Any) -> Ed25519Minter:
        return cls(Path(path).read_text(), **kw)

    def mint(self, claims: dict[str, Any]) -> str:
        header = {"alg": "EdDSA", "typ": "JWT", "kid": self.kid}
        signing_input = f"{b64url(json.dumps(header, separators=(',', ':')).encode())}.{b64url(json.dumps(claims, separators=(',', ':')).encode())}"
        sig = self.key.sign(signing_input.encode())
        return f"{signing_input}.{b64url(sig)}"

    def get(self, audience: str, tenant_id: str | None) -> str:
        now = time.time()
        hit = self._cache.get((audience, tenant_id))
        if hit and hit[1] - now > 60:
            return hit[0]
        exp = int(now) + self.ttl_s
        claims: dict[str, Any] = {"iss": "zenconnect", "sub": self.subject, "aud": audience, "iat": int(now),
                                  "exp": exp, "jti": str(uuid.uuid4())}
        if tenant_id:
            claims["tid"] = tenant_id
        tok = self.mint(claims)
        self._cache[(audience, tenant_id)] = (tok, float(exp))
        return tok


def jwks_for(public_key: Ed25519PublicKey, kid: str = "dev") -> dict[str, Any]:
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

    raw = public_key.public_bytes(Encoding.Raw, PublicFormat.Raw)
    return {"keys": [{"kty": "OKP", "crv": "Ed25519", "kid": kid, "use": "sig", "alg": "EdDSA", "x": b64url(raw)}]}


# --- incoming JWTs ----------------------------------------------------------------------------


@dataclass
class Principal:
    subject: str
    tenant_id: str | None
    roles: list[str] = field(default_factory=list)
    # The queues (name and number) of a supervisor limited to their own; None: not limited.
    queues: frozenset[str] | None = None

    @property
    def is_service(self) -> bool:
        return self.subject.startswith("service:")

    def has(self, *roles: str) -> bool:
        return any(r in self.roles for r in roles)


class JwtVerifier:
    """EdDSA JWT verification with a JWKS from a file or URL, cached 10 minutes (ADR 0003)."""

    def __init__(self, audience: str, *, jwks_file: str | None = None, jwks_url: str | None = None,
                 jwks: dict[str, Any] | None = None, ttl_s: float = 600.0, leeway_s: int = 30):
        self.audience = audience
        self.jwks_file = jwks_file
        self.jwks_url = jwks_url
        self.ttl_s = ttl_s
        self.leeway_s = leeway_s
        self._keys: dict[str, Ed25519PublicKey] = {}
        self._loaded_at = 0.0
        if jwks is not None:
            self._keys = self._parse(jwks)
            self._loaded_at = float("inf")

    @staticmethod
    def _parse(jwks: dict[str, Any]) -> dict[str, Ed25519PublicKey]:
        out = {}
        for i, k in enumerate(jwks.get("keys", [])):
            if k.get("kty") == "OKP" and k.get("crv") == "Ed25519" and "x" in k:
                out[k.get("kid") or f"key-{i}"] = Ed25519PublicKey.from_public_bytes(b64url_decode(k["x"]))
        return out

    async def _load(self, force: bool = False) -> None:
        if not force and time.monotonic() - self._loaded_at < self.ttl_s:
            return
        if self.jwks_file:
            self._keys = self._parse(json.loads(await asyncio.to_thread(Path(self.jwks_file).read_text)))
        elif self.jwks_url:
            async with aiohttp.ClientSession() as s, s.get(self.jwks_url, timeout=aiohttp.ClientTimeout(total=5)) as r:
                r.raise_for_status()
                self._keys = self._parse(await r.json())
        self._loaded_at = time.monotonic()

    async def verify(self, token: str) -> Principal:
        try:
            h64, p64, s64 = token.split(".")
            header = json.loads(b64url_decode(h64))
            claims = json.loads(b64url_decode(p64))
            sig = b64url_decode(s64)
        except Exception as e:
            raise AuthError("malformed token") from e
        if header.get("alg") != "EdDSA":
            raise AuthError("alg not allowed")
        await self._load()
        kid = header.get("kid")
        key = self._keys.get(kid) if kid else None
        if key is None and kid:
            await self._load(force=True)
            key = self._keys.get(kid)
        candidates = [key] if key else ([] if kid else list(self._keys.values()))
        ok = False
        for k in candidates:
            try:
                k.verify(sig, f"{h64}.{p64}".encode())
                ok = True
                break
            except InvalidSignature:
                continue
        if not ok:
            raise AuthError("bad signature")
        now = time.time()
        if claims.get("iss") != "zenconnect":
            raise AuthError("wrong issuer")
        aud = claims.get("aud")
        if aud != self.audience and not (isinstance(aud, list) and self.audience in aud):
            raise AuthError("wrong audience")
        exp, iat = claims.get("exp"), claims.get("iat")
        if not isinstance(exp, int | float) or now > exp + self.leeway_s:
            raise AuthError("expired")
        if isinstance(iat, int | float) and exp - iat > 300 + self.leeway_s:
            raise AuthError("lifetime over 5 minutes")
        queues = claims.get("queues")  # web-admin sets it for a limited supervisor (migration 115)
        if queues is not None and not isinstance(queues, list):
            raise AuthError("bad queues")
        return Principal(str(claims.get("sub", "")), claims.get("tid"), list(claims.get("roles") or []),
                         None if queues is None else frozenset(str(q) for q in queues))


# --- media stream tokens --------------------------------------------------------------------


class MediaTokens:
    def __init__(self, secret: bytes, ttl_s: int = 60):
        if len(secret) < 16:
            raise ValueError("media token secret must be at least 16 bytes")
        self.secret = secret
        self.ttl_s = ttl_s

    def mint(self, session_id: str, call_id: str, tenant_id: str, now: float | None = None) -> str:
        exp = int((now or time.time()) + self.ttl_s)
        body = b64url(json.dumps({"s": session_id, "c": call_id, "t": tenant_id, "e": exp},
                                 separators=(",", ":")).encode())
        mac = hmac.new(self.secret, body.encode(), hashlib.sha256).digest()
        return f"{body}.{b64url(mac)}"

    def verify(self, token: str, now: float | None = None) -> dict[str, Any]:
        try:
            body, mac = token.split(".")
        except ValueError as e:
            raise AuthError("malformed media token") from e
        want = hmac.new(self.secret, body.encode(), hashlib.sha256).digest()
        if not hmac.compare_digest(want, b64url_decode(mac)):
            raise AuthError("bad media token")
        data = json.loads(b64url_decode(body))
        if (now or time.time()) > data["e"]:
            raise AuthError("media token expired")
        return {"session_id": data["s"], "call_id": data["c"], "tenant_id": data["t"]}
