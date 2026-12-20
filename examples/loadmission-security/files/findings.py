"""Normalizzazione dei referti. Non conservare il JSON grezzo di Grype o npm."""
from datetime import datetime, timezone
import re

SCANS = {
    "npm-runtime": "lock di produzione",
    "npm-full": "lock completo, include produzione",
    "npm-browser-tests": "test browser",
    "image": "pacchetti nell’immagine ARM64",
}
LEVELS = ("unknown", "negligible", "info", "low", "moderate", "medium", "high", "critical")
DIGEST = r"sha256:[0-9a-f]{64}"
SHA = r"[0-9a-f]{40}"


class Failure(Exception):
    """Solo messaggi fissi, senza dati o diagnostica da processi esterni."""


def check(ok, reason="referto non valido"):
    if not ok:
        raise Failure(reason)


def field(s):
    check(isinstance(s, str) and re.fullmatch(r"[a-zA-Z0-9@_./:+~%-]{1,250}", s))
    return s


def age(timestamp, now):
    t = datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
    check(t.tzinfo is not None)
    return (now - t.astimezone(timezone.utc)).total_seconds()


def finding(rows, kind, name, advisory, severity, installed, fix, versions):
    key = "|".join(map(field, (kind, name, advisory)))
    severity = severity.lower()
    check(severity in LEVELS and isinstance(versions, list))
    row = rows.setdefault(key, dict(package=name, id=advisory, type=kind, severity=severity,
                                    installed=[], fix=field(fix), available=[]))
    for k, entries in (("installed", installed), ("available", versions)):
        row[k] = sorted(set(row[k]).union(map(field, entries)))
    if LEVELS.index(severity) > LEVELS.index(row["severity"]):
        row["severity"] = severity
    if row["fix"] != fix:
        row["fix"] = "mixed"


def npm_report(report, code, lock):
    vulns = report["vulnerabilities"]
    counts = report["metadata"]["vulnerabilities"]
    total = counts["total"]
    check(report["auditReportVersion"] == 2 and "error" not in report
          and isinstance(vulns, dict) and type(total) is int and total == len(vulns)
          and sum(counts[k] for k in ("info", "low", "moderate", "high", "critical")) == total
          and (code == 0 or code == 1 and total > 0), "npm audit incompleto")
    rows = {}
    for package, v in vulns.items():
        check(package == v["name"] and isinstance(v["via"], list) and v["via"] and v["nodes"])
        installed = [lock["packages"][p]["version"] for p in v["nodes"]]
        fix = v["fixAvailable"]
        versions = []
        if isinstance(fix, dict):
            versions = [field(fix["name"]) + "@" + field(fix["version"])]
            state = "major" if fix["isSemVerMajor"] else "available"
        else:
            check(type(fix) is bool)
            state = "available" if fix else "not-reported"
        for via in v["via"]:
            if isinstance(via, str):
                advisory, level = "via:" + via, v["severity"]
            else:
                match = re.fullmatch(r"https://github.com/advisories/(GHSA-[a-zA-Z0-9-]+)", via.get("url", ""))
                advisory = match[1] if match else "npm:" + str(via["source"])
                level = via["severity"]
            finding(rows, "npm", package, advisory, level, installed, state, versions)
    return rows


def image_report(report, now, manifest, config, commit):
    target = report["source"]["target"]
    desc = report["descriptor"]
    db = desc["db"]["status"]
    check(desc["name"] == "grype" and desc["version"] == "0.122.0"
          and db["valid"] is True and -300 <= age(db["built"], now) <= 48 * 3600,
          "Grype o database non valido o scaduto")
    check(target["os"] == "linux" and target["architecture"] == "arm64"
          and target["manifestDigest"] == manifest and target["imageID"] == config
          and target["labels"]["org.opencontainers.image.revision"] == commit,
          "immagine, piattaforma o revisione OCI discordante")
    check(isinstance(report["matches"], list))
    rows = {}
    for m in report["matches"]:
        a, v = m["artifact"], m["vulnerability"]
        fix = v["fix"]
        versions = fix.get("versions") or []
        check(fix["state"] != "fixed" or versions)
        finding(rows, a["type"], a["name"], v["id"], v["severity"],
                [a["version"]], fix["state"], versions)
    return rows, db["built"]


def summary(rows, prior):
    old = prior["rows"] if prior else None
    ids = {v["id"] for v in rows.values()}
    counts = {
        "findings": len(rows),
        "ids": len(ids),
        "high": len({v["id"] for v in rows.values() if v["severity"] == "high"}),
        "critical": len({v["id"] for v in rows.values() if v["severity"] == "critical"}),
        "high_pairs": sum(v["severity"] == "high" for v in rows.values()),
        "critical_pairs": sum(v["severity"] == "critical" for v in rows.values()),
        "fixes": sum(v["fix"] in ("available", "major", "fixed") for v in rows.values()),
    }
    delta = None
    if old is not None:
        delta = {
            "since": prior["time"], "previous_commit": prior["commit"],
            "previous_digest": prior["digest"],
            "new": sorted(rows.keys() - old.keys()),
            "gone": {k: old[k] for k in sorted(old.keys() - rows.keys())},
            "changed": {k: old[k] for k in sorted(rows.keys() & old.keys()) if rows[k] != old[k]},
        }
        counts.update({k: len(delta[k]) for k in ("new", "gone", "changed")})
    return counts, delta


