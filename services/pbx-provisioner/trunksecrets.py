"""Trunk passwords stored encrypted (migration 168, docs/adr/0167-encryption-at-rest.md).

web-admin seals a password before it is stored (server/src/lib/at-rest.ts); this service opens it for
FreeSWITCH's gateway file and brings the stored ones into the wanted form: TRUNK_SECRET_ENCRYPTION=on seals the
plain ones and moves old keys to the current one, decrypt (the way back) stores all of them plain again.

Stored form: zcsec1:<key id>:<base64url(nonce 12 | ciphertext | tag 16)>, AES-256-GCM, bound to tenant and trunk.
"""
import base64
import os
import re

PREFIX = "zcsec1:"
MODES = ("off", "on", "decrypt")
KEY_ID = re.compile(r"[A-Za-z0-9_-]{1,32}")


class Locked(Exception):
    """The password cannot be opened: its key is missing here, or it was changed or moved."""


class Keys:
    """'id:base64,id:base64' (32 bytes each). The first encrypts, all of them decrypt."""

    def __init__(self, spec=""):
        self.current, self.keys = None, {}
        for part in filter(None, (p.strip() for p in (spec or "").split(","))):
            kid, _, enc = part.partition(":")
            if not KEY_ID.fullmatch(kid):
                raise ValueError("TRUNK_SECRET_KEYS: each entry must be <id>:<base64 key>")
            try:
                raw = base64.b64decode(enc, validate=True)
            except ValueError:
                raw = b""
            if len(raw) != 32:
                raise ValueError(f'TRUNK_SECRET_KEYS: key "{kid}" is not 32 bytes in base64')
            if kid in self.keys:
                raise ValueError(f'TRUNK_SECRET_KEYS: key id "{kid}" is used twice')
            self.keys[kid] = raw
            self.current = self.current or kid


def _aead(key):
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM  # only needed once a key is set
    return AESGCM(key)


def _aad(tenant_id, trunk_id):
    return f"sip_trunk_secret|{tenant_id.lower()}|{trunk_id.lower()}".encode()


def seal(password, tenant_id, trunk_id, keys, nonce=None):
    nonce = nonce or os.urandom(12)
    ct = _aead(keys.keys[keys.current]).encrypt(nonce, password.encode(), _aad(tenant_id, trunk_id))
    return f"{PREFIX}{keys.current}:{base64.urlsafe_b64encode(nonce + ct).decode().rstrip('=')}"


def unseal(stored, tenant_id, trunk_id, keys):
    """The plain password of a stored value; a value that was never sealed comes back as it is."""
    if not stored.startswith(PREFIX):
        return stored
    kid, _, body = stored[len(PREFIX):].partition(":")
    if kid not in keys.keys:
        raise Locked(f'no trunk secret key "{kid}"')
    try:
        raw = base64.urlsafe_b64decode(body + "=" * (-len(body) % 4))
        return _aead(keys.keys[kid]).decrypt(raw[:12], raw[12:], _aad(tenant_id, trunk_id)).decode()
    except Exception as e:  # noqa: BLE001  (wrong length, wrong tag, not base64: all the same to the caller)
        raise Locked("the stored password does not match its seal") from e


def wanted(stored, plain, tenant_id, trunk_id, keys, mode):
    """The form this password should be stored in now, or None when it already is."""
    if mode == "on" and keys.current and not stored.startswith(f"{PREFIX}{keys.current}:"):
        return seal(plain, tenant_id, trunk_id, keys)
    if mode == "decrypt" and stored.startswith(PREFIX):
        return plain
    return None


def read(cur, keys, mode, log):
    """(passwords by trunk id, trunk ids whose password cannot be opened, stored forms to change)."""
    cur.execute("SELECT trunk_id::text, tenant_id::text, password FROM sip_trunk_secrets")
    plain, locked, changes = {}, set(), []
    for trunk, tenant, stored in cur.fetchall():
        try:
            plain[trunk] = unseal(stored, tenant, trunk, keys)
        except Locked as e:
            log.error("trunk %s: password not readable (%s); its gateway file stays as it is", trunk, e)
            locked.add(trunk)
            continue
        new = wanted(stored, plain[trunk], tenant, trunk, keys, mode)
        if new:
            changes.append((trunk, stored, new))
    return plain, locked, changes


def store(conn, changes, log):
    """Saves the changed forms, each only when the password is still the one that was read."""
    with conn.cursor() as cur:
        for trunk, old, new in changes:
            cur.execute("SELECT reseal_trunk_secret(%s, %s, %s)", (trunk, old, new))
            if cur.fetchone()[0]:
                log.info("trunk %s: stored password %s", trunk, "encrypted" if new.startswith(PREFIX) else "decrypted")
