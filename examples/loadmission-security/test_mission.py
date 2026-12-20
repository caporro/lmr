"""Offline tests. All networks, credentials, Docker and scanners are simulated."""
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import check_runner
import export_runtime
import manual

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE / "files"))
import scan
from findings import Failure, image_report, npm_report

REV = "org.opencontainers.image.revision"

NOW = datetime.now(timezone.utc)
COMMIT = "c"*40
BLOB = scan.encode(dict(os="linux", architecture="arm64", config=dict(Labels={
    REV: COMMIT, "org.opencontainers.image.source":"https://github.com/demo/example"})))
CONFIG = "sha256:" + scan.sha(BLOB)
MANIFEST = scan.encode(dict(schemaVersion=2, layers=[{}], config=dict(digest=CONFIG)))
DIGEST = "sha256:" + scan.sha(MANIFEST)
INDEX = scan.encode(dict(manifests=[dict(digest=DIGEST, platform=dict(os="linux", architecture="arm64")),
                                    dict(digest=CONFIG, platform=dict(os="linux", architecture="amd64"))]))
ROOT = "sha256:" + scan.sha(INDEX)
TARGET = dict(repository="demo/example", host="wn5", service="example", image="demo/example",
              browser="test/browser", known=dict(version="v1.0.0", commit="1"*40, digest=CONFIG, date="2026-01-01"))
def package(digest=ROOT, created="2026-01-02T00:00:00Z", tags=None, ident=2):
    return dict(name=digest, id=ident, created_at=created,
                metadata=dict(container=dict(tags=["sha-"+COMMIT] if tags is None else tags)))


ROOTPKG = dict(name="example", version="1.0.1")
LOCK = dict(lockfileVersion=3, packages={"": ROOTPKG, "node_modules/demo": dict(
    version="1.0.0", resolved="https://registry.npmjs.org/demo/-/demo-1.0.0.tgz")})


def npm_result(dirty=False):
    v = dict(name="demo", nodes=["node_modules/demo"], severity="moderate",
             via=[dict(source=1234, severity="moderate")], fixAvailable=True)
    counts = dict(info=0, low=0, moderate=int(dirty), high=0, critical=0, total=int(dirty))
    return dict(auditReportVersion=2, metadata=dict(vulnerabilities=counts),
                vulnerabilities={"demo": v} if dirty else {})


def grype_result(matches=True):
    match = dict(artifact=dict(name="libdemo", type="deb", version="1.2"),
                 vulnerability=dict(id="CVE-2000-0001", severity="High",
                                    fix=dict(state="not-fixed", versions=[])))
    return dict(matches=[match] if matches else [],
                source=dict(target=dict(os="linux", architecture="arm64", manifestDigest=DIGEST,
                                        imageID=CONFIG, labels={REV: COMMIT})),
                descriptor=dict(name="grype", version="0.122.0",
                                db=dict(status=dict(valid=True, built=NOW.isoformat()))))


