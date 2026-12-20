"""Daily audit from the LRP workspace root. Python >= 3.11, no Python dependencies."""
import base64
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
from datetime import datetime, timezone
import urllib.request
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

sys.dont_write_bytecode = True
from findings import (DIGEST, SHA, Failure, check, image_report, notice_text,
                      npm_report, render, summary)

ROOT = Path("state")
MIB = 1024 ** 2
GRYPE_SHA = "d62f4e8342bec6b5c0ed5fc8f611de1d41fbc6b1cc4ab852ec279ea87611c4c7"
ARCHIVE_SHA = "7ebb44a7e69f8ca2491040e140a802117b2bf3ca8360d3856b3e0b9fe79962c4"
ARCHIVE = "https://github.com/anchore/grype/releases/download/v0.122.0/grype_0.122.0_linux_arm64.tar.gz"


def sha(data):
    return hashlib.sha256(data).hexdigest()


def encode(obj):
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def atomic(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        try:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
            os.replace(f.name, path)
            descriptor = os.open(path.parent, os.O_RDONLY)
            try:
                os.fsync(descriptor)
            finally:
                os.close(descriptor)
        finally:
            Path(f.name).unlink(missing_ok=True)


def validate_release(d):
    check(re.fullmatch(r"v\d+\.\d+\.\d+", d["version"]) and re.fullmatch(SHA, d["commit"])
          and re.fullmatch(DIGEST, d["digest"]), "identificativi del rilascio non validi")
    return {key: d[key] for key in ("version", "commit", "digest")}


def settings():
    t = json.loads(os.environ["AUDIT_TARGET"])
    check("manual" not in t, "il profilo diretto non accetta copie manuali")
    check(re.fullmatch(r"[a-z0-9][a-z0-9_-]*", t["service"]))
    check(re.fullmatch(r"[\w-]+/[\w-][\w.-]*", t["repository"], re.ASCII)
          and re.fullmatch(r"[a-z0-9_-]+/[a-z0-9_-][a-z0-9_.-]*", t["image"])
          and re.fullmatch(r"[\w-]+(?:/[\w-]+)*", t["browser"], re.ASCII))
    if "known" in t and "host" in t:  # Optional migration pointer, never a scan target.
        t["known"] = validate_release(t["known"])
    return t


def get(host, path, auth, accept="application/json", limit=8*MIB):
    # Authenticated requests go directly to the intended host.
    conn = http.client.HTTPSConnection(host, timeout=25)
    try:
        headers = {"User-Agent": "lmr-audit/1", "Accept": accept}
        if auth:
            headers["Authorization"] = auth
        conn.request("GET", path, headers=headers)
        response = conn.getresponse()
        if host == "ghcr.io" and "/blobs/" in path and response.status in (302, 307):
            location = urlsplit(response.getheader("Location", ""))
            check(location.scheme == "https" and location.hostname in
                  {"pkg-containers.githubusercontent.com", "objects.githubusercontent.com"}
                  and location.username is None and location.port in (None, 443),
                  "origine del blob GHCR non ammessa")
            # Signed GitHub CDN URL. Never forward the registry bearer.
            return get(location.hostname, location.path + "?" + location.query, None, accept, limit)
        check(response.status == 200, f"{host} HTTP {response.status}")
        raw = response.read(limit + 1)
        check(len(raw) <= limit, "risposta troppo grande")
        return raw
    finally:
        conn.close()


def source(t, path, accept):
    # Only the main ref and four immutable inputs are allowed to use the Contents token.
    if path != "commits/main":
        resource, _, ref = path.partition("?ref=")
        check(resource in ("contents/package.json", "contents/package-lock.json",
                           "contents/" + t["browser"] + "/package.json",
                           "contents/" + t["browser"] + "/package-lock.json")
              and re.fullmatch(SHA, ref), "risorsa GitHub non ammessa")
    token = os.environ.get("AUDIT_CONTENTS")
    check(token, "credenziale contenuti assente")
    check(token != os.environ.get("AUDIT_GHCR_TOKEN"), "le credenziali devono essere distinte")
    return get("api.github.com", "/repos/" + t["repository"] + "/" + path,
               "Bearer " + token, accept)


def main_sha(t):
    sha1 = source(t, "commits/main", "application/vnd.github.sha").decode().strip()
    check(re.fullmatch(SHA, sha1), "SHA di main non valido")
    return sha1


def manifests(t, release, folder, directory, evidence):
    for name in ("package.json", "package-lock.json"):
        path = folder + name
        raw = source(t, f'contents/{path}?ref={release["commit"]}', "application/vnd.github.raw+json")
        obj = json.loads(raw)
        if name == "package.json":
            check(not obj.get("workspaces"), "workspace npm multipli non supportati")
            if not folder:
                check(re.fullmatch(r"\d+\.\d+\.\d+", obj["version"]), "versione npm non valida")
                release["version"] = "v" + obj["version"]
            manifest = obj
        else:
            check(obj["lockfileVersion"] in (2, 3) and len(obj["packages"]) > 1
                  and obj["packages"][""].get("version") == manifest.get("version")
                  and obj["packages"][""].get("name") == manifest.get("name"),
                  "lockfile incoerente con package.json")
            check(all(p.get("resolved", "").startswith("https://registry.npmjs.org/")
                      for key, p in obj["packages"].items() if key),
                  "dipendenze esterne al registro npm pubblico")
        evidence["SHA-256 " + path] = sha(raw)
        (directory / name).write_bytes(raw)
    return obj


def versions(t, user, password):
    owner, package = t["image"].split("/")
    if owner == user.lower():
        prefix = "user"
    elif t.get("organization") is True:
        prefix = "orgs/" + owner
    else:
        prefix = "users/" + owner
    # GitHub's list order and the order of SHA tags are not publication order.
    entries = {}
    for page in range(1, 101):
        path = (f"/{prefix}/packages/container/{package}/versions"
                f"?state=active&per_page=100&page={page}")
        batch = json.loads(get("api.github.com", path, "Bearer " + password, "application/vnd.github+json"))
        check(isinstance(batch, list) and len(batch) <= 100, "elenco versioni GHCR non valido")
        for v in batch:
            digest = v["name"]
            tags = v["metadata"]["container"]["tags"]
            check(re.fullmatch(DIGEST, digest) and isinstance(tags, list) and type(v["id"]) is int)
            if not tags:
                continue  # children of an OCI index and untagged layers are not releases
            stamp = datetime.fromisoformat(v["created_at"].replace("Z", "+00:00"))
            check(stamp.tzinfo is not None, "data GHCR senza fuso")
            entries[digest] = (stamp.astimezone(timezone.utc), v["id"], tags)
        if len(batch) < 100:
            break
    else:
        raise Failure("paginazione GHCR incompleta")
    check(entries, "nessuna immagine pubblicata con tag")
    return sorted(entries.items(), key=lambda item: item[1][:2], reverse=True)


def registry(t, evidence):
    user, password = os.environ.get("AUDIT_GHCR_USER"), os.environ.get("AUDIT_GHCR_TOKEN")
    check(user and password, "credenziali GHCR assenti")
    published = versions(t, user, password)
    evidence["Versioni GHCR con tag"] = len(published)
    basic = base64.b64encode(f"{user}:{password}".encode()).decode()
    token = json.loads(get("ghcr.io", "/token?service=ghcr.io&scope=repository:" + t["image"] +
                           ":pull", "Basic " + basic))["token"]
    accept = ", ".join(["application/vnd.oci.image.index.v1+json",
                        "application/vnd.oci.image.manifest.v1+json",
                        "application/vnd.docker.distribution.manifest.list.v2+json",
                        "application/vnd.docker.distribution.manifest.v2+json"])

    def fetch(digest, kind="manifests"):
        check(re.fullmatch(DIGEST, digest))
        raw = get("ghcr.io", f'/v2/{t["image"]}/{kind}/{digest}', "Bearer " + token,
                  accept if kind == "manifests" else "application/octet-stream")
        check("sha256:" + sha(raw) == digest, "digest GHCR discordante")
        return json.loads(raw)

    for root, (created, identifier, tags) in published:
        digest = root
        meta = fetch(root)
        if "manifests" in meta:
            candidates = [m["digest"] for m in meta["manifests"]
                          if m.get("platform", {}).get("architecture") == "arm64"
                          and m["platform"]["os"] == "linux"
                          and m["platform"].get("variant", "v8") in ("", "v8")]
            if not candidates:
                continue
            check(len(candidates) == 1, "manifest linux/arm64 ambiguo")
            digest = candidates[0]
            meta = fetch(digest)
        check(meta["schemaVersion"] == 2 and meta["layers"], "manifest GHCR non valido")
        config = meta["config"]["digest"]
        cfg = fetch(config, "blobs")
        if (cfg["os"], cfg["architecture"]) != ("linux", "arm64"):
            check(root == digest, "piattaforma OCI discordante con indice")
            continue
        labels = cfg["config"]["Labels"]
        commit = labels.get("org.opencontainers.image.revision", "")
        check(re.fullmatch(SHA, commit), "revisione OCI assente o non valida")
        check(labels.get("org.opencontainers.image.source", "").rstrip("/").lower()
              == "https://github.com/" + t["repository"].lower(), "repository OCI inatteso")
        sha_tags = {tag[4:] for tag in tags if re.fullmatch("sha-" + SHA, tag)}
        check(not sha_tags or sha_tags == {commit}, "tag GHCR e revisione OCI discordanti")
        evidence.update({"Manifest GHCR selezionato": digest, "Config GHCR": config,
                         "Versione GitHub Packages": identifier, "Revisione OCI": commit})
        return dict(commit=commit, digest=root, manifest=digest, config=config,
                    published_at=created.isoformat(), version=None)
    raise Failure("nessuna immagine GHCR linux/arm64 con tag")



def execute(args, directory, extra=None, timeout=120):
    env = {"HOME": str(directory), "TMPDIR": str(directory),
           "PATH": os.environ["PATH"], "LANG": "C.UTF-8"}
    env.update(extra or {})
    try:
        run = subprocess.run(args, cwd=directory, env=env, timeout=timeout, stdin=subprocess.DEVNULL,
                             stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    except subprocess.TimeoutExpired:
        raise Failure("timeout " + Path(args[0]).name) from None
    return run.returncode, run.stdout


def npm(directory, lock, name):
    scope = "--omit=dev" if name == "npm-runtime" else "--include=dev"
    code, raw = execute(["npm", "audit", "--package-lock-only", "--json", scope, "--ignore-scripts",
                         "--registry=https://registry.npmjs.org/", "--fetch-retries=1",
                         "--fetch-timeout=30000", "--no-update-notifier"], directory)
    check(code in (0, 1) and raw, "npm audit fallito")
    return npm_report(json.loads(raw), code, lock)


def grype_binary(directory):
    check(platform.system() == "Linux" and platform.machine() in ("aarch64", "arm64"),
          "richiesto runner Linux ARM64")
    path = ROOT.resolve() / "grype-0.122.0"
    if not path.exists():
        # Only the pinned executable is extracted. No package manager, install or updates.
        with urllib.request.urlopen(ARCHIVE, timeout=90) as response:
            archive = response.read(40 * MIB)
        check(sha(archive) == ARCHIVE_SHA, "checksum archivio Grype errato")
        tar = directory / "grype.tar.gz"
        tar.write_bytes(archive)
        with tarfile.open(tar) as bundle:
            binary = bundle.extractfile("grype").read()
        check(sha(binary) == GRYPE_SHA, "checksum binario Grype errato")
        atomic(path, binary)
        path.chmod(0o700)
    check(not path.is_symlink() and sha(path.read_bytes()) == GRYPE_SHA,
          "binario Grype diverso dal pin")
    code, version = execute([str(path), "version", "-o", "json"], directory)
    check(code == 0 and json.loads(version)["version"] == "0.122.0", "versione Grype errata")
    return str(path)


def grype(t, release, directory, evidence):
    free = shutil.disk_usage(ROOT).free
    evidence["Spazio libero MiB"] = free // MIB
    evidence["Grype locale"] = "in cache, da verificare" if (ROOT / "grype-0.122.0").is_file() else "da acquisire"
    evidence["Credenziali GHCR"] = ("presenti" if os.environ.get("AUDIT_GHCR_USER")
                                    and os.environ.get("AUDIT_GHCR_TOKEN") else "assenti")
    check(free >= 5 * 1024 * MIB, "meno di 5 GiB disponibili per database e immagine")
    digest, config = release["manifest"], release["config"]
    binary = grype_binary(directory)
    evidence.pop("Grype locale")
    evidence["Grype"] = "0.122.0"
    # go-containerregistry reads a narrowly scoped helper, never a saved password.
    helper = directory / "docker-credential-lmr"
    helper.write_text("""#!/usr/bin/env python3
import json, os, sys
if sys.argv[1:] != ["get"] or sys.stdin.read().strip() not in ("ghcr.io", "https://ghcr.io"):
    sys.exit(1)
print(json.dumps(dict(Username=os.environ["PULL_USER"], Secret=os.environ["PULL_TOKEN"])))
""")
    helper.chmod(0o700)
    (directory / "config.json").write_bytes(encode({"credHelpers": {"ghcr.io": "lmr"}}))
    env = dict(PATH=str(directory) + os.pathsep + os.environ["PATH"], DOCKER_CONFIG=str(directory),
               PULL_USER=os.environ["AUDIT_GHCR_USER"], PULL_TOKEN=os.environ["AUDIT_GHCR_TOKEN"],
               GRYPE_DB_CACHE_DIR=str(ROOT.resolve() / "grype-db"), GRYPE_CHECK_FOR_APP_UPDATE="false",
               GRYPE_DB_AUTO_UPDATE="true", GRYPE_DB_REQUIRE_UPDATE_CHECK="true",
               GRYPE_DB_VALIDATE_AGE="true", GRYPE_DB_MAX_ALLOWED_BUILT_AGE="48h",
               GRYPE_DB_VALIDATE_BY_HASH_ON_START="true")
    code, raw = execute([binary, "registry:ghcr.io/" + t["image"] + "@" + digest,
                         "--platform", "linux/arm64", "--scope", "squashed", "--output", "json"],
                        directory, env, timeout=900)
    check(code == 0 and raw, "Grype fallito, verificare DB, rete e pull GHCR")
    rows, built = image_report(json.loads(raw), datetime.now(timezone.utc), digest, config, release["commit"])
    evidence["Database Grype UTC"] = built
    return rows


def previous(path):
    if not path.exists():
        return {}
    saved = json.loads(path.read_bytes())
    check(saved["schema"] == 1 and sha(encode(saved["scans"])) == saved["checksum"],
          "storico danneggiato")
    return saved["scans"]


def record(t, result, reports):
    identity = {k: t[k] for k in ("service", "repository", "image", "browser")}
    identity.update(basis="ghcr", platform="linux/arm64")
    path = ROOT / (sha(encode(identity)) + ".json")
    details = {}
    try:
        samples = previous(path)
        # Import only the v2 release snapshot verified against GHCR by Grype.
        if not path.exists() and reports and "known" in t and "host" in t:
            legacy = {k: t[k] for k in ("host", "service", "repository", "image", "browser")}
            legacy.update(basis="rilascio noto", digest=t["known"]["digest"])
            older = previous(ROOT / (sha(encode(legacy)) + ".json"))
            if "image" in older and all(item["digest"] == t["known"]["digest"] and
                                        item["commit"] == t["known"]["commit"] for item in older.values()):
                samples = older
                result["evidence"]["Confronto iniziale"] = "campione GHCR verificato dalla v2"
    except (OSError, ValueError, TypeError, KeyError, Failure):
        samples = None
        result["alerts"].append("Storico illeggibile, confronto e scrittura sospesi")
        result["coverage"] = "incompleta"
    for name, rows in reports.items():
        prior = (samples or {}).get(name)
        counts, delta = summary(rows, prior)
        result["scans"][name] = dict(status="ok", **counts)
        details[name] = dict(rows=rows, delta=delta)
        if name == "npm-full" and "npm-runtime" in reports:
            details[name]["only_in_full"] = sorted(rows.keys() - reports["npm-runtime"].keys())
            result["scans"][name]["only_in_full"] = len(details[name]["only_in_full"])
        if samples is not None:
            samples[name] = dict(rows=rows, time=result["time"], **result["selected"])
        alerts = result["alerts"]
        if counts["critical"]:
            alerts.append(f'{name} · {counts["critical"]} ID critici')
        if not prior and counts["high"]:
            alerts.append(f'{name} · primo campione con {counts["high"]} ID alti')
        if delta:
            for k, label in (("new", "nuove"), ("gone", "non più rilevate"), ("changed", "variate")):
                if counts[k]:
                    alerts.append(f"{name} · {counts[k]} {label}")
            fixed = sum((not old["available"] and bool(rows[key]["available"])) or
                        (old["fix"] == "not-reported" and rows[key]["fix"] in ("available", "major"))
                        for key, old in delta["changed"].items())
            if fixed:
                alerts.append(f"{name} · {fixed} nuove versioni correttive disponibili")
    encoded = encode(details)
    if len(encoded) > 7 * MIB:
        result["coverage"] = "incompleta"
        result["alerts"].append("Dettaglio oltre limite LRP, storico conservato")
        encoded = encode({"error": "attachment_limit"})
        samples = None
    atomic(Path("output/findings.json"), encoded)
    result["findings_sha256"] = sha(encoded)
    deliver(result, details)
    if reports and samples is not None:
        try:
            atomic(path, encode({"schema": 1, "checksum": sha(encode(samples)), "scans": samples}))
        except OSError:
            result["coverage"] = "incompleta"
            result["alerts"].append("Scrittura dello storico fallita")
            deliver(result, details)


def rome_hour(now):
    try:
        return now.astimezone(ZoneInfo("Europe/Rome")).hour
    except ZoneInfoNotFoundError:
        # The slim ARM64 runner may have Node ICU but no system zoneinfo files.
        js = """const fmt=new Intl.DateTimeFormat("en-GB",{timeZone:"Europe/Rome",
                hour:"2-digit",hourCycle:"h23"}); process.stdout.write(fmt.format(new Date(process.argv[1])))"""
        code, raw = execute(["node", "-e", js, now.isoformat()], Path("tmp").resolve(), timeout=10)
        check(code == 0 and raw.isdigit() and int(raw) < 24)
        return int(raw)


def notification(text, now):
    # Never supply a message for an early manual run or an unverifiable clock.
    if not text:
        return dict(send=False, reason="nessuna novità rilevante")
    try:
        hour = rome_hour(now)
    except Exception:
        return dict(send=False, reason="ora italiana non verificata")
    if hour < 9:
        return dict(send=False, reason="prima delle 09:00 Europe/Rome")
    return dict(send=True, text=text)


def deliver(result, details):
    result["notification"] = notification(notice_text(result, details), datetime.now(timezone.utc))
    report = render(result, details).encode()
    atomic(Path("output/report.md"), report)
    result["report_sha256"] = sha(report)
    atomic(Path("result.json"), encode(result))


def reason(exc):
    if isinstance(exc, Failure):
        return str(exc)
    if isinstance(exc, (TimeoutError, ConnectionError)):
        return "connessione non riuscita"
    if isinstance(exc, OSError):
        return "errore rete, disco o eseguibile"
    return "dati mancanti o non validi"


def collect(t, now, temp):
    evidence, alerts, reports, statuses = {}, [], {}, {}
    result = dict(time=now.isoformat(), platform="linux/arm64", main=None,
                  basis="ghcr", selected=None, runtime="fuori ambito",
                  evidence=evidence, alerts=alerts, scans=statuses, coverage="completa")
    try:
        selected = registry(t, evidence)
        result["selected"] = selected
    except Exception as exc:
        result["coverage"] = "incompleta"
        alerts.append("Selezione GHCR fallita · " + reason(exc))
        for name in ("npm-runtime", "npm-full", "npm-browser-tests", "image"):
            statuses[name] = dict(status="mancante", reason="immagine GHCR non identificata")
        record(t, result, reports)
        return result
    try:
        result["main"] = main_sha(t)
        evidence["Origine main"] = "API GitHub, lettura diretta dal runner"
    except Exception as exc:
        alerts.append("Main non verificato · " + reason(exc))
        result["coverage"] = "incompleta"

    def failure(key, error, status):
        statuses[key] = {"status": status, "reason": reason(error)}
        alerts.append(f"{key} · {status} · " + reason(error))
        result["coverage"] = "incompleta"

    for folder, names in (("", ["npm-runtime", "npm-full"]),
                          (t["browser"] + "/", ["npm-browser-tests"])):
        directory = temp / names[0]
        try:
            directory.mkdir()
            check(shutil.which("npm"), "npm assente")
            lock = manifests(t, selected, folder, directory, evidence)
        except Exception as exc:
            for name in names:
                failure(name, exc, "mancante")
            continue
        for name in names:
            try:
                reports[name] = npm(directory, lock, name)
            except Exception as exc:
                failure(name, exc, "fallita")

    file_count = sum(k.startswith("SHA-256 ") for k in evidence)
    evidence["File npm verificati"] = f"{file_count}/4 da GitHub Contents al commit OCI"
    directory = temp / "scanner"
    try:
        directory.mkdir()
        reports["image"] = grype(t, selected, directory, evidence)
    except Exception as exc:
        failure("image", exc, "fallita" if "Grype" in evidence else "mancante")
    record(t, result, reports)
    return result


def main():
    os.umask(0o077)
    ROOT.mkdir(exist_ok=True)
    with (ROOT / "audit.lock").open("a") as guard:
        fcntl.flock(guard, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with tempfile.TemporaryDirectory(dir="tmp") as tmp:
            result = collect(settings(), datetime.now(timezone.utc), Path(tmp).resolve())
    print(result["coverage"], len(result["alerts"]), "avvisi")
    return 0 if result["coverage"] == "completa" else 2


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        now = datetime.now(timezone.utc)
        failed = dict(time=now.isoformat(), coverage="incompleta", basis="ghcr",
                      selected=None, scans={}, alerts=["Controllo interrotto"])
        failed["notification"] = notification(
            "LoadMission · Controllo di sicurezza interrotto. Verifica la console LMR.", now)
        atomic(Path("result.json"), encode(failed))
        print("Controllo interrotto · " + reason(exc), file=sys.stderr)
        sys.exit(3)
