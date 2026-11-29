#!/usr/bin/env python3
"""Portable LRP v1 mission client. Python 3.9+, POSIX, standard library only."""
import argparse
from contextlib import contextmanager
import fcntl
import hashlib
import http.client
import io
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
import time
from urllib.parse import urlencode, urlsplit
import zipfile

MIB = 1024 * 1024
ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}\Z")
TERMINAL = {"succeeded", "failed", "interrupted"}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def identifier(value):
    require(isinstance(value, str) and ID.fullmatch(value), "Invalid LRP identifier")
    return value


def relative_name(name):
    require(isinstance(name, str) and 0 < len(name) <= 512 and
            not re.search(r"[\\:\x00-\x1f\x7f]", name) and
            all(part not in ("", ".", "..") and len(part) <= 200 for part in name.split("/")),
            "Invalid relative file name")
    return name


def encoded(value):
    return (json.dumps(value, indent=2, sort_keys=True, ensure_ascii=False) + "\n").encode()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def read_limited(path, limit):
    require(path.is_file() and not path.is_symlink(), f"Expected a regular file: {path}")
    with path.open("rb") as stream:
        data = stream.read(limit + 1)
    require(len(data) <= limit, f"Size limit exceeded: {path}")
    return data


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def atomic_write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        temp = Path(stream.name)
        try:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        except BaseException:
            temp.unlink()
            raise
    try:
        os.replace(temp, path)
        sync_directory(path.parent)
    finally:
        temp.unlink(missing_ok=True)


