"""Supervisor listen, whisper and barge on a live call (ADR 0060).

web-admin decides who may join which call, writes the audit record and then asks here. This module only carries it
out: it rings the supervisor's own phone and, when they answer, attaches it to the AGENT's leg with FreeSWITCH's
eavesdrop:

  listen   hears both sides, nobody hears the supervisor
  whisper  the agent hears the supervisor, the customer does not (so the call recording does not either)
  barge    both hear the supervisor

The supervisor's leg is tied to that agent's leg, not to the customer's: when the agent leaves the call the
supervisor is off it too. Keys pressed on the supervisor's phone do nothing (eavesdrop_enable_dtmf=false), so the
mode changes only through a command, which web-admin has recorded first. While a payment pause (pci_pause) holds the
call the supervisor hears silence.

A supervisor can have several registered phones (desk phone, browser, mobile). All of them ring, each on a channel of
its own, and the result of the originate job names the one that answered: only that one is attached.

Commands (request/reply): zc.<tid>.call.cmd.monitor | monitor_stop | monitor_list.
Event (core NATS, nothing replays it): zc.<tid>.monitor.leg {monitor_id, call_id, state, mode, reason}. It is not a
call.* event on purpose: agents' screens and other services follow those, and whether the agent is told is the
company's choice.
"""
import asyncio
import json
import logging
import re

log = logging.getLogger("pbx-control")
MODES = ("listen", "whisper", "barge")
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
EXT_RE = re.compile(r"^[0-9]{3,6}$")
RING_S = 20
JOB_LATE_S = 2          # after an answer the originate result follows at once, unless the event socket was lost
TAG = "zcmon"           # presence_data of the supervisor's leg, so the legs are found again after a restart
SILENCE = "playback:silence_stream://-1"
NOTICE_TONE = "tone_stream://%(180,120,880);%(180,0,880)"  # two short beeps to the agent, when the agent is told
# FreeSWITCH mixes the listener's voice into what the target HEARS (whisper_bleg) and/or into what the target SAYS
# (whisper_aleg), which is what the customer hears. The target is always the agent's leg.
FLAGS = {"listen": ("false", "false"), "whisper": ("false", "true"), "barge": ("true", "true")}
CAUSES = {"USER_NOT_REGISTERED": "unregistered", "SUBSCRIBER_ABSENT": "unregistered", "USER_BUSY": "busy",
          "NO_ANSWER": "no_answer", "NO_USER_RESPONSE": "no_answer", "ALLOTTED_TIMEOUT": "no_answer",
          "ORIGINATOR_CANCEL": "stopped", "CALL_REJECTED": "rejected"}
CODECS = {"8000": "PCMA:PCMU", "16000": "G722:PCMA:PCMU", "48000": "OPUS:PCMA:PCMU"}


def refuse(code, message):
    return {"ok": False, "code": code, "message": message}