def notice_text(result, details):
    """Keep Telegram independent of the model's assessment and persistent warnings."""
    lines = []
    if result["coverage"] != "completa":
        missing = [label for scope, label in SCANS.items()
                   if result["scans"].get(scope, {}).get("status") != "ok"]
        lines.append("Controllo incompleto" + (" · " + ", ".join(missing) if missing else ""))
    changed = {}
    fixes, gone, active = set(), set(), set()

    def has_fix(row):
        return bool(row["available"]) or row["fix"] in ("available", "major", "fixed")

    for scope, detail in details.items():
        rows, delta = detail["rows"], detail["delta"]
        active.update(rows)
        if delta:
            gone.update(delta["gone"])
        for key in (list(delta["new"]) + list(delta["changed"]) if delta else rows):
            item = rows[key]
            severity = item["severity"]
            if severity not in ("high", "critical"):
                continue
            old = delta["changed"].get(key) if delta else None
            if not old or LEVELS.index(severity) > LEVELS.index(old["severity"]):
                ident = item["id"]
                if changed.get(ident) != "critical":
                    changed[ident] = severity
            if has_fix(item) and (not old or not has_fix(old)):
                fixes.add(item["id"])
    if changed:
        critical = sum(s == "critical" for s in changed.values())
        lines.append(f"Nuove o aggravate · gravità critica {critical}, alta {len(changed)-critical}")
        ids = sorted(changed, key=lambda x: (changed[x] != "critical", x))
        public = [i for i in ids if re.fullmatch(r"CVE-\d{4}-\d{4,10}|GHSA-[a-z0-9]{4}(?:-[a-z0-9]{4}){2}", i)]
        if public:
            lines.append(", ".join(public[:3]))
    if fixes:
        lines.append(f"Segnalazioni gravi con nuove correzioni disponibili · {len(fixes)}")
    # A finding present in both npm scopes should be counted once.
    if gone - active:
        lines.append(f"Coppie pacchetto-segnalazione non più rilevate · {len(gone - active)}")
    if not lines:
        return ""
    version = (result.get("selected") or {}).get("version")
    label = version if version and re.fullmatch(r"v\d{1,10}\.\d{1,10}\.\d{1,10}", version) else ""
    return "\n".join([("LoadMission · Sicurezza GHCR " + label).rstrip(), *lines, "Dettagli nella console LMR."])


def render(result, details):
    selected = result["selected"]
    lines = ["# Ultima immagine GHCR e dipendenze npm", "",
             f'Copertura **{result["coverage"]}** · {result["time"]} · {result["platform"]}', ""]
    if selected:
        lines += [f'Immagine pubblicata il {selected["published_at"]} · '
                  f'{selected["version"] or "versione npm non verificata"}', "",
                  f'Commit OCI · \x60{selected["commit"]}\x60', "",
                  f'Digest pubblicato · \x60{selected["digest"]}\x60', ""]
    else:
        lines += ["Immagine GHCR non identificata. Nessun ripiego su un rilascio precedente.", ""]
    lines += [f'Main · \x60{result["main"] or "non verificato"}\x60', "",
              "Il controllo riguarda il registro. La versione installata in produzione resta fuori ambito.", ""]
    for k, v in result["evidence"].items():
        lines.append(f"- {k} · \x60{v}\x60")
    lines += ["", "## Esiti degli script", "",
              "| Controllo | Coppie | ID | ID alti | ID critici | Coppie con fix | Nuove | Scomparse | Variate |",
              "|---|---:|---:|---:|---:|---:|---:|---:|---:|"]
    for key, label in SCANS.items():
        scan = result["scans"][key]
        values = [str(scan.get(k, "—")) for k in
                  ("findings", "ids", "high", "critical", "fixes", "new", "gone", "changed")]
        lines.append("| " + label + " | " + " | ".join(values) + " |")
    image = result["scans"]["image"]
    if image["status"] == "ok":
        lines += ["", f'Grype ha rilevato {image["ids"]} ID distinti su {image["findings"]} coppie '
                  f'pacchetto-segnalazione. Gravità alta · {image["high"]} ID su {image["high_pairs"]} coppie. '
                  f'Gravità critica · {image["critical"]} ID su {image["critical_pairs"]} coppie.']
    only = result["scans"]["npm-full"].get("only_in_full")
    if only is not None:
        lines += ["", f"Segnalazioni presenti solo nel lock completo rispetto alla produzione · {only}."]
    lines += ["", "ID e gravità sono distinti per controllo. Le altre colonne contano coppie "
              "pacchetto e segnalazione. I tre valori finali mancano al primo campione o in caso "
              "di errore. Scomparsa significa assente rispetto all’ultima scansione valida dello "
              "stesso ambito. Non prova che il codice sia stato corretto.", "",
              "## Avvisi", ""]
    lines += ["- " + msg for msg in result["alerts"]] or ["Nessun avviso."]
    if any(v["rows"] for v in details.values()):
        lines += ["", "## Componenti da verificare", ""]
    for scope, detail in details.items():
        delta = detail["delta"]
        changes = set(delta["new"] + list(delta["changed"])) if delta else set()
        rows = detail["rows"]
        order = sorted(rows, key=lambda k: (k not in changes, -LEVELS.index(rows[k]["severity"]),
                                             not rows[k]["available"], k))
        for key in order[:3]:
            row = rows[key]
            update = ", ".join(row["available"]) or row["fix"]
            lines.append(f'- {scope} · {row["id"]} · {row["severity"]} · '
                         f'{row["package"]} {", ".join(row["installed"])} · {update}')
    lines += ["", "Il lock descrive dipendenze previste. L’immagine mostra componenti presenti. "
              "Raggiungibilità e impatto sul servizio richiedono verifica. Dettagli e confronto "
              "in findings.json. La valutazione AI è separata nel testo LRP.", ""]
    return "\n".join(lines)
