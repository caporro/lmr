"""Client-only input for a single manual LRP run. Never embed the returned values in a ZIP."""
import base64
from datetime import datetime, timezone
import gzip
import hashlib
import json
import re
import subprocess


def snapshot(target, read_file, main, observed_at, commit):
    if not all(re.fullmatch("[0-9a-f]{40}", x) for x in (main, commit)):
        raise ValueError("Invalid commit")
    if not re.fullmatch(r"[\w-]+(?:/[\w-]+)*", target["browser"], re.ASCII):
        raise ValueError("Invalid folder")
    files = {}
    for folder in ("", target["browser"] + "/"):
        for name in ("package.json", "package-lock.json"):
            path = folder + name
            data = read_file(commit, path)
            if not isinstance(json.loads(data), dict):
                raise ValueError("Invalid npm input")
            files[path] = data.decode()
    packed = gzip.compress(json.dumps(files, ensure_ascii=False).encode(), mtime=0)
    encoded = base64.b64encode(packed).decode()
    parts = [encoded[i:i+15000] for i in range(0, len(encoded), 15000)]
    if not 1 <= len(parts) <= 12:
        raise ValueError("Input too large")
    manual = dict(commit=commit, main=main, observed_at=observed_at, parts=len(parts),
                  sha256=hashlib.sha256(packed).hexdigest())
    return {"AUDIT_TARGET": json.dumps(dict(target, manual=manual)),
            **{f"AUDIT_INPUT_{i}": part for i, part in enumerate(parts)}}


def candidate(refs):
    # A Git tag is only a prefetch hint. The runner must independently match the OCI SHA.
    tags = {}
    for line in refs.splitlines():
        sha, name = line.split()
        match = re.fullmatch(r"refs/tags/v(\d+)\.(\d+)\.(\d+)(\^\{\})?", name)
        if match:
            version = tuple(map(int, match.groups()[:3]))
            if match[4] or version not in tags:
                tags[version] = sha
    return tags[max(tags)] if tags else None


def prepare(target, repo, commit=None):
    def git(*args):
        return subprocess.check_output(["git", "-C", str(repo), *args], timeout=30)
    remote = git("remote", "get-url", "origin").decode().strip().removesuffix(".git")
    if remote.lower() != "https://github.com/" + target["repository"].lower():
        raise ValueError("Origin mismatch")
    refs = git("ls-remote", "--exit-code", "origin", "refs/heads/main", "refs/tags/v*").decode()
    main = next(line.split()[0] for line in refs.splitlines() if line.endswith("\trefs/heads/main"))
    def read_file(revision, path):
        try:
            return git("show", revision + ":" + path)
        except subprocess.CalledProcessError:
            return subprocess.check_output(
                ["gh", "api", "-H", "Accept: application/vnd.github.raw+json",
                 f'repos/{target["repository"]}/contents/{path}?ref={revision}'], timeout=30)
    return snapshot(target, read_file, main, datetime.now(timezone.utc).isoformat(),
                    commit or candidate(refs) or main)


def descriptor(template, model, input_names, ghcr=False):
    # Manual-only, with encrypted temporary references and no outbound channels.
    if template.get("channels") or template.get("allowed_destinations"):
        raise ValueError("Unexpected outbound channel")
    refs = {name: "$LM_MANUAL_" + name for name in input_names}
    if ghcr:
        refs.update({k: v for k, v in template["env"].items() if k.startswith("AUDIT_GHCR_")})
    return dict(template, enabled=True, schedule=None, env=refs,
                parameters=dict(template["parameters"], model=model))