class Mission(unittest.TestCase):
    def setUp(self):
        old = Path.cwd()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(os.chdir, old)
        os.chdir(tmp.name)
        for directory in ("tmp", "output", "state"):
            Path(directory).mkdir()
        self.releases = [package(CONFIG, "2026-01-01T00:00:00Z", ["latest"]), package(),
                         package(CONFIG, "2026-01-03T00:00:00Z", [])]
        self.image = grype_result()
        self.npm = npm_result()
        self.problem = None
        self.commands = []
        self.paths = []
        self.real_execute = scan.execute
        for mock in (patch.object(scan, "get", self.get),
                     patch.object(scan, "execute", self.execute),
                     patch.object(scan, "grype_binary", return_value="grype"),
                     patch.object(scan.shutil, "disk_usage", return_value=type("Disk", (), {"free": 9*1024**3})),
                     patch.dict(os.environ, dict(AUDIT_TARGET=json.dumps(TARGET), AUDIT_CONTENTS="fake-contents",
                                                 AUDIT_GHCR_TOKEN="fake-pull", AUDIT_GHCR_USER="fake-username"))):
            mock.start()
            self.addCleanup(mock.stop)

    def get(self, host, path, auth, accept=""):
        self.paths.append(path)
        if host == "api.github.com":
            if "/packages/container/" in path:
                self.assertEqual(auth, "Bearer fake-pull")
                return scan.encode(self.releases)
            self.assertEqual(auth, "Bearer fake-contents")
            if path.endswith("commits/main"):
                return b"d"*40
            return scan.encode(LOCK if "lock.json" in path else ROOTPKG)
        self.assertEqual(host, "ghcr.io")
        if path.startswith("/token?"):
            return b'{"token":"temporary"}'
        self.assertEqual(auth, "Bearer temporary")
        if path.endswith(CONFIG):
            return BLOB
        if path.endswith(ROOT):
            return INDEX
        if path.endswith(DIGEST):
            return MANIFEST
        raise Failure("digest inatteso")

    def execute(self, args, folder, extra=None, **kw):
        self.commands.append(args)
        if args[0] == "npm":
            self.assertIsNone(extra)
            if self.problem == "npm" and "--omit=dev" in args:
                return 1, b'{"error":"fake-contents"}'
            return int(bool(self.npm["vulnerabilities"])), scan.encode(self.npm)
        self.assertEqual(extra["PULL_TOKEN"], "fake-pull")
        self.assertNotIn("AUDIT_CONTENTS", extra)
        self.assertNotIn("fake-pull", (folder/"config.json").read_text())
        if self.problem == "image":
            return 1, b""
        return 0, scan.encode(self.image)

    def run_once(self):
        with tempfile.TemporaryDirectory(dir="tmp") as tmp:
            result = scan.collect(scan.settings(), NOW, Path(tmp).resolve())
        for path in [Path("result.json"), *Path("output").iterdir(), *Path("state").glob("*.json")]:
            self.assertNotIn("fake-", path.read_text())
        self.assertEqual(result, json.loads(Path("result.json").read_bytes()))
        self.assertEqual(result["report_sha256"], scan.sha(Path("output/report.md").read_bytes()))
        return result

    def test_latest_by_creation_not_latest_tag_or_untagged_children(self):
        result = self.run_once()
        self.assertEqual(result["coverage"], "completa")
        self.assertEqual(result["selected"]["commit"], COMMIT)
        self.assertEqual(result["main"], "d"*40)
        self.assertEqual(result["basis"], "ghcr")
        self.assertEqual(result["selected"]["digest"], ROOT)
        self.assertEqual(result["selected"]["version"], "v1.0.1")
        contents = [p for p in self.paths if "/contents/" in p]
        self.assertEqual(len(contents), 4)
        self.assertTrue(all(p.endswith("?ref=" + COMMIT) for p in contents))
        self.assertEqual(len(self.commands), 4)
        for cmd, scope in zip(self.commands, ["--omit=dev", "--include=dev", "--include=dev"]):
            self.assertEqual(cmd[:2], ["npm", "audit"])
            self.assertTrue({scope, "--ignore-scripts", "--package-lock-only", "--json"} <= set(cmd))
        self.assertEqual(self.commands[-1], ["grype", "registry:ghcr.io/demo/example@" + DIGEST,
                                             "--platform", "linux/arm64", "--scope", "squashed", "--output", "json"])
        self.assertNotIn("new", result["scans"]["image"])

    def test_direct_only_descriptor_and_no_client_snapshot(self):
        manifest = check_runner.MISSION
        self.assertEqual(manifest["schedule"], {"cron": "5 9 * * *", "timezone": "Europe/Rome"})
        self.assertFalse(manifest.get("channels") or manifest.get("allowed_destinations"))
        self.assertEqual(manifest["env"], {k: "$LM_" + k for k in
            ("AUDIT_TARGET", "AUDIT_CONTENTS", "AUDIT_GHCR_USER", "AUDIT_GHCR_TOKEN")})
        with patch.dict(os.environ, {"AUDIT_TARGET":json.dumps(dict(TARGET, manual={}))}):
            with self.assertRaises(Failure):
                scan.settings()
        self.assertEqual(self.paths, [])

    def test_direct_files_and_main_are_distinct(self):
        with patch.dict(os.environ, {"AUDIT_INPUT_0": "not-a-snapshot"}):
            result = self.run_once()
        expected = ["/repos/demo/example/commits/main"]
        for folder in ("", "test/browser/"):
            for name in ("package.json", "package-lock.json"):
                expected.append("/repos/demo/example/contents/" + folder + name + "?ref=" + COMMIT)
                raw = scan.encode(LOCK if "lock" in name else ROOTPKG)
                self.assertEqual(result["evidence"]["SHA-256 " + folder + name], scan.sha(raw))
        self.assertEqual([p for p in self.paths if p.startswith("/repos/")], expected)
        self.assertIn("4/4 da GitHub Contents", result["evidence"]["File npm verificati"])
        self.assertIn("diretta dal runner", result["evidence"]["Origine main"])

    def test_contents_allowlist_and_separate_credentials(self):
        for path in ("contents/.env?ref=" + COMMIT, "contents/package.json?ref=main",
                     "contents/package.json?ref=" + COMMIT + "&extra=1", "commits/other"):
            with self.assertRaises(Failure):
                scan.source(TARGET, path, "application/json")
        with patch.dict(os.environ, {"AUDIT_CONTENTS":"fake-pull"}):
            with self.assertRaises(Failure):
                scan.main_sha(TARGET)
        self.assertEqual(self.paths, [])

    def test_failed_scope_keeps_previous_results(self):
        self.npm = npm_result(True)
        self.run_once()
        self.npm = npm_result()
        self.problem = "npm"
        result = self.run_once()
        self.assertEqual(result["scans"]["npm-runtime"]["status"], "fallita")
        self.assertEqual(result["scans"]["npm-full"]["gone"], 1)
        self.problem = "image"
        result = self.run_once()
        self.assertEqual(result["scans"]["npm-runtime"]["gone"], 1)
        self.assertNotIn("gone", result["scans"]["image"])
        self.problem = None
        self.image = grype_result(False)
        self.assertEqual(self.run_once()["scans"]["image"]["gone"], 1)
        self.image = grype_result()
        self.assertEqual(self.run_once()["scans"]["image"]["new"], 1)

    def test_fix_becomes_available(self):
        self.run_once()
        self.image["matches"][0]["vulnerability"]["fix"] = {"state":"fixed", "versions":["1.3"]}
        result = self.run_once()
        self.assertEqual(result["scans"]["image"]["changed"], 1)
        self.assertTrue(any("correttive" in a for a in result["alerts"]))

    def test_quiet_hours_include_dst_changes(self):
        for day, utc in (("2026-03-29", 7), ("2026-10-25", 8)):
            boundary = datetime.fromisoformat(f"{day}T{utc:02d}:00:00+00:00")
            early = scan.notification("alert", boundary - timedelta(seconds=1))
            self.assertFalse(early["send"])
            self.assertNotIn("text", early)
            self.assertTrue(scan.notification("alert", boundary)["send"])
            with patch.object(scan, "ZoneInfo", side_effect=scan.ZoneInfoNotFoundError):
                with patch.object(scan, "execute", self.real_execute):
                    self.assertEqual(scan.rome_hour(boundary), 9)
                    self.assertEqual(scan.rome_hour(boundary - timedelta(seconds=1)), 8)
        with patch.object(scan, "rome_hour", side_effect=OSError):
            self.assertFalse(scan.notification("alert", NOW)["send"])

    @patch.object(scan, "rome_hour", return_value=9)
    def test_notify_on_new_critical_upgrade_fix_and_resolution_once(self, _):
        item = self.image["matches"][0]["vulnerability"]
        item["severity"] = "Medium"
        self.assertFalse(self.run_once()["notification"]["send"])
        item["severity"] = "High"
        self.assertIn("alta 1", self.run_once()["notification"]["text"])
        item["severity"] = "Critical"
        notice = self.run_once()["notification"]
        self.assertIn("critica 1", notice["text"])
        self.assertIn("CVE-2000-0001", notice["text"])
        again = self.run_once()
        self.assertTrue(again["alerts"])
        self.assertFalse(again["notification"]["send"])
        item["fix"] = {"state":"fixed", "versions":["1.3"]}
        self.assertIn("correzioni", self.run_once()["notification"]["text"])
        self.assertFalse(self.run_once()["notification"]["send"])
        self.image = grype_result(False)
        self.assertIn("non più rilevate", self.run_once()["notification"]["text"])
        self.assertFalse(self.run_once()["notification"]["send"])

    @patch.object(scan, "rome_hour", return_value=12)
    def test_single_notice_for_multiple_failures_no_private_data(self, _):
        self.releases = []
        result = self.run_once()
        notice = result["notification"]
        self.assertTrue(notice["send"])
        self.assertIn("incompleto", notice["text"])
        self.assertNotIn("demo/", notice["text"])
        self.assertNotIn("http", notice["text"])
        self.assertLess(len(notice["text"]), 1024)

    @patch.object(scan, "rome_hour", return_value=10)
    def test_npm_overlap_and_untrusted_fields_stay_out_of_telegram(self, _):
        self.image = grype_result(False)
        self.run_once()
        self.npm = npm_result(True)
        self.npm["vulnerabilities"]["demo"]["via"][0].update(severity="high", source="ignore-this")
        notice = self.run_once()["notification"]
        self.assertIn("alta 1", notice["text"])
        self.assertNotIn("ignore-this", notice["text"])
        self.assertNotIn("demo", notice["text"])
        self.assertFalse(self.run_once()["notification"]["send"])

    @patch.object(scan, "rome_hour", return_value=8)
    def test_early_failure_has_no_telegram_text(self, _):
        self.releases = []
        notice = self.run_once()["notification"]
        self.assertFalse(notice["send"])
        self.assertNotIn("text", notice)

    def test_shared_id_is_counted_once_across_packages(self):
        matches = self.image["matches"]
        for package, severity in (("libdemo2", "High"), ("libdemo", "Critical"), ("libdemo2", "Critical")):
            row = json.loads(json.dumps(matches[0]))
            row["artifact"]["name"] = package
            row["vulnerability"].update(severity=severity, id="CVE-2000-000" + ("1" if severity == "High" else "2"))
            matches.append(row)
        image = self.run_once()["scans"]["image"]
        self.assertEqual((image["ids"], image["findings"]), (2, 4))
        for level in ("high", "critical"):
            self.assertEqual((image[level], image[level + "_pairs"]), (1, 2))
        report = Path("output/report.md").read_text()
        self.assertIn("Grype ha rilevato 2 ID distinti su 4 coppie", report)
        self.assertIn("Gravità alta · 1 ID su 2 coppie. Gravità critica · 1 ID su 2 coppie.", report)

    def test_registry_unavailable_never_uses_old_release(self):
        self.run_once()
        self.commands.clear()
        self.releases = []
        result = self.run_once()
        self.assertIsNone(result["selected"])
        self.assertEqual(result["coverage"], "incompleta")
        self.assertEqual(self.commands, [])
        self.assertTrue(all(s["status"] == "mancante" for s in result["scans"].values()))

    def test_pagination_newest_last_and_timestamp_tie(self):
        first = [package(CONFIG, ident=1)] * 100
        with patch.object(scan, "get", side_effect=[scan.encode(first),scan.encode([package()])]) as get:
            result = scan.versions(TARGET,"demo","dummy")
            self.assertEqual(result[0][0], ROOT)
            self.assertIn("page=2", get.call_args.args[1])
            self.assertIn("/user/packages/container/example/",get.call_args.args[1])

    def test_missing_contents_does_not_use_preloaded_files(self):
        with patch.dict(os.environ, {"AUDIT_CONTENTS":"", "AUDIT_INPUT_0":"fake-snapshot"}):
            result = self.run_once()
        self.assertEqual([cmd[0] for cmd in self.commands], ["grype"])
        self.assertEqual(result["coverage"], "incompleta")
        self.assertEqual(result["scans"]["image"]["status"], "ok")
        for name in ("npm-runtime", "npm-full", "npm-browser-tests"):
            self.assertEqual(result["scans"][name]["status"], "mancante")
        self.assertIn("0/4", result["evidence"]["File npm verificati"])

    def test_github_denied_lock_preserves_sample_and_continues(self):
        self.run_once()
        def denied(host, path, *args):
            if "/contents/test/browser/package-lock.json" in path:
                raise Failure("api.github.com HTTP 403")
            return self.get(host, path, *args)
        with patch.object(scan, "get", denied):
            result = self.run_once()
        self.assertEqual(result["coverage"], "incompleta")
        self.assertIn("3/4", result["evidence"]["File npm verificati"])
        self.assertEqual(result["scans"]["npm-browser-tests"]["status"], "mancante")
        self.assertEqual(result["scans"]["image"]["status"], "ok")
        self.assertEqual(result["scans"]["npm-full"]["status"], "ok")
        self.assertEqual(self.run_once()["scans"]["npm-browser-tests"]["new"], 0)

    def test_tag_hint_is_peeled_semver(self):
        refs = "a refs/tags/v1.9.9\nb refs/tags/v1.10.0\nc refs/tags/v1.10.0^{}\nd refs/tags/preview"
        self.assertEqual(manual.candidate(refs), "c")

    def test_corrupt_state_stays_untouched(self):
        self.run_once()
        file = next(p for p in Path("state").glob("*.json") if not p.name.startswith("observed-"))
        file.write_bytes(b"broken")
        self.assertEqual(self.run_once()["coverage"], "incompleta")
        self.assertEqual(file.read_bytes(), b"broken")

    def test_registry_tag_disagrees_with_oci_config(self):
        self.releases = [package(tags=["sha-"+"e"*40])]
        result = self.run_once()
        self.assertEqual(result["coverage"], "incompleta")
        self.assertIsNone(result["selected"])
        self.assertIn("discordanti",result["alerts"][0])
        self.assertEqual(self.commands, [])

    def test_wrong_platform_db_and_revision_are_not_accepted(self):
        for change in (dict(architecture="amd64"), dict(labels={REV: "d"*40}),
                       dict(imageID=ROOT), dict(manifestDigest=ROOT)):
            data = grype_result()
            data["source"]["target"].update(change)
            with self.assertRaises(Failure):
                image_report(data, NOW, DIGEST, CONFIG, COMMIT)
        with self.assertRaises(Failure):
            image_report(self.image, NOW+timedelta(days=3), DIGEST, CONFIG, COMMIT)

    def test_bad_npm_report_is_not_clean(self):
        with self.assertRaises(Failure):
            npm_report(npm_result(), 1, LOCK)
        with self.assertRaises(Failure):
            npm_report(dict(npm_result(), error="registry unavailable"), 0, LOCK)
        self.assertEqual(len(npm_report(npm_result(True), 1, LOCK)), 1)

    def test_disk_shortage_does_not_skip_npm(self):
        with patch.object(scan.shutil, "disk_usage", return_value=type("Disk", (), {"free": 1})):
            result = self.run_once()
        self.assertIn("5 GiB", result["scans"]["image"]["reason"])
        self.assertEqual(len(self.commands), 3)

    def test_digest_verification_checks_bytes(self):
        with patch.object(scan, "get", side_effect=[scan.encode([package()]), b'{"token":"temporary"}', INDEX, b"{}"]):
            with self.assertRaisesRegex(Failure, "digest GHCR"):
                scan.registry(TARGET, {})

    def test_credentials_not_forwarded_to_npm(self):
        # Use the real process wrapper with an offline interpreter instead of npm.
        original = self.real_execute
        code, raw = original([sys.executable, "-c",
                              "import os; print(any(k.startswith('AUDIT_') for k in os.environ))"],
                             Path.cwd())
        self.assertEqual((code, raw.strip()), (0, b"False"))

    def test_previous_v2_sample_imported_once_across_digests(self):
        t = scan.settings()
        identity = {k: t[k] for k in ("host", "service", "repository", "image", "browser")}
        identity.update(basis="rilascio noto",digest=t["known"]["digest"])
        history = Path("state")/(scan.sha(scan.encode(identity))+".json")
        old = dict(image=dict(**t["known"], rows={}, time=NOW.isoformat()))
        history.write_bytes(scan.encode(dict(schema=1, scans=old, checksum=scan.sha(scan.encode(old)))))
        self.assertEqual(self.run_once()["scans"]["image"]["new"], 1)
        self.releases = [package(DIGEST)]
        self.assertEqual(self.run_once()["scans"]["image"]["new"], 0)
        self.assertEqual(json.loads(history.read_bytes())["scans"],old)

    def test_skip_non_arm_index(self):
        other = scan.encode(dict(manifests=[dict(digest=CONFIG, platform=dict(os="linux",architecture="amd64"))]))
        digest = "sha256:" + scan.sha(other)
        self.releases = [package(),package(digest,created="2026-01-03T00:00:00Z")]
        def fetch(host,path,*args):
            return other if path.endswith(digest) else self.get(host,path,*args)
        with patch.object(scan,"get",fetch):
            self.assertEqual(self.run_once()["selected"]["digest"], ROOT)

    def test_helper_only_for_ghcr(self):
        with tempfile.TemporaryDirectory() as d:
            folder = Path(d)
            scan.grype(TARGET, scan.registry(TARGET, {}), folder, {})
            cmd = [str(folder/"docker-credential-lmr"), "get"]
            env = dict(PATH=os.environ["PATH"], PULL_USER="example", PULL_TOKEN="dummy")
            answer = subprocess.run(cmd, input=b"other.invalid", capture_output=True, env=env)
            self.assertNotEqual(answer.returncode, 0)
            self.assertEqual(answer.stdout, b"")
            self.assertEqual(json.loads(subprocess.check_output(cmd, input=b"ghcr.io", env=env))["Secret"], "dummy")

    def test_host_evidence_checks_receipt_and_running_image(self):
        ref = "ghcr.io/caporro/loadmission@" + ROOT
        receipt = dict(schema=2, status="ready", version="v1.0.1", image_id=CONFIG,
                       source_sha=COMMIT, image=ref, os="linux", architecture="arm64")
        container = ["id", CONFIG, ref, True, "healthy", "wn5-loadmission"]
        image = [CONFIG, "linux", "arm64", COMMIT]
        with patch.object(export_runtime, "inspect", side_effect=[container, image, container]):
            self.assertEqual(export_runtime.observe(receipt, "wn5")["digest"], ROOT)
        with patch.object(export_runtime, "inspect", return_value=container):
            with self.assertRaises(ValueError):
                export_runtime.observe(dict(receipt, image_id=ROOT), "wn5")


