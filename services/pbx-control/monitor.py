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

Nothing is heard before it is allowed: a phone that answers is parked in silence, and is attached only when FreeSWITCH
has confirmed that no payment is being taken and has played the notice to an agent who must be told. Whatever cannot
be confirmed (a refusal, a timeout, a lost event socket) ends the session, never the customer's call. A phone whose
hangup is not confirmed is kept in self.stopping and hung up again until FreeSWITCH answers.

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
RETRY_S = 3             # between attempts to hang up a phone, or to compare with FreeSWITCH, that got no answer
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
        # monitor_id -> {tid, call_id, target, legs, leg, supervisor, agent, mode, state, pause, silent, job, done}
        # state: ringing, joining (answered, parked, being checked), active. legs: the supervisor's phones still on this
        # session; leg: the one that answered. job: its originate still runs. pause: a payment holds the call; silent:
        # FreeSWITCH has confirmed that the supervisor hears nothing.
        self.live = {}
        self.stopping = {}    # leg -> call_id (None: not known): supervisors' phones whose hangup is not confirmed
        self.adopted = False  # legs left by an earlier run of this service were looked for
        self.adopting = asyncio.Lock()
        self.sockets = 0      # event sockets so far

    # --- commands
    async def start(self, tid, req):
        """Join a call, or change the mode of a session that is already on it (same monitor_id)."""
        mid, call_id = str(req.get("monitor_id") or ""), req.get("call_id")
        sup, agent = str(req.get("supervisor_extension") or ""), str(req.get("agent_extension") or "")
        mode = req.get("mode")
        if not UUID_RE.match(mid) or not EXT_RE.match(sup) or not EXT_RE.match(agent) or mode not in MODES:
            return refuse("invalid", "monitor_id, supervisor_extension, agent_extension and a mode are required")
        if not await self.adopt():
            return refuse("failed", "the phone system does not say who is on this call")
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
             "agent": agent, "mode": mode, "state": "ringing", "pause": False, "silent": False, "notify": req.get("notify_agent") is True,
             "done": asyncio.get_running_loop().create_future()}
        self.live[mid] = m
        label = f"{mode.capitalize()}: {agent}"
        # No origination_uuid: user/ would give it to every phone, and FreeSWITCH then rings only the first.
        vars_ = (f"originate_timeout={RING_S},ignore_early_media=true,process_cdr=false,"
                 f"zc_tenant_id={tid},zc_monitor_id={mid},zc_monitor_call={call_id},zc_monitor_target={target},"
                 f"zc_monitor_mode={mode},zc_monitor_sup={sup},zc_monitor_agent={agent},zc_monitor_notify={str(m['notify']).lower()},"
                 f"absolute_codec_string=^^:{codecs},"
                 f"presence_data={TAG}:{mid},eavesdrop_enable_dtmf=false,"
                 f"origination_caller_id_number={agent},origination_caller_id_name='{label}',"
                 # the supervisor has just clicked: phones that can, answer at once
                 f"sip_h_Call-Info=<sip:{ctl.sip_ip}>;answer-after=0,sip_h_Alert-Info=<http://127.0.0.1>;info=alert-autoanswer")
        try:
            job = await ctl.esl.bgapi(f"originate {{{vars_}}}user/{sup}@{dom} &park()")
        except Exception as ex:  # noqa: BLE001  (it may have been carried out: on_leg hangs up what turns up)
            log.error("monitor %s: no answer to the originate: %s", mid, type(ex).__name__)
            await self.end(mid, m, "failed")
            return refuse("failed", "the phone system did not answer")
        watch = asyncio.create_task(self.watch(mid, m, job))
        # A phone that cannot be reached fails within a moment; a ringing one is reported by events.
        await asyncio.wait({watch, m["done"]}, timeout=1.5, return_when=asyncio.FIRST_COMPLETED)
        if m["state"] == "ended":
            return refuse(m["reason"], "the supervisor's phone could not be reached")
        return {"ok": True, "monitor_id": mid, "state": m["state"], "mode": mode}

    async def stop(self, tid, req):
        if not await self.adopt():
            return refuse("failed", "the phone system does not say who is on this call")
        mid = str(req.get("monitor_id") or "")
        m = self.live.get(mid)
        if not m:
            return {"ok": True, "already": True}
        if m["tid"] != tid:
            return refuse("tenant_mismatch", "session belongs to another company")
        if not await self.end(mid, m, "stopped"):
            return refuse("failed", "the hangup of the supervisor's phone is not confirmed; it is tried again")
        return {"ok": True}

    async def list(self, tid, _req):
        """The sessions that really exist, so the console can close records whose end it did not hear."""
        if not await self.adopt():
            return refuse("failed", "the phone system does not say who is on this call")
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
        if m["mode"] == mode:
            return {"ok": True, "monitor_id": mid, "state": m["state"], "mode": mode, "already": True}
        if m["state"] != "active":
            return refuse("not_answered", "the supervisor's phone has not answered yet")
        if m["pause"] or m["silent"]:
            return refuse("payment", "a payment is being taken on this call")
        before, m["mode"] = m["mode"], mode
        try:
            ok = await self.attach(m)
            if ok:
                await self.must(f"uuid_setvar {m['leg']} zc_monitor_mode {mode}")
        except Exception as ex:  # noqa: BLE001  (nobody knows in which mode the supervisor is now)
            log.error("monitor %s: change to %s not confirmed: %s", mid, mode, type(ex).__name__)
            await self.end(mid, m, "failed")
            return refuse("failed", "the phone system did not confirm the change, so the supervisor is off the call")
        if self.live.get(mid) is not m:
            return refuse("call_gone", "the session has ended")
        if not ok:
            m["mode"] = before
            return refuse("payment", "a payment is being taken on this call") if m["pause"] else refuse("failed", "the phone system refused")
        await self.publish(mid, m)
        return {"ok": True, "monitor_id": mid, "state": m["state"], "mode": mode}

    async def must(self, cmd):
        out = await self.ctl.esl.api(cmd)
        if not out.startswith("+OK"):
            raise RuntimeError(f"{cmd.split(' ', 1)[0]} refused")

    async def attach(self, m):
        """(Re)start eavesdrop on the supervisor's leg with the flags of its mode. Raises when that is not known."""
        api = self.ctl.esl.api
        for var, val in zip(("eavesdrop_whisper_aleg", "eavesdrop_whisper_bleg"), FLAGS[m["mode"]]):
            if not (await api(f"uuid_setvar {m['leg']} {var} {val}")).startswith("+OK"):
                return False
        if m["pause"] or m["state"] == "ended":  # meanwhile. Commands are carried out in order: a later pause comes after this
            return False
        return (await api(f"uuid_transfer {m['leg']} eavesdrop:{m['target']} inline")).startswith("+OK")

    async def payment(self, call_id, pause, tid=None):
        """A payment pause took or released the call: the supervisor must not hear card details, or speak then.

        Never raises, so the pause goes on to the recording. False: a supervisor may still hear the call."""
        known = await self.adopt()
        for mid, m in list(self.live.items()):
            if m["call_id"] != call_id or tid not in (None, m["tid"]) or not (pause or m["pause"] or m["silent"]):
                continue
            said, m["pause"] = m["silent"], pause
            if m["state"] != "active":
                if pause:  # it would attach when answered
                    await self.end(mid, m, "payment")
                continue
            try:
                if pause:  # also when it is silent already: a repeated pause makes sure
                    await self.must(f"uuid_transfer {m['leg']} {SILENCE} inline")
                elif not await self.attach(m):
                    if m["pause"]:
                        continue  # paused again meanwhile
                    raise RuntimeError("eavesdrop refused")
                m["silent"] = pause
            except Exception as ex:  # noqa: BLE001
                log.error("monitor %s: payment %s not confirmed: %s", mid, "pause" if pause else "resume", ex or type(ex).__name__)
                await self.end(mid, m, "payment" if pause else "failed")
                continue
            if said != pause and self.live.get(mid) is m:
                await self.publish(mid, m)
        return known and not any(c in (None, call_id) for c in self.stopping.values())

    # --- events of the supervisor's leg (every event that carries variable_zc_monitor_id)
    async def on_leg(self, e, name):
        mid, leg = e.get("variable_zc_monitor_id"), e.get("Unique-ID")
        if not self.adopted:
            await self.adopt()
        m = self.live.get(mid)
        if not m:  # its session has ended, or never began: nobody may be on a call without one
            if name != "CHANNEL_HANGUP_COMPLETE" and self.adopted and leg and leg not in self.stopping:
                await self.hang_up(leg, e.get("variable_zc_monitor_call"), "ORIGINATOR_CANCEL")
            return
        if name == "CHANNEL_HANGUP_COMPLETE":
            m["legs"].discard(leg)
            if m["state"] == "ringing":
                if not m["job"] and not m["legs"]:  # found after a restart: no job will tell
                    await self.end(mid, m, CAUSES.get(e.get("Hangup-Cause") or "", "no_answer"))
            elif leg == m["leg"]:
                try:
                    gone = not await self.ctl.alive(m["target"])  # eavesdrop can end just before the hangup event
                except Exception:  # noqa: BLE001
                    gone = False
                await self.end(mid, m, "call_ended" if gone else "hung_up")
        elif m["state"] == "ringing" and leg:
            m["legs"].add(leg)
            if name == "CHANNEL_ANSWER":
                m["picked_up"] = leg
                if m["job"]:
                    await asyncio.sleep(JOB_LATE_S)
                if m["picked_up"] == leg and leg in m["legs"]:
                    await self.answered(mid, m, leg)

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
            if leg:  # answered in the moment it was withdrawn
                await self.hang_up(leg, m["call_id"], "ORIGINATOR_CANCEL")
        elif leg:
            await self.answered(mid, m, leg)
        elif m["state"] == "ringing":
            await self.end(mid, m, CAUSES.get(res.replace("-ERR", "").strip(), "no_answer"))

    async def answered(self, mid, m, leg):
        """The supervisor picked up this phone (FreeSWITCH hangs up the others). It is parked and hears nothing yet."""
        if self.live.get(mid) is not m or m["state"] != "ringing":
            return
        m["state"], m["leg"], m["legs"] = "joining", leg, {leg}
        why = None
        try:
            if not await self.ctl.alive(leg):  # hung up again before the job's result came
                why = "hung_up"
            elif await self.ctl.getvar(m["call_id"], "zc_pci_paused") == "true":
                why = "payment"
            elif not await self.ctl.alive(m["call_id"]):  # so "not paused" meant only that there is no such call
                why = "call_ended"
            else:
                if m["notify"]:
                    await self.must(f"uuid_displace {m['target']} start {NOTICE_TONE} 0 mux")
                if self.live.get(mid) is not m:
                    return  # ended meanwhile, by a payment or by the agent leaving
                if not await self.attach(m):
                    raise RuntimeError("eavesdrop refused")
                await self.must(f"uuid_setvar {leg} zc_monitor_checked true")
        except Exception as ex:  # noqa: BLE001
            log.error("monitor %s: joining not confirmed: %s", mid, ex or type(ex).__name__)
            why = "failed"
        if why:
            await self.end(mid, m, why)
        elif self.live.get(mid) is m:
            m["state"] = "active"
            if not await self.publish(mid, m):  # neither the record nor the agent's screen would show it
                await self.end(mid, m, "failed")

    def target_gone(self, leg):
        """The agent's leg hung up. Eavesdrop ends by itself, but a supervisor hearing silence would stay on it."""
        for mid, m in list(self.live.items()):
            if m["target"] == leg:
                asyncio.create_task(self.end(mid, m, "call_ended"))

    async def end(self, mid, m, reason):
        """End a session once: the state goes first, so that no failure can leave it open. Never raises.

        False: a phone may still be on the call; it is hung up again until FreeSWITCH confirms it."""
        if self.live.get(mid) is not m:
            return not m["legs"] & self.stopping.keys()
        del self.live[mid]
        cause = "ORIGINATOR_CANCEL" if m["state"] == "ringing" else "NORMAL_CLEARING"
        m["state"], m["reason"] = "ended", reason
        if not m["done"].done():
            m["done"].set_result(True)
        off = [await self.hang_up(leg, m["call_id"], cause) for leg in list(m["legs"])]
        await self.publish(mid, m, reason)
        return all(off)

    async def hang_up(self, leg, call_id, cause="NORMAL_CLEARING"):
        """Hang up a supervisor's phone. Without an answer from FreeSWITCH it is tried again, for as long as it takes."""
        self.stopping[leg] = call_id
        if await self.killed(leg, cause):
            return True
        asyncio.create_task(self.hang_up_again(leg, cause))
        return False

    async def killed(self, leg, cause):
        try:
            await self.ctl.esl.api(f"uuid_kill {leg} {cause}")  # -ERR: there is no such channel any more
        except Exception as ex:  # noqa: BLE001
            log.error("supervisor's phone %s: hangup not confirmed: %s", leg, type(ex).__name__)
            return False
        self.stopping.pop(leg, None)
        return True

    async def hang_up_again(self, leg, cause):
        while leg in self.stopping:
            await asyncio.sleep(RETRY_S)
            if leg not in self.stopping or await self.killed(leg, cause):
                return

    async def publish(self, mid, m, reason=None):
        d = {"monitor_id": mid, "call_id": m["call_id"], "state": "paused" if m["silent"] and m["state"] == "active" else m["state"],
             "mode": m["mode"]}
        if reason:
            d["reason"] = reason
        log.info("monitor %s on %s: %s %s%s", mid, m["call_id"], d["state"], m["mode"], f" ({reason})" if reason else "")
        try:
            await self.ctl.publish_core(m["tid"], "monitor", "leg", d, f"monitor/{mid}")
            return True
        except Exception as ex:  # noqa: BLE001  (web-admin asks monitor_list and closes what is gone)
            log.warning("monitor event not sent: %s", type(ex).__name__)
            return False

    # --- a restart of this service, or a new event socket: the supervisors' legs live on in FreeSWITCH
    async def channels(self):
        """[(leg, monitor_id or None, answered)] of every channel. Raises when FreeSWITCH does not say."""
        rows = json.loads(await self.ctl.esl.api("show channels as json")).get("rows") or []
        out = []
        for r in rows:
            tag, _, mid = (r.get("presence_data") or "").partition(":")
            if UUID_RE.match(r.get("uuid") or ""):
                out.append((r["uuid"], mid if tag == TAG and UUID_RE.match(mid) else None, r.get("callstate") in ("ACTIVE", "HELD", "UNHELD")))
        return out

    async def adopt(self):
        """Find the sessions of an earlier run, once. False: FreeSWITCH did not say, so there may be unknown ones."""
        if self.adopted:
            return True
        async with self.adopting:
            if self.adopted:
                return True
            try:
                rows = await self.channels()
            except Exception as ex:  # noqa: BLE001
                log.error("supervisors on calls are not known: %s", type(ex).__name__)
                return False
            for leg, mid, up in rows:
                if mid:
                    try:
                        ok = await self.adopt_leg(leg, mid, up)
                    except Exception as ex:  # noqa: BLE001
                        log.error("supervisor's phone %s could not be checked: %s", leg, type(ex).__name__)
                        ok = False
                    if not ok:  # nobody can say what it is, or whether it may listen: off the call
                        await self.hang_up(leg, None)
            self.adopted = True
            return True

    async def adopt_leg(self, leg, mid, up):
        get = self.ctl.getvar
        m = self.live.get(mid)
        if m:  # another phone of the same supervisor; of these, only ringing ones can be more than one
            if up or m["state"] != "ringing":
                return False
            m["legs"].add(leg)
            return True
        v = {k: await get(leg, f"zc_monitor_{k}") for k in ("call", "target", "mode", "sup", "agent", "notify")}
        tid = await get(leg, "zc_tenant_id")
        if not tid or not all(v.values()) or v["mode"] not in MODES:
            return False
        if up and await get(leg, "zc_monitor_checked") != "true":
            return False  # the restart came between the answer and the checks
        paused = await get(v["call"], "zc_pci_paused") == "true"
        if up and paused:
            await self.must(f"uuid_transfer {leg} {SILENCE} inline")
        elif paused:
            return False
        self.live[mid] = {"tid": tid, "call_id": v["call"], "target": v["target"], "legs": {leg}, "job": False,
                          "leg": leg if up else None, "supervisor": v["sup"], "agent": v["agent"], "mode": v["mode"],
                          "notify": v["notify"] == "true", "state": "active" if up else "ringing", "pause": paused, "silent": paused,
                          "done": asyncio.get_running_loop().create_future()}
        log.info("monitor %s found again on %s", mid, v["call"])
        return True

    def connected(self):
        """The event socket is up, perhaps after a loss in which events and job results were missed."""
        self.sockets += 1
        asyncio.create_task(self.reconcile(dict(self.live), self.sockets))

    async def reconcile(self, before, socket):
        """Compare the sessions from before the loss with FreeSWITCH. Those that began since then are not judged."""
        while not await self.adopt():
            await asyncio.sleep(RETRY_S)
        while True:
            try:
                rows = await self.channels()
                if socket == self.sockets:
                    break
            except Exception as ex:  # noqa: BLE001
                log.error("supervisors on calls could not be compared: %s", type(ex).__name__)
                await asyncio.sleep(RETRY_S)
            if socket != self.sockets:
                return  # lost again: the next connection compares
        there = {leg for leg, _, _ in rows}
        for leg, mid, _ in rows:
            if mid and mid not in self.live and leg not in self.stopping:
                await self.hang_up(leg, None)
        for mid, m in before.items():
            if self.live.get(mid) is not m:
                continue
            m["job"] = False  # its result was lost with the socket
            legs = {leg: up for leg, x, up in rows if x == mid}
            if m["target"] not in there:
                m["legs"] |= legs.keys()
                await self.end(mid, m, "call_ended")
            elif m["state"] == "ringing":
                m["legs"] = set(legs)
                up = next((leg for leg, x in legs.items() if x), None)
                if up:
                    await self.answered(mid, m, up)
                elif not legs:
                    await self.end(mid, m, "no_answer")
            elif m["leg"] not in there:
                await self.end(mid, m, "hung_up")
            elif m["state"] == "active":
                try:
                    paused = await self.ctl.getvar(m["call_id"], "zc_pci_paused") == "true"
                except Exception as ex:  # noqa: BLE001
                    log.error("monitor %s: payment pause not known: %s", mid, type(ex).__name__)
                    await self.end(mid, m, "failed")
                    continue
                if paused or m["silent"]:
                    await self.payment(m["call_id"], paused)
