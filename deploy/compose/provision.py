#!/usr/bin/env python3
"""Provision SIP tenants from tenants.json.

  * upserts tenants (by slug) and sip_subscribers (HA1/HA1b only) in PostgreSQL
  * generates per-extension SIP passwords and voicemail PINs into .sip-credentials.json
    (mode 600, git-ignored); existing credentials are kept
  * renders FreeSWITCH directory, tenant dialplan and public routing XML into
    telephony/freeswitch/zen-generated/ (mounted at /etc/freeswitch/zen) and reloads FreeSWITCH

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
from xml.sax.saxutils import escape, quoteattr

HERE = Path(__file__).resolve().parent
SPEC = HERE / "tenants.json"
CREDS = HERE / ".sip-credentials.json"
OUT = HERE / "telephony" / "freeswitch" / "zen-generated"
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
            assert re.fullmatch(r"1[0-9]{3}", e), f"extensions must be 1000-1999: {e}"
        for g in t.get("ring_groups", []):
            assert re.fullmatch(r"6[0-9]{3}", g["number"])
            assert set(g["members"]) <= set(exts)


# --------------------------------------------------------------------------- DB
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
        exts = []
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
            exts.append(user)
        sql.append(f"DELETE FROM sip_subscribers WHERE domain = {q(dom)} AND username NOT IN ({', '.join(q(x) for x in exts)});")
    psql(env, "BEGIN;\n" + "\n".join(sql) + "\nCOMMIT;")
    return ids


# --------------------------------------------------------------------------- FreeSWITCH XML
def a(s):
    return quoteattr(str(s))


def directory_xml(t, tid, creds):
    dom = t["sip_domain"]
    users = []
    for e in t["extensions"]:
        u = e["ext"]
        pin = creds[dom][u]["vm_pin"]
        users.append(f"""        <user id={a(u)}>
          <params>
            <param name="vm-password" value={a(pin)}/>
          </params>
          <variables>
            <variable name="effective_caller_id_name" value={a(e.get('name', u))}/>
            <variable name="effective_caller_id_number" value={a(u)}/>
            <variable name="user_context" value={a(dom)}/>
          </variables>
        </user>""")
    return f"""<include>
  <!-- generated by provision.py for tenant {escape(t['slug'])}; no SIP passwords here (the edge authenticates) -->
  <domain name={a(dom)}>
    <params>
      <param name="dial-string" value="{{^^:sip_invite_domain=${{dialed_domain}}:presence_id=${{dialed_user}}@${{dialed_domain}}}}${{sofia_contact(*/${{dialed_user}}@${{dialed_domain}})}}"/>
    </params>
    <variables>
      <variable name="user_context" value={a(dom)}/>
      <variable name="zen_tenant_id" value={a(tid)}/>
      <variable name="record_stereo" value="true"/>
    </variables>
    <groups>
      <group name="all">
        <users>
{chr(10).join(users)}
        </users>
      </group>
    </groups>
  </domain>
