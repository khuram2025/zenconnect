"""Unit tests for the dedicated carrier interface (migration 050, docs/carrier-interface.md): what the
provisioner renders for a trunk bound to a local carrier address, and the edge rows it writes.
Synthetic addresses only (RFC 5737 / RFC 6598)."""
import os
import socket
import sys
import types
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import render  # noqa: E402

# pbx_provisioner imports the NATS and PostgreSQL clients at module level; edge_rows needs neither
for name in ("nats", "nats.js", "nats.js.api", "nats.js.errors", "psycopg"):
    sys.modules.setdefault(name, types.ModuleType(name))
for attr in ("AckPolicy", "ConsumerConfig", "DeliverPolicy", "StorageType", "StreamConfig"):
    setattr(sys.modules["nats.js.api"], attr, object)
sys.modules["nats.js.errors"].NotFoundError = Exception
os.environ.setdefault("SIP_IP", "10.20.0.10")
import pbx_provisioner as pp  # noqa: E402

BIND = "100.64.50.2"
PEERS = ["198.51.100.10", "198.51.100.11"]
TID = "11111111-2222-3333-4444-555555555555"


def trunk(**kw):
    t = {"id": TID, "tenant_id": "t1", "name": "carrier-a", "host": "sip.carrier.example", "port": 5060,
         "transport": "udp", "auth_mode": "register", "username": "acme", "register": True, "inbound_cidrs": [],
         "codecs": ["PCMA"], "enabled": True, "local_bind": None, "peer_addresses": [], "media_cidrs": [],
         "srtp": "off", "tls_verify": True, "allow_inbound": True, "allow_refer": False, "allow_replaces": True}
    t.update(kw)
    return t


def bound(**kw):
    return trunk(local_bind=BIND, peer_addresses=list(PEERS), **kw)


def no_dns(*a, **k):
    raise AssertionError(f"DNS lookup attempted: {a!r}")


class CarrierIps(unittest.TestCase):
    def test_parse(self):
        self.assertEqual(render.carrier_ips("100.64.50.2, 100.64.60.2", "10.20.0.10"), ("100.64.50.2", "100.64.60.2"))
        self.assertEqual(render.carrier_ips("", "10.20.0.10"), ())

    def test_refuses_bad_or_phone_address(self):
        for bad in ("eth1", "100.64.50.0/30", "127.0.0.1", "0.0.0.0", "10.20.0.10", "2001:db8::1", "169.254.1.1"):
            with self.assertRaises(ValueError, msg=bad):
                render.carrier_ips(bad, "10.20.0.10")

    def test_state(self):
        self.assertIsNone(render.carrier_state(trunk(), (BIND,)))
        self.assertEqual(render.carrier_state(bound(), (BIND,)), "ready")
        self.assertEqual(render.carrier_state(bound(), ()), "missing")
        self.assertEqual(render.carrier_state(bound(), ("100.64.60.2",)), "missing")


class TrunkOpts(unittest.TestCase):
    def test_bound_trunk_uses_static_peers_and_bind(self):
        o = render.trunk_opts(bound())
        self.assertEqual(o, f"zt={TID};zb={BIND};zh={PEERS[0]}~5060~udp;za={PEERS[1]};zs=off")

    def test_bound_tls_trunk_verifies_and_never_names_a_host_to_resolve(self):
        o = render.trunk_opts(bound(transport="tls", port=5061, sip_domain="carrier.example"))
        self.assertIn(f"zh={PEERS[0]}~5061~tls", o)
        self.assertIn("zv=1", o)
        self.assertNotIn("carrier.example", o)
        self.assertNotIn("zp=", o)

    def test_unbound_trunk_unchanged(self):
        self.assertEqual(render.trunk_opts(trunk()), f"zt={TID};zs=off")
        self.assertEqual(render.trunk_opts(trunk(public_address="203.0.113.7")), f"zt={TID};zs=off;zp=203.0.113.7")

    def test_bound_rule_uses_carrier_identity_on_both_headers(self):
        leg = render._leg(bound(), "0500000069", "+97145550000")
        self.assertIn("origination_caller_id_number=+97145550000", leg)
        self.assertIn("origination_caller_id_name=+97145550000", leg)
        self.assertIn("sip_invite_domain=sip.carrier.example", leg)
        self.assertNotIn(BIND, leg)
        self.assertNotIn(PEERS[0], leg)

    def test_identity_domain_override_and_unbound_compatibility(self):
        leg = render._leg(bound(sip_domain="ims.example"), "123")
        self.assertIn("sip_invite_domain=ims.example", leg)
        self.assertNotIn("origination_caller_id_name=", leg)
        plain = render._leg(trunk(), "123", "456")
        self.assertNotIn("sip_invite_domain=", plain)
        self.assertNotIn("origination_caller_id_name=", plain)

    def test_bound_identity_rejects_dial_string_injection(self):
        with self.assertRaises(ValueError):
            render._leg(bound(sip_domain="bad.example,other=value"), "123")

    def test_gateway_goes_through_the_edge(self):
        x = render.gateway_xml(bound(), "pw", "10.20.0.10:5060")
        self.assertIn('name="register-proxy" value="10.20.0.10:5060"', x)
        self.assertIn('name="outbound-proxy" value="10.20.0.10:5060"', x)
        self.assertIn(f"zb={BIND}", x)


class EdgeRows(unittest.TestCase):
    def test_bound_trunk_rows_are_static_and_tagged_with_the_bind(self):
        with mock.patch.object(socket, "getaddrinfo", no_dns):
            rows = pp.edge_rows([bound(media_cidrs=["203.0.113.0/26"])], (BIND,))
        self.assertEqual(rows, sorted([(1, PEERS[0], 32, 5060, f"{TID}@{BIND}"), (1, PEERS[1], 32, 5060, f"{TID}@{BIND}"),
                                       (2, "203.0.113.0", 26, 0, TID)]))

    def test_bound_media_defaults_to_peers_and_tcp_any_port(self):
        with mock.patch.object(socket, "getaddrinfo", no_dns):
            rows = pp.edge_rows([bound(transport="tcp", allow_refer=True)], (BIND,))
        self.assertIn((1, PEERS[0], 32, 0, f"{TID}|R@{BIND}"), rows)
        self.assertIn((2, PEERS[1], 32, 0, TID), rows)

    def test_disabled_or_missing_bound_trunk_has_no_rows_and_no_dns(self):
        with mock.patch.object(socket, "getaddrinfo", no_dns):
            self.assertEqual(pp.edge_rows([bound(enabled=False)], (BIND,)), [])
            self.assertEqual(pp.edge_rows([bound()], ()), [])

    def test_disabled_unbound_trunk_is_not_looked_up(self):
        with mock.patch.object(socket, "getaddrinfo", no_dns):
            self.assertEqual(pp.edge_rows([trunk(enabled=False)], (BIND,)), [])
            # an IP literal needs no lookup: still refused as disabled at the edge
            self.assertEqual(pp.edge_rows([trunk(enabled=False, host="192.0.2.5")], (BIND,)),
                             [(1, "192.0.2.5", 32, 5060, f"disabled:{TID}")])

    def test_enabled_unbound_trunk_still_resolves(self):
        fake = [(socket.AF_INET, socket.SOCK_DGRAM, 17, "", ("192.0.2.9", 0))]
        with mock.patch.object(socket, "getaddrinfo", return_value=fake) as g:
            rows = pp.edge_rows([trunk()], (BIND,))
        g.assert_called_once()
        self.assertEqual(rows, [(1, "192.0.2.9", 32, 5060, TID)])


if __name__ == "__main__":
    unittest.main()
