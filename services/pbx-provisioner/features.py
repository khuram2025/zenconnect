"""Feature codes ("dial codes") per company: migrations 048/049, docs/feature-codes.md.

Pure functions, no I/O. tenant["feature_codes"] (pbx_provisioner.read_feature_codes, from the view
pbx_feature_codes_v) = {"profile": "zenconnect" | "3cx", "codes": {key: code or None},
"operator_extension": str | None, "status_map": {"0": "available", ...}}. A tenant without it has the
ZenConnect set, and its dial plan is exactly what it was before 048 (builtin_xml renders the old blocks
from the same codes).

Runtime actions (status, queue log in/out, hot desking) go to pbx-control: the dial plan sets
zc_feature / zc_feature_arg, parks the call in "zc_feature" and fires CUSTOM zc::feature; pbx-control
does the work and sends the call to zc_feature_ok or zc_feature_failed (a tone, then hang up). A call
still parked after FEATURE_PARK_S seconds (pbx-control down) is hung up by FreeSWITCH.
"""
import re
from xml.sax.saxutils import quoteattr

EXT_RE = r"[0-9]{3,6}"

# key: (kind, ZenConnect code, 3CX code). Same table as pbx_feature_catalogue() in 048
# (tests/test_features.py checks they match when a database is available).
CATALOGUE = {
    "voicemail_access":  ("exact",     "*98",  "6666"),
    "voicemail_deposit": ("ext",       "*99",  "*4"),
    "operator":          ("exact",     "0",    "0"),
    "pickup_group":      ("exact",     "*8",   "*8"),
    "pickup_directed":   ("ext",       "**",   "*20*"),
    "park_auto":         ("exact",     "*70",  None),
    "park_slot":         ("slot",      None,   "*0"),
    "unpark_slot":       ("slot",      None,   "*1"),
    "status":            ("status",    None,   "*3"),
    "acd_login":         ("exact",     None,   "*62"),
    "acd_logout":        ("exact",     None,   "*63"),
    "hide_caller_id":    ("number",    None,   "*5"),
    "billing_code":      ("separator", None,   "**"),
    "hotdesk":           ("hotdesk",   None,   "*77*"),
}
ARG_RE = {"exact": "", "ext": "[0-9]{3,6}", "slot": "[0-9]", "status": "[0-9]?",
          "number": "[+0-9][0-9*]{1,40}", "hotdesk": "(?:[0-9]{3,6})?"}
STATUS_MAP_DEFAULT = {"0": "available", "1": "away", "2": "dnd", "3": "away", "4": "out_of_office", "9": "auto"}
STATUSES = ("auto", "available", "away", "dnd", "out_of_office", "lunch", "business_trip")  # 063: last two
SLOTS = 10
SYSTEM_VM_DEPOSIT = "*99"
FEATURE_PARK_S = 15
OK_TONE = "tone_stream://%(120,60,880);%(120,0,1320)"
FAIL_TONE = "tone_stream://%(250,250,480,620);loops=3"
PROMPT_TONE = "tone_stream://%(200,0,600)"


def a(s):
    return quoteattr(str(s))


def code_ok(key, kind, code):
    """048 pbx_feature_code_format_ok()."""
    if not isinstance(code, str):
        return False
    if kind == "separator":
        return re.fullmatch(r"\*{1,3}", code) is not None
    if key in ("voicemail_access", "operator"):
        return re.fullmatch(r"\*[0-9*]{1,7}|[0-9]{1,6}", code) is not None
    return re.fullmatch(r"\*[0-9*]{1,7}", code) is not None


def resolve(profile="zenconnect", overrides=None):
    """048 pbx_feature_codes_resolve(): {key: code or None}."""
    overrides = overrides or {}
    out = {}
    for key, (kind, zc, cx) in CATALOGUE.items():
        out[key] = overrides[key] if key in overrides else (cx if profile == "3cx" else zc)
    return out


def settings(t):
    fc = t.get("feature_codes")
    if not fc:
        return {"profile": "zenconnect", "codes": resolve(), "operator_extension": None, "status_map": dict(STATUS_MAP_DEFAULT)}
    return fc


def codes(t):
    """Usable codes of the tenant: {key: code}, malformed or missing ones dropped (the database
    refuses them already; this only keeps a bad row from breaking the whole dial plan)."""
    c = settings(t)["codes"]
    return {k: v for k, v in c.items() if k in CATALOGUE and code_ok(k, CATALOGUE[k][0], v)}


def rx(code):
    """A code inside a dial plan regular expression (only digits and * are allowed in codes)."""
    return code.replace("*", "\\*")


