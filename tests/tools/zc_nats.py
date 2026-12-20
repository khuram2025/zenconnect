#!/usr/bin/env python3
"""Test helper for ZenConnect NATS contracts (ADR 0003). Needs nats-py (tests/.venv).
Credentials from env NATS_APP_USER / NATS_APP_PASSWORD; server NATS_URL (default nats://127.0.0.1:4222).

  zc_nats.py ext-event <created|updated|deleted> <tenant_id> <ext> [display_name]   publish, print event id
  zc_nats.py last-seq <stream>                                                     print last sequence (0 if none)
  zc_nats.py collect <stream> <after_seq>                                          JSON lines {seq, subject, msg_id, event}
  zc_nats.py kv-keys <bucket> [prefix]                                             JSON lines {key, value} (none if no bucket)
"""
import asyncio
import json
import os
import sys
import time
import uuid
from datetime import datetime, timezone

import nats
from nats.js.api import ConsumerConfig, DeliverPolicy, StorageType, StreamConfig
from nats.js.errors import NotFoundError


def uuid7():
    ms = time.time_ns() // 1_000_000
    rnd = int.from_bytes(os.urandom(10), "big")
    v = ((ms & ((1 << 48) - 1)) << 80) | (0x7 << 76) | (((rnd >> 62) & 0xFFF) << 64) | (0b10 << 62) | (rnd & ((1 << 62) - 1))
    return str(uuid.UUID(int=v))


async def connect():
    return await nats.connect(servers=[os.environ.get("NATS_URL", "nats://127.0.0.1:4222")],
                              user=os.environ["NATS_APP_USER"], password=os.environ["NATS_APP_PASSWORD"],
                              name="zc-test")


async def ext_event(kind, tid, ext, name=""):
    nc = await connect()
    js = nc.jetstream()
    try:
        await js.stream_info("ZC_PBX")
    except NotFoundError:
        await js.add_stream(StreamConfig(name="ZC_PBX", subjects=["zc.*.pbx.extension.*"], storage=StorageType.FILE))
    eid = uuid7()
    ev = {"specversion": "1.0", "id": eid, "type": f"zc.pbx.extension.{kind}", "source": "service/zc-test",
          "time": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
          "tenantid": tid, "correlationid": eid, "subject": f"extension/{ext}",
          "datacontenttype": "application/json", "dataschema": f"zc.pbx.extension.{kind}/v1",
          "data": {"extension": ext, "display_name": name}}
    await js.publish(f"zc.{tid}.pbx.extension.{kind}", json.dumps(ev).encode(), headers={"Nats-Msg-Id": eid})
    await nc.close()
    print(eid)


async def last_seq(stream):
    nc = await connect()
    try:
        info = await nc.jetstream().stream_info(stream)
        print(info.state.last_seq)
    except NotFoundError:
        print(0)
    await nc.close()


async def collect(stream, after):
    nc = await connect()
    js = nc.jetstream()
    sub = await js.subscribe(">", stream=stream, ordered_consumer=True,
                             config=ConsumerConfig(deliver_policy=DeliverPolicy.BY_START_SEQUENCE,
                                                   opt_start_seq=int(after) + 1))
    while True:
        try:
            m = await sub.next_msg(timeout=1.5)
        except (asyncio.TimeoutError, nats.errors.TimeoutError):
            break
        print(json.dumps({"seq": m.metadata.sequence.stream, "subject": m.subject,
                          "msg_id": (m.headers or {}).get("Nats-Msg-Id"), "event": json.loads(m.data)}))
    await nc.close()


