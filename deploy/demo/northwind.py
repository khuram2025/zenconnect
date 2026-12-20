#!/usr/bin/env python3
"""Northwind Demo company: seed, reset and remove (build plan P0-04).

    python3 deploy/demo/northwind.py reset     wipe the demo company and seed it again (default)
    python3 deploy/demo/northwind.py remove    delete the demo company and everything it owns
    python3 deploy/demo/northwind.py status    row counts of the demo company
    python3 deploy/demo/northwind.py connect   (re)connect the mock order system to integrations

Seeds one made-up company ("Northwind Demo", tenants.demo = true, fixed id in northwind_data.py):
6 queues in Arabic and English, 38 agents, 3 supervisors and an admin who can sign in, 4 AI agents,
about 6,000 customers with orders in a mock order system, a knowledge base, chat / WhatsApp / e-mail
conversations, and six months of call history (CDRs, queue legs, offers, agent states, AI sessions,
QA evaluations, call summaries) up to the minute the seed runs. History comes from a small
discrete-event simulation (arrivals by hour and weekday, AI containment, agents on shifts with breaks,
patience and abandonment), so the numbers add up across every report.

Deterministic for a given --seed, apart from "now". Talks to Postgres through `docker compose exec`
(same as provision.py) and loads the history with COPY in one transaction. Run from anywhere; needs
docker access (on ZCC: `sg docker -c 'make demo'`). Stdlib only.

Writes, git-ignored:
  deploy/compose/secrets/northwind-logins.txt (600)  web sign-in for every Northwind person (one demo
                                                      password, kept across resets) and SIP passwords
  deploy/demo/out/orders.json                         the mock order system's data (deploy/demo/orders)
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import io
import json
import math
import os
import random
import secrets
import string
import subprocess
import sys
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import northwind_data as D  # noqa: E402
import northwind_talk as T  # noqa: E402

ROOT = HERE.parent.parent
COMPOSE_DIR = ROOT / "deploy" / "compose"
LOGINS = COMPOSE_DIR / "secrets" / "northwind-logins.txt"
OUT = HERE / "out"
TID = D.TENANT_ID
LOCAL = timezone(timedelta(hours=D.UTC_OFFSET_H))
QA_SECTIONS = [("greeting", "Greeting and verification"), ("need", "Understanding the need"), ("resolution", "Resolution"),
               ("empathy", "Empathy and tone"), ("closing", "Closing"), ("compliance", "Compliance")]
# What was said (northwind_talk.py) is kept for the calls of the last two weeks: every recent call opens with its
# transcript in Call intelligence, and the reset stays quick. NORTHWIND_TRANSCRIPT_DAYS=0 leaves transcripts out.
TRANSCRIPT_DAYS = int(os.environ.get("NORTHWIND_TRANSCRIPT_DAYS", "14"))
INSIGHT_DAYS = 60  # summaries and call insights: two months, so topics compare with a full previous month

# ----------------------------------------------------------------------------------- database access


def load_env() -> dict[str, str]:
    env = {}
    if not (COMPOSE_DIR / ".env").exists():
        return env
    for line in (COMPOSE_DIR / ".env").read_text().splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            k, v = line.split("=", 1)
            env[k.strip()] = v.strip()
    return env


def compose(*args: str) -> list[str]:
    return ["docker", "compose", "-f", str(COMPOSE_DIR / "docker-compose.yml"), *args]


def psql_cmd(env) -> list[str]:
    return compose("exec", "-T", "postgres", "psql", "-U", env["POSTGRES_USER"], "-d", env["POSTGRES_DB"],
                   "-v", "ON_ERROR_STOP=1", "-qtAX")


def psql_cmd_any(env) -> list[str]:
    # NORTHWIND_PSQL: a psql command line to use instead of the compose container (tests, other hosts).
    alt = os.environ.get("NORTHWIND_PSQL")
    return alt.split() + ["-v", "ON_ERROR_STOP=1", "-qtAX"] if alt else psql_cmd(env)


def psql(env, sql: str) -> str:
    r = subprocess.run(psql_cmd_any(env), input=sql, capture_output=True, text=True)
    if r.returncode != 0:
        raise SystemExit(f"psql failed: {r.stderr.strip()}")
    return r.stdout.strip()


def q(v) -> str:
    """SQL literal."""
    if v is None:
        return "NULL"
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, float)):
        return repr(v)
    if isinstance(v, (list, tuple)):
        return "ARRAY[" + ",".join(q(x) for x in v) + "]::text[]" if v else "'{}'::text[]"
    return "'" + str(v).replace("'", "''") + "'"


def member(queue_id: str, agent_id: str) -> str:
    """Queue membership; position (migration 046) is the next place in the queue's agent order."""
    return (f"INSERT INTO acd_queue_members (tenant_id, queue_id, agent_id, position) VALUES ({q(TID)}, {q(queue_id)}, {q(agent_id)}, "
            f"(SELECT coalesce(max(position), 0) + 1 FROM acd_queue_members WHERE queue_id = {q(queue_id)}));")


def copy_val(v) -> str:
    """COPY text-format field."""
    if v is None:
        return "\\N"
    if isinstance(v, bool):
        return "t" if v else "f"
    if isinstance(v, datetime):
        return v.isoformat()
    if isinstance(v, (list, tuple)):
        return "{" + ",".join('"' + str(x).replace("\\", "\\\\").replace('"', '\\"') + '"' for x in v) + "}"
    if isinstance(v, dict):
        v = json.dumps(v, ensure_ascii=False)
    s = str(v)
    return s.replace("\\", "\\\\").replace("\t", "\\t").replace("\n", "\\n").replace("\r", "\\r")


class Copy:
    """Rows for one table, written as a COPY block."""

    def __init__(self, table: str, cols: list[str]):
        self.table, self.cols, self.buf, self.n = table, cols, io.StringIO(), 0

    def add(self, *vals):
        self.buf.write("\t".join(copy_val(v) for v in vals))
        self.buf.write("\n")
        self.n += 1

    def sql(self) -> str:
        if not self.n:
            return ""
        return f"COPY {self.table} ({', '.join(self.cols)}) FROM STDIN;\n{self.buf.getvalue()}\\.\n"


# ------------------------------------------------------------------------------------------- remove

WIPE_SQL = f"""
-- Every table with a tenant_id column, so nothing of the demo company is left behind, whatever
-- migrations added. FK triggers are off for this transaction only (session_replication_role), so
-- the order does not matter; every row removed belongs to the demo company.
SET session_replication_role = replica;
DO $$
DECLARE t record;
BEGIN
  FOR t IN SELECT c.table_schema, c.table_name FROM information_schema.columns c
             JOIN information_schema.tables x ON x.table_schema = c.table_schema AND x.table_name = c.table_name
            WHERE c.column_name = 'tenant_id' AND c.table_schema = 'public' AND x.table_type = 'BASE TABLE'
  LOOP
    EXECUTE format('DELETE FROM %I.%I WHERE tenant_id = %L', t.table_schema, t.table_name, '{TID}');
  END LOOP;
END $$;
DELETE FROM tenants WHERE id = '{TID}';
SET session_replication_role = origin;
"""

# ------------------------------------------------------------------------------------------- helpers


class Rnd(random.Random):
    def uuid(self) -> str:
        return str(uuid.UUID(int=self.getrandbits(128), version=4))

    def lognorm(self, mean: float, sigma: float = 0.55) -> float:
        mu = math.log(mean) - sigma * sigma / 2
        return self.lognormvariate(mu, sigma)

    def weighted(self, items, weights):
        return self.choices(items, weights=weights, k=1)[0]


def md5(s: str) -> str:
    return hashlib.md5(s.encode()).hexdigest()


def email_of(name: str) -> str:
    parts = [p for p in name.lower().replace("'", "").split() if p]
    return f"{parts[0]}.{''.join(parts[1:])}@{D.MAIL_DOMAIN}" if len(parts) > 1 else f"{parts[0]}@{D.MAIL_DOMAIN}"


def password(n=14) -> str:
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"
    return "".join(secrets.choice(alphabet) for _ in range(n))


def argon2_hash(env, plain: str) -> str:
    """Hash with web-admin's own Argon2id settings, inside the web-admin container (no Python argon2 needed)."""
    if os.environ.get("NORTHWIND_HASH_CMD"):  # tests: a local command that prints the hash of stdin
        r = subprocess.run(os.environ["NORTHWIND_HASH_CMD"], shell=True, input=plain, capture_output=True, text=True)
        return r.stdout.strip()
    js = ("const {hash,Algorithm}=require('@node-rs/argon2');let s='';process.stdin.on('data',d=>s+=d)"
          ".on('end',()=>hash(s.trim(),{algorithm:Algorithm.Argon2id,memoryCost:19456,timeCost:2,parallelism:1})"
          ".then(h=>console.log(h)))")
    r = subprocess.run(compose("exec", "-T", "web-admin", "node", "-e", js), input=plain, capture_output=True, text=True)
    h = r.stdout.strip()
    if r.returncode != 0 or not h.startswith("$argon2id$"):
        raise SystemExit(f"could not hash the demo password in the web-admin container: {r.stderr.strip()[:300]}")
    return h


def read_logins() -> dict[str, str]:
    """Kept across resets: the demo password and SIP passwords people may have typed into phones."""
    got = {}
    if LOGINS.exists():
        for line in LOGINS.read_text().splitlines():
            if line.startswith("#") or "\t" not in line:
                continue
            k, v = line.split("\t", 1)
            got[k] = v
    return got


# ---------------------------------------------------------------------------------------- the seed


