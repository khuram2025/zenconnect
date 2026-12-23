"""Check the call load verdict with stubs. No SIP calls or appliance access."""
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import calls


GOOD = "20 1000 1000 4.25"


class Verdict(unittest.TestCase):
    def run_level(self, rows, status=0):
        args = SimpleNamespace(recorded=False, rate=2, hold=20, pattern="echo")
        sampler = Mock(calls=2, dropped=0, ports=(10, 200))
        sampler.result.return_value = {}
        counters = {"SuccessfulCall(C)": "2", "ResponseTimeRepartition_<500": "2"}
        generator = Mock()
        generator.wait.return_value = status
        with TemporaryDirectory() as work, patch.multiple(
                calls, Sampler=Mock(return_value=sampler), sipp=Mock(return_value=generator),
                sh=Mock(), fs_records=Mock(return_value=rows), stat=Mock(return_value=counters),
                time=Mock(), subprocess=Mock()):
            dummy = {calls.DOMAIN: {calls.CALLER: {"password": ""}}}
            return calls.level(2, args, "127.0.0.1", dummy, Path(work))

    def test_two_good_calls(self):
        self.assertTrue(self.run_level([GOOD, GOOD])["passed"])

    def test_failed_generator_with_old_counters(self):
        self.assertFalse(self.run_level([GOOD, GOOD], 1)["passed"])

    def test_extra_partial_call(self):
        self.assertFalse(self.run_level([GOOD, GOOD, "3 120 100 4"])["passed"])

    def test_unavailable_measurement(self):
        for row in ["20 1000  4", "20 1000 1000 ", "20 1000 unknown 4", "20 1000 1000 nan"]:
            with self.subTest(row=row):
                self.assertFalse(self.run_level([GOOD, row])["passed"])

    def test_incomplete_audio(self):
        self.assertFalse(self.run_level([GOOD, "20 969 1000 4"])["passed"])

    def test_thresholds(self):
        self.assertTrue(self.run_level([GOOD, "20 970 1000 4"])["passed"])
        self.assertFalse(self.run_level([GOOD, "20 1000 1000 3.99"])["passed"])
