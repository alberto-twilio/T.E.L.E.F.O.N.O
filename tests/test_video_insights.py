"""Pure-function tests for the --video-insights behaviour in gen/video_recordings.py (no network, no Playwright)."""
import os
import random
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from gen import video_recordings as vr


class PlanParticipants(unittest.TestCase):
    def test_default_is_plain(self):
        slots = vr.plan_participants(4)
        self.assertEqual([s["identity"] for s in slots], ["p1", "p2", "p3", "p4"])
        for s in slots:
            self.assertIsNone(s["ua"])
            self.assertEqual(s["sdk"], vr.DEFAULT_SDK_VERSION)
            self.assertEqual(s["end_mode"], "client")
            self.assertEqual(s["delay"], 0.0)
            self.assertIsNone(s["after"])
            self.assertIsNone(s["signaling_region"])

    def test_insights_varies_clients_and_ends(self):
        rng = random.Random(1)
        slots = vr.plan_participants(40, insights=True, rng=rng)
        self.assertGreater(len({s["ua"] for s in slots}), 1)
        self.assertGreater(len({s["sdk"] for s in slots}), 1)
        self.assertTrue({s["end_mode"] for s in slots} <= set(vr.END_MODES))
        self.assertGreater(len({s["end_mode"] for s in slots}), 1)
        self.assertTrue(all(s["ua"] in vr.UA_PROFILES and s["sdk"] in vr.SDK_VERSIONS for s in slots))
        self.assertEqual(slots[0]["delay"], 0.0)
        self.assertTrue(all(0 <= s["delay"] <= vr.STAGGER_MAX_SECONDS for s in slots))

    def test_behaviors(self):
        self.assertEqual(set(vr.BEHAVIORS), set(vr.BEHAVIOR_WEIGHTS))
        plain = vr.plan_participants(5)
        self.assertEqual({s["behavior"] for s in plain}, {"steady"})
        slots = vr.plan_participants(40, insights=True, rng=random.Random(3))
        self.assertTrue({s["behavior"] for s in slots} <= set(vr.BEHAVIORS))
        self.assertGreater(len({s["behavior"] for s in slots}), 2)
        trio = vr.plan_participants(3, insights=True, rng=random.Random(9))
        self.assertEqual(trio[2]["behavior"], trio[1]["behavior"])  # a rejoin is the same client

    def test_delay_share(self):
        self.assertFalse(any(s["degrade"] for s in vr.plan_participants(20, insights=True)))
        every = vr.plan_participants(20, insights=True, delay_share=100)
        self.assertTrue(all(s["degrade"] for s in every))
        some = vr.plan_participants(200, insights=True, rng=random.Random(4), delay_share=25)
        self.assertTrue(30 <= sum(s["degrade"] for s in some) <= 70)
        trio = vr.plan_participants(3, insights=True, rng=random.Random(2), delay_share=50)
        self.assertEqual(trio[2]["degrade"], trio[1]["degrade"])

    def test_end_modes_can_be_restricted(self):
        slots = vr.plan_participants(30, insights=True, rng=random.Random(5), end_modes=["kick", "drop"])
        # the rejoin pair is always a plain client hang-up, everyone else draws from the allowed modes
        self.assertTrue({s["end_mode"] for s in slots} <= {"kick", "drop", "client"})
        self.assertEqual({s["end_mode"] for s in slots[:-2]} - {"kick", "drop"}, set())
        only_drop = vr.plan_participants(2, insights=True, end_modes=["drop"])
        self.assertEqual([s["end_mode"] for s in only_drop], ["drop", "drop"])

    def test_rejoin_is_the_same_user_after_the_previous_one(self):
        slots = vr.plan_participants(5, insights=True, rng=random.Random(3))
        first, last = slots[3], slots[4]
        self.assertEqual(last["identity"], first["identity"])
        self.assertEqual((last["ua"], last["sdk"]), (first["ua"], first["sdk"]))
        self.assertEqual(last["after"], 3)
        self.assertEqual((first["end_mode"], last["end_mode"]), ("client", "client"))
        self.assertEqual(len({s["identity"] for s in slots}), 4)  # one identity connected twice

    def test_no_rejoin_below_three_or_without_insights(self):
        self.assertTrue(all(s["after"] is None for s in vr.plan_participants(2, insights=True)))
        self.assertTrue(all(s["after"] is None for s in vr.plan_participants(6)))

    def test_signaling_regions_apply_without_insights(self):
        slots = vr.plan_participants(10, signaling_regions=["us1", "au1"], rng=random.Random(0))
        self.assertTrue({s["signaling_region"] for s in slots} <= {"us1", "au1"})


class Rooms(unittest.TestCase):
    def test_default_rooms_untouched(self):
        self.assertEqual(vr.rooms_for(2, 3), 3)

    def test_insights_keeps_two_per_room_and_never_adds_participants(self):
        self.assertEqual(vr.rooms_for(6, 3, insights=True), 3)
        self.assertEqual(vr.rooms_for(4, 3, insights=True), 2)
        self.assertEqual(vr.rooms_for(1, 3, insights=True), 1)
        self.assertEqual(vr.distribute(5, vr.rooms_for(5, 3, insights=True)), [3, 2])
        for participants in range(1, 31):
            for rooms in range(1, 31):
                n = vr.rooms_for(participants, rooms, insights=True)
                if participants >= 2:
                    self.assertGreaterEqual(min(vr.distribute(max(n, participants), n)), 2)


class Misc(unittest.TestCase):

    def test_region_errors_follow_the_tier(self):
        stage = ["us1", "au1"]
        self.assertEqual(vr.region_errors("stage", stage, ["us1", "gll", "au1"], ["us1"]), [])
        msgs = vr.region_errors("stage", stage, ["us1", "sg1", "in1"], ["ie1"])
        self.assertEqual(len(msgs), 2)
        self.assertIn("signaling region sg1, in1 is not available on stage", msgs[0])
        self.assertIn("Available: us1, au1, gll", msgs[0])
        self.assertIn("media region ie1", msgs[1])
        self.assertEqual(vr.region_errors("prod", ["us1", "ie1", "au1"], ["ie1"], ["au1"]), [])

    def test_split_regions(self):
        self.assertEqual(vr.split_regions(" us1, au1 ,"), ["us1", "au1"])
        self.assertEqual(vr.split_regions(None), [])
        self.assertEqual(vr.split_regions(["us1"]), ["us1"])

    def test_sdk_url_and_tables(self):
        self.assertEqual(vr.sdk_url("2.36.1"), "https://unpkg.com/twilio-video@2.36.1/dist/twilio-video.min.js")
        self.assertIn(vr.DEFAULT_SDK_VERSION, vr.SDK_VERSIONS)
        self.assertNotIn("gll", vr.MEDIA_REGIONS)
        self.assertEqual(set(vr.END_MODES), set(vr.END_MODE_WEIGHTS))


if __name__ == "__main__":
    unittest.main()
