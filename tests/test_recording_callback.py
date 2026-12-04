"""Unit tests for the optional recordingStatusCallback (no network, no live calls).
Run: python3 -m unittest discover -s tests"""
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
from gen import core  # noqa: E402
import wizard  # noqa: E402

URL = core.RECORDING_STATUS_CALLBACK_URL
ORIGINAL = '<Response><Say>Hi</Say><Record transcribe="true" maxLength="30"/></Response>'


class RecordTwiml(unittest.TestCase):
    def test_off_is_byte_identical_to_the_original_tag(self):
        self.assertEqual(core.record_twiml(30), ORIGINAL)
        self.assertEqual(core.record_twiml(30, False), ORIGINAL)

    def test_on_adds_only_the_callback_attribute(self):
        on = core.record_twiml(30, True)
        self.assertIn(f'recordingStatusCallback="{URL}"', on)
        self.assertEqual(on.replace(f' recordingStatusCallback="{URL}"', ""), ORIGINAL)
        self.assertNotIn("action=", on)
        self.assertNotIn("transcribeCallback", on)

    def test_constant_is_the_echo_twimlet(self):
        self.assertEqual(URL, core.twimlet("<Response/>"))


class RunRecordings(unittest.TestCase):
    def _run(self, plan):
        sent = []
        ctx = {"numbers": [{"sid": "PN1", "phone": "+1"}, {"sid": "PN2", "phone": "+2"}]}
        with mock.patch.object(core, "set_voice_url"), mock.patch.object(core.time, "sleep"), \
                mock.patch.object(core, "create_call", side_effect=lambda c, f, t, twiml: sent.append(twiml) or {"sid": "CA"}):
            out = core.run_batch(ctx, plan)
        return sent, out

    def test_plan_flag_missing_or_false_means_no_attribute(self):
        for plan in ({"recordings_transcriptions": "3"}, {"recordings_transcriptions": "3", "recording_callback": False}):
            sent, out = self._run(plan)
            self.assertEqual(len(sent), 3)
            self.assertTrue(all("recordingStatusCallback" not in t for t in sent))
            self.assertTrue(all(e["recording_callback"] is False for e in out["recordings_transcriptions"]))

    def test_plan_flag_true_sets_attribute_on_every_record_tag(self):
        sent, out = self._run({"recordings_transcriptions": "3", "recording_callback": True})
        self.assertEqual(len(sent), 3)
        self.assertTrue(all(f'recordingStatusCallback="{URL}"' in t for t in sent))
        self.assertTrue(all(e["recording_callback"] for e in out["recordings_transcriptions"]))


class Wizard(unittest.TestCase):
    def _plan(self, *argv):
        args = wizard.build_arg_parser().parse_args(["--categories", "recordings_transcriptions", *argv])
        return wizard.build_plan(args, unattended=True)

    def test_flag_defaults_off(self):
        self.assertNotIn("recording_callback", self._plan())

    def test_flag_lands_in_plan_and_repro_command(self):
        plan = self._plan("--recording-callback")
        self.assertIs(plan["recording_callback"], True)
        with mock.patch("builtins.print") as p:
            wizard.print_repro_command("S", "T", "stage", plan, False, None, "run")
        self.assertIn("--recording-callback", " ".join(str(c.args[0]) for c in p.call_args_list))

    def test_flag_ignored_when_recordings_not_selected(self):
        args = wizard.build_arg_parser().parse_args(["--categories", "calls", "--recording-callback"])
        self.assertNotIn("recording_callback", wizard.build_plan(args, unattended=True))

    def test_standalone_script_carries_plan_and_core(self):
        import tempfile
        plan = self._plan("--recording-callback")
        with tempfile.TemporaryDirectory() as d:
            out = os.path.join(d, "s.py")
            wizard.render_standalone({"plan": plan}, out)
            with open(out) as f:
                src = f.read()
        self.assertIn("'recording_callback': True", src)
        self.assertIn("RECORDING_STATUS_CALLBACK_URL", src)
        compile(src, out, "exec")


if __name__ == "__main__":
    unittest.main()