def is_default(t):
    return codes(t) == {k: v for k, v in resolve().items() if v is not None} and not settings(t).get("operator_extension")


def hotdesk_on(t):
    return "hotdesk" in codes(t)


def extra_legs(t, has_pickup):
    """Appended to an extension's bridge: department pickup legs (groups.py) and the hot-desk phone."""
    return ("${zc_pk}" if has_pickup else "") + ("${zc_hd}" if hotdesk_on(t) else "")


# ----------------------------------------------------------------------------------- built-in codes
def builtin_xml(t, lot):
    """Voicemail, park and directed pickup: the blocks render.py always had, now with the tenant's codes.
    With the ZenConnect codes the text is unchanged."""
    dom = t["sip_domain"]
    c = codes(t)
    out = []
    if "voicemail_access" in c:
        box = "${caller_id_number}"
        hd = ""
        if hotdesk_on(t):
            hd = f"""
      <condition field="${{zc_hd_user}}" expression="^({EXT_RE})$" break="on-true">
        <action application="answer"/>
        <action application="voicemail" data="check default {dom} $1"/>
      </condition>"""
        if hd:
            out.append(f"""

    <extension name="voicemail_check">
      <condition field="destination_number" expression="^{rx(c['voicemail_access'])}$"/>{hd}
      <condition>
        <action application="answer"/>
        <action application="voicemail" data="check default {dom} {box}"/>
      </condition>
    </extension>""")
        else:
            out.append(f"""

    <extension name="voicemail_check">
      <condition field="destination_number" expression="^{rx(c['voicemail_access'])}$">
        <action application="answer"/>
        <action application="voicemail" data="check default {dom} {box}"/>
      </condition>
    </extension>""")
    # *99<extension> is also the phone system's own voicemail target (IVR, ring groups, call.cmd.transfer
    # {type: voicemail}), so it stays when the company dials another code (048 keeps codes off it)
    for name, code in (("voicemail_deposit", c.get("voicemail_deposit")), ("voicemail_deposit_system", SYSTEM_VM_DEPOSIT)):
        if not code or (name == "voicemail_deposit_system" and c.get("voicemail_deposit") == SYSTEM_VM_DEPOSIT):
            continue
        out.append(f"""

    <extension name="{name}">
      <condition field="destination_number" expression="^{rx(code)}({EXT_RE})$">
        <action application="answer"/>
        <action application="sleep" data="500"/>
        <action application="voicemail" data="default {dom} $1"/>
      </condition>
    </extension>""")
    if "park_auto" in c:
        out.append(f"""

    <extension name="park">
      <condition field="destination_number" expression="^{rx(c['park_auto'])}$">
        <action application="answer"/>
        <action application="valet_park" data="{lot} auto in 7001 7099"/>
      </condition>
    </extension>

    <extension name="park_retrieve">
      <condition field="destination_number" expression="^(70[0-9]{{2}})$">
        <action application="answer"/>
        <action application="valet_park" data="{lot} $1"/>
      </condition>
    </extension>""")
    if "pickup_directed" in c:
        out.append(f"""

    <extension name="directed_pickup">
      <condition field="destination_number" expression="^{rx(c['pickup_directed'])}({EXT_RE})$">
        <action application="answer"/>
        <action application="intercept" data="${{hash(select/{dom}-last_dial_ext/$1)}}"/>
      </condition>
    </extension>""")
    return "".join(out)


# ----------------------------------------------------------------------------------- new codes
def _actor(dom):
    """First condition of a code that acts for the calling extension: only the company's own phones."""
    return """
      <condition field="${zc_caller_ext}" expression="^[0-9]+$"/>"""


def _to_feature(name, dom, arg="", indent="        "):
    return (f'\n{indent}<action application="set" data="zc_feature={name}"/>'
            + (f'\n{indent}<action application="set" data={a("zc_feature_arg=" + arg)}/>' if arg else "")
            + f'\n{indent}<action application="transfer" data="zc_feature XML {dom}"/>')


def slot_lot(dom):
    return f"zcslot_{dom}"