def envelope(subject, data, tenantid=None):
    """CloudEvents envelope (ADR 0003 / 0005): a command for zc.<tid>.<domain>.cmd.<action>, otherwise an
    event whose type is zc.<domain>.<entity>.<event> (e.g. zc.pbx.trunk.updated)."""
    p = subject.split(".")
    eid = os.environ.get("ZC_ENVELOPE_ID") or uuid7()  # fixed id: idempotent-retry tests
    typ = f"zc.{p[2]}.cmd.{p[4]}" if len(p) > 4 and p[3] == "cmd" else "zc." + ".".join(p[2:])
    return {"specversion": "1.0", "id": eid, "type": typ, "source": "service/zc-test",
            "time": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "tenantid": tenantid or p[1], "correlationid": data.get("call_id") or eid,
            "datacontenttype": "application/json", "dataschema": f"{typ}/v1", "data": data}


async def publish(subject, data_json, tenantid=None):
    """Publish a CloudEvents envelope without waiting for a reply (fire-and-forget commands)."""
    nc = await connect()
    await nc.publish(subject, json.dumps(envelope(subject, json.loads(data_json), tenantid)).encode())
    await nc.flush()
    await nc.close()
    print(json.dumps({"published": subject}))


async def request(subject, data_json, tenantid=None, timeout="10"):
    """Send a command, print the raw reply body (so a JetStream PubAck would be visible)."""
    nc = await connect()
    try:
        m = await nc.request(subject, json.dumps(envelope(subject, json.loads(data_json), tenantid)).encode(),
                             timeout=float(timeout))
        print(m.data.decode())
    except Exception as e:  # noqa: BLE001
        print(json.dumps({"error": type(e).__name__}))
    await nc.close()


async def stub_acd(tid, mode, seconds, fallback_ext=""):
    """Answer zc.<tid>.queue.cmd.enqueue like an ACD would:
       accept   -> {ok:true, contact_id, queue_id, position:1}
       fallback -> {ok:false, code:queue_full, fallback:{type:extension, value:<fallback_ext>}}
       refuse   -> {ok:false, code:no_agents}
    Prints one JSON line per request: {call_id, queue_number, tenant_ok, contact_id, queue_id}."""
    nc = await connect()

    async def handler(msg):
        env = json.loads(msg.data)
        d = env.get("data") or {}
        out = {"call_id": d.get("call_id"), "queue_number": d.get("queue_number"),
               "envelope_ok": env.get("specversion") == "1.0" and env.get("type") == "zc.queue.cmd.enqueue",
               "tenant_ok": env.get("tenantid") == tid}
        if mode == "accept":
            rep = {"ok": True, "contact_id": uuid7(), "queue_id": str(uuid.uuid4()), "position": 1}
            out.update(contact_id=rep["contact_id"], queue_id=rep["queue_id"])
        elif mode == "fallback":
            rep = {"ok": False, "code": "queue_full", "message": "test",
                   "fallback": {"type": "extension", "value": fallback_ext}}
        else:
            rep = {"ok": False, "code": "no_agents", "message": "test"}
        await msg.respond(json.dumps(rep).encode())
        print(json.dumps(out), flush=True)

    await nc.subscribe(f"zc.{tid}.queue.cmd.enqueue", cb=handler)
    await nc.flush()
    print(json.dumps({"ready": True}), flush=True)
    await asyncio.sleep(float(seconds))
    await nc.close()


async def kv_keys(bucket, prefix=""):
    nc = await connect()
    try:
        kv = await nc.jetstream().key_value(bucket)
        try:
            keys = await kv.keys()
        except Exception:  # noqa: BLE001 - nats-py raises NoKeysError on an empty bucket
            keys = []
        for k in sorted(keys):
            if k.startswith(prefix):
                e = await kv.get(k)
                try:
                    v = json.loads(e.value) if e.value else None
                except ValueError:
                    v = None
                print(json.dumps({"key": k, "value": v}))
    except Exception:  # noqa: BLE001 - no such bucket
        pass
    await nc.close()


if __name__ == "__main__":
    cmd, args = sys.argv[1], sys.argv[2:]
    asyncio.run({"ext-event": ext_event, "last-seq": last_seq, "collect": collect,
                 "request": request, "publish": publish, "stub-acd": stub_acd,
                 "kv-keys": kv_keys}[cmd](*args))
