"""Validate the gate without credentials, network access or a checkout mutation."""
import copy
import os
import sys
import unittest
from pathlib import Path, PurePosixPath
from unittest.mock import patch

# The portable target stores both reviewed sources together in an external runfile tree.
sys.path.insert(0, str(Path(__file__).absolute().parent))
import native_ci as ci


class GateTests(unittest.TestCase):
    def setUp(self):
        sandbox = patch.dict(os.environ, {
            "GITHUB_RUN_ID": "42", "GITHUB_REPOSITORY": "example/" + ci.PROJECT,
            "GITHUB_REPOSITORY_ID": ci.REPOSITORY_ID,
        })
        sandbox.start()
        self.addCleanup(sandbox.stop)
        self.sha = "1" * 40
        self.trigger = {"event": "push", "ref": "refs/heads/" + ci.BRANCH, "commit": self.sha}
        context = patch.object(ci, "workflow_context", return_value=self.trigger)
        context.start()
        self.addCleanup(context.stop)
        self.receipts = [{
            "platform": platform, "runner": label, "attempt": "2", "commit": self.sha,
            "repository_id": ci.REPOSITORY_ID, "repository": os.environ["GITHUB_REPOSITORY"],
            "run_id": "42", "inputs": "2" * 64, "clean": True,
            "steps": dict.fromkeys(ci.STEPS, "success"), "archives": dict.fromkeys(ci.labels()[0], "3" * 64),
            "coverage_sha256": "4" * 64, "trigger": self.trigger.copy(),
        } for platform, (label, _) in ci.MATRIX.items()]

    def validate(self, values):
        ci.validate_receipts(values, self.sha, "2")

    def test_branch_push_is_limited_to_its_own_revision(self):
        ref = "refs/heads/" + ci.BRANCH
        payload = {"repository": {"id": int(ci.REPOSITORY_ID)},
                   "ref": ref, "after": self.sha, "deleted": False}
        branch = ci.event_identity("push", ref, self.sha, payload)
        self.assertEqual(branch, {"event": "push", "ref": ref, "commit": self.sha})
        for changes in [{"ref": "refs/heads/main"}, {"after": "d" * 40}, {"deleted": True},
                        {"repository": {"id": 0}}]:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                ci.event_identity("push", ref, self.sha, {**payload, **changes})
        with self.assertRaises(ValueError):
            ci.event_identity("push", "refs/heads/main", self.sha, {**payload, "ref": "refs/heads/main"})

    def test_pull_request_requires_the_merge_and_main(self):
        repo = {"id": int(ci.REPOSITORY_ID)}
        base = {"repo": repo, "ref": "main", "sha": "d" * 40}
        head = {"sha": "a" * 40}
        payload = {"repository": repo, "action": "synchronize", "number": 7,
                   "pull_request": {"base": base, "head": head}}
        ref = "refs/pull/7/merge"
        ctx = ci.event_identity("pull_request", ref, self.sha, payload)
        self.assertEqual([ctx["base"], ctx["head"], ctx["target"]],
                         [base["sha"], head["sha"], "refs/heads/main"])
        for event, branch, sha, data in [
            ("pull_request_target", ref, self.sha, payload),
            ("pull_request", "refs/pull/7/head", self.sha, payload),
            ("pull_request", ref, head["sha"], payload),
            ("pull_request", ref, self.sha, {**payload, "number": 8}),
            ("pull_request", ref, self.sha, {**payload, "action": "closed"}),
        ]:
            with self.subTest(event=event, branch=branch, sha=sha), self.assertRaises(ValueError):
                ci.event_identity(event, branch, sha, data)
        for changes in [{"repo": {"id": 0}}, {"ref": "release"}, {"sha": "0" * 40}]:
            wrong = copy.deepcopy(payload)
            wrong["pull_request"]["base"].update(changes)
            with self.assertRaises(ValueError):
                ci.event_identity("pull_request", ref, self.sha, wrong)

    def test_merge_queue_cannot_reuse_a_different_head(self):
        ref = "refs/heads/gh-readonly-queue/main/pr-7-a"
        queue = {"base_ref": "refs/heads/main", "head_ref": ref, "head_sha": self.sha,
                 "base_sha": "b" * 40}
        payload = {"repository": {"id": int(ci.REPOSITORY_ID)},
                   "action": "checks_requested", "merge_group": queue}
        ctx = ci.event_identity("merge_group", ref, self.sha, payload)
        self.assertEqual(ctx["base"], queue["base_sha"])
        for changes in [{"base_ref": "refs/heads/other"}, {"head_ref": "refs/heads/main"},
                        {"head_sha": "b" * 40}, {"base_sha": ""}]:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                ci.event_identity("merge_group", ref, self.sha,
                                  {**payload, "merge_group": {**queue, **changes}})

    def test_wrong_event_or_ref_cannot_supply_a_receipt(self):
        for changes in [{"ref": "refs/heads/main"}, {"event": "merge_group"}, {"commit": "d" * 40}]:
            records = copy.deepcopy(self.receipts)
            records[2]["trigger"].update(changes)
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.validate(records)

    def test_mac_sdk_is_selected_without_changing_the_system_default(self):
        class DarwinPath(PurePosixPath):
            def resolve(self):
                return self

            def is_dir(self):
                return True

        developer = "/Applications/Xcode_26.3.app/Contents/Developer"
        sdk = developer + "/Platforms/MacOSX.platform/Developer/SDKs/MacOSX26.2.sdk"
        with patch.dict(os.environ, {"SDKROOT": "old-sdk"}), patch.object(
                ci.subprocess, "check_output", side_effect=["26.2\n", sdk + "\n"]
        ) as lookup, patch.object(ci, "Path", DarwinPath):
            ci.select_macos_sdk()
            self.assertEqual(os.environ["DEVELOPER_DIR"], developer)
            self.assertEqual(os.environ["SDKROOT"], sdk)
            self.assertEqual(lookup.call_count, 2)
            for call in lookup.call_args_list:
                self.assertEqual(call.kwargs["env"]["DEVELOPER_DIR"], developer)
                self.assertNotIn("SDKROOT", call.kwargs["env"])

    def test_unusable_sdk_fails_before_packaging(self):
        for replies in [["15.5"], ["unknown"], ["26.2", "/tmp/unrelated.sdk"]]:
            with self.subTest(replies=replies), patch.object(
                ci.subprocess, "check_output", side_effect=replies
            ), self.assertRaises(ValueError):
                ci.select_macos_sdk()

    def test_all_axes(self):
        self.assertEqual(len(self.receipts), 6)
        self.validate(self.receipts)

    def test_missing_or_repeated_host(self):
        with self.assertRaises(ValueError):
            self.validate(self.receipts[:-1])
        with self.assertRaises(ValueError):
            self.validate(self.receipts[:-1] + self.receipts[:1])

    def test_another_commit_run_attempt_repository_or_runner(self):
        for field, value in {
            "commit": "a" * 40, "run_id": "43", "attempt": "3", "repository": "other/project",
            "repository_id": "0", "runner": "unknown", "inputs": "", "clean": False,
            "platform": "unverified", "archives": {},
        }.items():
            with self.subTest(field=field), self.assertRaises(ValueError):
                receipts = copy.deepcopy(self.receipts)
                receipts[0][field] = value
                self.validate(receipts)

    def test_failure_skip_and_missing_step(self):
        for status in ["failure", "skipped", "cancelled", "neutral", "incomplete", None]:
            with self.subTest(status=status), self.assertRaises(ValueError):
                receipts = copy.deepcopy(self.receipts)
                if status is None:
                    del receipts[-1]["steps"]["tests"]
                else:
                    receipts[-1]["steps"]["tests"] = status
                self.validate(receipts)


if __name__ == "__main__":
    unittest.main()
