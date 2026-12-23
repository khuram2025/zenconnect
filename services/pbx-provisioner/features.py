"""Feature codes ("dial codes") per company: migrations 048/049, docs/feature-codes.md.

Pure functions, no I/O. tenant["feature_codes"] (pbx_provisioner.read_feature_codes, from the view
pbx_feature_codes_v) = {"profile": "zenconnect" | "3cx", "codes": {key: code or None},
"operator_extension": str | None, "status_map": {"0": "available", ...}}. A tenant without it has the
ZenConnect set, and uses the default dial codes.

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
    "conference_access": ("exact",     None,   "7000"),   # 056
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
VM_BYTES_PER_S = 16000      # 057: mailbox limit in MB -> FreeSWITCH vm-disk-quota (seconds of 8 kHz 16-bit WAV)
VM_OPERATOR_META_KEY = "9"  # 057: *9 in the voicemail menu reaches the operator (9 alone while leaving a message)
CONF_FLAGS_RE = r"^(moderator|moderator\|endconf|wait-mod)$"
# Channel variables that would make a conference call out (mod_conference auto-outcall); the 7000 rooms
# never dial out, so they are cleared before joining.
CONF_OUTCALL_VARS = ("conference_auto_outcall_caller_id_name", "conference_auto_outcall_caller_id_number",
                     "conference_auto_outcall_timeout", "conference_auto_outcall_flags", "conference_auto_outcall_profile",
                     "conference_auto_outcall_prefix", "conference_auto_outcall_announce", "conference_auto_outcall_maxwait",
                     "conference_utils_auto_outcall_flags")


def a(s):
    return quoteattr(str(s))


def code_ok(key, kind, code):
    """048 pbx_feature_code_format_ok()."""
    if not isinstance(code, str):
        return False
    if kind == "separator":
        return re.fullmatch(r"\*{1,3}", code) is not None
    if key in ("voicemail_access", "operator", "conference_access"):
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


def vm_policy(t):
    """057 pbx_voicemail_policy of the tenant (pbx_provisioner.read_vm_policy), or None (no row: as before)."""
    p = t.get("vm_policy")
    return p if isinstance(p, dict) else None


def vm_quota_seconds(t):
    """FreeSWITCH vm-disk-quota for every mailbox of the tenant, or None."""
    p = vm_policy(t)
    try:
        mb = int(p["mailbox_limit_mb"]) if p else 0
    except (KeyError, TypeError, ValueError):
        return None
    return mb * 1024 * 1024 // VM_BYTES_PER_S if 10 <= mb <= 102400 else None


def vm_operator(t):
    """The extension voicemail callers can reach with 9 / *9, or None."""
    p = vm_policy(t)
    op = settings(t).get("operator_extension")
    if p and p.get("operator_transfer") and isinstance(op, str) and re.fullmatch(EXT_RE, op):
        return op
    return None


def directed_leg(t, ext):
    """Offer a tenant-specific pickup endpoint only while this bridge rings."""
    if "pickup_directed" not in codes(t):
        return ""
    return f",pickup/zcdir_{ext}@{t['sip_domain']}"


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
    op = vm_operator(t)
    meta = ""
    if op:
        # every voicemail of the company: 9 during the greeting goes to the operator (mod_voicemail reads
        # vm_operator_extension); in the mailbox menu *9 does (meta key, the menu has no operator key)
        out.append(f"""

    <!-- 057: voicemail callers reach the company operator {op} -->
    <extension name="zc_vm_operator" continue="true">
      <condition>
        <action application="set" data={a(f"vm_operator_extension={op} XML {dom}")}/>
      </condition>
    </extension>""")
        meta = f"""
        <action application="bind_meta_app" data={a(f"{VM_OPERATOR_META_KEY} a s transfer::{op} XML {dom}")}/>"""
    if "voicemail_access" in c:
        box = "${caller_id_number}"
        hd = ""
        if hotdesk_on(t):
            hd = f"""
      <condition field="${{zc_hd_user}}" expression="^({EXT_RE})$" break="on-true">
        <action application="answer"/>{meta}
        <action application="voicemail" data="check default {dom} $1"/>
      </condition>"""
        if hd:
            out.append(f"""

    <extension name="voicemail_check">
      <condition field="destination_number" expression="^{rx(c['voicemail_access'])}$"/>{hd}
      <condition>
        <action application="answer"/>{meta}
        <action application="voicemail" data="check default {dom} {box}"/>
      </condition>
    </extension>""")
        else:
            out.append(f"""

    <extension name="voicemail_check">
      <condition field="destination_number" expression="^{rx(c['voicemail_access'])}$">
        <action application="answer"/>{meta}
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
        <action application="set" data="zc_pick_target=$1" inline="true"/>
      </condition>
      <condition field="${{zc_caller_ext}}" expression="^{EXT_RE}$" break="on-true">
        <action application="set" data="zen_route=directed_pickup"/>
        <action application="pickup" data="zcdir_${{zc_pick_target}}@{dom}"/>
      </condition>
      <condition>
        <action application="hangup" data="CALL_REJECTED"/>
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


