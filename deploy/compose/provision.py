#!/usr/bin/env python3
"""Seed SIP tenants from tenants.json (dev/demo data only).

  * upserts tenants (by slug) and their seed extensions in sip_subscribers (HA1/HA1b only)
  * generates per-extension SIP passwords and voicemail PINs into secrets/sip-credentials.json
    (directory 700, file 600, git-ignored); existing credentials are kept
  * asks the running pbx-provisioner to resync (SIGHUP)

FreeSWITCH config is rendered by services/pbx-provisioner from PostgreSQL, not here. Extensions
created later through the admin API (and announced with zc.<tenant>.pbx.extension.* events) are
never deleted by this script; seed extensions are upserted (their seed password is re-applied).

Standard library only. Usage: python3 deploy/compose/provision.py
"""
import hashlib
import json
import os
import re
import secrets
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
SPEC = HERE / "tenants.json"
SECRETS = HERE / "secrets"
CREDS = SECRETS / "sip-credentials.json"
OLD_CREDS = HERE / ".sip-credentials.json"
# Rendered by services/pbx-provisioner and bind-mounted into it and FreeSWITCH. Create it here, as
# the host user, before compose starts: a missing bind-mount source is created by Docker as root,
# and the provisioner (running as HOST_UID) could then not write into it.
GENERATED = HERE / "telephony" / "freeswitch" / "zen-generated"
COMPOSE = ["docker", "compose", "-f", str(HERE / "docker-compose.yml")]


def load_env():
    env = {}
    for line in (HERE / ".env").read_text().splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            k, v = line.split("=", 1)
            env[k.strip()] = v.strip()
    return env


def q(s):
    return "'" + str(s).replace("'", "''") + "'"


def psql(env, sql):
    cmd = COMPOSE + ["exec", "-T", "postgres", "psql", "-U", env["POSTGRES_USER"], "-d",
                     env["POSTGRES_DB"], "-v", "ON_ERROR_STOP=1", "-qtAX"]
    r = subprocess.run(cmd, input=sql, text=True, capture_output=True)
    if r.returncode != 0:
        sys.exit(f"psql failed: {r.stderr.strip()}")
    return r.stdout


def md5(s):
    return hashlib.md5(s.encode()).hexdigest()


def load_creds():
    GENERATED.mkdir(parents=True, exist_ok=True)
    SECRETS.mkdir(mode=0o700, exist_ok=True)
    os.chmod(SECRETS, 0o700)
    if OLD_CREDS.exists() and not CREDS.exists():
        OLD_CREDS.replace(CREDS)  # moved from the Phase 1 location
    if CREDS.exists():
        return json.loads(CREDS.read_text())
    return {}


def save_creds(creds):
    old = os.umask(0o077)
    try:
        tmp = CREDS.with_suffix(".tmp")
        tmp.write_text(json.dumps(creds, indent=2, sort_keys=True) + "\n")
        os.chmod(tmp, 0o600)
        tmp.replace(CREDS)
    finally:
        os.umask(old)


def validate(spec):
    seen = set()
    for t in spec["tenants"]:
        assert re.fullmatch(r"[a-z][a-z0-9-]{1,30}", t["slug"]), t["slug"]
        assert re.fullmatch(r"[a-z0-9.-]+\.[a-z]+", t["sip_domain"]), t["sip_domain"]
        assert t["sip_domain"] not in seen, "duplicate domain"
        seen.add(t["sip_domain"])
        exts = [e["ext"] for e in t["extensions"]]
        assert len(exts) == len(set(exts)), "duplicate extension"
        for e in exts:
            assert re.fullmatch(r"[0-9]{3,6}", e), f"bad extension: {e}"
        for g in t.get("ring_groups", []):
            assert re.fullmatch(r"6[0-9]{3}", g["number"])
            assert set(g["members"]) <= set(exts)


def sync_db(env, spec, creds):
    sql = []
    for t in spec["tenants"]:
        sql.append(
            f"INSERT INTO tenants (slug, name, sip_domain) VALUES ({q(t['slug'])}, {q(t['name'])}, {q(t['sip_domain'])}) "
            f"ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name, sip_domain = EXCLUDED.sip_domain;")
    psql(env, "\n".join(sql))
    ids = dict(line.split("|") for line in psql(env, "SELECT slug, id FROM tenants WHERE sip_domain IS NOT NULL;").split())

    sql = []
    for t in spec["tenants"]:
        dom, tid = t["sip_domain"], ids[t["slug"]]
        for e in t["extensions"]:
            user = e["ext"]
            pw = creds[dom][user]["password"]
            ha1 = md5(f"{user}:{dom}:{pw}")
            ha1b = md5(f"{user}@{dom}:{dom}:{pw}")
            rec = "true" if e.get("record_calls") else "false"
            sql.append(
                "INSERT INTO sip_subscribers (tenant_id, username, domain, ha1, ha1b, display_name, record_calls) "
                f"VALUES ({q(tid)}, {q(user)}, {q(dom)}, {q(ha1)}, {q(ha1b)}, {q(e.get('name', ''))}, {rec}) "
                "ON CONFLICT (username, domain) DO UPDATE SET ha1 = EXCLUDED.ha1, ha1b = EXCLUDED.ha1b, "
                "display_name = EXCLUDED.display_name, record_calls = EXCLUDED.record_calls;")
    psql(env, "BEGIN;\n" + "\n".join(sql) + "\nCOMMIT;")
    return ids


def main():
    spec = json.loads(SPEC.read_text())
    validate(spec)
    env = load_env()

    creds = load_creds()
    changed = False
    for t in spec["tenants"]:
        dom = t["sip_domain"]
        creds.setdefault(dom, {})
        for e in t["extensions"]:
            entry = creds[dom].setdefault(e["ext"], {})
            if "password" not in entry:
                entry["password"] = secrets.token_hex(12)
                changed = True
            if "vm_pin" not in entry:
                entry["vm_pin"] = f"{secrets.randbelow(10**6):06d}"
                changed = True
    if changed or not CREDS.exists():
        save_creds(creds)

    sync_db(env, spec, creds)
    r = subprocess.run(COMPOSE + ["kill", "-s", "HUP", "pbx-provisioner"], capture_output=True, text=True)
    n_ext = sum(len(t["extensions"]) for t in spec["tenants"])
    print(f"seeded {len(spec['tenants'])} tenants, {n_ext} extensions; credentials in secrets/{CREDS.name} (600); "
          f"pbx-provisioner resync: {'requested' if r.returncode == 0 else 'not running (it renders on start)'}")


if __name__ == "__main__":
    main()
