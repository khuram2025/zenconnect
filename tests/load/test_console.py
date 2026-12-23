"""Synthetic checks for the load client only. No appliance, sign-in or calls."""
import asyncio
import sys
import time
import types
import unittest
from unittest import mock

if sys.platform == "win32":
    with mock.patch.dict(sys.modules, {"resource": types.ModuleType("resource")}):
        import console
else:
    import console


def chunk(data):
    return f"{len(data):x}\r\n".encode() + data + b"\r\n"


class Metrics(unittest.TestCase):
    def test_below_95_percent(self):
        self.assertEqual(console.p95([0.1] * 18 + [1.2]), 1200)

    def test_at_95_percent(self):
        self.assertEqual(console.p95([0.1] * 19 + [1.2]), 100)

    def test_fractional_millisecond_over_threshold(self):
        self.assertGreater(console.p95([1.0001]), 1000)


class Client(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.c = console.Consoles("", "demo", 1)
        self.c.live_path = "/live"

    async def stream(self, payload, chunked=True):
        reader = asyncio.StreamReader()
        head = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n"
        if chunked:
            head += b"Transfer-Encoding: chunked\r\n"
        reader.feed_data(head + b"\r\n" + payload)
        writer = mock.Mock()
        writer.drain = mock.AsyncMock()
        with mock.patch.object(asyncio, "open_connection", return_value=(reader, writer)):
            await self.c.live(time.monotonic() + 0.3)
        writer.close.assert_called_once()

    async def test_open_stream_without_snapshot(self):
        await self.stream(chunk(b": keepalive\n\n"))
        self.assertTrue(self.c.errors)

    async def test_regular_event_does_not_replace_snapshot(self):
        await self.stream(chunk(b'data: {"type":"update"}\n\n'))
        self.assertTrue(self.c.errors)

    async def test_chunk_boundaries(self):
        await self.stream(b"".join(chunk(part) for part in (
            b"event: snap", b"shot\nda", b"ta: {}\n\nda", b'ta: {"time":"2026-01-01T00:00:00Z"}\n\n')))
        self.assertEqual((len(self.c.first), self.c.events, len(self.c.lags), self.c.errors), (1, 1, 1, {}))

    async def test_consoles_with_events(self):
        event = chunk(b'data: {"time":"2026-01-01T00:00:00Z"}\n\n')
        await self.stream(chunk(b"event: snapshot\ndata: {}\n\n") + event + event)
        await self.stream(chunk(b"event: snapshot\ndata: {}\n\n"))
        self.assertEqual((self.c.streams, self.c.events, self.c.updated), (2, 2, 1))

    async def test_plain_stream(self):
        await self.stream(b"event: snapshot\r\ndata: {}\r\n\r\n", False)
        self.assertEqual((len(self.c.first), self.c.errors), (1, {}))

    async def test_early_end(self):
        await self.stream(chunk(b"event: snapshot\ndata: {}\n\n") + b"0\r\n\r\n")
        self.assertTrue(self.c.errors)

    async def test_chunked_request(self):
        rd = asyncio.StreamReader()
        rd.feed_data(chunk(b"{}") + b"0\r\nTrace: ok\r\n\r\nnext")
        rd.feed_eof()
        await self.c.body(rd, "transfer-encoding: chunked")
        self.assertEqual(await rd.read(), b"next")

    async def test_partial_response(self):
        rd = asyncio.StreamReader()
        rd.feed_data(b"7\r\nshort")
        rd.feed_eof()
        with self.assertRaises(asyncio.IncompleteReadError):
            await self.c.body(rd, "transfer-encoding: chunked")