RUNTIME_FEATURES = ("status", "acd_login", "acd_logout", "hotdesk_login", "hotdesk_logout", "conference_join")


def conf_name_re(dom):
    return "^zcc-[0-9]{3,8}-" + re.escape(dom) + "$"


def conference_xml(dom, code):
    """056: the conference access number. Any caller of the company's dial plan (also from an IVR or a
    number routed here) keys the room and the PIN; pbx-control checks the PIN and sends the call on to
    zc_conference_enter with the conference name and the member flags it chose."""
    unset = "".join(f'\n        <action application="unset" data="{v}"/>' for v in CONF_OUTCALL_VARS)
    return f"""
    <!-- {code}: conference rooms. Room number and #, then PIN and # (organizer PIN required to start the room;
         participants wait for the organizer). pbx-control checks the PIN; rooms never dial out. -->
    <extension name="zc_fc_conference">
      <condition field="destination_number" expression="^{rx(code)}$">
        <action application="set" data="zen_route=conference_access"/>
        <action application="answer"/>
        <action application="sleep" data="500"/>
        <action application="read" data="3 8 {PROMPT_TONE} zc_conf_room 10000 #"/>
        <action application="read" data="0 10 {PROMPT_TONE} zc_conf_pin 10000 #"/>
        <action application="set" data="zc_feature_arg=${{zc_conf_room}}"/>
        <action application="set" data="zc_feature=conference_join"/>
        <action application="transfer" data="zc_feature XML {dom}"/>
      </condition>
    </extension>
    <extension name="zc_conference_enter">
      <condition field="destination_number" expression="^zc_conference_enter$"/>
      <condition field="${{zc_conf_flags}}" expression={a(CONF_FLAGS_RE)}/>
      <condition field="${{zc_conf_name}}" expression={a(conf_name_re(dom))}>
        <action application="set" data="zen_route=conference_${{zc_conf_role}}"/>{unset}
        <action application="conference" data="${{zc_conf_name}}@default+flags{{${{zc_conf_flags}}}}"/>
      </condition>
    </extension>"""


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

    conf = c.get("conference_access")
    if conf and not ("park_auto" in c and re.fullmatch(r"70[0-9]{2}", conf)):  # 048/056 refuse it; never shadow park
        out.append(conference_xml(dom, conf))

    if any(k in c for k in ("status", "acd_login", "acd_logout", "hotdesk", "conference_access")):
        out.append(f"""
    <!-- pbx-control acts on zc_feature (CUSTOM zc::feature), then sends the call to zc_feature_ok / _failed -->
    <extension name="zc_feature">
      <condition field="destination_number" expression="^zc_feature$"/>
      <condition field="${{zc_feature}}" expression="^({'|'.join(RUNTIME_FEATURES)})$">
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


# ----------------------------------------------------------------- spoken language (158)
# FreeSWITCH's own voicemail phrases and the two short system messages in Arabic. Order of choice:
#   a caller:         the language they picked in an IVR, the department's (033), the company's (158)
#   a mailbox owner:  the person's own (web_users.language, 023), the company's
# A company where nobody uses Arabic keeps its dial plan and directory exactly as they were.
SOUNDS_DIR = "/etc/freeswitch/zen/sounds"
SYSTEM_SOUNDS = {"voicemail/vm-not_available.wav": "not-available",
                 "ivr/ivr-call_cannot_be_completed_as_dialed.wav": "cannot-complete"}


def spoken(value):
    """'ar-SA' -> 'ar'; None for a language without recordings."""
    v = str(value or "").split("-")[0].lower()
    return v if v in ("en", "ar") else None


def callers_language(t, e):
    """What callers of extension e hear: its department's language when its departments agree on one."""
    have = {spoken(d.get("language")) for d in t.get("departments") or [] if e["ext"] in (d.get("members") or [])}
    return (have.pop() if len(have) == 1 else None) or spoken(t.get("language")) or "en"


def owner_language(t, e):
    return spoken(e.get("language")) or spoken(t.get("language")) or "en"


def uses_arabic(t):
    return "ar" in {spoken(x) for x in [t.get("language"), *(e.get("language") for e in t["extensions"]),
                                        *(d.get("language") for d in t.get("departments") or []),
                                        *(n.get("language") for n in t.get("ivr_numbers") or [])]}


def language_variables(t, e):
    """Directory variables of extension e, read back with ${user_data(...)} where a mailbox is known only at call time."""
    if not uses_arabic(t):
        return ""
    v = {"zc_lang_callers": callers_language(t, e), "zc_lang_owner": owner_language(t, e), "zc_timezone": e.get("time_zone") or ""}
    return "".join(f"""
            <variable name="{k}" value={a(x)}/>""" for k, x in v.items() if x)


def _first(*choices, guard=False):
    """An expression for the first of the values that is a language we have recordings for, else nothing (English).
    guard: only when the FreeSWITCH image reads zen/lang/*.xml, else its phrases would be silent."""
    head = "1/" if guard else ""
    data = ("${zen_languages}/" if guard else "") + "/".join(choices)
    pattern = "|".join("^" + head + "[^/]*/" * i + "(ar|en)" for i in range(len(choices)))
    return "${regex(m:~" + data + "~" + pattern + "~" + "".join(f"%{i + 1}" for i in range(len(choices))) + "~n)}"


def spoken_language(t, xml):
    """Sets the language before every voicemail and picks the recording of the system messages (render.dialplan_xml)."""
    if not uses_arabic(t):
        return xml
    dom, company = t["sip_domain"], spoken(t.get("language")) or "en"
    chosen = "${zc_ivr_language}"

    def of_box(box, what):
        return f"${{user_data({box}@{dom} var {what})}}"

    def put(k, v):
        return f"""<action application="set" data={a(f"{k}={v}")}/>
        """

    def deposit(m):
        return put("default_language", _first(chosen, of_box(m[2], "zc_lang_callers"), company, guard=True)) + m[0]

    def check(m):
        return put("default_language", _first(of_box(m[1], "zc_lang_owner"), company, guard=True)) \
            + put("timezone", of_box(m[1], "zc_timezone")) + m[0]

    box = r'(\$1|\$\{caller_id_number\}|[0-9]{3,6})'
    d = re.escape(dom)
    xml = re.sub(rf'<action application="(voicemail" data="default |lua" data="/etc/freeswitch/zen/vm_deposit\.lua ){d} {box}[ "][^>]*/>', deposit, xml)
    xml = re.sub(rf'<action application="voicemail" data="check default {d} {box}"/>', check, xml)
    for old, name in SYSTEM_SOUNDS.items():
        xml = xml.replace(f'application="playback" data="{old}"',
                          "application=\"playback\" data=" + a(f"{SOUNDS_DIR}/{_first(chosen, company)}/system/{name}.wav"))
    return xml