class Monitors:
    def __init__(self, ctl):
        self.ctl = ctl
        # monitor_id -> {tid, call_id, target, legs, leg, supervisor, agent, mode, state, silent, job, done}
        # legs: the supervisor's phones still on this session; leg: the one that answered; job: its originate still runs
        self.live = {}
        self.gone = set()     # sessions that ended while their originate still runs: a phone that turns up is hung up
        self.adopted = False  # legs left by an earlier run of this service were looked for

    # --- commands
    async def start(self, tid, req):
        """Join a call, or change the mode of a session that is already on it (same monitor_id)."""
        mid, call_id = str(req.get("monitor_id") or ""), req.get("call_id")
        sup, agent = str(req.get("supervisor_extension") or ""), str(req.get("agent_extension") or "")
        mode = req.get("mode")
        if not UUID_RE.match(mid) or not EXT_RE.match(sup) or not EXT_RE.match(agent) or mode not in MODES:
            return refuse("invalid", "monitor_id, supervisor_extension, agent_extension and a mode are required")
        await self.adopt()
        m = self.live.get(mid)
        if m:
            if m["tid"] != tid or m["call_id"] != call_id:
                return refuse("invalid", "monitor_id belongs to another call")
            return await self.change(mid, m, mode)
        ctl = self.ctl
        err = await ctl.check_call(tid, call_id)
        if err:
            return err
        parties = await ctl.call_parties(tid, call_id)
        if agent not in parties:
            return refuse("agent_left", "the agent is not on this call")
        if sup in parties:
            return refuse("own_call", "the supervisor is on this call")
        if await ctl.getvar(call_id, "zc_pci_paused") == "true":
            return refuse("payment", "a payment is being taken on this call")
        dom = ctl.domain(tid)
        target = await self.agent_leg(call_id, agent)
        if not target:
            return refuse("agent_left", "the agent's phone is not on this call")
        if not dom or not ctl.is_user(dom, sup):
            return refuse("unknown_extension", "supervisor_extension is not an extension of this company")
        for other_id, other in list(self.live.items()):  # one call at a time per supervisor
            if other["tid"] == tid and other["supervisor"] == sup:
                await self.end(other_id, other, "replaced")
        if await ctl.busy(sup, dom):
            return refuse("busy", "the supervisor is on another call")
        # Eavesdrop writes to the listener at the target's rate and paces by it: with an 8 kHz agent leg an Opus
        # phone got a third of the audio. So the supervisor's phone is offered the target's rate only.
        rate = await ctl.getvar(target, "read_rate")
        codecs = CODECS.get(rate or "", CODECS["8000"])
        m = {"tid": tid, "call_id": call_id, "target": target, "legs": set(), "leg": None, "job": True, "supervisor": sup,
             "agent": agent, "mode": mode, "state": "ringing", "silent": False, "notify": req.get("notify_agent") is True,
             "done": asyncio.get_running_loop().create_future()}
        self.live[mid] = m
        self.gone.discard(mid)
        label = f"{mode.capitalize()}: {agent}"
        aleg, bleg = FLAGS[mode]
        # No origination_uuid: user/ would give it to every phone, and FreeSWITCH then rings only the first.
        vars_ = (f"originate_timeout={RING_S},ignore_early_media=true,process_cdr=false,"
                 f"zc_tenant_id={tid},zc_monitor_id={mid},zc_monitor_call={call_id},zc_monitor_target={target},"
                 f"zc_monitor_mode={mode},zc_monitor_sup={sup},zc_monitor_agent={agent},zc_monitor_notify={str(m['notify']).lower()},"
                 f"absolute_codec_string=^^:{codecs},"
                 f"presence_data={TAG}:{mid},eavesdrop_enable_dtmf=false,"
                 f"eavesdrop_whisper_aleg={aleg},eavesdrop_whisper_bleg={bleg},"
                 f"origination_caller_id_number={agent},origination_caller_id_name='{label}',"
                 # the supervisor has just clicked: phones that can, answer at once
                 f"sip_h_Call-Info=<sip:{ctl.sip_ip}>;answer-after=0,sip_h_Alert-Info=<http://127.0.0.1>;info=alert-autoanswer")
        try:
            job = await ctl.esl.bgapi(f"originate {{{vars_}}}user/{sup}@{dom} &eavesdrop({target})")
        except BaseException:
            self.live.pop(mid, None)
            self.gone.discard(mid)
            raise
        watch = asyncio.create_task(self.watch(mid, m, job))
        # A phone that cannot be reached fails within a moment; a ringing one is reported by events.
        await asyncio.wait({watch, m["done"]}, timeout=1.5, return_when=asyncio.FIRST_COMPLETED)
        if m["state"] == "ended":
            return refuse(m["reason"], "the supervisor's phone could not be reached")
        return {"ok": True, "monitor_id": mid, "state": m["state"], "mode": mode}

    async def stop(self, tid, req):
        await self.adopt()
        mid = str(req.get("monitor_id") or "")
        m = self.live.get(mid)
        if not m:
            return {"ok": True, "already": True}
        if m["tid"] != tid:
            return refuse("tenant_mismatch", "session belongs to another company")
        await self.end(mid, m, "stopped")
        return {"ok": True}

    async def list(self, tid, _req):
        """The sessions that really exist, so the console can close records whose end it did not hear."""
        await self.adopt()
        return {"ok": True, "monitors": [{"monitor_id": k, "call_id": m["call_id"], "state": m["state"], "mode": m["mode"]}
                                         for k, m in self.live.items() if m["tid"] == tid]}

    # --- the call
    async def agent_leg(self, call_id, agent):
        """The leg of the agent's phone: the queue's agent leg, the call itself when the agent placed it, or the
        leg the call is bridged to."""
        ctl = self.ctl
        for leg_id, leg in ctl.agent_legs.items():
            # An agent with several phones can have one entry per phone, all sharing one record: "winner" is the
            # phone that answered. The others stay until their hangup arrives, and must never be listened to.
            if leg["call_id"] == call_id and leg.get("joined") and leg["extension"] == agent and leg.get("winner", leg_id) == leg_id:
                return leg_id
        call = ctl.calls.get(call_id)
        placed_by = call.extensions[0] if call and call.direction != "inbound" and not call.dial and call.extensions else \
            None if call else await ctl.getvar(call_id, "zc_from_extension") or await ctl.getvar(call_id, "zc_caller_ext")
        if placed_by == agent:
            return call_id
        for peer in (ctl.bridged_to.get(call_id), await ctl.getvar(call_id, "bridge_uuid"), await ctl.getvar(call_id, "signal_bond")):
            if peer and UUID_RE.match(peer) and await ctl.alive(peer):
                return peer
        return None

    async def change(self, mid, m, mode):
        if m["state"] == "ended":
            return refuse("call_gone", "the session has ended")
        if m["mode"] == mode:
            return {"ok": True, "monitor_id": mid, "state": m["state"], "mode": mode, "already": True}
        if m["state"] != "active":
            return refuse("not_answered", "the supervisor's phone has not answered yet")
        if m["silent"]:
            return refuse("payment", "a payment is being taken on this call")
        before, m["mode"] = m["mode"], mode
        if not await self.attach(m):
            m["mode"] = before
            return refuse("failed", "the phone system refused")
        await self.ctl.esl.api(f"uuid_setvar {m['leg']} zc_monitor_mode {mode}")
        await self.publish(mid, m)
        return {"ok": True, "monitor_id": mid, "state": m["state"], "mode": mode}

    async def attach(self, m):
        """(Re)start eavesdrop on the supervisor's leg with the flags of its mode."""
        api = self.ctl.esl.api
        for var, val in zip(("eavesdrop_whisper_aleg", "eavesdrop_whisper_bleg"), FLAGS[m["mode"]]):
            if not (await api(f"uuid_setvar {m['leg']} {var} {val}")).startswith("+OK"):
                return False
        return (await api(f"uuid_transfer {m['leg']} eavesdrop:{m['target']} inline")).startswith("+OK")

    async def payment(self, call_id, pause):
        """A payment pause took or released the call: the supervisor must not hear card details, or speak then."""
        await self.adopt()
        for mid, m in list(self.live.items()):
            if m["call_id"] != call_id or m["silent"] == pause:
                continue
            m["silent"] = pause
            if m["state"] != "active":
                if pause:  # still ringing: it would attach when answered
                    await self.end(mid, m, "payment")
                continue
            ok = (await self.ctl.esl.api(f"uuid_transfer {m['leg']} {SILENCE} inline")).startswith("+OK") if pause else await self.attach(m)
            if not ok:
                await self.end(mid, m, "payment" if pause else "failed")
                continue
            await self.publish(mid, m)

    # --- events of the supervisor's leg (every event that carries variable_zc_monitor_id)
    async def on_leg(self, e, name):
        mid = e.get("variable_zc_monitor_id")
        m = self.live.get(mid)
        if not m:
            if mid in self.gone and name != "CHANNEL_HANGUP_COMPLETE" and e.get("Unique-ID"):
                await self.ctl.esl.api(f"uuid_kill {e['Unique-ID']} ORIGINATOR_CANCEL")
            return
        leg = e.get("Unique-ID")
        try:
            if name == "CHANNEL_HANGUP_COMPLETE":
                m["legs"].discard(leg)
                cause = e.get("Hangup-Cause") or ""
                if m["state"] == "ringing":
                    if not m["job"] and not m["legs"]:  # found after a restart: no job will tell
                        await self.finished(mid, m, CAUSES.get(cause, "no_answer"))
                elif leg == m["leg"]:
                    gone = not await self.ctl.alive(m["target"])  # eavesdrop can end just before the hangup event
                    await self.finished(mid, m, "call_ended" if gone else "hung_up")
            elif m["state"] == "ringing" and leg:
                m["legs"].add(leg)
                if name == "CHANNEL_ANSWER":
                    m["picked_up"] = leg
                    if m["job"]:
                        await asyncio.sleep(JOB_LATE_S)
                    if m["picked_up"] == leg and leg in m["legs"]:
                        await self.answered(mid, m, leg)
        except Exception as ex:  # noqa: BLE001
            log.error("monitor leg event failed: %s", ex)

    async def watch(self, mid, m, job):
        """The originate names the phone that answered, or says why none did."""
        try:
            res = str(await asyncio.wait_for(asyncio.shield(job), RING_S + 10))
        except Exception:  # noqa: BLE001  (the event socket was lost meanwhile: the result never comes)
            res = "-ERR NO_ANSWER"
        m["job"] = False
        leg = res[4:].strip() if res.startswith("+OK ") else ""
        leg = leg if UUID_RE.match(leg) else ""
        if self.live.get(mid) is not m:
            self.gone.discard(mid)
            if leg:  # answered in the moment it was withdrawn
                await self.ctl.esl.api(f"uuid_kill {leg} ORIGINATOR_CANCEL")
        elif leg:
            await self.answered(mid, m, leg)
        elif m["state"] == "ringing":
            await self.end(mid, m, CAUSES.get(res.replace("-ERR", "").strip(), "no_answer"))

    async def answered(self, mid, m, leg):
        """The supervisor picked up this phone. FreeSWITCH hangs up the others."""
        if self.live.get(mid) is not m or m["state"] != "ringing":
            return
        m["state"], m["leg"], m["legs"] = "active", leg, {leg}
        try:
            if not await self.ctl.alive(leg):  # hung up again before the job's result came
                await self.finished(mid, m, "hung_up")
                return
            if m["silent"] or await self.ctl.getvar(m["call_id"], "zc_pci_paused") == "true":
                await self.end(mid, m, "payment")
                return
            await self.publish(mid, m)
            if m["notify"]:
                await self.ctl.esl.api(f"uuid_displace {m['target']} start {NOTICE_TONE} 0 mux")
        except Exception as ex:  # noqa: BLE001
            log.error("monitor answer failed: %s", ex)

    def target_gone(self, leg):
        """The agent's leg hung up. Eavesdrop ends by itself, but a supervisor hearing silence would stay on it."""
        for mid, m in list(self.live.items()):
            if m["target"] == leg:
                asyncio.create_task(self.end(mid, m, "call_ended"))

    async def end(self, mid, m, reason):
        if m["job"]:
            self.gone.add(mid)
        cause = "ORIGINATOR_CANCEL" if m["state"] == "ringing" else "NORMAL_CLEARING"
        for leg in list(m["legs"]):
            await self.ctl.esl.api(f"uuid_kill {leg} {cause}")
        await self.finished(mid, m, reason)

    async def finished(self, mid, m, reason):
        if self.live.pop(mid, None) is None:
            return  # said already
        m["state"], m["reason"] = "ended", reason
        if not m["done"].done():
            m["done"].set_result(True)
        await self.publish(mid, m, reason)

    async def publish(self, mid, m, reason=None):
        d = {"monitor_id": mid, "call_id": m["call_id"], "state": "paused" if m["silent"] and m["state"] == "active" else m["state"],
             "mode": m["mode"]}
        if reason:
            d["reason"] = reason
        log.info("monitor %s on %s: %s %s%s", mid, m["call_id"], d["state"], m["mode"], f" ({reason})" if reason else "")
        try:
            await self.ctl.publish_core(m["tid"], "monitor", "leg", d, f"monitor/{mid}")
        except Exception as ex:  # noqa: BLE001  (web-admin asks monitor_list and closes what is gone)
            log.warning("monitor event not sent: %s", type(ex).__name__)

    # --- a restart of this service: the supervisor's legs live on in FreeSWITCH
    async def adopt(self):
        if self.adopted:
            return
        out = await self.ctl.esl.api("show channels as json")
        try:
            rows = json.loads(out).get("rows") or []
        except (ValueError, AttributeError):
            return  # asked again with the next command
        self.adopted = True
        get = self.ctl.getvar
        for r in rows:
            tag, _, mid = (r.get("presence_data") or "").partition(":")
            leg = r.get("uuid") or ""
            if tag != TAG or not UUID_RE.match(mid) or not UUID_RE.match(leg):
                continue
            state = "active" if r.get("callstate") in ("ACTIVE", "HELD", "UNHELD") else "ringing"
            m = self.live.get(mid)
            if m:  # another phone of the same supervisor, all still ringing or one just answered
                m["legs"].add(leg)
                if state == "active" and m["state"] == "ringing":
                    m["state"], m["leg"] = state, leg
                continue
            v = {k: await get(leg, f"zc_monitor_{k}") for k in ("call", "target", "mode", "sup", "agent")}
            tid = await get(leg, "zc_tenant_id")
            if not tid or not all(v.values()) or v["mode"] not in MODES:
                await self.ctl.esl.api(f"uuid_kill {leg} NORMAL_CLEARING")  # nobody can say what it is: off the call
                continue
            self.live[mid] = {"tid": tid, "call_id": v["call"], "target": v["target"], "legs": {leg}, "job": False,
                              "leg": leg if state == "active" else None, "supervisor": v["sup"],
                              "agent": v["agent"], "mode": v["mode"], "notify": False,
                              "state": state,
                              "silent": await get(v["call"], "zc_pci_paused") == "true",
                              "done": asyncio.get_running_loop().create_future()}
            log.info("monitor %s found again on %s", mid, v["call"])
