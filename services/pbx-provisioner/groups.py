"""Dial plan for departments, ring groups and paging groups (migrations 033/034).

Pure functions, no I/O; pbx_provisioner.read_groups() builds the input. Contract:
services/web-admin/docs/departments.md. Per tenant `t` (as in render.py) plus:

  t["departments"] = [{"id", "name", "pickup_enabled", "operator_extension", "members": ["1001", ...]}]
  t["db_ring_groups"] = [{"id", "number", "name", "strategy": ring_all|hunt|round_robin, "ring_seconds",
        "rounds", "caller_id_prefix", "ringback": ring|music, "enabled", "hours": schedule or None,
        "members": [{"ext": "1001"} | {"external": "+9665..."}], "pickup_key": str or None,
        "no_answer": Dest, "closed": Dest, "holiday": Dest}]          # Dests already resolved
  t["paging_groups"] = [{"number", "name", "mode": page|intercom, "callers": ["1001", ...] or None,
        "max_seconds", "enabled", "members": ["1001", ...]}]
  schedule = {"timezone", "weekly": [{"days", "open", "close"}], "holidays": [...], "state": None|open|closed|holiday}
  Dest = {"type": extension|voicemail|ring_group|queue|external|hangup, "value"?}   (operator resolved to extension)

Office hours are evaluated per call in FreeSWITCH: zc_now = "YYYY-MM-DD|Ddd|HHMM" in the schedule's
time zone (strftime_tz; the global zc_fake_now overrides it for tests) is matched against regexes
rendered from the schedule. An active override is applied at render time (state), and the
provisioner's resync (60 s) lifts it when it runs out.
"""
import datetime as dt
import re
from xml.sax.saxutils import escape, quoteattr

import features

DAY_ABBR = {"mon": "Mon", "tue": "Tue", "wed": "Wed", "thu": "Thu", "fri": "Fri", "sat": "Sat", "sun": "Sun"}
HANGUP_SOUND = "voicemail/vm-not_available.wav"
NUM_RE = re.compile(r"^[0-9]{3,6}$")
EXT_NUM_RE = re.compile(r"^\+?[0-9]{3,15}$")


def a(s):
    return quoteattr(str(s))


# ----------------------------------------------------------------------------- time regexes
def _mins(hhmm):
    h, m = hhmm.split(":")
    return int(h) * 60 + int(m)


def _span(open_, close):
    o, c = _mins(open_), _mins(close)
    if c == 0 or c <= o:
        c = 1440 if c == 0 else c
    return o, min(c, 1440)


