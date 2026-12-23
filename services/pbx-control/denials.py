"""Calls that must not be recorded (ADR 0021): the caller pressed the opt-out key, or the queue is set not to record.

The rule is a variable on the call in FreeSWITCH, where the dial plan reads it too. FreeSWITCH can refuse to store it or give
no answer: it is then written again until that is confirmed. Until the call is over the rule is also a small file (DENIED_DIR,
in the volume of the notification spool), so it outlives a restart of this service. A recording that runs on such a call is
stopped, and so is one on the leg that the caller is connected to; what was recorded before that stays. When the caller is
connected to a leg that is recorded, FreeSWITCH stops that recording itself (JOINED, STOP), also while this service is down.
"""
import asyncio
import logging
import re
from pathlib import Path

log = logging.getLogger("pbx-control.denials")
OPT_OUT, QUEUE = "zc_rec_optout", "zc_queue_recording"
RULES = {OPT_OUT: ("true", "caller_opted_out"), QUEUE: ("off", "queue_no_record")}  # the first one that applies is the answer
RETRY_S = 1
# Run by FreeSWITCH on the caller's leg just before it is connected to another one. It reads the rule at that moment, so it can
# stay on a caller who may be recorded by then. Without a rule, or without a recording on the other leg, nothing happens.
JOINED = "execute_on_pre_bridge_no_recording"
OTHER = "${bridge_uuid}"
for var, denied in ((QUEUE, "undecided"), (QUEUE, "off"), (OPT_OUT, "true")):
    OTHER = "${cond(${uuid_getvar(${uuid} " + var + ")} == " + denied + " ? ${bridge_uuid} : " + (OTHER if OTHER[2] == "c" else "none") + ")}"
STOP = ("eval ${uuid_record(" + OTHER + " stop ${uuid_getvar(${bridge_uuid} zen_recording)})}"
        "${uuid_setvar(${cond(${uuid_getvar(${bridge_uuid} zen_recording)} == _undef_ ? none : " + OTHER + ")} zc_rec_state stopped)}")
UUID = re.compile(r"[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")