@contextmanager
def locked(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a") as stream:
        fcntl.flock(stream, fcntl.LOCK_EX)
        yield


def project_path(project, *parts):
    path = project.joinpath(*parts)
    require(path.resolve() == path, f"Unexpected symlink in project path: {path}")
    return path


def registry_path():
    return Path(os.environ.get("LRP_RUNNERS_FILE", "~/.config/lrp/runners.json")).expanduser().resolve()


def registry():
    path = registry_path()
    return json.loads(path.read_bytes()) if path.exists() else {}


def endpoint(url):
    parsed = urlsplit(url)
    require(parsed.scheme in ("https", "http") and parsed.hostname and
            parsed.username is None and parsed.password is None and not parsed.query
            and not parsed.fragment, "Expected an HTTP(S) runner URL without credentials, query or fragment")
    return parsed


def register(args):
    endpoint(args.url)
    if args.token_env:
        require(re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", args.token_env), "Invalid environment variable")
        credential = {"token_env": args.token_env}
    else:
        credential = {"token_file": str(args.token_file.expanduser().resolve())}
    config = {"url": args.url.rstrip("/"), **credential}
    path = registry_path()
    with locked(path.with_suffix(".lock")):
        entries = registry()
        require(args.alias not in entries or entries[args.alias] == config,
                f"Alias already configured. To change it, edit {path}")
        entries[args.alias] = config
        atomic_write(path, encoded(entries))
    return {"runner": args.alias, "registry": str(path)}


class ApiError(Exception):
    def __init__(self, status, code, message):
        super().__init__(f"HTTP {status} {code}: {message}")
        self.status = status


class Runner:
    def __init__(self, alias):
        config = registry().get(alias)
        require(config, f"Unknown runner '{alias}'. Use runners or register.")
        self.url = endpoint(config["url"])
        if "token_env" in config:
            token = os.environ.get(config["token_env"], "")
        else:
            token = Path(config["token_file"]).expanduser().read_text().strip()
        require(token and not any(ch.isspace() for ch in token), "Runner bearer missing or invalid")
        self.token = token
        self.info = self.call("/v1/info")
        require(self.info.get("protocolVersion") == "1.0", "Expected LRP 1.0")
        self.id = identifier(self.info["id"])

    def call(self, path, method="GET", body=None, binary=False, limit=4 * MIB):
        conn_type = http.client.HTTPSConnection if self.url.scheme == "https" else http.client.HTTPConnection
        conn = conn_type(self.url.hostname, self.url.port, timeout=30)
        headers = {"Authorization": "Bearer " + self.token}
        if body is not None:
            if isinstance(body, bytes):
                headers["Content-Type"] = "application/zip"
            else:
                body = encoded(body)
                headers["Content-Type"] = "application/json"
        try:
            conn.request(method, self.url.path.rstrip("/") + path, body, headers)
            response = conn.getresponse()
            if not 200 <= response.status < 300:
                raw_error = response.read(4096)
                try:
                    error = json.loads(raw_error)["error"]
                except (ValueError, KeyError, TypeError):
                    error = {}
                raise ApiError(response.status, error.get("code", ""), error.get("message", response.reason))
            data = response.read(limit + 1)
            require(len(data) <= limit, "Runner response exceeds expected size")
            return data if binary else (json.loads(data) if data else None)
        finally:
            conn.close()


def build(source, runner):
    manifest = json.loads(read_limited(source / "mission.json", MIB))
    identifier(manifest["mission_id"])
    require(type(manifest["version"]) is int and manifest["version"] > 0, "Expected a positive version")
    manifest.setdefault("format_version", "1.0")
    params = manifest.setdefault("parameters", {})
    if "model" not in params:
        model = runner.call("/v1/parameters")["parameters"].get("model", {})
        if "default" in model:
            params["model"] = model["default"]
    root = source / "files"
    require(root.is_dir() and not root.is_symlink(), f"Missing files directory: {root}")
    entries = {}
    total = 0
    for path in sorted(root.rglob("*")):
        require(not path.is_symlink(), f"Symlink in package: {path}")
        if path.is_dir():
            continue
        name = relative_name(path.relative_to(root).as_posix())
        require(name.casefold() != "manifest.json", "manifest.json is generated by the client")
        require(len(entries) < 512, "LRP accepts at most 512 files")
        data = read_limited(path, 32 * MIB - total)
        entries[name] = data
        total += len(data)
    for name in [manifest["mission"], manifest["agent"], *manifest["skills"], *manifest["assets"]]:
        require(relative_name(name) in entries, f"Missing referenced file: {name}")
    manifest["files"] = [{"path": name, "size_bytes": len(data), "sha256": sha(data)}
                         for name, data in entries.items()]
    entries["manifest.json"] = encoded(manifest)
    require(total + len(entries["manifest.json"]) <= 32 * MIB, "Expanded mission exceeds 32 MiB")
    dest = io.BytesIO()
    with zipfile.ZipFile(dest, "w") as archive:
        for name, data in entries.items():
            archive.writestr(zipfile.ZipInfo(name), data, compress_type=zipfile.ZIP_DEFLATED)
    blob = dest.getvalue()
    require(len(blob) <= 16 * MIB, "ZIP exceeds 16 MiB")
    return manifest, blob


def publish(args, runner, project):
    source = args.source.resolve()
    if source.is_dir():
        manifest, blob = build(source, runner)
    else:
        blob = read_limited(source, 16 * MIB)
        with zipfile.ZipFile(io.BytesIO(blob)) as archive:
            require(archive.getinfo("manifest.json").file_size <= 32 * MIB, "Manifest too large")
            manifest = json.loads(archive.read("manifest.json"))
    mission = identifier(manifest["mission_id"])
    version = manifest["version"]
    require(type(version) is int and version > 0, "Invalid mission version")
    package = project_path(project, ".lrp", "packages", mission, f"{version}.zip")
    with locked(package.with_suffix(".lock")):
        if package.exists():
            require(read_limited(package, 16 * MIB) == blob,
                    f"Version already frozen. Retry {package} or use a new version for changes.")
        else:
            atomic_write(package, blob)
    path = "/v1/missions/" + mission
    try:
        runner.call(path)
    except ApiError as exc:
        if exc.status != 404:
            raise
        method, path = "POST", "/v1/missions"
    else:
        method = "PUT"
    receipt = runner.call(path, method, blob)
    require(receipt.get("mission_id") == mission and receipt.get("version") == version,
            "Invalid publication receipt. Retry the archived ZIP.")
    if "run_id" in receipt:
        identifier(receipt["run_id"])
    result = {**receipt, "runner_id": runner.id, "alias": args.runner, "zip": str(package)}
    receipt_path = project_path(project, ".lrp", "receipts", runner.id, mission, f"{version}.json")
    atomic_write(receipt_path, encoded(result))
    return result


def start(args, runner, project):
    path = project_path(project, ".lrp", "requests", runner.id, args.request + ".json")
    with locked(path.with_suffix(".lock")):
        record = {"mission_id": args.mission, "request_id": args.request, "runner_id": runner.id}
        if path.exists():
            previous = json.loads(path.read_bytes())
            require(previous["mission_id"] == args.mission, "Request ID already used for another mission")
            if "run_id" in previous:
                return previous
        atomic_write(path, encoded(record))
        receipt = runner.call(f"/v1/missions/{args.mission}/run", "POST", {"request_id": args.request})
        record.update(run_id=identifier(receipt["run_id"]), disposition=receipt["disposition"])
        atomic_write(path, encoded(record))
        return record


def local_attachments(runner, result, root, download):
    total = 0
    inventory = result["attachments"]
    require(isinstance(inventory, list) and len(inventory) <= 128, "Invalid output inventory")
    seen = set()
    for entry in inventory:
        size = entry["size_bytes"]
        require(type(size) is int and 0 <= size <= 8 * MIB - total, "Invalid attachment size")
        total += size
        name = relative_name(entry["name"])
        require(name not in seen, "Duplicate attachment name")
        seen.add(name)
        path = project_path(root, *name.split("/"))
        if download:
            key = identifier(entry["id"])
            data = runner.call(f"/v1/outbox/{result['run_id']}/attachments/{key}", binary=True, limit=size)
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open("xb") as stream:
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
        else:
            data = read_limited(path, size)
        require(len(data) == size and sha(data) == entry["sha256"], f"Attachment verification failed: {name}")


def collect(args, runner, project):
    dest = project_path(project, "lrp-results", runner.id, args.run_id)
    deadline = time.monotonic() + args.wait
    while True:
        result = runner.call("/v1/runs/" + args.run_id)
        require(result.get("run_id") == args.run_id, "Unexpected run ID")
        state = result["status"]
        if state in TERMINAL:
            break
        require(state in ("running", "queued"), f"Unknown run status: {state}")
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return {"run_id": args.run_id, "status": state, "collected": False}
        time.sleep(min(2, remaining))
    require(result["runner_id"] == runner.id, "Unexpected runner ID")
    lock = project_path(project, ".lrp", "collect", runner.id, args.run_id + ".lock")
    with locked(lock):
        if dest.exists():
            require(json.loads(read_limited(dest / "result.json", 4 * MIB)) == result,
                    f"Local result differs from runner: {dest}")
            local_attachments(runner, result, dest / "attachments", False)
        else:
            dest.parent.mkdir(parents=True, exist_ok=True)
            staging = Path(tempfile.mkdtemp(dir=dest.parent))
            try:
                local_attachments(runner, result, staging / "attachments", True)
                raw = json.dumps(result, ensure_ascii=False, separators=(",", ":")).encode()
                atomic_write(staging / "result.json", raw)
                staging.rename(dest)
            finally:
                if staging.exists():
                    shutil.rmtree(staging)
        # The ACK releases the only remote copy of the attachment bytes.
        for directory, _, _ in os.walk(dest, topdown=False):
            sync_directory(directory)
        for parent in dest.parents:
            sync_directory(parent)
            if parent == project:
                break
        runner.call("/v1/outbox/ack", "POST", {"run_id": args.run_id})
    return {"runner_id": runner.id, "run_id": args.run_id, "status": state,
            "directory": str(dest), "collected": True}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    cmd = parser.add_subparsers(dest="command", required=True)
    cmd.add_parser("runners", help="List configured aliases without reading bearer tokens")
    add = cmd.add_parser("register", help="Store an alias, URL and credential reference")
    add.add_argument("alias", type=identifier)
    add.add_argument("url")
    auth = add.add_mutually_exclusive_group(required=True)
    auth.add_argument("--token-env")
    auth.add_argument("--token-file", type=Path)
    for name in ("inspect", "publish", "run", "runs", "collect"):
        sub = cmd.add_parser(name)
        sub.add_argument("--runner", required=True, type=identifier)
        if name in ("publish", "run", "collect"):
            sub.add_argument("--project", type=Path, default=Path.cwd())
        if name == "inspect":
            sub.add_argument("--model")
        if name == "publish":
            sub.add_argument("source", type=Path, help="Mission folder or exact archived ZIP")
        if name == "run":
            sub.add_argument("mission", type=identifier)
            sub.add_argument("--request", required=True, type=identifier, help="Stable ID for this invocation")
        if name == "runs":
            sub.add_argument("--mission", type=identifier)
        if name == "collect":
            sub.add_argument("run_id", type=identifier)
            sub.add_argument("--wait", default=0, type=int, metavar="SECONDS")
    args = parser.parse_args()
    if args.command == "runners":
        return {"registry": str(registry_path()), "runners": sorted(registry())}
    if args.command == "register":
        return register(args)
    runner = Runner(args.runner)
    if args.command == "inspect":
        query = "?" + urlencode({"model": args.model}) if args.model else ""
        details = {"info": runner.info, "health": runner.call("/v1/health")}
        try:
            details.update(runner.call("/v1/parameters" + query))
        except ApiError as exc:
            if exc.status != 503:
                raise
            details["parameters_error"] = str(exc)
        return details
    if args.command == "runs":
        rows = []
        offset = 0
        while True:
            page = runner.call(f"/v1/runs?limit=10&offset={offset}", limit=40 * MIB)["items"]
            rows.extend({k: r[k] for k in ("run_id", "mission_id", "mission_version", "status", "started_at")}
                        for r in page if not args.mission or r["mission_id"] == args.mission)
            if len(page) < 10:
                return rows
            offset += len(page)
    project = args.project.expanduser().resolve()
    require(project.is_dir(), f"Project directory does not exist: {project}")
    if args.command == "publish":
        return publish(args, runner, project)
    if args.command == "run":
        return start(args, runner, project)
    require(args.wait >= 0, "--wait must be non-negative")
    return collect(args, runner, project)


if __name__ == "__main__":
    os.umask(0o077)
    try:
        print(json.dumps(main(), indent=2, ensure_ascii=False))
    except (ValueError, OSError, KeyError, TypeError, ApiError, http.client.HTTPException, zipfile.BadZipFile) as exc:
        sys.exit(f"lrp: {exc}")
