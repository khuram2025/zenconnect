#!/usr/bin/env python3
"""Carrier-interface lab helper: runs the real pbx-provisioner trunk code against the lab database.

Reads sip_trunks with pbx_provisioner.read_db(), writes kamailio_trunk_address with edge_rows() and
write_edge(), and prints what FreeSWITCH would get for each trunk (gateway rendered or not, its Contact
parameters) as JSON. Every DNS lookup is recorded (none is expected for bound or disabled trunks).
Runs inside the lab's appliance network namespace (database on 127.0.0.1). NATS is not used here.
"""
import json
import os
import socket
import sys
import types

for name in ("nats", "nats.js", "nats.js.api", "nats.js.errors"):
    sys.modules.setdefault(name, types.ModuleType(name))
for attr in ("AckPolicy", "ConsumerConfig", "DeliverPolicy", "StorageType", "StreamConfig"):
    setattr(sys.modules["nats.js.api"], attr, object)
sys.modules["nats.js.errors"].NotFoundError = Exception

LOOKUPS = []
_real = socket.getaddrinfo


def _recorded(host, *a, **k):
    LOOKUPS.append(str(host))
    return _real(host, *a, **k)


socket.getaddrinfo = _recorded
sys.path.insert(0, os.environ.get("PROVISIONER_DIR", "/provisioner"))
import pbx_provisioner as pp  # noqa: E402
import render  # noqa: E402

tenants, trunks, secrets_, dids = pp.read_db()
rows = pp.edge_rows(trunks)
changed = pp.write_edge(rows)
out = {"carrier_ips": list(pp.CARRIER_IPS), "edge_rows": rows, "edge_changed": changed, "dns_lookups": LOOKUPS,
       "trunks": {}}
for tr in trunks:
    state = render.carrier_state(tr, pp.CARRIER_IPS)
    gw = tr["enabled"] and state != "missing"
    out["trunks"][tr["name"]] = {"id": tr["id"], "enabled": tr["enabled"], "carrier": state, "gateway": gw,
                                 "contact_params": render.trunk_opts(tr) if gw else None,
                                 "gateway_xml_has_bind": gw and f"zb={tr['local_bind']}" in
                                 render.gateway_xml(tr, "lab", "10.20.0.10:5060") if tr["local_bind"] else None}
print(json.dumps(out, indent=1))