def minute_range_re(lo, hi):
    """Regex (no anchors) for HHMM strings with lo <= minutes < hi."""
    alts = []
    for h in range(lo // 60, (hi - 1) // 60 + 1 if hi > lo else lo // 60):
        a0, a1 = max(lo, h * 60) - h * 60, min(hi, h * 60 + 60) - h * 60  # minutes [a0, a1) in hour h
        if a0 == 0 and a1 == 60:
            alts.append(f"{h:02d}[0-5][0-9]")
            continue
        for t in range(a0 // 10, (a1 - 1) // 10 + 1):
            b0, b1 = max(a0, t * 10) - t * 10, min(a1, t * 10 + 10) - t * 10
            if b0 == 0 and b1 == 10:
                alts.append(f"{h:02d}{t}[0-9]")
            else:
                alts.append(f"{h:02d}{t}[{b0}-{b1 - 1}]")
    return "|".join(alts)


def _collapse_full_hours(alts):
    """HH[0-5][0-9] for runs of whole hours -> one character class per tens digit (shorter XML)."""
    full = sorted(int(x[:2]) for x in alts if x.endswith("[0-5][0-9]"))
    rest = [x for x in alts if not x.endswith("[0-5][0-9]")]
    out = []
    for tens in (0, 1, 2):
        units = [h % 10 for h in full if h // 10 == tens]
        if units:
            cls = "".join(str(u) for u in units)
            out.append(f"{tens}[{cls}][0-5][0-9]" if len(units) > 1 else f"{tens}{units[0]}[0-5][0-9]")
    return out + rest


def windows_re(windows):
    """[(open, close)] -> regex for HHMM inside any window."""
    alts = []
    for o, c in windows:
        lo, hi = _span(o, c)
        if hi > lo:
            alts.extend(minute_range_re(lo, hi).split("|"))
    alts = sorted(set(alts))
    return "|".join(_collapse_full_hours(alts)) if alts else None


def holiday_dates(h, today=None):
    """Date patterns (regex pieces for the YYYY-MM-DD part) a holiday covers."""
    start = dt.date.fromisoformat(h["date"])
    end = dt.date.fromisoformat(h.get("end_date") or h["date"])
    if end < start:
        end = start
    days = [start + dt.timedelta(days=i) for i in range(min((end - start).days, 366) + 1)]
    if h.get("recurring") == "yearly":
        return sorted({rf"[0-9]{{4}}-{d:%m-%d}" for d in days})
    return sorted({d.isoformat() for d in days})


def schedule_regexes(s):
    """(holiday_open, holiday, weekly) regexes over zc_now, each None when it can never match."""
    hol_open, hol = [], []
    for h in s.get("holidays") or []:
        try:
            dates = holiday_dates(h)
        except (KeyError, ValueError):
            continue
        dpart = "|".join(dates)
        hol.append(f"(?:{dpart})")
        w = windows_re([(x["open"], x["close"]) for x in h.get("hours") or []])
        if w:
            hol_open.append(f"(?:{dpart})\\|[A-Za-z]{{3}}\\|(?:{w})")
    weekly = []
    by_day = {}
    for w in s.get("weekly") or []:
        for d in w.get("days") or []:
            by_day.setdefault(DAY_ABBR.get(d, ""), []).append((w["open"], w["close"]))
    for day, wins in sorted(by_day.items()):
        r = windows_re(wins)
        if day and r:
            weekly.append(f"{day}\\|(?:{r})")
    return (f"^(?:{'|'.join(hol_open)})$" if hol_open else None,
            f"^(?:{'|'.join(hol)})\\|" if hol else None,
            f"^[0-9]{{4}}-[0-9]{{2}}-[0-9]{{2}}\\|(?:{'|'.join(weekly)})$" if weekly else None)


def hours_xml(name, number, s):
    """continue="true" extension that sets zc_hours=open|closed|holiday for calls to `number`."""
    head = f"""
    <extension name={a(name)} continue="true">
      <condition field="destination_number" expression="^{number}$"/>"""
    state = s.get("state")
    if state:  # active override
        return head + f"""
      <condition>
        <action application="set" data="zc_hours={state}" inline="true"/>
      </condition>
    </extension>"""
    tz = s.get("timezone") or "UTC"
    if not re.match(r"^[A-Za-z_]+(/[A-Za-z0-9_+-]+)*$", tz):
        tz = "UTC"
    hol_open, hol, weekly = schedule_regexes(s)
    out = head + f"""
      <condition field="${{zc_fake_now}}" expression="^.+$" break="never">
        <action application="set" data="zc_now=${{zc_fake_now}}" inline="true"/>
        <anti-action application="set" data="zc_now=${{strftime_tz({tz} %Y-%m-%d|%a|%H%M)}}" inline="true"/>
      </condition>"""
    for rx, st in ((hol_open, "open"), (hol, "holiday"), (weekly, "open")):
        if rx:
            out += f"""
      <condition field="${{zc_now}}" expression={a(rx)} break="on-true">
        <action application="set" data="zc_hours={st}" inline="true"/>
      </condition>"""
    return out + """
      <condition>
        <action application="set" data="zc_hours=closed" inline="true"/>
      </condition>
    </extension>"""


# ----------------------------------------------------------------------------- destinations
def dest_actions(d, dom, indent="        "):
    """Actions that send the call to Dest d (hang up with a message when it is unknown)."""
    t, v = (d or {}).get("type"), str((d or {}).get("value") or "")
    target = None
    if t in ("extension", "ring_group", "queue") and NUM_RE.match(v):
        target = v
    elif t == "voicemail" and NUM_RE.match(v):
        target = f"*99{v}"
    elif t == "external" and EXT_NUM_RE.match(v):
        target = v
    if target:
        return f'\n{indent}<action application="transfer" data={a(f"{target} XML {dom}")}/>'
    return (f'\n{indent}<action application="answer"/>'
            f'\n{indent}<action application="playback" data="{HANGUP_SOUND}"/>'
            f'\n{indent}<action application="hangup" data="NO_ANSWER"/>')


# ----------------------------------------------------------------------------- pickup and operator
def pickup_key(dom, dept_id):
    return f"zcd{str(dept_id).replace('-', '')[:12]}@{dom}"


def first_department(t, ext_ok):
    """{extension: department} picking each member's first department (by name) that passes ext_ok."""
    out = {}
    for d in sorted(t.get("departments") or [], key=lambda d: (d["name"].lower(), d["id"])):
        if not ext_ok(d):
            continue
        for e in d["members"]:
            out.setdefault(e, d)
    return out


def features_xml(t):
    """*8 group pickup and 0 for the receptionist, by the caller's department. Goes right after the
    tenant's setup extensions (before extensions and outbound routes)."""
    dom = t["sip_domain"]
    out = []
    fc = features.codes(t)
    pick = first_department(t, lambda d: d.get("pickup_enabled"))
    if pick and "pickup_group" in fc:
        conds = []
        by_dept = {}
        for e, d in sorted(pick.items()):
            by_dept.setdefault(d["id"], (d, []))[1].append(e)
        for _, (d, exts) in sorted(by_dept.items(), key=lambda x: x[1][0]["name"].lower()):
            conds.append(f"""
      <condition field="caller_id_number" expression="^({'|'.join(sorted(exts))})$" break="on-true">
        <action application="set" data="zen_route=group_pickup"/>
        <action application="pickup" data="{pickup_key(dom, d['id'])}"/>
      </condition>""")
        out.append(f"""
    <!-- {fc['pickup_group']}: pick up a call ringing anyone in the caller's department -->
    <extension name="zc_group_pickup">
      <condition field="destination_number" expression="^{features.rx(fc['pickup_group'])}$"/>{''.join(conds)}
      <condition>
        <action application="respond" data="404"/>
      </condition>
    </extension>""")
    op = first_department(t, lambda d: bool(d.get("operator_extension")))
    if op and "operator" in fc:
        conds = []
        by_op = {}
        for e, d in sorted(op.items()):
            by_op.setdefault(d["operator_extension"], []).append(e)
        for oper, exts in sorted(by_op.items()):
            conds.append(f"""
      <condition field="caller_id_number" expression="^({'|'.join(sorted(exts))})$" break="on-true">
        <action application="set" data="zen_route=operator"/>
        <action application="transfer" data={a(f"{oper} XML {dom}")}/>
      </condition>""")
        out.append(f"""
    <!-- {fc['operator']}: the caller's department receptionist -->
    <extension name="zc_operator">
      <condition field="destination_number" expression="^{features.rx(fc['operator'])}$"/>{''.join(conds)}
    </extension>""")
    return "".join(out)


def pickup_legs_xml(t):
    """Direct calls to a member also offer the call to the department's pickup group (zc_pk is
    appended to the local extension's bridge)."""
    dom = t["sip_domain"]
    if not has_pickup(t):
        return ""
    # start empty on every pass (a transfer runs the context again)
    out = ["""
    <extension name="zc_pickup_reset" continue="true">
      <condition>
        <action application="unset" data="zc_pk" inline="true"/>
      </condition>
    </extension>"""]
    for d in sorted(t.get("departments") or [], key=lambda d: (d["name"].lower(), d["id"])):
        if not d.get("pickup_enabled") or not d["members"]:
            continue
        out.append(f"""
    <extension name={a('zc_pickup_' + str(d['id'])[:8])} continue="true">
      <condition field="destination_number" expression="^({'|'.join(sorted(d['members']))})$">
        <action application="set" data="zc_pk=${{zc_pk}},pickup/{pickup_key(dom, d['id'])}" inline="true"/>
      </condition>
    </extension>""")
    return "".join(out)


def has_pickup(t):
    return any(d.get("pickup_enabled") and d["members"] for d in t.get("departments") or [])


# ----------------------------------------------------------------------------- ring groups
def _leg(m, dom, secs):
    if "ext" in m:
        # pbx-control keeps hash zc_rg/<ext>@<domain> = "0" while the member should not get ring-group
        # calls (status, office hours, the per-status ring_groups flag); empty or "1" = ring
        e = m["ext"]
        return (f"[leg_timeout={secs}]${{cond(${{hash(select/zc_rg/{e}@{dom})}}x == 0x ? "
                f"error/USER_BUSY : user/{e}@{dom})}}")
    return f"[leg_timeout={secs}]loopback/{m['external']}/{dom}"


def _app_legs(members, dom, secs, push):
    """Alert legs for the members whose web phone app takes alerts (render.phone_offer): pbx-control reads the
    extensions from these pickup legs and pushes. The parked leg keeps the call ringing while an app starts; it is left
    out when no such member takes ring-group calls now."""
    apps = [m["ext"] for m in members if m.get("ext") in push]
    if not apps:
        return ""
    legs = "".join(f",[leg_timeout={secs}]${{cond(${{hash(select/zc_rg/{e}@{dom})}}x == 0x ? error/USER_BUSY : "
                   f"pickup/zcphone_{e}_${{zc_phone_attempt}}@{dom})}}" for e in apps)
    states = "".join(f"${{hash(select/zc_rg/{e}@{dom})}}" for e in apps)
    return legs + (f",[process_cdr=false,leg_timeout={secs}]${{cond({states}x == {'0' * len(apps)}x ? "
                   "error/USER_BUSY : loopback/app=park)}")


def _bridge(g, members, dom, push=frozenset()):
    secs = int(g["ring_seconds"])
    pk = f",pickup/{g['pickup_key']}" if g.get("pickup_key") else ""
    apps = any(m.get("ext") in push for m in members)
    if apps:
        # a member who declines ends only their own turn (hunt, round robin); ring all goes on ringing the others
        alert = """
        <action application="set" data="ignore_early_media=true"/>
        <action application="set" data="zc_phone_source=group"/>
        <action application="set" data="zc_phone_attempt=${create_uuid()}"/>
        <action application="ring_ready"/>"""
        done = ""
        if g["strategy"] == "ring_all":
            turns = [(",".join(_leg(m, dom, secs) for m in members) + pk, members)]
        else:  # one bridge per turn: the app is alerted when its own turn starts
            turns = [(_leg(m, dom, secs) + pk, [m]) for m in members] * max(1, int(g.get("rounds") or 1))
            alert += """
        <action application="set" data="fail_on_single_reject=USER_BUSY,CALL_REJECTED"/>"""
            done = """
        <action application="unset" data="fail_on_single_reject"/>"""
        out = alert + f"""
        <action application="set" data="call_timeout={secs}"/>"""
        for legs, who in turns:
            out += f"""
        <action application="bridge" data={a(legs + _app_legs(who, dom, secs, push))}/>"""
        return out + done
    if g["strategy"] == "ring_all":
        legs = ",".join(_leg(m, dom, secs) for m in members) + pk
        timeout = secs
    else:
        steps = [_leg(m, dom, secs) + pk for m in members] * max(1, int(g.get("rounds") or 1))
        legs = "|".join(steps)
        timeout = secs
    return f"""
        <action application="set" data="call_timeout={timeout}"/>
        <action application="bridge" data={a(legs)}/>"""


def ring_group_xml(t, g):
    push = frozenset(e["ext"] for e in t["extensions"] if e.get("phone_push"))
    dom, num = t["sip_domain"], g["number"]
    members = [m for m in g["members"] if ("ext" in m and NUM_RE.match(m["ext"])) or ("external" in m and EXT_NUM_RE.match(m["external"]))]
    parts = []
    if g.get("hours"):
        parts.append(hours_xml(f"zc_rg_hours_{num}", num, g["hours"]))
    setup = [f'<action application="set" data="zen_route=ring_group_{num}"/>',
             f'<action application="set" data="zc_ring_group={g["id"]}"/>']
    if g.get("caller_id_prefix"):
        prefix = re.sub(r"[^\w .:-]", "", g["caller_id_prefix"])[:20]
        setup.append(f'<action application="set" data={a("effective_caller_id_name=" + prefix + "${caller_id_name}")}/>')
    if g.get("ringback") == "music":
        setup.append('<action application="set" data="ringback=${hold_music}"/>')
        setup.append('<action application="set" data="transfer_ringback=${hold_music}"/>')
    body = f"""
    <extension name={a('zc_ring_group_' + num)}>
      <!-- {escape(g['name'])}: {g['strategy']} -->
      <condition field="destination_number" expression="^{num}$">
        {chr(10).join(setup).replace(chr(10), chr(10) + '        ')}
      </condition>"""
    if not g.get("enabled", True) or not members:
        return "".join(parts) + body + f"""
      <condition>{dest_actions(None if not g.get('enabled', True) else g.get('no_answer'), dom)}
      </condition>
    </extension>"""
    if g.get("hours"):
        for st, key in (("closed", "closed"), ("holiday", "holiday")):
            body += f"""
      <condition field="${{zc_hours}}" expression="^{st}$" break="on-true">
        <action application="set" data="zen_route=ring_group_{num}_{st}"/>{dest_actions(g.get(key), dom)}
      </condition>"""
    noans = dest_actions(g.get("no_answer"), dom)
    if g["strategy"] == "round_robin" and len(members) > 1:
        n = len(members)
        for k in range(1, n):
            rot = members[k:] + members[:k]
            body += f"""
      <condition field="${{hash(select/{dom}-zcrr/{num})}}" expression="^{k}$" break="on-true">
        <action application="hash" data="insert/{dom}-zcrr/{num}/{(k + 1) % n}"/>{_bridge(g, rot, dom, push)}{noans}
      </condition>"""
        body += f"""
      <condition>
        <action application="hash" data="insert/{dom}-zcrr/{num}/1"/>{_bridge(g, members, dom, push)}{noans}
      </condition>
    </extension>"""
    else:
        body += f"""
      <condition>{_bridge(g, members, dom, push)}{noans}
      </condition>
    </extension>"""
    return "".join(parts) + body


# ----------------------------------------------------------------------------- paging
def paging_xml(t, p):
    dom, num = t["sip_domain"], p["number"]
    members = sorted(m for m in p["members"] if NUM_RE.match(m))
    out = f"""
    <extension name={a('zc_paging_' + num)}>
      <!-- {escape(p['name'])}: {p['mode']} -->
      <condition field="destination_number" expression="^{num}$"/>"""
    if not p.get("enabled", True) or not members:
        return out + """
      <condition>
        <action application="respond" data="480"/>
      </condition>
    </extension>"""
    callers = p.get("callers")
    if callers is not None:
        allowed = sorted(c for c in callers if NUM_RE.match(c))
        out += f"""
      <condition field="caller_id_number" expression="^({'|'.join(allowed) or 'none'})$">
        <anti-action application="set" data="zen_route=paging_{num}_refused"/>
        <anti-action application="respond" data="403 Not allowed to page this group"/>
      </condition>"""
    flags = "mute" if p["mode"] == "page" else ""
    # mod_conference splits the outcall list on ",", so the leg variables go in the prefix, which it does not split
    auto = (f"{{sip_auto_answer=true,sip_h_Call-Info=<sip:{dom}>;answer-after=0,"
            f"sip_h_Alert-Info=info=alert-autoanswer,zc_paging={num}}}")
    out += f"""
      <condition>
        <action application="set" data="zen_route=paging_{num}"/>
        <action application="set" data="conference_auto_outcall_caller_id_name=Page ${{caller_id_name}}"/>
        <action application="set" data="conference_auto_outcall_caller_id_number=${{caller_id_number}}"/>
        <action application="set" data="conference_auto_outcall_timeout=10"/>
        <action application="set" data={a("conference_auto_outcall_prefix=" + auto)}/>
{'''        <action application="set" data="conference_auto_outcall_flags=mute"/>
        <action application="set" data="conference_utils_auto_outcall_flags=mute"/>
''' if flags else ''}        <action application="sched_hangup" data="+{int(p.get('max_seconds') or 120)} ALLOTTED_TIMEOUT"/>
      </condition>"""
    for m in members:  # everyone but the caller
        out += f"""
      <condition field="caller_id_number" expression="^{m}$" break="never">
        <anti-action application="conference_set_auto_outcall" data={a(f"user/{m}@{dom}")}/>
      </condition>"""
    return out + f"""
      <condition>
        <action application="answer"/>
        <action application="conference" data="zcpage-${{uuid}}@default+flags{{endconf|moderator}}"/>
      </condition>
    </extension>"""


def groups_xml(t):
    """Ring group and paging group extensions of the tenant (numbers never clash with extensions)."""
    out = []
    for g in sorted(t.get("db_ring_groups") or [], key=lambda g: g["number"]):
        out.append(ring_group_xml(t, g))
    for p in sorted(t.get("paging_groups") or [], key=lambda p: p["number"]):
        out.append(paging_xml(t, p))
    return "".join(out)


# ----------------------------------------------------------------------------- resolving (from DB rows)
def override_state(override, now):
    """Active override mode at `now` (aware datetime), else None."""
    if not isinstance(override, dict) or override.get("mode") not in ("open", "closed", "holiday"):
        return None
    until = override.get("until")
    if until:
        try:
            u = dt.datetime.fromisoformat(str(until).replace("Z", "+00:00"))
            if u.tzinfo is None:
                u = u.replace(tzinfo=dt.timezone.utc)
            if now >= u:
                return None
        except ValueError:
            return None
    return override["mode"]


def resolve(t, depts, dmembers, rgs, rg_members, pgs, pg_members, schedules, now):
    """DB rows of one tenant -> t["departments"], t["db_ring_groups"], t["paging_groups"].

    depts: {id: row}; dmembers: [(department_id, extension)]; rgs: [row]; rg_members: {rg_id: [member]};
    pgs: [row]; pg_members: {pg_id: [ext]}; schedules: {id: {timezone, weekly, holidays, override}}."""
    dom = t["sip_domain"]
    members = {}
    for did, ext in dmembers:
        members.setdefault(did, []).append(ext)

    def sched(sid):
        s = schedules.get(sid)
        if not s:
            return None
        return {"timezone": s["timezone"], "weekly": s["weekly"] or [], "holidays": s["holidays"] or [],
                "state": override_state(s.get("override"), now)}

    def dept_sched(did, depth=0):
        d = depts.get(did)
        if not d or depth > 10 or d["hours_mode"] == "always":
            return None
        if d["hours_mode"] == "schedule":
            return sched(d["schedule_id"])
        return dept_sched(d["parent_id"], depth + 1)

    t["departments"] = [{"id": d["id"], "name": d["name"], "pickup_enabled": d["pickup_enabled"],
                         "operator_extension": d["operator_extension"], "record_calls": d["record_calls"],
                         "language": d.get("language"), "members": sorted(set(members.get(d["id"], [])))} for d in depts.values()]

    def resolve_dest(d, dept):
        if not d:
            return None
        if d.get("type") == "operator":
            op = (dept or {}).get("operator_extension")
            return {"type": "extension", "value": op} if op else {"type": "hangup"}
        return d

    out = []
    for g in rgs:
        dept = depts.get(g["department_id"])
        if g["hours_mode"] == "schedule":
            hours = sched(g["schedule_id"])
        elif g["hours_mode"] == "department":
            hours = dept_sched(g["department_id"])
        else:
            hours = None
        fallback = {"type": "voicemail", "value": dept["operator_extension"]} if dept and dept.get("operator_extension") else {"type": "hangup"}
        closed = resolve_dest(g["closed_dest"], dept) or resolve_dest((dept or {}).get("closed_dest"), dept) or fallback
        holiday = (resolve_dest(g["holiday_dest"], dept) or resolve_dest(g["closed_dest"], dept)
                   or resolve_dest((dept or {}).get("holiday_dest"), dept) or resolve_dest((dept or {}).get("closed_dest"), dept) or fallback)
        out.append({"id": g["id"], "number": g["number"], "name": g["name"], "strategy": g["strategy"],
                    "ring_seconds": g["ring_seconds"], "rounds": g["rounds"], "caller_id_prefix": g["caller_id_prefix"],
                    "ringback": g["ringback"], "enabled": g["enabled"], "hours": hours,
                    "members": rg_members.get(g["id"], []),
                    "pickup_key": pickup_key(dom, dept["id"]) if dept and dept["pickup_enabled"] else None,
                    "no_answer": resolve_dest(g["no_answer_dest"], dept) or {"type": "hangup"},
                    "closed": closed, "holiday": holiday})
    t["db_ring_groups"] = out
    t["paging_groups"] = [{
        "number": p["number"], "name": p["name"], "mode": p["mode"], "max_seconds": p["max_seconds"], "enabled": p["enabled"],
        "members": pg_members.get(p["id"], []),
        "callers": (None if p["allowed_callers"] == "anyone"
                    else pg_members.get(p["id"], []) if p["allowed_callers"] == "members"
                    else members.get(p["department_id"], [])),
    } for p in pgs]
    return t
