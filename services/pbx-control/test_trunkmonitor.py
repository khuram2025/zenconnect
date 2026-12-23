import asyncio
import ast
import re
import socket
import ssl
import time
import unittest
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from trunkmonitor import Monitor, classify

# Exercise the exact SIP wire encoder/decoder with a local UDP responder, no external carrier.
tree = ast.parse(Path(__file__).with_name("pbx_control.py").read_text(encoding="utf8"))
tree.body = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name in ("safe_phrase", "sip_options")]
SIP_IP = "127.0.0.1"
exec(compile(tree, "pbx_control.py", "exec"))


class TrunkTest(unittest.IsolatedAsyncioTestCase):
    def test_states(self):
        for error, code, rtt, reg, prev, expected in [
            (None,200,15,None,None,"up"),(None,200,500,None,None,"degraded"),
            (None,200,23,"failed",None,"down"),(None,200,23,"unknown",None,"unknown"),
            (None,403,8,None,None,"degraded"),(None,503,8,None,None,"degraded"),
            (None,None,None,None,None,"degraded"),(None,None,None,None,{"miss":True},"down"),
            (None,200,15,None,{"miss":True},"degraded"),(None,None,None,"up",None,"degraded"),
            ("no link",None,None,None,None,"down"),
        ]:
            self.assertEqual(classify(error,code,rtt,reg,prev)[0],expected)

    async def test_wire(self):
        for match in (True, False):
            with socket.socket(socket.AF_INET,socket.SOCK_DGRAM) as peer:
                peer.bind(("127.0.0.1",0))
                peer.setblocking(False)
                loop = asyncio.get_running_loop()
                async def reply():
                    packet, addr = await loop.sock_recvfrom(peer, 4096)
                    self.assertTrue(packet.startswith(b"OPTIONS "))
                    callid = re.search(rb"Call-ID: (\w+)", packet).group(1) if match else b"mismatch"
                    await loop.sock_sendto(peer, b"SIP/2.0 200 OK\r\nCall-ID: "+callid+b"\r\nCSeq: 1 OPTIONS\r\n\r\n", addr)
                _, result = await asyncio.gather(reply(),asyncio.to_thread(sip_options, "127.0.0.1", peer.getsockname()[1], "udp", True, 1, monitor=True))
                self.assertEqual(result[0] is not None,match)

    async def test_binding_and_disabled(self):
        key=str(uuid.uuid4())
        tr=dict(tenant_id=str(uuid.uuid4()),host="localhost",enabled=True,carrier="ready",local_bind="127.0.0.1",peer_addresses=["127.0.0.1"])
        events=[]
        async def event(*args):
            events.append(args)
        db=Mock()
        ctl=SimpleNamespace(trunks=lambda:{key:tr},trunk_event=event,trunk_events=db)
        probe=Mock(return_value=(12,"200"))
        monitor=Monitor(ctl,probe)
        with patch("trunkmonitor.bound_interface",return_value=("test0",False,"No link")):
            await monitor.check(key,tr)
            await monitor.check(key,tr)
            self.assertEqual(len(events),1)
            self.assertEqual(events[0][2],"down")
            probe.assert_not_called()
        with patch("trunkmonitor.bound_interface",return_value=("test0",True,None)):
            await monitor.check(key,tr)
            self.assertEqual(events[-1][2],"up")
            probe.assert_called_once()
            tr["enabled"]=False
            await monitor.check(key,tr)
            probe.assert_called_once()

if __name__ == "__main__":
    unittest.main()
