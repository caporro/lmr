"""Offline checks for the same client entry points used by the CLI."""
import io
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "skills/loadmission-runner-client/scripts"))
import lrp


class ClientBoundaries(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.runner = Mock(id="fixture")
        self.args = SimpleNamespace(run_id="run", wait=0)

    def cli(self, command, *args):
        with patch.object(lrp, "Runner", return_value=self.runner), patch.object(
            sys, "argv", ["lrp", command, "--runner", "local", *args]
        ):
            return lrp.main()

    def test_name_and_read_limits(self):
        name = "/".join(("a"*200, "b"*200, "c"*110))
        self.assertEqual(lrp.relative_name(name), name)
        for bad in ["", "a/" + "b"*201, name+"a", "foo/../x", "a//b", "foo:bar"]:
            with self.assertRaises(ValueError):
                lrp.relative_name(bad)
        file = self.root / "sample"
        file.write_bytes(b"abc")
        self.assertEqual(lrp.read_limited(file, 3), b"abc")
        with self.assertRaisesRegex(ValueError, "Size limit"):
            lrp.read_limited(file, 2)

    def test_status_and_binary_limit(self):
        runner = object.__new__(lrp.Runner)
        runner.url = lrp.endpoint("http://127.0.0.1:8080")
        runner.token = "fixture"
        for status in (199, 200, 204, 299, 300, 503):
            with patch.object(lrp.http.client, "HTTPConnection") as ctor:
                conn = ctor.return_value
                response = conn.getresponse.return_value
                response.status = status
                response.reason = "denied"
                response.read.return_value = b"abc"
                if status in (200, 204, 299):
                    self.assertEqual(runner.call("/item", binary=True, limit=3), b"abc")
                    with self.assertRaisesRegex(ValueError, "exceeds"):
                        runner.call("/item", limit=2)
                else:
                    with self.assertRaises(lrp.ApiError) as error:
                        runner.call("/item", binary=True)
                    self.assertEqual(error.exception.status, status)
                conn.close.assert_called()

    def test_build_counts_and_invalid_versions(self):
        manifest = dict(mission_id="job", mission="0", agent="1", skills=[], assets=[], parameters={"model":"fake"})
        files = self.root / "files"
        files.mkdir()
        for version in (0, -1, True):
            (self.root / "mission.json").write_text(json.dumps(dict(manifest, version=version)))
            with self.assertRaisesRegex(ValueError, "positive version"):
                lrp.build(self.root, self.runner)
        (self.root / "mission.json").write_text(json.dumps(dict(manifest, version=1)))
        for i in range(512):
            (files / str(i)).touch()
        meta, blob = lrp.build(self.root, self.runner)
        self.assertEqual(len(meta["files"]), 512)
        with zipfile.ZipFile(io.BytesIO(blob)) as archive:
            self.assertEqual(len(archive.namelist()), 513)
        (files / "extra").touch()
        with self.assertRaisesRegex(ValueError, "512 files"):
            lrp.build(self.root, self.runner)
        self.runner.call.assert_not_called()

    def test_reject_bad_version_before_write(self):
        path = self.root / "input.zip"
        with zipfile.ZipFile(path, "w") as archive:
            archive.writestr("manifest.json", json.dumps(dict(mission_id="job", version=0)))
        with self.assertRaisesRegex(ValueError, "Invalid mission version"):
            lrp.publish(SimpleNamespace(source=path), self.runner, self.root)
        self.assertFalse((self.root / ".lrp").exists())
        self.runner.call.assert_not_called()

    def test_total_and_count_include_zero_byte_files(self):
        full = b"x" * (8 * lrp.MIB)
        (self.root / "0").write_bytes(full)
        entries = [dict(name="0", size_bytes=len(full), sha256=lrp.sha(full))]
        for i in range(1, 128):
            (self.root / str(i)).touch()
            entries.append(dict(name=str(i), size_bytes=0, sha256=lrp.sha(b"")))

        def verify(items):
            lrp.local_attachments(self.runner, {"attachments":items}, self.root, False)

        verify(entries)
        for invalid in [entries+[entries[0]], entries[:1]+[dict(entries[1],size_bytes=1)],
                        [dict(entries[0],size_bytes=-1)], [entries[1]]*2]:
            with self.assertRaises(ValueError):
                verify(invalid)
        self.runner.call.assert_not_called()

    def test_deadline_and_wait_zero_never_ack_active_runs(self):
        self.runner.call.return_value = dict(run_id="run",status="queued")
        with patch.object(lrp.time,"monotonic",side_effect=[2,2]), patch.object(lrp.time,"sleep") as sleep:
            result = self.cli("collect", "run", "--project", str(self.root))
            self.assertFalse(result["collected"])
            sleep.assert_not_called()
        with self.assertRaisesRegex(ValueError,"non-negative"):
            self.cli("collect","run","--project",str(self.root),"--wait","-1")
        self.runner.call.assert_called_once_with("/v1/runs/run")

    def test_partial_wait_then_foreign_result(self):
        self.args.wait = 1
        self.runner.call.side_effect = [dict(run_id="run",status="running"),
                                        dict(run_id="run",runner_id="other",status="failed")]
        with patch.object(lrp.time,"monotonic",side_effect=[1,1.25]), patch.object(lrp.time,"sleep") as sleep:
            with self.assertRaisesRegex(ValueError,"runner ID"):
                lrp.collect(self.args,self.runner,self.root)
            sleep.assert_called_once_with(0.75)
        self.assertEqual(self.runner.call.call_count,2)
        self.assertEqual(list(self.root.iterdir()),[])

    def test_full_page_does_not_stop_the_filtered_listing(self):
        rows = [dict(run_id=str(i),status="queued",mission_id="job" if i else "omit",
                     started_at=None,mission_version=1) for i in range(11)]
        self.runner.call.side_effect = [{"items":rows[:10]},{"items":rows[10:]}]
        result = self.cli("runs","--mission","job")
        self.assertEqual(result,rows[1:])
        self.assertEqual(self.runner.call.call_args.args[0],"/v1/runs?limit=10&offset=10")


if __name__ == "__main__":
    unittest.main()