def features_xml(t, emergency=()):
    """Codes beyond the built-in ones, right after the department codes (groups.features_xml) and
    before extensions, groups and outbound routes. Empty for the ZenConnect set."""
    dom = t["sip_domain"]
    c = codes(t)
    st = settings(t)
    out = []

    if "hotdesk" in c:
        out.append(f"""
    <!-- hot desking: a desk phone with someone logged in shows that person's number and name
         (hash zchdr/<desk>@domain = person's extension, kept by pbx-control) -->
    <extension name="zc_hotdesk_caller" continue="true">
      <condition field="${{zc_caller_ext}}" expression="^[0-9]+$"/>
      <condition field="${{hash(select/zchdr/${{zc_caller_ext}}@{dom})}}" expression="^({EXT_RE})$">
        <action application="set" data="zc_hd_user=$1" inline="true"/>
        <action application="set" data="effective_caller_id_number=$1"/>
        <action application="set" data="effective_caller_id_name=${{user_data($1@{dom} var effective_caller_id_name)}}"/>
      </condition>
    </extension>
    <!-- ... and calls to that person also ring the desk phone (zc_hd is appended to the bridge) -->
    <extension name="zc_hotdesk_leg" continue="true">
      <condition>
        <action application="unset" data="zc_hd" inline="true"/>
      </condition>
      <condition field="${{hash(select/zchd/${{destination_number}}@{dom})}}" expression="^({EXT_RE})$">
        <action application="set" data="zc_hd=,user/$1@{dom}" inline="true"/>
      </condition>
    </extension>""")

    op = st.get("operator_extension")
    if "operator" in c and op and re.fullmatch(EXT_RE, op):
        out.append(f"""
    <!-- {c['operator']}: the company operator (callers without a department receptionist) -->
    <extension name="zc_operator_company">
      <condition field="destination_number" expression="^{rx(c['operator'])}$">
        <action application="set" data="zen_route=operator"/>
        <action application="transfer" data={a(f"{op} XML {dom}")}/>
      </condition>
    </extension>""")

    if "park_slot" in c or "unpark_slot" in c:
        lot = slot_lot(dom)
        for s in range(SLOTS):
            busy = a(f">{s}</extension>")
            if "park_slot" in c:
                out.append(f"""
    <extension name={a(f'zc_park_slot_{s}')}>
      <condition field="destination_number" expression="^{rx(c['park_slot'])}{s}$"/>
      <condition field="${{valet_info({lot})}}" expression={busy} break="on-true">
        <action application="set" data="zen_route=park_slot_busy"/>
        <action application="respond" data="486 Park slot in use"/>
      </condition>
      <condition>
        <action application="set" data="zen_route=park_slot"/>
        <action application="answer"/>
        <action application="valet_park" data="{lot} {s}"/>
      </condition>
    </extension>""")
            if "unpark_slot" in c:
                out.append(f"""
    <extension name={a(f'zc_unpark_slot_{s}')}>
      <condition field="destination_number" expression="^{rx(c['unpark_slot'])}{s}$"/>
      <condition field="${{valet_info({lot})}}" expression={busy} break="on-true">
        <action application="set" data="zen_route=unpark_slot"/>
        <action application="answer"/>
        <action application="valet_park" data="{lot} {s}"/>
      </condition>
      <condition>
        <action application="set" data="zen_route=unpark_slot_empty"/>
        <action application="answer"/>
        <action application="playback" data="{FAIL_TONE}"/>
        <action application="hangup" data="NORMAL_CLEARING"/>
      </condition>
    </extension>""")

    if "status" in c:
        smap = {**STATUS_MAP_DEFAULT, **{k: v for k, v in (st.get("status_map") or {}).items()
                                         if re.fullmatch(r"[0-9]", str(k)) and v in STATUSES}}
        conds = "".join(f"""
      <condition field="${{zc_fc_digit}}" expression="^{d}$" break="on-true">{_to_feature("status", dom, s_)}
      </condition>""" for d, s_ in sorted(smap.items()))
        out.append(f"""
    <!-- {c['status']}<digit>: change your status ({', '.join(f'{d} {s_}' for d, s_ in sorted(smap.items()))}); without a digit the phone is asked -->
    <extension name="zc_fc_status">{_actor(dom)}
      <condition field="destination_number" expression="^{rx(c['status'])}([0-9]?)$">
        <action application="set" data="zc_fc_digit=$1" inline="true"/>
        <action application="answer"/>
      </condition>
      <condition field="${{zc_fc_digit}}" expression="^$" break="never">
        <action application="read" data="1 1 {PROMPT_TONE} zc_fc_digit 8000 #"/>
      </condition>
      <condition>
        <action application="transfer" data="zc_fc_status_apply XML {dom}"/>
      </condition>
    </extension>
    <extension name="zc_fc_status_apply">
      <condition field="destination_number" expression="^zc_fc_status_apply$"/>{conds}
      <condition>
        <action application="transfer" data="zc_feature_failed XML {dom}"/>
      </condition>
    </extension>""")

    for key, name in (("acd_login", "acd_login"), ("acd_logout", "acd_logout")):
        if key in c:
            out.append(f"""
    <extension name={a('zc_fc_' + key)}>{_actor(dom)}
      <condition field="destination_number" expression="^{rx(c[key])}$">
        <action application="answer"/>{_to_feature(name, dom)}
      </condition>
    </extension>""")

    if "hotdesk" in c:
        out.append(f"""
    <!-- {c['hotdesk']}<extension>: log in on this phone (voicemail PIN of that extension); {c['hotdesk']} alone: log out -->
    <extension name="zc_fc_hotdesk_logout">{_actor(dom)}
      <condition field="destination_number" expression="^{rx(c['hotdesk'])}$">
        <action application="answer"/>{_to_feature("hotdesk_logout", dom)}
      </condition>
    </extension>
    <extension name="zc_fc_hotdesk_login">{_actor(dom)}
      <condition field="destination_number" expression="^{rx(c['hotdesk'])}({EXT_RE})$">
        <action application="set" data="zc_feature_arg=$1" inline="true"/>
        <action application="answer"/>
        <action application="read" data="4 10 {PROMPT_TONE} zc_hd_pin 10000 #"/>
        <action application="set" data="zc_feature=hotdesk_login"/>
        <action application="transfer" data="zc_feature XML {dom}"/>
      </condition>
    </extension>""")

    if "hide_caller_id" in c:
        code = rx(c["hide_caller_id"])
        em = "|".join(re.escape(n) for n in emergency if re.fullmatch(r"[0-9]{2,6}", str(n)))
        if em:
            out.append(f"""
    <!-- an emergency number is always called with caller ID -->
    <extension name="zc_fc_hide_cid_emergency">
      <condition field="destination_number" expression="^{code}({em})$">
        <action application="transfer" data="$1 XML {dom}"/>
      </condition>
    </extension>""")
        out.append(f"""
    <!-- {c['hide_caller_id']}<number>: call without showing your number (From anonymous, Privacy: id) -->
    <extension name="zc_fc_hide_cid">
      <condition field="destination_number" expression="^{code}([+0-9][0-9*]{{1,40}})$">
        <action application="set" data="zc_cid_hidden=true"/>
        <action application="privacy" data="full"/>
        <!-- inside the company the From itself is anonymous; trunks still get the company number with
             Privacy: id (the carrier hides it, and emergency calls never get here) -->
        <action application="set" data="effective_caller_id_name=Anonymous"/>
        <action application="set" data="effective_caller_id_number=anonymous"/>
        <action application="set" data="origination_privacy=hide_name:hide_number"/>
        <action application="export" data="origination_privacy=hide_name:hide_number"/>
        <action application="transfer" data="$1 XML {dom}"/>
      </condition>
    </extension>""")

    if "billing_code" in c:
        sep = rx(c["billing_code"])
        out.append(f"""
    <!-- <number>{c['billing_code']}<code>: the call is billed to the code (cdrs.billing_code) -->
    <extension name="zc_fc_billing_code">
      <condition field="destination_number" expression="^([+0-9][0-9]{{1,19}}){sep}([0-9]{{1,16}})$">
        <action application="set" data="zc_billing_code=$2"/>
        <action application="transfer" data="$1 XML {dom}"/>
      </condition>
    </extension>""")

    if any(k in c for k in ("status", "acd_login", "acd_logout", "hotdesk")):
        out.append(f"""
    <!-- pbx-control acts on zc_feature (CUSTOM zc::feature), then sends the call to zc_feature_ok / _failed -->
    <extension name="zc_feature">
      <condition field="destination_number" expression="^zc_feature$"/>
      <condition field="${{zc_feature}}" expression="^(status|acd_login|acd_logout|hotdesk_login|hotdesk_logout)$">
        <action application="set" data="zen_route=feature_$1"/>
        <action application="set" data="park_timeout={FEATURE_PARK_S}:NORMAL_TEMPORARY_FAILURE"/>
        <action application="event" data="Event-Subclass=zc::feature,Event-Name=CUSTOM"/>
        <action application="park"/>
      </condition>
    </extension>
    <extension name="zc_feature_ok">
      <condition field="destination_number" expression="^zc_feature_ok$">
        <action application="playback" data="{OK_TONE}"/>
        <action application="hangup" data="NORMAL_CLEARING"/>
      </condition>
    </extension>
    <extension name="zc_feature_failed">
      <condition field="destination_number" expression="^zc_feature_failed$">
        <action application="answer"/>
        <action application="playback" data="{FAIL_TONE}"/>
        <action application="hangup" data="NORMAL_CLEARING"/>
      </condition>
    </extension>""")
    return "".join(out)