class Seed:
    def __init__(self, env, rng_seed: int, days: int, now: datetime):
        self.env, self.r, self.days, self.now = env, Rnd(rng_seed), days, now
        # Post-call survey answers use their own generator, so adding them left every other figure as it was.
        self.r_csat = Rnd(rng_seed + 54)
        self.csat_flow = str(uuid.UUID(int=Rnd(rng_seed + 541).getrandbits(128), version=4))
        # Topic trends (P2-14) and the extra month of insights use their own generators too.
        self.r_topic = Rnd(rng_seed + 214)
        self.r_old = Rnd(rng_seed + 2141)
        # Every conversation in the insight window is scored (P2-13), with its own generator as well.
        self.r_qa = Rnd(rng_seed + 213)
        self.scorecard_id = str(uuid.UUID(int=Rnd(rng_seed + 2131).getrandbits(128), version=4))
        # Transcripts, and the AI agents' own conversations and scores, came later still: their ids and wording are
        # derived from each call's id, never drawn from the generators above.
        self.ai_scorecard_id = str(uuid.uuid5(uuid.UUID(D.TENANT_ID), "scorecard/ai-agent-conversation"))
        self.transcript_from = now - timedelta(days=TRANSCRIPT_DAYS)
        self.sql: list[str] = []

    # -- people, queues, skills ---------------------------------------------------------------
    def org(self):
        r = self.r
        kept = read_logins()
        self.demo_password = kept.get("web_password") or password()
        pw_hash = argon2_hash(self.env, self.demo_password)
        self.sip_pw: dict[str, str] = {}
        s = self.sql
        s.append(f"INSERT INTO tenants (id, slug, name, sip_domain, demo, created_at) VALUES ({q(TID)}, {q(D.SLUG)}, "
                 f"{q(D.NAME)}, {q(D.SIP_DOMAIN)}, true, {q((self.now - timedelta(days=self.days + 30)).isoformat())});")
        bh = D.BUSINESS_HOURS
        s.append(f"INSERT INTO ivr_schedules (id, tenant_id, name, timezone, weekly, holidays, created_by, updated_by) VALUES "
                 f"({q(D.BUSINESS_HOURS_ID)}, {q(TID)}, {q(bh['name'])}, {q(D.TIME_ZONE)}, {q(json.dumps(bh['weekly']))}, "
                 f"{q(json.dumps(bh['holidays']))}, 'demo', 'demo');")
        s.append(f"INSERT INTO rpt_settings (tenant_id, time_zone, office_hours_schedule_id) VALUES ({q(TID)}, {q(D.TIME_ZONE)}, "
                 f"{q(D.BUSINESS_HOURS_ID)});")

        self.skills = {k: r.uuid() for k in D.SKILLS}
        for k, desc in D.SKILLS.items():
            s.append(f"INSERT INTO acd_skills (id, tenant_id, name, description) VALUES ({q(self.skills[k])}, {q(TID)}, {q(k)}, {q(desc)});")
        self.queues = {}
        for key, name, disp, num, skills, sla, share, talk, patience, ai in D.QUEUES:
            qid = r.uuid()
            self.queues[key] = dict(id=qid, name=name, display=disp, number=num, sla=sla, share=share, talk=talk,
                                    patience=patience, members=[])
            chans = "{voice,chat,whatsapp,email}" if key in ("support", "orders", "arabic", "billing") else "{voice}"
            goal, limit = D.TARGETS[key]
            s.append(f"INSERT INTO acd_queues (id, tenant_id, name, display_name, number, sla_seconds, ring_timeout_seconds, "
                     f"wrap_up_seconds, channels, strategy, service_level_goal_pct, abandon_limit_pct) VALUES ({q(qid)}, {q(TID)}, "
                     f"{q(name)}, {q(disp)}, {q(num)}, {sla}, 20, 30, "
                     f"'{chans}', {q('most_skilled' if key == 'vip' else 'longest_idle')}, {goal}, {limit});")
            for sk in skills:
                s.append(f"INSERT INTO acd_queue_skills (tenant_id, queue_id, skill_id) VALUES ({q(TID)}, {q(qid)}, {q(self.skills[sk])});")

        people = []  # (name, ext, roles, langs, agent tuple or None)
        for i, (name, langs, shift, queues) in enumerate(D.AGENTS):
            people.append((name, str(2001 + i), ["agent"], langs, (shift, queues)))
        for i, (name, langs) in enumerate(D.SUPERVISORS):
            people.append((name, str(2101 + i), ["supervisor", "agent"], langs, None))
        self.agents = []
        self.user_ids: dict[str, str] = {}
        sip_id = int(psql(self.env, "SELECT coalesce(max(id), 0) FROM sip_subscribers;")) + 1000
        for name, ext, roles, langs, ag in people:
            pw = kept.get(f"sip_{ext}") or password(16)
            self.sip_pw[ext] = pw
            ha1 = md5(f"{ext}:{D.SIP_DOMAIN}:{pw}")
            ha1b = md5(f"{ext}@{D.SIP_DOMAIN}:{D.SIP_DOMAIN}:{pw}")
            uid = r.uuid()
            self.user_ids[name] = uid
            first, last = name.split(" ", 1)
            s.append(f"INSERT INTO sip_subscribers (id, tenant_id, username, domain, ha1, ha1b, display_name, record_calls) OVERRIDING SYSTEM VALUE VALUES "
                     f"({sip_id}, {q(TID)}, {q(ext)}, {q(D.SIP_DOMAIN)}, {q(ha1)}, {q(ha1b)}, {q(name)}, true);")
            s.append(f"INSERT INTO web_users (id, tenant_id, email, display_name, password_hash, roles, sip_subscriber_id, first_name, "
                     f"last_name, language, time_zone) VALUES ({q(uid)}, {q(TID)}, {q(email_of(name))}, {q(name)}, {q(pw_hash)}, "
                     f"{q(roles)}, {sip_id}, {q(first)}, {q(last)}, 'en', {q(D.TIME_ZONE)});")
            aid = r.uuid()
            s.append(f"INSERT INTO acd_agents (id, tenant_id, sip_subscriber_id, user_id, display_name) VALUES "
                     f"({q(aid)}, {q(TID)}, {sip_id}, {q(uid)}, {q(name)});")
            agent_skills = {"english": 4 + (r.random() < 0.5)}
            if "ar" in langs:
                agent_skills["arabic"] = 5 if r.random() < 0.6 else 4
            if ag:
                shift, queues = ag
                for qk in queues:
                    if qk in ("sales", "billing", "vip"):
                        agent_skills[qk] = r.randint(3, 5)
                agent = dict(id=aid, user_id=uid, ext=ext, name=name, langs=langs, shift=shift, queues=queues,
                             skill=r.uniform(0.85, 1.15), qa=r.gauss(86, 5), idx=len(self.agents))
                self.agents.append(agent)
                for qk in queues:
                    self.queues[qk]["members"].append(agent)
                    s.append(member(self.queues[qk]['id'], aid))
            else:
                for qk in ("vip", "support"):
                    s.append(member(self.queues[qk]['id'], aid))
            for sk, lvl in agent_skills.items():
                s.append(f"INSERT INTO acd_agent_skills (tenant_id, agent_id, skill_id, level) VALUES ({q(TID)}, {q(aid)}, {q(self.skills[sk])}, {lvl});")
            sip_id += 1
        self.people = people
        # The admin: no extension.
        self.admin_id = r.uuid()
        s.append(f"INSERT INTO web_users (id, tenant_id, email, display_name, password_hash, roles, language, time_zone) VALUES "
                 f"({q(self.admin_id)}, {q(TID)}, {q('admin@' + D.MAIL_DOMAIN)}, {q(D.ADMIN[0])}, {q(pw_hash)}, "
                 f"ARRAY['tenant_admin','supervisor']::text[], 'en', {q(D.TIME_ZONE)});")

    # -- knowledge base -----------------------------------------------------------------------------
    def knowledge(self):
        for lang, title, tags, body in D.KB:
            self.sql.append(f"INSERT INTO insight_knowledge_articles (tenant_id, title, body, lang, tags) VALUES "
                            f"({q(TID)}, {q(title)}, {q(body)}, {q(lang)}, {q(tags)});")

        # The QA scorecard every conversation is scored with (P2-13).
        definition = {"name": "Northwind service standard", "description": "Every call: greeting, need, resolution, empathy, close and compliance.",
                      "pass_pct": 80, "sections": [
                          {"id": sid, "name": name, "weight": w, "criteria": [
                              {"id": sid + "_ok", "label": label, "method": "ai", "type": "yes_no", "weight": 1, "question": label + "?"}]}
                          for (sid, name), w, label in zip(QA_SECTIONS, (10, 20, 30, 15, 10, 15), (
                              "Did the agent greet the customer and verify who they are",
                              "Did the agent understand and confirm the customer's need",
                              "Did the agent resolve the issue or give a clear next step",
                              "Did the agent acknowledge the customer's situation",
                              "Did the agent offer more help and close politely",
                              "Did the agent follow the compliance script (no card numbers by voice, required disclosures)"))]}
        self.sql.append(f"INSERT INTO insight_scorecards (id, tenant_id, name, active, is_default, current_version) VALUES "
                        f"({q(self.scorecard_id)}, {q(TID)}, 'Northwind service standard', true, true, 1);")
        self.sql.append(f"INSERT INTO insight_scorecard_versions (tenant_id, scorecard_id, version, definition, created_by) VALUES "
                        f"({q(TID)}, {q(self.scorecard_id)}, 1, {q(json.dumps(definition))}::jsonb, 'admin@{D.MAIL_DOMAIN}');")
        # AI agents' conversations are scored with conv-intel's starter scorecard for AI agents (migration 100).
        self.sql.append(f"INSERT INTO insight_scorecards (id, tenant_id, name, active, is_default, current_version, applies_to) VALUES "
                        f"({q(self.ai_scorecard_id)}, {q(TID)}, {q(T.AI_SCORECARD['name'])}, true, true, 1, 'ai_agents');")
        self.sql.append(f"INSERT INTO insight_scorecard_versions (tenant_id, scorecard_id, version, definition, created_by) VALUES "
                        f"({q(TID)}, {q(self.ai_scorecard_id)}, 1, {q(json.dumps(T.AI_SCORECARD))}::jsonb, 'system');")
        # Sales reasons the admin marked as opportunities on the managed topic list (P2-14).
        self.sql.append("INSERT INTO insight_topics (tenant_id, key, kind, updated_by) VALUES "
                        + ", ".join(f"({q(TID)}, {q(k)}, 'opportunity', 'admin@{D.MAIL_DOMAIN}')"
                                    for k in ("trade-in", "bulk quote")) + ";")

    # -- customers and orders -----------------------------------------------------------------------

    def customers(self, n=6000):
        r = self.r
        cust = Copy("chn_customers", ["id", "tenant_id", "display_name", "language", "created_at", "updated_at"])
        ident = Copy("chn_customer_identities", ["tenant_id", "customer_id", "kind", "value", "created_at"])
        self.custs = []
        phones = set()
        start = self.now - timedelta(days=self.days + 400)
        for i in range(n):
            ar = r.random() < 0.42
            first = r.choice(D.FIRST_AR if ar else D.FIRST_EN)
            last = r.choice(D.LAST_AR if ar else D.LAST_EN)
            while True:
                phone = f"+9715{r.choice('0245689')}555{r.randint(0, 9999):04d}"
                if phone not in phones:
                    phones.add(phone)
                    break
            cid = r.uuid()
            created = start + timedelta(seconds=r.randint(0, 400 * 86400))
            vip = r.random() < 0.06
            c = dict(id=cid, name=f"{first} {last}", first=first, lang="ar" if ar else "en", phone=phone, vip=vip,
                     email=f"{first.lower()}.{last.lower().replace(' ', '')}{i}@example.com", orders=[])
            self.custs.append(c)
            cust.add(cid, TID, c["name"], c["lang"], created, created)
            ident.add(TID, cid, "phone", phone, created)
            if r.random() < 0.55:
                ident.add(TID, cid, "email", c["email"], created)
        self.copies = [cust, ident]
        # Orders for the mock order system.
        orders = []
        seq = 418200
        for c in self.custs:
            for _ in range(r.choices([0, 1, 2, 3, 4, 6], weights=[8, 30, 26, 18, 10, 8])[0]):
                seq += r.randint(1, 3)
                placed = self.now - timedelta(seconds=r.randint(3600, (self.days + 30) * 86400))
                items = []
                for _ in range(r.choices([1, 2, 3], weights=[70, 22, 8])[0]):
                    sku, title, price = r.choice(D.PRODUCTS)
                    items.append({"sku": sku, "name": title, "qty": 1, "price": price})
                age_h = (self.now - placed).total_seconds() / 3600
                if age_h < 24:
                    status = r.choice(["processing", "processing", "shipped"])
                elif age_h < 72:
                    status = r.choice(["shipped", "out_for_delivery", "delivered", "delivered"])
                else:
                    status = r.weighted([s for s, _ in D.ORDER_STATUSES], [w for _, w in D.ORDER_STATUSES])
                    if status in ("processing", "shipped", "out_for_delivery"):
                        status = "delivered"
                eta = placed + timedelta(days=r.randint(1, 4))
                o = {"id": f"NW-{seq}", "customer_id": c["id"], "customer": c["name"], "phone": c["phone"],
                     "placed_at": placed.isoformat(timespec="seconds"), "status": status, "items": items,
                     "total": sum(it["price"] * it["qty"] for it in items), "currency": D.CURRENCY,
                     "city": r.choice(D.CITIES), "delivery_eta": eta.date().isoformat(),
                     "payment": r.choice(["card", "card", "card", "apple_pay", "installments", "cash_on_delivery"])}
                orders.append(o)
                c["orders"].append(o["id"])
        self.orders = orders

    # -- six months of history ----------------------------------------------------------------------
    def history(self):
        r = self.r
        C = {}
        C["cdrs"] = Copy("cdrs", ["tenant_id", "call_uuid", "sip_call_id", "caller_id_number", "destination_number", "context",
                                  "start_stamp", "answer_stamp", "end_stamp", "duration", "billsec", "hangup_cause", "read_codec",
                                  "write_codec", "direction", "sip_code", "pdd_ms", "mos", "jitter_ms", "loss_pct", "call_class",
                                  "recording_path", "inserted_at"])
        C["calls"] = Copy("rpt_calls", ["tenant_id", "call_id", "sip_call_id", "direction", "caller_id_number", "caller_id_name",
                                        "destination_number", "extensions", "answered_by_extension", "contact_id", "queue_id",
                                        "started_at", "answered_at", "ended_at", "duration_sec", "billsec", "hangup_cause", "recording"])
        C["legs"] = Copy("rpt_queue_legs", ["tenant_id", "contact_id", "call_id", "queue_id", "channel", "leg_started_at",
                                            "contact_enqueued_at", "priority", "language", "intent", "answered_at", "agent_id",
                                            "extension", "wait_seconds", "within_sla", "ended_at", "outcome", "short_abandon",
                                            "talk_seconds", "updated_at"])
        C["offers"] = Copy("rpt_offers", ["tenant_id", "contact_id", "attempt", "queue_id", "call_id", "agent_id", "extension",
                                          "offered_at", "result", "cause", "wait_seconds"])
        C["states"] = Copy("rpt_agent_states", ["tenant_id", "agent_id", "extension", "display_name", "state", "reason",
                                                "started_at", "ended_at", "contact_id", "queue_id"])
        C["ai"] = Copy("rpt_ai_sessions", ["tenant_id", "session_id", "call_id", "channel", "agent_name", "language", "intent",
                                           "started_at", "ended_at", "duration_sec", "turns", "outcome", "handoff_reason",
                                           "handoff_queue", "contact_id", "agent_id", "languages_used", "tools_called", "barge_ins",
                                           "ai_profile"])
        C["qa"] = Copy("rpt_qa_evaluations", ["tenant_id", "evaluation_id", "call_id", "contact_id", "agent_id", "extension",
                                              "queue_id", "scorecard_id", "scorecard_name", "scorecard_version", "score_pct",
                                              "passed", "auto_fail", "evaluator", "status", "evaluated_at", "sections",
                                              "customer_sentiment"])
        C["csat"] = Copy("csat_responses", ["tenant_id", "flow_id", "flow_version", "campaign_slug", "call_id", "transfer_alias",
                                            "transferring_extension", "status", "end_reason", "answers", "started_at", "ended_at"])
        C["iconv"] = Copy("insight_conversations", ["id", "tenant_id", "call_id", "channel", "status", "agent_extension",
                                                     "agent_id", "queue_id", "contact_id", "direction", "language", "source",
                                                     "started_at", "ended_at", "customer_sentiment", "post_call_status",
                                                     "created_at", "updated_at", "ai_agent_id", "ai_facts"])
        C["isum"] = Copy("insight_summaries", ["conversation_id", "tenant_id", "summary", "disposition", "fields", "method",
                                               "model", "status", "generated_text", "created_at", "updated_at"])
        C["iins"] = Copy("insight_call_insights", ["tenant_id", "conversation_id", "customer_talk_ms", "agent_talk_ms",
                                                    "silence_ms", "overtalk_ms", "longest_silence_ms", "longest_agent_monologue_ms",
                                                    "agent_talk_ratio", "interruptions", "reason", "topics", "action_items",
                                                    "tracker_hits", "method", "model", "computed_at"])
        C["ieval"] = Copy("insight_evaluations", ["id", "tenant_id", "conversation_id", "scorecard_id", "scorecard_version",
                                                  "agent_extension", "agent_id", "queue_id", "status", "evaluator", "score_pct",
                                                  "passed", "auto_fail", "needs_review", "answers", "sections", "model",
                                                  "customer_sentiment", "evaluated_at", "created_at", "updated_at",
                                                  "ai_agent_id"])
        C["ievent"] = Copy("insight_evaluation_events", ["tenant_id", "evaluation_id", "kind", "by_user", "by_role", "score_pct",
                                                         "created_at"])
        # Rayan's campaign (P7-08): the dialer's view of the same outbound calls (records and attempts).
        C["dial_rec"] = Copy("dialer_records", ["id", "tenant_id", "campaign_id", "list_id", "phone_e164", "timezone",
                                                "fields", "external_ref", "status", "attempts", "outcome_counts",
                                                "next_attempt_at", "last_outcome", "last_attempt_at", "created_at", "updated_at"])
        C["dial_att"] = Copy("dialer_attempts", ["id", "tenant_id", "campaign_id", "record_id", "list_id", "mode", "call_id",
                                                 "phone_e164", "attempt_no", "created_at", "dialed_at", "answered_at", "ended_at",
                                                 "outcome", "hangup_cause", "talk_seconds", "ai_agent_id", "ai_session_id",
                                                 "ai_started_at", "ai_ended_at", "ai_outcome", "ai_flow_outcome",
                                                 "ai_handoff_reason", "ai_disclosed"])
        # Last, because a segment needs its conversation.
        C["iseg"] = Copy("insight_segments", ["tenant_id", "conversation_id", "seq", "speaker", "text", "lang", "start_ms",
                                              "end_ms", "confidence", "translation", "translation_lang", "translation_ms",
                                              "created_at"])
        self.order_by_id = {o["id"]: o for o in self.orders}
        self.ray_records: dict[str, dict] = {}
        self.C = C
        self.pending_logout: dict[str, list] = {}
        self.stats = {"calls": 0, "answered": 0, "abandoned": 0, "ai": 0, "contained": 0, "sla_in": 0, "legs": 0}

        hour_w = [0.25, 0.12, 0.08, 0.06, 0.06, 0.12, 0.35, 0.9, 3.0, 6.0, 8.0, 8.5, 7.0, 6.5, 7.0, 7.5, 7.0, 6.0, 5.0,
                  4.5, 3.5, 2.5, 1.0, 0.5]
        dow = [1.12, 1.0, 0.98, 1.0, 0.86, 0.66, 0.8]  # Mon..Sun
        today = self.now.astimezone(LOCAL).date()
        first = today - timedelta(days=self.days - 1)
        insight_from = self.now - timedelta(days=INSIGHT_DAYS)
        for d in range(self.days):
            day = first + timedelta(days=d)
            frac = d / max(1, self.days - 1)
            day0 = datetime(day.year, day.month, day.day, tzinfo=LOCAL)
            vol = 1250 * dow[day.weekday()] * (0.9 + 0.2 * frac) * r.uniform(0.92, 1.08)
            if self.days - d <= 21 and self.days - d > 14:
                vol *= 1.22  # winter sale week
            n = int(vol)
            secs = sorted(self._arrival_second(hour_w) for _ in range(n))
            self._day(day0, d, frac, secs, insight_from)
        for rows in self.pending_logout.values():
            C["states"].add(*rows)
        self._rayan_campaign()
        self.copies += list(C.values())

    @staticmethod
    def _arrival_second(hour_w) -> int:
        h = random.choices(range(24), weights=hour_w)[0]
        return h * 3600 + random.randint(0, 3599)

    def _shift_plan(self, day0: datetime, dnum: int):
        """Who works today, from when to when, and their breaks."""
        r = self.r
        plan = {}
        for a in self.agents:
            off = {(a["idx"] + k) % 7 for k in (0, 1)}  # two days off a week, rotating across agents
            if day0.weekday() in off or r.random() < 0.03:
                continue
            start = day0 + {"am": timedelta(hours=8), "mid": timedelta(hours=9), "pm": timedelta(hours=13, minutes=30)}[a["shift"]]
            start += timedelta(seconds=r.randint(-300, 420))
            end = start + timedelta(hours=8, minutes=30) + timedelta(seconds=r.randint(-300, 600))
            lunch = start + timedelta(hours=r.uniform(2.8, 5.4))  # staggered, so the floor never empties at noon
            brk1 = start + timedelta(hours=r.uniform(1.2, 2.4))
            brk2 = start + timedelta(hours=r.uniform(6.0, 7.4))
            breaks = [[brk1, brk1 + timedelta(minutes=r.randint(10, 16)), "Break"],
                      [lunch, lunch + timedelta(minutes=r.randint(30, 45)), "Lunch"],
                      [brk2, brk2 + timedelta(minutes=r.randint(10, 16)), "Break"]]
            if r.random() < 0.15:
                t = start + timedelta(hours=r.uniform(1, 7))
                breaks.append([t, t + timedelta(minutes=r.randint(20, 50)), "Training"])
                breaks.sort(key=lambda b: b[0])
            plan[a["id"]] = dict(agent=a, start=start, end=end, breaks=breaks, free=start, calls=[])
        return plan

    def _available_from(self, p, t: datetime) -> datetime:
        s = max(p["free"], t)
        for b in p["breaks"]:
            if b[0] <= s < b[1]:
                s = b[1]
        return s

    def _day(self, day0: datetime, dnum: int, frac: float, secs: list[int], insight_from: datetime):
        r, C, st = self.r, self.C, self.stats
        plan = self._shift_plan(day0, dnum)
        ai_share = 0.24 + 0.18 * frac
        human_shares = {k: v["share"] for k, v in self.queues.items() if k != "arabic"}
        for s in secs:
            t = day0 + timedelta(seconds=s)
            if t > self.now:
                break
            cust = r.choice(self.custs)
            lang = cust["lang"] if r.random() < 0.9 else ("en" if cust["lang"] == "ar" else "ar")
            call_id = r.uuid()
            st["calls"] += 1
            open_hours = 8 <= t.astimezone(LOCAL).hour < 22
            ai = None
            if r.random() < ai_share or not open_hours:
                ai = r.weighted(D.AI_AGENTS[:3], [60, 25, 15])
            queue_key = None
            ai_end = t
            contact_id = None
            ai_part = None
            if ai:
                st["ai"] += 1
                contain = ai["contain_start"] + (ai["contain_end"] - ai["contain_start"]) * frac
                if not open_hours:
                    contain = min(0.9, contain + 0.15)
                intent = r.choice(ai["topics"])
                roll = r.random()
                outcome = "contained" if roll < contain else ("abandoned" if roll < contain + 0.04 or not open_hours else "handoff")
                dur = r.lognorm(105 if outcome == "contained" else 55, 0.45)
                ai_end = t + timedelta(seconds=dur + 1)
                reason = None
                if outcome == "handoff":
                    queue_key = "arabic" if lang == "ar" and r.random() < 0.6 else ai["queue"]
                    reason = r.weighted(["caller_request", "policy", "low_confidence", "tool_denied", "error"], [45, 25, 20, 5, 5])
                    contact_id = r.uuid()
                else:
                    st["contained"] += outcome == "contained"
                session, tools, barge = r.uuid(), r.choice([0, 1, 1, 2, 2, 3]), r.choice([0, 0, 0, 1])
                C["ai"].add(TID, session, call_id, "voice", ai["name"], lang, intent, t + timedelta(seconds=1), ai_end,
                            round(dur, 1), max(2, int(dur / 14)), outcome, reason,
                            self.queues[queue_key]["name"] if queue_key else None, contact_id, ai["id"], [lang],
                            tools, barge, "appliance")
                # A handed-over call's AI part is written after the person's part, about the same reason.
                ai_part = (session, ai, outcome, reason, t + timedelta(seconds=1), ai_end, contact_id, tools)
                if outcome != "handoff":
                    self._ai_part(call_id, session, cust, ai, lang, intent, outcome, reason, t + timedelta(seconds=1), ai_end,
                                  contact_id, "inbound", tools)
                    ai_part = None
            else:
                if lang == "ar" and r.random() < 0.7:
                    queue_key = "arabic"
                else:
                    queue_key = "vip" if cust["vip"] and r.random() < 0.5 else r.weighted(list(human_shares), list(human_shares.values()))
                contact_id = r.uuid()
                intent = None
            answered_by = agent = None
            end = ai_end
            qrow = None
            if queue_key:
                qd = self.queues[queue_key]
                intent = intent if ai else r.choice(D.TOPICS[queue_key])
                enq = ai_end if ai else t + timedelta(seconds=r.uniform(6, 14))  # after the greeting
                best, best_at = None, None
                for a in qd["members"]:
                    p = plan.get(a["id"])
                    if not p or (lang == "ar" and "ar" not in a["langs"]):
                        continue
                    if not (p["start"] <= enq < p["end"]) and not (p["start"] <= enq + timedelta(minutes=3) < p["end"]):
                        continue
                    at = self._available_from(p, enq)
                    if at >= p["end"]:
                        continue
                    if best_at is None or at < best_at or (at == best_at and p["free"] < best["free"]):
                        best, best_at = p, at
                patience = r.lognorm(qd["patience"] * 2, 0.7)  # few callers give up in the first minute
                ring = r.uniform(3, 9)
                st["legs"] += 1
                if best is None or (best_at - enq).total_seconds() + ring > patience:
                    wait = min(patience, 900)
                    end = enq + timedelta(seconds=wait)
                    st["abandoned"] += 1
                    qrow = dict(answered=None, agent=None, wait=wait, outcome="abandoned", talk=None, end=end)
                    C["offers"].add(TID, contact_id, 1, qd["id"], call_id, None, None, enq, "cancelled", "call_gone", round(wait, 1)) if best else None
                else:
                    p, a = best, best["agent"]
                    offered = best_at
                    attempt = 1
                    if r.random() < 0.03:  # first agent did not pick up; offer goes to the same agent again after the ring timeout
                        C["offers"].add(TID, contact_id, 1, qd["id"], call_id, a["id"], a["ext"], offered, "failed", "no_answer",
                                        round((offered - enq).total_seconds(), 1))
                        attempt = 2
                        offered += timedelta(seconds=20)
                    answered = offered + timedelta(seconds=ring)
                    talk = r.lognorm(qd["talk"] * a["skill"], 0.5)
                    talk = min(max(talk, 25), 3600)
                    end = answered + timedelta(seconds=talk)
                    wrap = r.uniform(12, 70)
                    free = end + timedelta(seconds=wrap)
                    p["free"] = free
                    for b in p["breaks"]:  # a call that runs into a break pushes the break back
                        if b[0] < free and b[1] > offered and b[0] >= offered:
                            ln = b[1] - b[0]
                            b[0], b[1] = free, free + ln
                    p["calls"].append((offered, answered, end, free, contact_id, qd["id"]))
                    wait = (answered - enq).total_seconds()
                    C["offers"].add(TID, contact_id, attempt, qd["id"], call_id, a["id"], a["ext"], offered, "answered", None, round(wait, 1))
                    answered_by, agent = a["ext"], a
                    st["answered"] += 1
                    st["sla_in"] += wait <= qd["sla"]
                    qrow = dict(answered=answered, agent=a, wait=wait, outcome="completed", talk=talk, end=end)
                C["legs"].add(TID, contact_id, call_id, qd["id"], "voice", enq, enq, 5 if queue_key == "vip" else 0, lang, intent,
                              qrow["answered"], qrow["agent"]["id"] if qrow["agent"] else None,
                              qrow["agent"]["ext"] if qrow["agent"] else None, round(qrow["wait"], 1),
                              qrow["outcome"] == "completed" and qrow["wait"] <= qd["sla"], qrow["end"], qrow["outcome"],
                              qrow["outcome"] == "abandoned" and qrow["wait"] < 5,
                              round(qrow["talk"], 1) if qrow["talk"] else None, qrow["end"])
            # The call itself (the phone system answers at once: AI agent, greeting or queue music).
            ans = t + timedelta(seconds=1)
            dur = int((end - t).total_seconds())
            recorded = agent is not None
            C["cdrs"].add(TID, call_id, r.uuid() + "@carrier", cust["phone"], D.MAIN_NUMBER, "public", t, ans, end, dur,
                          max(0, dur - 1), "NORMAL_CLEARING", "PCMA", "PCMA", "inbound", 200, r.randint(80, 900),
                          round(r.uniform(4.0, 4.45), 2), round(r.uniform(2, 18), 2), round(r.uniform(0, 0.6), 2), None,
                          f"/recordings/{TID}/{call_id}.wav" if recorded else None, end)
            C["calls"].add(TID, call_id, None, "inbound", cust["phone"], cust["name"], D.MAIN_NUMBER,
                           [agent["ext"]] if agent else [], answered_by, contact_id,
                           self.queues[queue_key]["id"] if queue_key else None, t, ans, end, dur, max(0, dur - 1),
                           "NORMAL_CLEARING", recorded)
            topic = None
            if agent:
                topic = self._after_call(call_id, contact_id, agent, queue_key, lang, intent, qrow, insight_from, cust)
            if ai_part:
                session, pa, outcome, reason, started, ended, contact, tools = ai_part
                self._ai_part(call_id, session, cust, pa, lang, topic or intent, outcome, reason, started, ended, contact, "inbound", tools)
        self._rayan(day0, frac)
        self._states(plan)

    def _after_call(self, call_id, contact_id, a, queue_key, lang, intent, qrow, insight_from, cust):
        r, C = self.r, self.C
        qd = self.queues[queue_key]
        sent = max(-1.0, min(1.0, r.gauss(0.25 if qrow["wait"] < qd["sla"] else -0.05, 0.35)))
        label = "positive" if sent > 0.2 else ("negative" if sent < -0.2 else "neutral")
        # About one caller in six stays on for the post-call survey (054); the 1-5 score follows the mood.
        rc = self.r_csat
        if rc.random() < 0.17:
            w = {"positive": [1, 2, 6, 30, 61], "neutral": [4, 10, 34, 36, 16], "negative": [30, 32, 24, 10, 4]}[label]
            score = rc.choices([1, 2, 3, 4, 5], weights=w)[0]
            t0 = qrow["end"] + timedelta(seconds=rc.randint(2, 6))
            C["csat"].add(TID, self.csat_flow, 1, "post-call-csat", call_id, "csat", a["ext"], "completed", "finished",
                          json.dumps([{"tag": "csat", "value": str(score)}]), t0, t0 + timedelta(seconds=rc.randint(12, 40)))
        if r.random() < 0.07:
            score = max(35.0, min(100.0, r.gauss(a["qa"] + (4 if label == "positive" else -5 if label == "negative" else 0), 6)))
            auto_fail = r.random() < 0.01
            if auto_fail:
                score = min(score, 45.0)
            human = r.random() < 0.15
            sections = [{"name": n, "score_pct": round(max(0, min(100, r.gauss(score, 7))), 1)}
                        for n in ("Greeting and verification", "Understanding the need", "Resolution", "Empathy and tone", "Closing")]
            sample = (TID, r.uuid(), call_id, contact_id, a["id"], a["ext"], qd["id"], "northwind-standard",
                      "Northwind service standard", "3", round(score, 1), score >= 80 and not auto_fail, auto_fail,
                      "human" if human else "ai", "reviewed" if human else "auto",
                      qrow["end"] + timedelta(minutes=r.randint(2, 600)), json.dumps(sections), label)
            if qrow["end"] < insight_from:  # inside the insight window every call is scored (below)
                C["qa"].add(*sample)
        if qrow["end"] < insight_from:
            return
        if qrow["end"] < self.now - timedelta(days=30):
            r = self.r_old  # the first month of insights came later; the last 30 days keep their figures
        topic = self._trend(intent, queue_key, qrow["end"])
        cid = r.uuid()
        talk_ms = int(qrow["talk"] * 1000)
        agent_ratio = max(0.2, min(0.8, r.gauss(0.46, 0.08)))
        silence = int(talk_ms * r.uniform(0.05, 0.14))
        speech = talk_ms - silence
        C["iconv"].add(cid, TID, call_id, "voice", "ended", a["ext"], a["id"], qd["id"], contact_id, "inbound", lang, "live",
                       qrow["answered"], qrow["end"], round(sent, 2), "done", qrow["answered"], qrow["end"], None, None)
        summary = D.SUMMARY.get(topic, "Customer call handled and resolved.")
        C["isum"].add(cid, TID, summary, "resolved" if r.random() < 0.86 else "follow_up", {"topic": topic, "language": lang},
                      "model", "demo-model", "confirmed" if r.random() < 0.7 else "draft", summary,
                      qrow["end"] + timedelta(seconds=40), qrow["end"] + timedelta(seconds=40))
        talk = None
        if qrow["end"] >= self.transcript_from:
            talk = self._said(cid, call_id, cust, a, topic, lang, label, talk_ms, qrow["answered"],
                              int(speech * agent_ratio), int(speech * (1 - agent_ratio)))
        C["iins"].add(TID, cid, int(speech * (1 - agent_ratio)), int(speech * agent_ratio), silence, int(talk_ms * r.uniform(0.01, 0.04)),
                      int(r.uniform(3, 18) * 1000), int(r.uniform(15, 70) * 1000), round(agent_ratio, 3), r.randint(0, 6),
                      topic, [topic.lower()], json.dumps([talk[2]] if talk and talk[2] else []), "[]", "model", "demo-model",
                      qrow["end"] + timedelta(seconds=45))
        self._score(cid, call_id, contact_id, a, qd, lang, sent, label, qrow, talk)
        return topic

    def _order_of(self, cust, call_id):
        """An order the call can be about: one of the customer's own, or a made-up number for a customer with
        none. The same order for the AI agent's part and the person's part of one call."""
        rnd = Rnd(int(md5("order:" + call_id)[:16], 16))
        if cust["orders"]:
            o = self.order_by_id[rnd.choice(cust["orders"])]
            return o["id"], o["items"][0]["name"], o["city"]
        return f"NW-{rnd.randint(400000, 418199)}", rnd.choice(D.PRODUCTS)[1], rnd.choice(D.CITIES)

    def _segments(self, cid, lines, times, lang, started, agent_speaker="agent"):
        seg = self.C["iseg"]
        for i, ((sp, text, tr, _tag), (s_ms, e_ms)) in enumerate(zip(lines, times)):
            seg.add(TID, cid, i + 1, agent_speaker if sp == "a" else "customer", text, lang, s_ms, e_ms,
                    round(0.9 + (int(md5(cid + str(i))[:4], 16) % 90) / 1000, 3), tr, "en" if tr else None,
                    300 + int(md5(cid + str(i))[4:7], 16) % 500 if tr else None, started + timedelta(milliseconds=e_ms))

    def _said(self, cid, call_id, cust, a, topic, lang, label, talk_ms, answered, agent_ms, customer_ms):
        """The transcript of a person's call (insight_segments). Its wording comes from a generator made from the
        call id, so the figures every other generator produces stay as they were."""
        rnd = Rnd(int(md5("talk:" + call_id)[:16], 16))
        order, product, city = self._order_of(cust, call_id)
        day = answered.astimezone(LOCAL).weekday() + rnd.randint(1, 3)
        lines, times, item = T.person_call(topic, lang, label, talk_ms, rnd, agent=a["name"].split(" ")[0], customer=cust["first"],
                                           order=order, product=product, city=city, day=day, agent_ms=agent_ms,
                                           customer_ms=customer_ms)
        self._segments(cid, lines, times, lang, answered)
        return lines, times, item

    def _ai_part(self, call_id, session, cust, ai, lang, intent, outcome, reason, started, ended, contact_id, direction, tools):
        """An AI agent's part of a call as conv-intel keeps it (migration 100): a conversation under call id
        "ai:<session>" with the session's facts, its transcript, a summary and a score on the AI scorecard.
        No call insight row, so the contact reasons and their trends count people's calls as before."""
        if ended < self.transcript_from:
            return
        C = self.C
        rnd = Rnd(int(md5("ai:" + session)[:16], 16))
        cid = str(uuid.uuid5(uuid.UUID(TID), "ai-conversation/" + session))
        order, _product, city = self._order_of(cust, call_id)
        total_ms = max(4000, int((ended - started).total_seconds() * 1000))
        day = started.astimezone(LOCAL).weekday() + rnd.randint(1, 3)
        lines, times, note, summary = T.ai_call(intent, lang, outcome, reason, total_ms, rnd, ai=ai["name"], order=order,
                                                city=city, day=day)
        sent = max(-1.0, min(1.0, rnd.gauss({"contained": 0.3, "handoff": 0.02}.get(outcome, -0.18), 0.28)))
        facts = {"outcome": outcome, "disclosed": True, "turns": (len(lines) + 1) // 2, "tools_called": tools}
        if reason:
            facts["handoff_reason"] = reason
        if reason == "error":
            facts["tools_failed"] = 1
        if reason == "tool_denied":
            facts["tools_denied"] = 1
        C["iconv"].add(cid, TID, "ai:" + session, "voice", "ended", None, None, None, contact_id, direction, lang, "live",
                       started, ended, round(sent, 2), "done", started, ended, ai["id"], json.dumps(facts))
        self._segments(cid, lines, times, lang, started)
        at = ended + timedelta(seconds=rnd.randint(6, 30))
        C["isum"].add(cid, TID, summary, {"contained": "resolved", "handoff": "transferred"}.get(outcome, "abandoned"),
                      {"topic": intent, "language": lang, "lookup": note}, "model", "demo-model", "draft", summary, at, at)
        answers, secs, score, passed, review = T.ai_answers(lines, times, outcome, reason, sent, rnd, lang)
        eid = str(uuid.uuid5(uuid.UUID(TID), "ai-evaluation/" + session))
        at = ended + timedelta(seconds=rnd.randint(25, 240))
        C["ieval"].add(eid, TID, cid, self.ai_scorecard_id, 1, None, None, None, "auto", "ai", score, passed, False, review,
                       json.dumps(answers, ensure_ascii=False), json.dumps(secs), "demo-model", round(sent, 2), at, at, at, ai["id"])
        C["ievent"].add(TID, eid, "scored", "service:conv-intel", "ai", score, at)

    def _score(self, cid, call_id, contact_id, a, qd, lang, sent, label, qrow, talk=None):
        """Every conversation scored by the AI within minutes of the call (P2-13): one evaluation in conv-intel
        (insight_evaluations) and the same in reporting (rpt_qa_evaluations), as conv-intel would publish it.
        About 3% were reviewed by a team lead, mostly agreeing with the AI score."""
        rq, C = self.r_qa, self.C
        score = max(35.0, min(100.0, rq.gauss(a["qa"] + (4 if label == "positive" else -5 if label == "negative" else 0), 6)))
        auto_fail = rq.random() < 0.01
        if auto_fail:
            score = min(score, 45.0)
        compliance = 0.0 if auto_fail else (50.0 if rq.random() < 0.025 else 100.0)
        secs = []
        for sid, name in QA_SECTIONS:
            if sid == "compliance":
                v = compliance
            elif sid == "empathy":
                v = rq.gauss(score + (-6 if label == "negative" else 2 if label == "positive" else 0), 8)
            else:
                v = rq.gauss(score, 7)
            secs.append({"id": sid, "name": name, "score_pct": round(max(0.0, min(100.0, v)), 1)})
        needs_review = auto_fail or compliance < 100 or rq.random() < 0.01
        reviewed = rq.random() < 0.03
        ai_score = round(score, 1)
        final = ai_score
        if reviewed:
            final = round(max(0.0, min(100.0, ai_score + (rq.gauss(0, 5) if rq.random() < 0.88 else rq.choice([-1, 1]) * rq.uniform(11, 25)))), 1)
        passed = final >= 80 and not auto_fail
        at = qrow["end"] + timedelta(seconds=rq.randint(25, 240))
        eid = rq.uuid()
        sj = json.dumps(secs)
        C["ieval"].add(eid, TID, cid, self.scorecard_id, 1, a["ext"], a["id"], qd["id"], "reviewed" if reviewed else "auto",
                       "human" if reviewed else "ai", final, passed, auto_fail, needs_review and not reviewed,
                       json.dumps(T.person_answers(talk[0], talk[1], secs, lang), ensure_ascii=False) if talk else "[]", sj,
                       "demo-model", round(sent, 2), at, at, at, None)
        C["qa"].add(TID, eid, call_id, contact_id, a["id"], a["ext"], qd["id"], self.scorecard_id, "Northwind service standard", "1",
                    final, passed, auto_fail, "human" if reviewed else "ai", "reviewed" if reviewed else "auto", at,
                    json.dumps([{"name": x["name"], "score_pct": x["score_pct"]} for x in secs]), label)
        C["ievent"].add(TID, eid, "scored", "service:conv-intel", "ai", ai_score, at)
        if reviewed:
            lead = at + timedelta(hours=rq.uniform(2, 30))
            C["ievent"].add(TID, eid, "reviewed", "admin@" + D.MAIL_DOMAIN, "supervisor", final, lead)

    def _trend(self, intent, queue_key, end) -> str:
        """The contact reason the insights record, with three stories for Call intelligence (P2-14): delivery
        delays rise over the last two weeks, an account access spike in the last three days (a login
        outage), and invoice copy calls fall in the last ten days (self-service invoices went live)."""
        rt = self.r_topic
        age = (self.now - end).total_seconds() / 86400
        roll = rt.random()
        if queue_key == "support" and age < 3 and intent != "Account access" and roll < 0.6:
            return "Account access"
        if queue_key in ("support", "arabic", "orders") and age < 14 and intent not in ("Delivery delay", "Account access") \
                and roll < 0.3 * (14 - age) / 14:
            return "Delivery delay"
        if intent == "Invoice copy" and age < 10 and roll < 0.6:
            return rt.choice(["Payment method", "Refund status"])
        return intent

    def _rayan(self, day0: datetime, frac: float):
        """Rayan's outbound payment reminders, weekdays 10:00-18:00."""
        r, C = self.r, self.C
        if day0.weekday() >= 5:
            return
        ray = D.AI_AGENTS[3]
        for _ in range(int(r.uniform(90, 140) * (0.8 + 0.4 * frac))):
            t = day0 + timedelta(hours=10, seconds=r.randint(0, 8 * 3600))
            if t > self.now:
                continue
            cust = r.choice(self.custs)
            call_id = r.uuid()
            reached = r.random() < 0.68
            dur = r.lognorm(75, 0.4) if reached else r.uniform(18, 30)
            end = t + timedelta(seconds=dur)
            ans = t + timedelta(seconds=r.uniform(4, 15)) if reached else None
            C["cdrs"].add(TID, call_id, r.uuid() + "@zc", D.MAIN_NUMBER, cust["phone"], "outbound", t, ans, end, int(dur),
                          int((end - ans).total_seconds()) if ans else 0, "NORMAL_CLEARING" if reached else "NO_ANSWER", "PCMA", "PCMA",
                          "outbound", 200 if reached else 480, r.randint(900, 3000), round(r.uniform(4.0, 4.4), 2),
                          round(r.uniform(2, 15), 2), round(r.uniform(0, 0.5), 2), "mobile", None, end)
            C["calls"].add(TID, call_id, None, "outbound", D.MAIN_NUMBER, D.NAME, cust["phone"], [], None, None, None, t, ans, end,
                           int(dur), int((end - ans).total_seconds()) if ans else 0, "NORMAL_CLEARING" if reached else "NO_ANSWER", False)
            outcome = session = None
            if reached:
                contain = ray["contain_start"] + (ray["contain_end"] - ray["contain_start"]) * frac
                outcome = "contained" if r.random() < contain else "handoff"
                session = r.uuid()
                C["ai"].add(TID, session, call_id, "voice", ray["name"], cust["lang"], "Payment reminder", ans, end,
                            round((end - ans).total_seconds(), 1), r.randint(3, 9), outcome,
                            "caller_request" if outcome == "handoff" else None,
                            self.queues["billing"]["name"] if outcome == "handoff" else None, None, ray["id"], [cust["lang"]],
                            1, 0, "appliance")
                self._ai_part(call_id, session, cust, ray, cust["lang"], "Payment reminder", outcome,
                              "caller_request" if outcome == "handoff" else None, ans, end, None, "outbound", 1)
            self._rayan_attempt(cust, call_id, t, ans, end, outcome, session)

    # The campaign's ids are derived from fixed names (uuid5), not drawn from the seed's random stream, so adding
    # it left every other row of the company unchanged.
    RAYAN_CAMPAIGN = str(uuid.uuid5(uuid.UUID(D.TENANT_ID), "campaign/payment_reminders"))
    RAYAN_LIST = str(uuid.uuid5(uuid.UUID(D.TENANT_ID), "campaign/payment_reminders/list"))

    def _rayan_attempt(self, cust, call_id, t, ans, end, ai_outcome, session):
        """One dial of Rayan's campaign: a record per customer, an attempt per call (same call id as the CDR)."""
        rec = self.ray_records.get(cust["phone"])
        if rec is None:
            rec = self.ray_records[cust["phone"]] = dict(
                id=str(uuid.uuid5(uuid.UUID(self.RAYAN_CAMPAIGN), cust["phone"])), cust=cust, attempts=0, counts={},
                first=t, last=t, last_outcome=None, flow=None)
        rec["attempts"] += 1
        out = "connected" if ans else "no_answer"
        rec["counts"][out] = rec["counts"].get(out, 0) + 1
        rec["last"], rec["last_outcome"] = t, out
        flow = None
        if ai_outcome == "contained":
            # what the caller agreed to: derived from the call id, so no extra random draws
            flow = ("paid", "promised", "promised", "resolved")[int(call_id[:2], 16) % 4]
            rec["flow"] = flow
        elif ai_outcome == "handoff":
            flow = "handoff"
        talk = int((end - ans).total_seconds()) if ans else None
        self.C["dial_att"].add(str(uuid.uuid5(uuid.UUID(self.RAYAN_CAMPAIGN), call_id)), TID, self.RAYAN_CAMPAIGN, rec["id"],
                               self.RAYAN_LIST, "ai_agent", call_id, cust["phone"], rec["attempts"], t, t, ans, end, out,
                               "NORMAL_CLEARING" if ans else "NO_ANSWER", talk, "rayan" if ans else None, session,
                               ans, end if ans else None, ai_outcome, flow,
                               "caller_request" if ai_outcome == "handoff" else None, True if ans else None)

    def _rayan_campaign(self):
        """Rayan's payment reminder campaign, paused so the appliance never places these calls for real."""
        recs = self.ray_records.values()
        first = min((x["first"] for x in recs), default=self.now)
        self.sql.append(
            f"INSERT INTO dialer_campaigns (id, tenant_id, name, description, mode, status, status_reason, default_country, "
            f"caller_id_number, caller_id_name, priority, settings, ai_agent_id, created_at, updated_at) VALUES "
            f"({q(self.RAYAN_CAMPAIGN)}, {q(TID)}, 'payment_reminders', "
            f"'Rayan calls customers whose installment is due and offers a payment link by SMS (demo data).', 'ai_agent', "
            f"'paused', 'Demo company: paused so no real calls are placed', 'AE', {q(D.MAIN_NUMBER)}, 'Northwind', 5, "
            f"{q(json.dumps({'source': 'Northwind order system (demo)', 'ai': {'max_concurrent': 5}}))}, 'rayan', "
            f"{q((first - timedelta(days=1)).isoformat())}, {q(self.now.isoformat())});")
        self.sql.append(
            f"INSERT INTO dialer_lists (id, tenant_id, campaign_id, name, source, added, created_at) VALUES "
            f"({q(self.RAYAN_LIST)}, {q(TID)}, {q(self.RAYAN_CAMPAIGN)}, 'Installments due', 'integration', {len(self.ray_records)}, "
            f"{q((first - timedelta(days=1)).isoformat())});")
        for x in recs:
            c = x["cust"]
            self.C["dial_rec"].add(x["id"], TID, self.RAYAN_CAMPAIGN, self.RAYAN_LIST, c["phone"], D.TIME_ZONE,
                                   {"name": c["name"], "language": c["lang"]}, c["id"], "done", x["attempts"], x["counts"],
                                   x["last"], x["last_outcome"], x["last"], x["first"] - timedelta(days=1), x["last"])

    def _states(self, plan):
        C = self.C
        for aid, p in plan.items():
            a = p["agent"]
            last = [None]

            def add(state, s, e, reason=None, contact=None, qid=None):
                # one row per (agent, start): skip empty segments and anything that would not move time forward
                if (e is not None and e <= s) or (last[0] is not None and s <= last[0]):
                    return
                last[0] = s
                C["states"].add(TID, aid, a["ext"], a["name"], state, reason, s, e, contact, qid)

            prev = self.pending_logout.pop(aid, None)
            if prev:
                prev[7] = p["start"]
                C["states"].add(*prev)
            items = [("call", c[0], c) for c in p["calls"]] + [("break", b[0], b) for b in p["breaks"] if b[0] < p["end"]]
            items.sort(key=lambda x: x[1])
            cur = p["start"]
            for kind, start, it in items:
                if start > self.now:
                    break
                if start < cur:  # a break overlapped by a late call: start it after the call
                    if kind == "break":
                        ln = it[1] - it[0]
                        start, it = cur, (cur, cur + ln, it[2])
                    else:
                        start = cur
                if start > cur:
                    add("available", cur, start)
                if kind == "call":
                    offered, answered, end, free, contact, qid = it
                    add("reserved", start, answered, None, contact, qid)
                    add("on_call", answered, min(end, self.now) if end > self.now else end, None, contact, qid)
                    if end < self.now:
                        add("wrap_up", end, min(free, self.now), None, contact, qid)
                    cur = free
                else:
                    add("away", start, min(it[1], self.now), it[2])
                    cur = it[1]
                if cur > self.now:
                    break
            end = max(p["end"], cur)
            if cur < self.now:
                if end > self.now:
                    # still on shift now: the live simulator takes over from here
                    add("available", cur, None)
                    continue
                if end > cur:
                    add("available", cur, end)
                self.pending_logout[aid] = [TID, aid, a["ext"], a["name"], "logged_out", None, end, None, None, None]

    # -- chat, WhatsApp, e-mail ---------------------------------------------------------------------
    def digital(self, per_day=210):
        r = self.r
        acc = {}
        for kind, name, enabled in (("whatsapp", "Northwind WhatsApp", True), ("chat", "Website chat", True),
                                    ("email", "support@northwind.demo (demo, not connected)", False)):
            acc[kind] = r.uuid()
            self.sql.append(f"INSERT INTO chn_accounts (id, tenant_id, kind, name, public_key, enabled, config, status) VALUES "
                            f"({q(acc[kind])}, {q(TID)}, {q(kind)}, {q(name)}, {q('nwdemo_' + secrets.token_hex(12))}, "
                            f"{q(enabled)}, '{{\"demo\": true}}', 'unchecked');")
        conv = Copy("chn_conversations", ["id", "tenant_id", "account_id", "channel", "customer_id", "status", "subject", "language",
                                          "priority", "queue_name", "queue_id", "contact_id", "agent_id", "user_id", "last_agent_id",
                                          "last_customer_message_at", "last_message_at", "first_response_at", "assigned_at",
                                          "closed_at", "close_reason", "disposition", "bot_turns", "created_at", "updated_at"])
        msg = Copy("chn_messages", ["id", "tenant_id", "conversation_id", "account_id", "direction", "author", "agent_user_id",
                                    "agent_id", "text", "status", "created_at", "sent_at", "updated_at"])
        ai = self.C["ai"]
        today = self.now.astimezone(LOCAL).date()
        first = today - timedelta(days=self.days - 1)
        for d in range(self.days):
            day = first + timedelta(days=d)
            day0 = datetime(day.year, day.month, day.day, tzinfo=LOCAL)
            frac = d / max(1, self.days - 1)
            for _ in range(int(per_day * (0.85 + 0.3 * frac) * r.uniform(0.9, 1.1))):
                t = day0 + timedelta(seconds=self._arrival_second([0.3] * 7 + [2, 4, 6, 7, 7, 6, 6, 6, 6, 6, 6, 6, 5, 5, 4, 3, 2]))
                if t > self.now:
                    continue
                channel = r.weighted(["whatsapp", "chat", "email"], [62, 28, 10])
                cust = r.choice(self.custs)
                lang = cust["lang"]
                qkey = r.weighted(["orders", "support", "billing", "sales", "vip"], [35, 30, 18, 12, 5])
                if lang == "ar" and r.random() < 0.5:
                    qkey = "arabic"
                topic = r.choice(D.THREAD_FOR_QUEUE[qkey])
                lines = D.THREADS[topic]
                order = r.choice(cust["orders"]) if cust["orders"] else "NW-" + str(r.randint(410000, 430000))
                bot_ok = channel != "email" and any(a == "bot" for a, _, _ in lines)
                age = (self.now - t).total_seconds()
                cid, contact = r.uuid(), r.uuid()
                members = [a for a in self.queues[qkey]["members"] if lang == "en" or "ar" in a["langs"]] or self.agents
                agent = None if bot_ok else r.choice(members)
                status, close_reason = "closed", ("bot_resolved" if bot_ok else r.choice(["closed_by_agent"] * 4 + ["closed_by_customer"]))
                if age < 3 * 3600 and not bot_ok and r.random() < 0.5:
                    status, close_reason = r.choice(["assigned", "assigned", "queued"]), None
                if status == "queued":
                    agent = None
                gap = 3600 * r.uniform(0.5, 6) if channel == "email" else r.uniform(20, 240)
                ts = t
                first_resp = None
                for author, en, ar in lines:
                    if author == "agent" and agent is None and status == "queued":
                        break
                    if author == "bot" and not bot_ok:
                        continue
                    text = (ar if lang == "ar" else en).format(o=order, n=cust["first"])
                    out = author != "customer"
                    if out and first_resp is None:
                        first_resp = ts
                    if ts > self.now:
                        break
                    msg.add(r.uuid(), TID, cid, acc[channel], "out" if out else "in", author,
                            agent["user_id"] if author == "agent" else None, agent["id"] if author == "agent" else None,
                            text, "read" if out else "received", ts, ts if out else None, ts)
                    last = ts
                    ts += timedelta(seconds=gap if out else r.uniform(15, 200))
                closed = last + timedelta(minutes=r.randint(2, 30)) if status == "closed" else None
                if closed and closed > self.now:
                    closed = None
                    status = "assigned" if agent else "queued"
                    close_reason = None
                qd = self.queues[qkey]
                conv.add(cid, TID, acc[channel], channel, cust["id"], status,
                         f"{topic} ({order})" if channel == "email" else None, lang, 5 if qkey == "vip" else 0,
                         None if bot_ok else qd["name"], None if bot_ok else qd["id"], None if bot_ok else contact,
                         agent["id"] if agent and status != "closed" else None, agent["user_id"] if agent and status != "closed" else None,
                         agent["id"] if agent else None, t, last, first_resp, (first_resp if agent else None), closed, close_reason,
                         ("resolved" if status == "closed" else None), sum(1 for a, _, _ in lines if a == "bot") if bot_ok else 0, t, last)
                if bot_ok:
                    ai.add(TID, r.uuid(), None, channel, "Noor", lang, topic, t, last, round((last - t).total_seconds(), 1),
                           len(lines), "contained", None, None, None, "noor", [lang], 1, 0, "appliance")
        self.copies += [conv, msg]

    # -- writing -------------------------------------------------------------------------------------
    # -- Team page (Teams-style chat, migrations 133-134) ------------------------------------------------
    def team_chat(self):
        """Three teams with channels, posts with threads, mentions and reactions, and a few one-to-one chats, from the
        last three days. Ids come from uuid5 and nothing is drawn from the seed's generators, so nothing else moves.
        Team descriptions say "demo data"; the console marks every page of the demo company "Demo data" as well."""
        s = self.sql
        ns = uuid.UUID(D.TENANT_ID)
        uid = lambda key: str(uuid.uuid5(ns, f"collab/{key}"))  # noqa: E731
        U = self.user_ids
        sup = [n for n, _ in D.SUPERVISORS]
        reem, james, mona = (U[n] for n in sup)
        admin = self.admin_id
        agents = [a["name"] for a in self.agents]
        ar_agents = [a["name"] for a in self.agents if "ar" in a["langs"]]
        now = self.now

        def at(days_ago: float, hh: int, mm: int) -> datetime:
            local = (now.astimezone(LOCAL) - timedelta(days=days_ago)).replace(hour=hh, minute=mm, second=0, microsecond=0)
            return min(local.astimezone(timezone.utc), now - timedelta(minutes=3))

        convs: dict[str, dict] = {}

        def conv(key, kind, title, created_by, members, owners=(), team=None, general=False, topic=None, created=None):
            cid = uid(f"conv/{key}")
            direct_key = ":".join(sorted(members)) if kind == "direct" else None
            created = created or now - timedelta(days=30)
            s.append("INSERT INTO collab_conversations (id, tenant_id, kind, title, topic, direct_key, created_by, created_at, updated_at, team_id, is_general) "
                     f"VALUES ({q(cid)}, {q(TID)}, {q(kind)}, {q(title) if title else 'NULL'}, {q(topic) if topic else 'NULL'}, "
                     f"{q(direct_key) if direct_key else 'NULL'}, {q(created_by)}, {q(created.isoformat())}, {q(created.isoformat())}, "
                     f"{q(team) if team else 'NULL'}, {'true' if general else 'false'});")
            convs[key] = dict(id=cid, seq=0, last=None, members=list(members), owners=set(owners), created=created)
            return key

        msgs: list[tuple] = []  # (conv key, id, seq, sender, body, mentions, created, thread_root, subject, priority, kind, meta)
        bumped: dict[str, int] = {}
        reactions: list[str] = []  # written after the messages they point at

        def post(key, sender, when, body, subject=None, priority="normal", thread=None, kind="text", meta=None, react=()):
            c = convs[key]
            c["seq"] += 1
            mid = uid(f"msg/{key}/{c['seq']}")
            mentions = sorted({m for m in U.values() if f"<@{m}>" in body} | ({admin} if f"<@{admin}>" in body else set()))
            msgs.append((key, mid, c["seq"], sender, body, mentions, when, thread, subject, priority, kind, meta or {}))
            if thread:
                bumped[thread] = c["seq"]
            c["last"] = max(c["last"] or when, when)
            for i, (who, emoji) in enumerate(react):
                reactions.append(f"INSERT INTO collab_reactions (tenant_id, message_id, user_id, emoji, created_at) VALUES "
                         f"({q(TID)}, {q(mid)}, {q(who)}, {q(emoji)}, {q((when + timedelta(minutes=2 + i)).isoformat())});")
            return mid

        def team(key, name, desc, vis, color, owner, members):
            tid = uid(f"team/{key}")
            created = now - timedelta(days=45)
            s.append("INSERT INTO collab_teams (id, tenant_id, name, description, visibility, color, created_by, created_at, updated_at) VALUES "
                     f"({q(tid)}, {q(TID)}, {q(name)}, {q(desc)}, {q(vis)}, {q(color)}, {q(owner)}, {q(created.isoformat())}, {q(created.isoformat())});")
            everyone = [owner] + [m for m in dict.fromkeys(members) if m != owner]
            for m in everyone:
                s.append(f"INSERT INTO collab_team_members (tenant_id, team_id, user_id, role, joined_at) VALUES "
                         f"({q(TID)}, {q(tid)}, {q(m)}, {q('owner' if m == owner else 'member')}, {q(created.isoformat())});")
            return tid, everyone, created

        def channel(key, team_id, everyone, owner, title, topic=None, general=False, created=None):
            k = conv(key, "channel", title, owner, everyone, owners={owner}, team=team_id, general=general, topic=topic, created=created)
            if general:
                post(k, owner, convs[k]["created"], "", kind="system", meta={"action": "team_created", "title": title})
            return k

        # Customer care: everyone on the floor.
        care_id, care_all, care_at = team("care", "Customer care", "Front line for calls, chat, WhatsApp and e-mail. Northwind demo data.",
                                          "public", "teal", reem, [james, mona, admin] + [U[n] for n in agents])
        g = channel("care/general", care_id, care_all, reem, "General", general=True, created=care_at)
        esc = channel("care/escalations", care_id, care_all, reem, "Escalations", "Calls and chats that need a supervisor", created=care_at)
        hand = channel("care/handover", care_id, care_all, reem, "Shift handover", "What the next shift needs to know", created=care_at)
        # Arabic desk: Arabic speakers.
        ar_id, ar_all, ar_at = team("arabic", "Arabic desk", "Arabic-language callers and translations. Northwind demo data.",
                                    "public", "emerald", mona, [reem, admin] + [U[n] for n in ar_agents])
        ag = channel("arabic/general", ar_id, ar_all, mona, "General", general=True, created=ar_at)
        tr = channel("arabic/translations", ar_id, ar_all, mona, "Translations", "Wording for replies and templates", created=ar_at)
        # Supervisors: private.
        sv_id, sv_all, sv_at = team("supervisors", "Supervisors", "Staffing, targets and coaching. Private. Northwind demo data.",
                                    "private", "violet", reem, [james, mona, admin])
        sg = channel("supervisors/general", sv_id, sv_all, reem, "General", general=True, created=sv_at)
        st = channel("supervisors/staffing", sv_id, sv_all, reem, "Staffing", "Shifts, breaks and cover", created=sv_at)

        a = lambda i: U[agents[i % len(agents)]]  # noqa: E731
        m = lambda x: f"<@{x}>"  # noqa: E731
        # General
        p = post(g, reem, at(2, 8, 5), "Good morning team. Billing is expected to be busy until 11 because of the new invoices. "
                 "Please keep wrap-up under 30 seconds where you can.", subject="Busy morning on Billing", priority="important",
                 react=[(a(0), "👍"), (a(3), "👍"), (james, "👍"), (a(5), "🙏")])
        post(g, a(3), at(2, 8, 12), "Noted. I'll stay on Billing until the queue is under a minute.", thread=p)
        post(g, james, at(2, 8, 20), f"Thanks {m(a(3))}. I've moved two people from Sales to cover.", thread=p)
        post(g, a(0), at(2, 13, 40), "The new refund script is live in the knowledge base. Read it before your next call, please.",
             react=[(reem, "❤️"), (a(2), "👍")])
        p2 = post(g, mona, at(1, 9, 0), "Customer satisfaction last week was 4.4 out of 5. **Thank you all.**\n"
                  "- Fastest replies on WhatsApp so far\n- Two customers named Aisha in their survey\n- Order tracking calls are down 12%",
                  subject="Last week in numbers", react=[(a(0), "🎉"), (a(1), "🎉"), (a(2), "👍"), (reem, "❤️"), (admin, "👏")])
        post(g, a(0), at(1, 9, 14), "That's lovely to hear, thank you!", thread=p2)
        post(g, a(6), at(1, 9, 20), "Order tracking is down because the AI agent answers most of them now.", thread=p2)
        post(g, admin, at(0, 8, 2), f"Reminder: the fire drill is at 15:00 today. {m(reem)} and {m(james)} will lead the floor.",
             subject="Fire drill at 15:00", priority="important", react=[(reem, "👍"), (james, "👍")])
        # Escalations
        e1 = post(esc, a(4), at(1, 11, 25), f"{m(james)} a caller on order 5521 wants a manager. Delivery is 6 days late and they asked for a refund.",
                  priority="urgent")
        post(esc, james, at(1, 11, 27), "Transfer to 2102, I'll take it.", thread=e1)
        post(esc, james, at(1, 11, 52), "Done: refund approved and a voucher sent. Case CS-7001 is closed.", thread=e1, react=[(a(4), "🙏")])
        e2 = post(esc, a(7), at(0, 10, 10), f"{m(reem)} WhatsApp customer is upset about a double charge on invoice INV-2207. Can you look?")
        post(esc, reem, at(0, 10, 15), "Looking now. Keep them on the chat, please.", thread=e2)
        # Shift handover
        h1 = post(hand, a(1), at(1, 15, 55), "For the evening shift:\n1. Callback list has 7 customers, all in the CRM\n"
                  "2. Billing queue is back to normal\n3. VIP desk had one complaint, case CS-7012", subject="Afternoon handover")
        post(hand, a(5), at(1, 16, 5), "Got it, I'll start with the callbacks.", thread=h1)
        post(hand, a(2), at(0, 7, 58), "Morning shift is in. Nothing open from the night.", subject="Morning handover", react=[(reem, "👍")])
        # Arabic desk
        post(ag, mona, at(2, 9, 30), "New WhatsApp templates in Arabic are approved. They're in the template list now.",
             subject="Arabic templates approved", react=[(U[ar_agents[0]], "👍"), (U[ar_agents[1]], "🎉")])
        t1 = post(tr, U[ar_agents[1]], at(1, 14, 5), "What's the best Arabic wording for \"your refund is on its way\"?")
        post(tr, mona, at(1, 14, 12), "استردادك في الطريق إليك. Short and friendly.", thread=t1)
        post(tr, U[ar_agents[2 % len(ar_agents)]], at(1, 14, 20), "We use the same line in the e-mail template too.", thread=t1)
        # Supervisors
        s1 = post(sg, reem, at(1, 17, 0), "Service level on Billing dropped to 71% this morning. I'd like to add one more person to the "
                  "morning shift next week.", subject="Billing service level", priority="important")
        post(sg, james, at(1, 17, 10), "Agreed. Daniel can move from Sales on Monday and Tuesday.", thread=s1)
        post(sg, admin, at(1, 17, 25), "Approved. Please update the shift plan.", thread=s1, react=[(reem, "👍")])
        post(st, mona, at(0, 9, 5), f"{m(admin)} two people are off sick today, so the Arabic queue is short until 13:00.", priority="important")
        # One-to-one chats and a meeting card
        d1 = conv("dm/admin-reem", "direct", None, reem, [admin, reem])
        post(d1, reem, at(0, 9, 40), "Do you have 10 minutes after lunch to look at next month's targets?")
        post(d1, admin, at(0, 9, 44), "Yes, 13:30 works.")
        post(d1, reem, at(0, 9, 46), "Great, I'll start a meeting from here at 13:30.")
        d2 = conv("dm/reem-aisha", "direct", None, a(0), [reem, a(0)])
        post(d2, a(0), at(0, 10, 2), "Can you listen in on my next VIP call? I'd like feedback on the opening.")
        post(d2, reem, at(0, 10, 4), "Sure, start it when you're ready and I'll join.")
        d3 = conv("dm/james-admin", "direct", None, james, [admin, james])
        post(d3, james, at(0, 11, 15), "The Sales campaign report is ready. I've put the summary in the Supervisors team.")

        # Members: everyone has read everything except the latest few, so badges show for the people who sign in.
        for key, c in convs.items():
            last = c["seq"]
            for mem in c["members"]:
                unread = 2 if mem in (admin, reem) and key in ("care/general", "care/escalations", "dm/admin-reem", "supervisors/staffing") else 0
                read = max(0, last - unread)
                role = "owner" if mem in c["owners"] else "member"
                s.append(f"INSERT INTO collab_members (tenant_id, conversation_id, user_id, role, joined_at, last_read_seq) VALUES "
                         f"({q(TID)}, {q(c['id'])}, {q(mem)}, {q(role)}, {q(c['created'].isoformat())}, {read});")
            if c["last"]:
                s.append(f"UPDATE collab_conversations SET last_seq = {last}, last_message_at = {q(c['last'].isoformat())}, "
                         f"updated_at = {q(c['last'].isoformat())} WHERE id = {q(c['id'])};")
        rows = []
        for key, mid, seq, sender, body, mentions, when, thread, subject, priority, kind, meta in msgs:
            ment = "ARRAY[" + ",".join(q(x) for x in mentions) + "]::uuid[]" if mentions else "'{}'::uuid[]"
            rows.append(f"({q(mid)}, {q(TID)}, {q(convs[key]['id'])}, {seq}, {q(sender)}, {q(kind)}, {q(body)}, {ment}, "
                        f"{q(json.dumps(meta))}::jsonb, {q(when.isoformat())}, {q(thread) if thread else 'NULL'}, "
                        f"{q(subject) if subject else 'NULL'}, {q(priority)})")
        s.append("INSERT INTO collab_messages (id, tenant_id, conversation_id, seq, sender_id, kind, body, mentions, meta, created_at, "
                 "thread_root, subject, priority) VALUES\n" + ",\n".join(rows) + ";")
        for root, seq in bumped.items():
            s.append(f"UPDATE collab_messages SET bumped_seq = {seq} WHERE id = {q(root)};")
        s.extend(reactions)

    def run(self):
        t0 = time.time()
        self.org()
        self.knowledge()
        self.customers()
        self.history()
        self.digital()
        self.team_chat()
        gen = time.time() - t0
        script = io.StringIO()
        script.write("BEGIN;\n")
        script.write(WIPE_SQL)
        script.write("\n".join(self.sql) + "\n")
        for c in self.copies:
            script.write(c.sql())
        script.write("ANALYZE cdrs; ANALYZE rpt_calls; ANALYZE rpt_queue_legs; ANALYZE rpt_agent_states;\n"
                     "ANALYZE rpt_ai_sessions; ANALYZE insight_conversations; ANALYZE insight_segments; ANALYZE insight_summaries;\n"
                     "ANALYZE insight_call_insights; ANALYZE insight_evaluations;\nCOMMIT;\n")
        body = script.getvalue()
        t1 = time.time()
        r = subprocess.run(psql_cmd_any(self.env), input=body, capture_output=True, text=True)
        if r.returncode != 0:
            raise SystemExit(f"loading the demo company failed: {r.stderr.strip()[:2000]}")
        load = time.time() - t1
        self.write_files()
        s = self.stats
        ans = max(1, s["answered"])
        print(f"northwind: seeded in {gen + load:.0f} s (generate {gen:.0f} s, load {load:.0f} s, {len(body) / 1e6:.0f} MB)")
        print(f"northwind: {len(self.agents)} agents, {len(self.custs)} customers, {len(self.orders)} orders, "
              f"{s['calls']} inbound calls over {self.days} days; AI first {100 * s['ai'] / max(1, s['calls']):.0f}%, "
              f"contained {100 * s['contained'] / max(1, s['ai']):.0f}% of those; queue legs {s['legs']}, answered {s['answered']}, "
              f"abandoned {100 * s['abandoned'] / max(1, s['legs']):.1f}%, in service level {100 * s['sla_in'] / ans:.1f}%")
        counts = ", ".join(f"{c.table} {c.n}" for c in self.copies)
        print(f"northwind: rows: {counts}")

    def write_files(self):
        LOGINS.parent.mkdir(parents=True, exist_ok=True)
        old = os.umask(0o077)
        try:
            lines = ["# Northwind Demo sign-ins (made-up people). Same web password for everyone; kept across resets.",
                     "# Web console: https://<appliance>:9443 - sign in with the e-mail below.",
                     f"web_password\t{self.demo_password}",
                     f"admin\tadmin@{D.MAIL_DOMAIN}"]
            for name, ext, roles, langs, _ in self.people:
                lines.append(f"user_{ext}\t{email_of(name)}\t{'+'.join(roles)}\t{name}")
            for ext, pw in self.sip_pw.items():
                lines.append(f"sip_{ext}\t{pw}")
            LOGINS.write_text("\n".join(lines) + "\n")
            LOGINS.chmod(0o600)
        finally:
            os.umask(old)
        OUT.mkdir(exist_ok=True)
        custs = [{"id": c["id"], "name": c["name"], "phone": c["phone"], "email": c["email"], "language": c["lang"],
                  "tier": "plus" if c["vip"] else "standard", "orders": c["orders"]} for c in self.custs]
        (OUT / "orders.json").write_text(json.dumps({"company": D.NAME, "generated_at": self.now.isoformat(timespec="seconds"),
                                                     "customers": custs, "orders": self.orders}, ensure_ascii=False))


# ------------------------------------------------------------------------------- mock order system


def connect_orders():
    """Webhook connection from integrations to the mock order system: caller lookup (crm_lookup_contact,
    screen pops) and tickets (AI agents' create_ticket). Best effort: skipped with a note when the
    integrations service or the dev token tool is not there."""
    import urllib.error
    import urllib.request
    devtoken = COMPOSE_DIR / "secrets" / "acd-dev-keys" / "devtoken"
    base = f"http://127.0.0.1:8095/api/v1/tenants/{TID}/integrations"
    if not devtoken.exists():
        print("northwind: no dev token tool (run make up first); order system not connected")
        return
    # A person-like subject: integrations gives service subjects no admin role.
    tok = subprocess.run([str(devtoken), "-keys", str(devtoken.parent), "-tid", TID, "-sub", "northwind-seed",
                          "-roles", "tenant_admin", "-aud", "integrations"], capture_output=True, text=True).stdout.strip()

    def call(method, path, body=None):
        req = urllib.request.Request(base + path, method=method, data=json.dumps(body).encode() if body else None,
                                     headers={"Authorization": f"Bearer {tok}", "Content-Type": "application/json",
                                              "X-Requested-With": "zenconnect"})
        with urllib.request.urlopen(req, timeout=10) as r:
            return json.loads(r.read() or b"{}")

    name = "Northwind order system (demo)"
    try:
        for c in call("GET", "/connections?limit=200").get("items", []):
            if c.get("name") == name:
                call("DELETE", f"/connections/{c['id']}")
        o = "http://demo-orders:8080"
        made = call("POST", "/connections", {
            "connector": "webhook", "name": name,
            "config": {"url": f"{o}/events", "live_events": False, "log_calls": False,
                       "lookup_url": f"{o}/lookup", "ticket_url": f"{o}/tickets"},
            "secrets": {"signing_secret": "whsec_" + base64.b64encode(secrets.token_bytes(32)).decode()}})
        print(f"northwind: order system connected to integrations (connection {made.get('id')})")
    except (urllib.error.URLError, OSError, ValueError) as e:
        print(f"northwind: could not connect the order system to integrations ({e}); run `python3 deploy/demo/northwind.py connect` once the stack is up")


# ------------------------------------------------------------------------------------------------ main


def status(env):
    tables = ["web_users", "acd_agents", "acd_queues", "chn_customers", "chn_conversations", "chn_messages", "cdrs", "rpt_calls",
              "rpt_queue_legs", "rpt_offers", "rpt_agent_states", "rpt_ai_sessions", "rpt_qa_evaluations",
              "insight_conversations", "insight_evaluations", "insight_knowledge_articles"]
    sql = " UNION ALL ".join(f"SELECT '{t}', count(*) FROM {t} WHERE tenant_id = '{TID}'" for t in tables)
    out = psql(env, f"SELECT name, demo FROM tenants WHERE id = '{TID}';")
    if not out:
        print("northwind: not seeded")
        return
    print(f"northwind: {out}")
    print(psql(env, sql + ";"))
    print("history from-to:", psql(env, f"SELECT min(start_stamp), max(start_stamp) FROM cdrs WHERE tenant_id = '{TID}';"))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("command", nargs="?", default="reset", choices=["reset", "remove", "status", "connect"])
    ap.add_argument("--days", type=int, default=182, help="days of history (default 182, about six months)")
    ap.add_argument("--seed", type=int, default=7, help="random seed (same seed, same company)")
    ap.add_argument("--no-connect", action="store_true", help="skip connecting the mock order system to integrations")
    a = ap.parse_args()
    env = load_env()
    if a.command == "status":
        return status(env)
    if a.command == "connect":
        return connect_orders()
    if a.command == "remove":
        psql(env, "BEGIN;" + WIPE_SQL + "COMMIT;")
        print("northwind: removed")
        return
    random.seed(a.seed)
    now = datetime.now(timezone.utc).replace(second=0, microsecond=0)
    t0 = time.time()
    Seed(env, a.seed, a.days, now).run()
    if not a.no_connect:
        connect_orders()
        # the order system reads orders.json at start; restart it when it runs
        subprocess.run(compose("--profile", "demo", "restart", "demo-orders"), capture_output=True)
    print(f"northwind: ready in {time.time() - t0:.0f} s")


if __name__ == "__main__":
    main()
