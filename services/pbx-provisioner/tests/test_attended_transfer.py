"""*4 attended transfer reads as many digits as the company's extensions have. Synthetic tenant only."""
import copy
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.dirname(__file__))
import render  # noqa: E402
from test_groups import tenant as groups_tenant  # noqa: E402
from test_ivr_numbers import first_match  # noqa: E402


def read_args(*numbers):
    t = groups_tenant()
    t["extensions"] = [{**copy.deepcopy(t["extensions"][0]), "ext": n} for n in numbers]
    for key in ("db_ring_groups", "ring_groups", "paging_groups", "departments", "group_tables"):
        t.pop(key, None)
    name, acts = first_match(render.dialplan_xml(t), "zen_att_xfer")
    assert name == "zen_att_xfer"
    return dict(acts)["read"].split(" ")


class AttendedTransfer(unittest.TestCase):
    def test_one_length(self):
        for numbers in (("101", "102"), ("1001",), ("10001", "10002"), ("100001",)):
            args = read_args(*numbers)
            self.assertEqual(args[:2], [str(len(numbers[0]))] * 2)
            self.assertEqual(args[-1], "#")  # ends on the last digit: no pause needed

    def test_mixed_lengths_end_with_hash_or_a_pause(self):
        args = read_args("101", "10002")
        self.assertEqual(args[:2], ["3", "5"])
        self.assertEqual(args[-2:], ["#", "3000"])


if __name__ == "__main__":
    unittest.main()