</include>
"""


def dialplan_xml(t, tid):
    dom = t["sip_domain"]
    d_re = re.escape(dom)
    exts = [e["ext"] for e in t["extensions"]]
    recorded = {e["ext"] for e in t["extensions"] if e.get("record_calls")}
    lot = f"zen_{dom}"
    rec_path = f"$${{recordings_dir}}/{dom}/${{strftime(%Y%m%d)}}/${{uuid}}.wav"
    parts = []

    parts.append(f"""    <!-- tenant setup for every call in this context -->
    <extension name="zen_init" continue="true">
      <condition>
        <action application="set" data="domain_name={dom}" inline="true"/>
        <action application="set" data="user_context={dom}" inline="true"/>
        <action application="set" data="zen_tenant_id={tid}" inline="true"/>
        <action application="set" data="hangup_after_bridge=true"/>
        <action application="set" data="continue_on_fail=true"/>
      </condition>
    </extension>

    <!-- clock for time conditions; global var zen_fake_hour (HH) overrides it for tests -->
    <extension name="zen_clock" continue="true">
      <condition field="${{zen_fake_hour}}" expression="^([0-9]{{2}})$">
        <action application="set" data="zen_hour=$1" inline="true"/>
        <anti-action application="set" data="zen_hour=${{strftime(%H)}}" inline="true"/>
      </condition>
    </extension>

    <extension name="echo">
      <condition field="destination_number" expression="^9196$">
        <action application="answer"/>
        <action application="echo"/>
      </condition>
    </extension>

    <extension name="voicemail_check">
      <condition field="destination_number" expression="^\\*98$">
        <action application="answer"/>
        <action application="voicemail" data="check default {dom} ${{caller_id_number}}"/>
      </condition>
    </extension>

    <extension name="voicemail_deposit">
      <condition field="destination_number" expression="^\\*99(1[0-9]{{3}})$">
        <action application="answer"/>
        <action application="sleep" data="500"/>
        <action application="voicemail" data="default {dom} $1"/>
      </condition>
    </extension>

    <extension name="park">
      <condition field="destination_number" expression="^\\*70$">
        <action application="answer"/>
        <action application="valet_park" data="{lot} auto in 7001 7099"/>
      </condition>
    </extension>

    <extension name="park_retrieve">
      <condition field="destination_number" expression="^(70[0-9]{{2}})$">
        <action application="answer"/>
        <action application="valet_park" data="{lot} $1"/>
      </condition>
    </extension>

    <extension name="directed_pickup">
      <condition field="destination_number" expression="^\\*\\*(1[0-9]{{3}})$">
        <action application="answer"/>
        <action application="intercept" data="${{hash(select/{dom}-last_dial_ext/$1)}}"/>
      </condition>
    </extension>

    <extension name="conference">
      <condition field="destination_number" expression="^(30[0-9]{{2}})$">
        <action application="answer"/>
        <action application="conference" data="$1-{dom}@default"/>
      </condition>
    </extension>

    <!-- attended transfer: the called party presses *4, enters the target, # -->
    <extension name="zen_att_xfer">
      <condition field="destination_number" expression="^zen_att_xfer$">
        <action application="read" data="4 4 tone_stream://%(100,0,440) zen_xfer_to 15000 #"/>
        <action application="att_xfer" data="user/${{zen_xfer_to}}@{dom}"/>
      </condition>
    </extension>""")

    for g in t.get("ring_groups", []):
        sep = "," if g["strategy"] == "simultaneous" else "|"
        legs = sep.join(f"[leg_timeout={int(g['ring_seconds'])}]user/{m}@{dom}" for m in g["members"])
        parts.append(f"""
    <extension name={a('ring_group_' + g['number'])}>
      <!-- {escape(g['name'])}: {g['strategy']} -->
      <condition field="destination_number" expression="^{g['number']}$">
        <action application="set" data="zen_route=ring_group_{g['number']}"/>
        <action application="set" data="call_timeout={int(g['ring_seconds']) * (1 if sep == ',' else len(g['members']))}"/>
        <action application="bridge" data="{legs}"/>
        <action application="hangup" data="NO_ANSWER"/>
      </condition>
    </extension>""")

    for tc in t.get("time_conditions", []):
        start, end = tc["open_hours"]
        hours = "|".join(f"{h:02d}" for h in range(int(start), int(end)))
        parts.append(f"""
    <extension name={a('time_condition_' + tc['number'])}>
      <!-- {escape(tc['name'])}: open {start:02d}:00-{end:02d}:00 -->
      <condition field="destination_number" expression="^{tc['number']}$"/>
      <condition field="${{zen_hour}}" expression="^({hours})$">
        <action application="set" data="zen_route=open"/>
        <action application="transfer" data="{tc['open_target']} XML {dom}"/>
        <anti-action application="set" data="zen_route=closed"/>
        <anti-action application="transfer" data="{tc['closed_target']} XML {dom}"/>
      </condition>
    </extension>""")

    def local_ext(name, numbers, record):
        rec = (f"""
        <action application="set" data="zen_recording={rec_path}"/>
        <action application="record_session" data="${{zen_recording}}"/>""" if record else "")
        return f"""
    <extension name={a(name)}>
      <condition field="destination_number" expression="^({'|'.join(numbers)})$">
        <action application="hash" data="insert/{dom}-last_dial_ext/$1/${{uuid}}"/>
        <action application="set" data="dialed_extension=$1"/>
        <action application="export" data="dialed_extension=$1"/>
        <action application="bind_meta_app" data="4 b s execute_extension::zen_att_xfer XML {dom}"/>
        <action application="set" data="call_timeout=30"/>{rec}
        <action application="bridge" data="user/$1@{dom}"/>
        <action application="answer"/>
        <action application="sleep" data="500"/>
        <action application="voicemail" data="default {dom} $1"/>
      </condition>
    </extension>"""

    if recorded:
        parts.append(local_ext("local_extension_recorded", sorted(recorded), True))
    plain = [x for x in exts if x not in recorded]
    if plain:
        parts.append(local_ext("local_extension", plain, False))

    parts.append("""
    <extension name="not_found">
      <condition field="destination_number" expression="^.*$">
        <action application="respond" data="404"/>
      </condition>
    </extension>""")
    return f"""<include>
  <!-- generated by provision.py for tenant {escape(t['slug'])} ({tid}) -->
  <context name={a(dom)}>
{''.join(parts)}
  </context>
</include>
"""


def public_xml(t):
    dom = t["sip_domain"]
    return f"""<include>
  <!-- generated by provision.py: calls from the edge for {escape(dom)} go to the tenant context -->
  <extension name={a('zen_tenant_' + dom)}>
    <condition field="${{sip_req_host}}" expression="^{re.escape(dom)}$">
      <action application="transfer" data="${{destination_number}} XML {dom}"/>
    </condition>
  </extension>
</include>
"""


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
            if e["ext"] not in creds[dom]:
                creds[dom][e["ext"]] = {
                    "password": secrets.token_hex(12),
                    "vm_pin": f"{secrets.randbelow(10**6):06d}",
                }
                changed = True
    if changed or not CREDS.exists():
        save_creds(creds)

    ids = sync_db(env, spec, creds)

    for sub in ("directory", "dialplan", "public"):
        (OUT / sub).mkdir(parents=True, exist_ok=True)
        for old in (OUT / sub).glob("*.xml"):
            old.unlink()
    for t in spec["tenants"]:
        dom, tid = t["sip_domain"], ids[t["slug"]]
        (OUT / "directory" / f"{dom}.xml").write_text(directory_xml(t, tid, creds))
        (OUT / "dialplan" / f"{dom}.xml").write_text(dialplan_xml(t, tid))
        (OUT / "public" / f"{dom}.xml").write_text(public_xml(t))
    os.chmod(OUT / "directory", 0o755)

    r = subprocess.run(COMPOSE + ["exec", "-T", "freeswitch", "fs_cli", "-x", "reloadxml"],
                       capture_output=True, text=True)
    reloaded = "+OK" in r.stdout
    n_ext = sum(len(t["extensions"]) for t in spec["tenants"])
    print(f"provisioned {len(spec['tenants'])} tenants, {n_ext} extensions; "
          f"credentials in {CREDS.name} (600); FreeSWITCH reload: {'ok' if reloaded else 'skipped (not running)'}")


if __name__ == "__main__":
    main()