class Denials:
    def __init__(self, ctl, folder):
        self.ctl, self.folder = ctl, Path(folder)
        self.calls = {}  # call_id -> {variable: FreeSWITCH has confirmed it}
        self.tasks = {}  # call_id -> the task that writes it again
        try:
            for p in self.folder.glob("*.denied"):
                if not UUID.fullmatch(p.stem):
                    continue
                try:
                    rules = p.read_text(encoding="ascii").split()
                except (OSError, ValueError) as ex:
                    log.error("the recording rule of %s could not be read: %s", p.stem, type(ex).__name__)
                    rules = []
                self.calls[p.stem] = {v: False for v in rules if v in RULES}
                if not rules or any(v not in RULES for v in rules):  # damaged: it could have been the opt-out
                    self.calls[p.stem][OPT_OUT] = False
        except OSError as ex:
            log.error("calls that must not be recorded could not be read: %s", type(ex).__name__)

    def reason(self, call_id):
        rules = self.calls.get(call_id, ())
        return next((code for var, (_, code) in RULES.items() if var in rules), None)

    def event(self, e):
        """The same for an event, whose variables also tell of a rule from before a restart."""
        said = next((code for var, (val, code) in RULES.items() if e.get("variable_" + var) == val), None)
        return self.reason(e.get("Unique-ID")) or said

    async def deny(self, call_id, var):
        self.calls.setdefault(call_id, {})[var] = False
        self.note(call_id)  # first: this service can stop at any time
        await self.store(call_id)
        asyncio.create_task(self.stop_all(call_id))

    def allow_queue(self, call_id):
        """The caller is in a queue that records now. JOINED stays: it reads the rule itself."""
        rules = self.calls.get(call_id)
        if rules and rules.pop(QUEUE, None) is not None:
            if not rules:
                del self.calls[call_id]
            self.note(call_id)

    def forget(self, call_id):
        if self.calls.pop(call_id, None):
            self.note(call_id)

    def note(self, call_id):
        """The file of a call, as long as it has a rule."""
        left = list(self.calls.get(call_id, ()))
        p = self.folder / f"{call_id}.denied"
        try:
            if left:
                self.folder.mkdir(parents=True, exist_ok=True)
                tmp = p.with_suffix(".tmp")
                tmp.write_text(" ".join(left))
                tmp.replace(p)
            else:
                p.unlink(missing_ok=True)
        except OSError as ex:
            log.error("the recording rule of %s could not be written to disk: %s", call_id, type(ex).__name__)

    async def store(self, call_id):
        """Write what is not confirmed yet, now and then again until it is or the call is over. Never raises."""
        if not await self.stored(call_id) and call_id not in self.tasks:
            t = self.tasks[call_id] = asyncio.create_task(self.again(call_id))
            t.add_done_callback(lambda _t: self.tasks.pop(call_id, None))

    async def again(self, call_id):
        while True:
            await asyncio.sleep(RETRY_S)
            if await self.stored(call_id):
                return

    async def stored(self, call_id):
        for var, done in list(self.calls.get(call_id, {}).items()):
            if done or var not in self.calls.get(call_id, {}):  # confirmed, or allowed meanwhile
                continue
            try:
                out = await self.ctl.esl.api(f"uuid_setvar {call_id} {var} {RULES[var][0]}")
                if not out.startswith("+OK"):
                    if (await self.ctl.esl.api(f"uuid_exists {call_id}")).strip() == "false":
                        self.forget(call_id)
                        return True
                    raise RuntimeError("refused")
                if var in self.calls.get(call_id, {}) and \
                        not (await self.ctl.esl.api(f"uuid_setvar {call_id} {JOINED} {STOP}")).startswith("+OK"):
                    raise RuntimeError(f"{JOINED} refused")
            except Exception as ex:  # noqa: BLE001
                log.error("%s on %s is not confirmed: %s", var, call_id, str(ex) or type(ex).__name__)
                return False
            if var in self.calls.get(call_id, {}):
                self.calls[call_id][var] = True
        return True

    async def rule(self, leg):
        """Why a leg must not be recorded, or None. Raises when that is not known."""
        if self.reason(leg):
            return self.reason(leg)
        said = {}
        for var, allowed in ((OPT_OUT, ("false", "_undef_")), (QUEUE, ("policy", "opt_out", "_undef_"))):
            v = await self.ctl.esl.api(f"uuid_getvar {leg} {var}")
            if v in ("undecided", "policy_waiting", "opt_out_waiting"):  # it waits, or it left and that was not stored
                qm = self.ctl.qmedia.get(leg)
                v = qm["recording"] if qm else "policy" if v == "policy_waiting" else v
            said[var] = v in allowed
            if v == RULES[var][0]:
                return RULES[var][1]
        if not all(said.values()) and not await self.over(leg):
            raise RuntimeError("the recording rule is not known")
        return None

    async def learn(self):
        """What FreeSWITCH knows of the calls that are up, when the files are gone."""
        left = None
        while left is None or left:
            try:
                left = [leg for leg, _, _ in await self.ctl.monitors.channels()] if left is None else left
                for leg in list(left):
                    for var, (denied, _) in RULES.items():
                        v = await self.ctl.esl.api(f"uuid_getvar {leg} {var}")
                        if v.startswith("-ERR") and not await self.over(leg):
                            raise RuntimeError("refused")
                        if v == denied and var not in self.calls.get(leg, {}):
                            self.calls.setdefault(leg, {})[var] = False  # written again, with JOINED
                            self.note(leg)
                    left.remove(leg)
            except Exception as ex:  # noqa: BLE001
                log.error("the recording rules of the calls that are up are not known: %s", type(ex).__name__)
                await asyncio.sleep(RETRY_S)

    async def connected(self):
        """The event socket is up. While it was not, a recording may have begun on a call whose rule only this service knows."""
        known = list(self.calls)
        for call_id in known:
            if await self.over(call_id):  # its hangup was missed
                self.forget(call_id)
                continue
            for var in self.calls.get(call_id, {}):  # all of it again: what was confirmed may be gone
                self.calls[call_id][var] = False
            await self.store(call_id)
            if call_id in self.calls:
                asyncio.create_task(self.stop_all(call_id))
        await self.learn()
        for call_id in self.calls.keys() - set(known):
            await self.store(call_id)
            asyncio.create_task(self.stop_all(call_id))

    def bridged(self, a, b):
        """Two legs are connected. One that is recorded must not go on with the caller of the other."""
        for leg, other in ((a, b), (b, a)):
            if self.reason(leg) and other:
                asyncio.create_task(self.stop_recordings(other))

    async def stop_all(self, call_id):
        """Nothing of a call with a rule is recorded from here on."""
        await self.stop_recordings(call_id)
        while self.reason(call_id):
            try:
                other = await self.ctl.connected_to(call_id)
            except Exception as ex:  # noqa: BLE001
                if await self.over(call_id):
                    return
                log.error("the other leg of %s is not known: %s", call_id, str(ex) or type(ex).__name__)
                await asyncio.sleep(RETRY_S)
                continue
            if other:
                await self.stop_recordings(other)
            return

    async def over(self, leg):
        try:
            return (await self.ctl.esl.api(f"uuid_exists {leg}")).strip() == "false"
        except Exception:  # noqa: BLE001
            return False

    async def stop_recordings(self, leg):
        while True:
            try:
                running = await self.ctl.recordings_on(leg)
            except Exception:  # noqa: BLE001
                running = None
            if running is not None:
                for path in running:
                    await self.stop(leg, path)
                return
            if await self.over(leg):
                return
            log.error("recordings on %s are not known", leg)
            await asyncio.sleep(RETRY_S)

    async def stop(self, leg, path):
        """Stop a recording of the call itself, until that is confirmed. Another file (a voicemail, an IVR answer) is not one."""
        if not path.endswith(f"/{leg}.wav"):
            return
        api = self.ctl.esl.api
        while True:
            try:
                if (await api(f"uuid_record {leg} stop {path}")).startswith("+OK"):
                    log.warning("a recording on %s was stopped: the call must not be recorded", leg)
                    await api(f"uuid_setvar {leg} zc_rec_state stopped")
                    return
                running = await self.ctl.recordings_on(leg)
                if running is not None and path not in running or await self.over(leg):
                    return
                log.error("a recording on %s that must not be: not stopped", leg)
            except Exception as ex:  # noqa: BLE001
                log.error("a recording on %s that must not be: stop not confirmed: %s", leg, type(ex).__name__)
            await asyncio.sleep(RETRY_S)
