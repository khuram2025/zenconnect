"""Voicemail retention (migration 057, services/pbx-provisioner/docs/feature-codes.md).

For every company with a pbx_voicemail_policy row, once every VM_RETENTION_S seconds (default a day) and
when web-admin asks (zc.<tid>.pbx.cmd.vm_retention_run), each mailbox is listed (vm_list) and messages
older than retention_days are counted. Only when an admin has turned purge_enabled on are they deleted,
one by one by message id (vm_delete <box>@<domain> <uuid>; never without an id, which would empty the
whole mailbox). Every pass writes a pbx_voicemail_retention_runs row: mode report (nothing deleted) or
purge. Companies without a policy are never touched.
"""
import asyncio
import datetime as dt
import logging
import os
import re

log = logging.getLogger("pbx-control")
ENV = os.environ.get
RETENTION_S = float(ENV("VM_RETENTION_S", "86400"))
FIRST_RUN_S = float(ENV("VM_RETENTION_FIRST_S", "600"))
MAX_DELETE = 5000          # per company and pass; the next pass goes on
EXT_RE = re.compile(r"^[0-9]{3,6}$")
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")


class Db:
    """Reads policies and mailboxes, writes run rows, through featurecodes.Db's connection."""

    def __init__(self, base):
        self.base = base

    @property
    def on(self):
        return self.base.on

    def policies(self, tid=None):
        """[(tenant_id, retention_days, purge_enabled)]"""
        def q(conn):
            with conn.cursor() as cur:
                cur.execute("SELECT tenant_id::text, retention_days, purge_enabled FROM pbx_voicemail_policy"
                            + (" WHERE tenant_id = %s" if tid else "") + " ORDER BY 1", (tid,) if tid else ())
                return list(cur.fetchall())
        return self.base.run(q)

    def mailboxes(self, tid):
        def q(conn):
            with conn.cursor() as cur:
                cur.execute("SELECT username FROM sip_subscribers WHERE tenant_id = %s ORDER BY username", (tid,))
                return [r[0] for r in cur.fetchall()]
        return self.base.run(q)

    def record(self, tid, run):
        def q(conn):
            with conn.cursor() as cur:
                cur.execute(
                    "INSERT INTO pbx_voicemail_retention_runs (tenant_id, started_at, finished_at, mode, retention_days, "
                    "mailboxes, messages, messages_due, seconds_due, deleted, errors) "
                    "VALUES (%s, %s, now(), %s, %s, %s, %s, %s, %s, %s, %s) RETURNING id",
                    (tid, run["started_at"], run["mode"], run["retention_days"], run["mailboxes"], run["messages"],
                     run["messages_due"], run["seconds_due"], run["deleted"], run["errors"]))
                return cur.fetchone()[0]
        return self.base.run(q)


def due(messages, days, now):
    """Messages of one mailbox (pbx_control.parse_vm_list) created before now - days. A message without a
    readable time is never due."""
    cutoff = now - dt.timedelta(days=days)
    out = []
    for m in messages:
        try:
            created = dt.datetime.fromisoformat(str(m.get("created_at") or "").replace("Z", "+00:00"))
        except ValueError:
            continue
        if created.tzinfo is None:
            continue
        if created < cutoff and UUID_RE.match(str(m.get("id") or "")):
            out.append(m)
    return out


class Retention:
    def __init__(self, ctl, db):
        self.ctl = ctl
        self.db = db
        self.lock = asyncio.Lock()

    async def _db(self, fn, *args):
        return await asyncio.get_running_loop().run_in_executor(None, fn, *args)

    async def run_tenant(self, tid, days, purge, now=None):
        now = now or dt.datetime.now(dt.timezone.utc)
        dom = self.ctl.domain(tid)
        run = {"started_at": now, "mode": "purge" if purge else "report", "retention_days": int(days),
               "mailboxes": 0, "messages": 0, "messages_due": 0, "seconds_due": 0, "deleted": 0, "errors": 0}
        if not dom:
            return run
        for box in await self._db(self.db.mailboxes, tid):
            if not EXT_RE.match(box or ""):
                continue
            try:
                msgs = await self.ctl.vm_messages(box, dom)
            except Exception as ex:  # noqa: BLE001
                log.warning("voicemail retention %s@%s: list failed: %s", box, dom, ex)
                run["errors"] += 1
                continue
            run["mailboxes"] += 1
            run["messages"] += len(msgs)
            old = due(msgs, int(days), now)
            run["messages_due"] += len(old)
            run["seconds_due"] += sum(int(m.get("duration_seconds") or 0) for m in old)
            if not purge:
                continue
            for m in old:
                if run["deleted"] >= MAX_DELETE:
                    break
                mid = str(m["id"])
                if not UUID_RE.match(mid):  # vm_delete without an id empties the mailbox: never
                    continue
                out = await self.ctl.esl.api(f"vm_delete {box}@{dom} {mid}")
                if out.startswith("+OK"):
                    run["deleted"] += 1
                    await self.ctl.vmtext.forget(tid, mid)
                else:
                    run["errors"] += 1
        if run["deleted"]:
            log.info("voicemail retention %s: deleted %d message(s) older than %d days", dom, run["deleted"], days)
        return run

    async def run_once(self, tid=None, now=None):
        """One pass over every company with a policy (or one company). Returns the runs written.
        now: the time to judge message age against (tests pin it; default the clock)."""
        if not self.db.on:
            return []
        out = []
        async with self.lock:
            for t, days, purge in await self._db(self.db.policies, tid):
                try:
                    run = await self.run_tenant(t, days, bool(purge), now)
                    run["id"] = await self._db(self.db.record, t, run)
                    out.append((t, run))
                except Exception as ex:  # noqa: BLE001
                    log.warning("voicemail retention for %s failed: %s", t, ex)
        return out

    async def command(self, tid, req):
        """zc.<tid>.pbx.cmd.vm_retention_run: one pass now for this company (same rules: the policy decides)."""
        runs = await self.run_once(tid)
        if not runs:
            return {"ok": False, "code": "no_policy", "message": "this company has no voicemail policy"}
        _, r = runs[0]
        return {"ok": True, "run": {k: (v.isoformat() if isinstance(v, dt.datetime) else v) for k, v in r.items()}}

    async def loop(self, state):
        await asyncio.sleep(FIRST_RUN_S)
        while True:
            if state.get("esl"):
                try:
                    await self.run_once()
                    await self.ctl.vmtext.reconcile()
                except Exception as ex:  # noqa: BLE001
                    log.warning("voicemail retention pass failed: %s", ex)
            await asyncio.sleep(RETENTION_S)