class Watchdog(unittest.TestCase):
    def setUp(self):
        self.now = datetime.fromisoformat("2026-10-25T09:00:00+00:00")  # Rome CET after DST
        self.due = self.now - timedelta(minutes=55)
        self.m = dict(enabled=True, schedule=check_runner.MISSION["schedule"], version=check_runner.MISSION["version"],
                      next_due=(self.now+timedelta(days=1)).isoformat())
        self.run_data = dict(coverage="completa", basis="ghcr", time=self.due.isoformat(),
                             report_sha256="a"*64, findings_sha256="a"*64, alerts=[],
                             scans={s: dict(status="ok") for s in check_runner.SCOPES})
        self.run = dict(started_at=self.due.isoformat(), finished_at=self.now.isoformat(),
                        mission_id=check_runner.MISSION["mission_id"], mission_version=check_runner.MISSION["version"],
                        data=self.run_data, status="succeeded",
                        attachments=[dict(name=n, sha256="a"*64) for n in ("report.md", "findings.json")])
        self.pages = [self.run]

    def call(self, url, **kwargs):
        if url.startswith("/v1/missions/"):
            return self.m
        if url == "/v1/health":
            return {"harness":{"status":"ready"}}
        if url.startswith("/v1/runs?"):
            return {"items":self.pages}
        raise AssertionError(url)

    def test_watch_complete_and_incomplete(self):
        self.assertIsNone(check_runner.watchdog(self, self.now))
        self.run_data["alerts"] = ["example"]
        self.assertIn("avvisi", check_runner.watchdog(self, self.now))
        self.run_data["coverage"] = "incompleta"
        self.assertIn("incompleti", check_runner.watchdog(self, self.now))
        self.run["status"] = "interrupted"
        self.assertIn("incompleta", check_runner.watchdog(self, self.now))

    def test_skip_beats_manual_run(self):
        self.m.update(last_skipped=dict(scheduled_at=self.due.isoformat(), through=self.now.isoformat(),
                                        reason="capacity"))
        self.assertIn("capacity", check_runner.watchdog(self, self.now))

    def test_missing_and_no_attachments(self):
        self.run["attachments"] = []
        self.assertIn("allegati", check_runner.watchdog(self, self.now))
        self.run["origin"] = "api_trigger"
        self.assertIn("assente", check_runner.watchdog(self, self.now))
        self.pages = []
        self.assertIn("assente", check_runner.watchdog(self, self.now))


if __name__ == "__main__":
    unittest.main()
