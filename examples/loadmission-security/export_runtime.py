"""Host-only adapter for wn5. Emit whitelisted evidence, never the Docker config."""
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import socket
import subprocess
import sys


def inspect(kind, identifier, fields):
    template = "[" + ",".join("{{json " + x + "}}" for x in fields) + "]"
    return json.loads(subprocess.check_output(
        ["docker", kind, "inspect", "--format", template, identifier],
        timeout=10, stderr=subprocess.DEVNULL))


def observe(receipt, host):
    if (host != "wn5" or receipt["schema"] != 2 or receipt["status"] != "ready"
            or receipt["os"] != "linux" or receipt["architecture"] != "arm64"
            or not re.fullmatch(r"v\d+\.\d+\.\d+", receipt["version"])
            or not re.fullmatch(r"[a-f0-9]{40}", receipt["source_sha"])
            or not re.fullmatch(r"sha256:[a-f0-9]{64}", receipt["image_id"])
            or not re.fullmatch(r"ghcr.io/caporro/loadmission@sha256:[a-f0-9]{64}", receipt["image"])):
        raise ValueError("unexpected deployment")
    args = ("container", "loadmission",
            [".Id", ".Image", ".Config.Image", ".State.Running", ".State.Health.Status",
             '(index .Config.Labels "com.docker.compose.project")'])
    container = inspect(*args)
    _, image_id, reference, running, health, project = container
    if (not running or health != "healthy" or project != "wn5-loadmission"
            or reference != receipt["image"] or image_id != receipt["image_id"]):
        raise ValueError("runtime mismatch")
    image = inspect("image", reference,
                    [".Id", ".Os", ".Architecture", '(index .Config.Labels "org.opencontainers.image.revision")'])
    if image != [image_id, "linux", "arm64", receipt["source_sha"]] or inspect(*args) != container:
        raise ValueError("identity changed")
    name, digest = reference.removeprefix("ghcr.io/").split("@")
    return dict(host=host, service="loadmission", healthy=True, version=receipt["version"],
                image=name, digest=digest, commit=receipt["source_sha"], image_id=image_id,
                platform="linux/arm64", observed_at=datetime.now(timezone.utc).isoformat())


if __name__ == "__main__":
    try:
        path = Path("/opt/loadmission/installed-release.json")
        if path.is_symlink():
            raise ValueError("symlink")
        proof = observe(json.loads(path.read_bytes()), socket.gethostname())
        if not sys.stdout.isatty():
            print(json.dumps(proof))
        else:
            print("Identità verificata. Ridirezionare stdout per esportare la prova.")
    except Exception:
        sys.exit("Prova del runtime non disponibile")
