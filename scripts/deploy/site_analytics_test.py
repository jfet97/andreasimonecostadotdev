"""When an update of deploy/site-analytics.py pulls, waits or repairs, with a server that only exists here."""
import contextlib
import importlib.util
import io
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).parents[2] / "deploy/site-analytics.py"
spec = importlib.util.spec_from_file_location("site_analytics", SCRIPT)
tool = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tool)

ONE, TWO = (f"sha256:{digit * 64}" for digit in "12")
# in the classic image store the ID is not a digest of the registry
IDS = {ONE: "sha256:" + "a" * 64, TWO: "sha256:" + "b" * 64}
SERVICES = ("goatcounter@sha256:x", "node@sha256:y")


class UpdateTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)
        config = self.home / "conf"
        config.write_text(f"SITE_DIR=/x\nSITE_IMAGE=registry.test/site:latest\nANALYTICS_STATE_DIR={self.home}\n")
        (self.home / "collector-token").touch()
        (self.home / "notes").mkdir()
        with mock.patch.dict(os.environ, RUNTIME_DIRECTORY=str(self.home / "notes")):
            self.server = tool.Server(config)
        self.published, self.calls, self.missing, self.put_fails, self.refusal = ONE, [], set(), 0, None
        self.local = {IDS[ONE]: ["other@" + TWO.replace("2", "3"), "registry.test/site@" + ONE]}
        self.clock = 1000.0
        for name, value in {
            "published": lambda: self.published,
            "docker": self.docker,
            "intact": lambda bundle: bundle + "" == "bundle",
            "have_image": lambda image: image not in self.missing,
            "check_stats": lambda release: {"services": {str(n): {"image": image} for n, image in enumerate(SERVICES)}},
            "pull": self.pull,
            "text": lambda *args: IDS[self.published],
            "tag": lambda image: self.calls.append("tag"),
            "put": self.put,
            "prepare": self.prepare,
            "switch": self.switch,
            "running_site": lambda: None,
        }.items():
            setattr(self.server, name, value)
        clock = mock.patch.object(tool.time, "monotonic", lambda: self.clock)
        clock.start()
        self.addCleanup(clock.stop)
        self.release = {"image": IDS[ONE], "bundle": "bundle", "goatcounter": SERVICES[0]}
        self.state(current=self.release)

    def state(self, current=None, rejected=None):
        state = {"current": current, "previous": None, "rejected": rejected, "held": None}
        (self.home / "state.json").write_text(json.dumps(state))

    def docker(self, *args, **_):
        digests = self.local.get(args[-1])
        return subprocess.CompletedProcess(args, 0 if digests else 1, json.dumps(digests))

    def pull(self, image):
        self.calls.append(f"pull {image}")
        if image == self.server.image:
            self.local[IDS[self.published]] = ["registry.test/site@" + self.published]

    def put(self, release, quiet=False):
        self.calls.append("put")
        self.put_fails -= 1
        return ["up failed"] if self.put_fails >= 0 else []

    def prepare(self, state, image):
        self.calls.append("prepare")
        if self.refusal:
            raise self.refusal
        return {**self.release, "image": image}, None

    def switch(self, state, release, held):
        self.calls.append("switch")

    def update(self, retry=False):
        self.calls.clear()
        with contextlib.redirect_stdout(io.StringIO()):
            self.server.update(retry)
        return self.calls

    def fails(self, pattern):
        with self.assertRaisesRegex(tool.Fail, pattern):
            self.update()
        return self.calls

    FULL = ["pull registry.test/site:latest", "prepare", "tag", "switch"]

    def test_the_same_release_only_starts_what_stopped(self):
        self.assertEqual(self.update(), ["put"])

    def test_retry_and_a_new_release_take_the_full_path(self):
        self.assertEqual(self.update(retry=True), self.FULL)
        self.published = TWO
        self.assertEqual(self.update(), self.FULL)

    def test_a_first_opt_in_or_a_release_with_missing_parts_takes_the_full_path(self):
        for current in (None, {**self.release, "bundle": None}, {**self.release, "bundle": "damaged"}):
            self.state(current=current)
            self.assertEqual(self.update(), self.FULL)
        self.state(current=self.release)
        for image in (self.server.tag_of(IDS[ONE]), *SERVICES):
            self.missing = {image}
            self.assertEqual(self.update(), self.FULL, image)

    def test_a_rejected_release_is_not_pulled(self):
        self.published = TWO
        self.local[IDS[TWO]] = ["registry.test/site@" + TWO]
        self.state(current=self.release, rejected=IDS[TWO])
        self.assertEqual(self.update(), ["put"])

    def test_without_an_answer_the_current_release_stays_up_and_the_run_fails(self):
        self.server.published = mock.Mock(side_effect=tool.Fail("registry down"))
        self.assertEqual(self.fails("^registry down$"), ["put"])
        self.put_fails = 1
        self.assertEqual(self.fails("^registry down; up failed$"), ["put"])

    def test_a_refused_release_waits_half_an_hour_and_a_new_one_does_not(self):
        self.published, self.refusal = TWO, tool.Fail("bad file")
        self.assertEqual(self.fails("^bad file$"), self.FULL[:2])
        self.clock += 1700
        self.assertEqual(self.fails("bad file; .*half hour"), ["put"])
        self.clock += 200
        self.assertEqual(self.fails("^bad file$"), self.FULL[:2])
        self.published, self.refusal = ONE, None
        self.assertEqual(self.update(), ["put"])

    def test_a_failed_download_is_tried_again_at_once(self):
        self.published, self.refusal = TWO, tool.PullFail("no network")
        for _ in range(2):
            self.assertEqual(self.fails("no network"), self.FULL[:2])

    def test_a_damaged_image_is_downloaded_once_per_half_hour_without_a_switch(self):
        repair = ["put", *(f"pull {image}" for image in (self.server.image, *SERVICES)), "tag", "put"]
        self.put_fails = 1
        self.assertEqual(self.update(), repair)
        self.put_fails = 9
        self.assertEqual(self.fails("^up failed$"), ["put"])
        self.clock += 1801
        self.assertEqual(self.fails("^up failed$"), repair)
        self.assertIsNone(self.server.load()["rejected"])

    def test_a_note_that_was_cut_off_holds_nothing_back(self):
        (self.home / "notes/refused").write_text('{"at"')
        self.published = TWO
        self.assertEqual(self.update(), self.FULL)


class AnswerTests(unittest.TestCase):
    def test_only_a_whole_digest_is_an_answer(self):
        server = mock.Mock(image="registry.test/site:latest", image_update="image-update", env={})
        for status, output, error, expected in (
            (0, f"{ONE}\n", "", None), (0, "", "", "no digest"), (0, "sha256:12\n", "", "no digest"),
            (1, f"{ONE}\n", "image-update: registry.test answered 404\n", "answered 404"),
        ):
            result = subprocess.CompletedProcess([], status, output, error)
            with mock.patch.object(tool.subprocess, "run", return_value=result):
                if expected:
                    with self.assertRaisesRegex(tool.Fail, expected):
                        tool.Server.published(server)
                else:
                    self.assertEqual(tool.Server.published(server), ONE)


if __name__ == "__main__":
    unittest.main()
