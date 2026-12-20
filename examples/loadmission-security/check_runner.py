"""Optional, on-demand LRP diagnostics. No schedule, delivery, collection or ACK."""
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import re
import sys
from zoneinfo import ZoneInfo

MISSION = json.loads(Path(__file__).with_name("mission.json").read_bytes())
ALIAS = "agy1"
SCOPES = {"npm-runtime", "npm-full", "npm-browser-tests", "image"}


def connect():
    sys.path.insert(0, str(Path.home() / ".codex/skills/loadmission-runner-client/scripts"))
    import lrp
    config = lrp.registry().get(ALIAS, {})
    if config.get("url", "").rstrip("/") != "https://agy1.loadmission.com":
        raise RuntimeError("alias")
    runner = lrp.Runner(ALIAS)
    if runner.id != ALIAS or runner.info["harness"]["type"] != "antigravity":
        raise RuntimeError("identity")
    return runner


def preflight(runner):
    cap = runner.info["capabilities"]
    ready = runner.call("/v1/health")["harness"]["status"] == "ready"
    names = {x["name"] for x in runner.call("/v1/environment")["items"]}
    missing = sorted(v[1:] for v in MISSION["env"].values() if v[1:] not in names)
    destinations = runner.call("/v1/destinations?limit=100&offset=0")["items"]
    compatible = ("cron" in cap["startModes"] and "persistent" in cap["workspaceModes"]
                  and cap["missionEnvironment"] and cap["attachments"])
    model = ready and bool(runner.call("/v1/parameters")["parameters"]["model"].get("default"))
    return dict(ready=ready, compatible=compatible, default_model=model, missing=missing,
                telegram_available=any(d["enabled"] for d in destinations),
                ok=bool(ready and compatible and model and not missing))


def parse(stamp):
    t = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
    if t.tzinfo is None:
        raise ValueError("timezone")
    return t


def runs(runner):
    offset = 0
    while True:
        page = runner.call(f"/v1/runs?limit=10&offset={offset}", limit=40 * 1024**2)["items"]
        yield from page
        if len(page) < 10:
            break
        offset += len(page)


def watchdog(runner, now):
    schedule = MISSION["schedule"]
    minute, hour, *_ = schedule["cron"].split()
    local = now.astimezone(ZoneInfo(schedule["timezone"]))
    due = local.replace(hour=int(hour), minute=int(minute), second=0, microsecond=0)
    if local < due + timedelta(minutes=50):
        due -= timedelta(days=1)
    target = MISSION["mission_id"]
    mission = runner.call("/v1/missions/" + target)
    if not mission["enabled"] or mission["schedule"] != schedule or mission["version"] != MISSION["version"]:
        return "missione sospesa o diversa dalla configurazione"
    skip = mission.get("last_skipped")
    if skip and parse(skip["scheduled_at"]) <= due <= parse(skip["through"]):
        cause = skip["reason"]
        if cause not in ("already_running", "capacity", "runner_offline"):
            cause = "variabile mancante o altra causa"
        return "occorrenza saltata · " + cause
    if not mission["next_due"] or parse(mission["next_due"]) <= now:
        return "pianificazione ferma"
    if runner.call("/v1/health")["harness"]["status"] != "ready":
        return "harness indisponibile"
    for r in runs(runner):
        if not r.get("started_at") or r["mission_id"] != target or r.get("origin") == "api_trigger":
            continue
        started = parse(r["started_at"])
        if not due <= started < due + timedelta(minutes=1):
            continue
        if r["mission_version"] != mission["version"] or r["status"] != "succeeded":
            return "esecuzione incompleta o versione inattesa"
        data = r.get("data") or {}
        if (data.get("coverage") != "completa" or data.get("basis") != "ghcr"
                or set(data.get("scans", {})) != SCOPES
                or any(s.get("status") != "ok" for s in data["scans"].values())
                or not started <= parse(data["time"]) <= parse(r["finished_at"]) <= now):
            return "riscontro GHCR o controlli incompleti"
        attachments = {x["name"]: x["sha256"] for x in r["attachments"]}
        for name in ("report.md", "findings.json"):
            digest = attachments.get(name, "")
            if not re.fullmatch("[0-9a-f]{64}", digest) or data[name.split(".")[0] + "_sha256"] != digest:
                return "allegati assenti o incoerenti"
        if data["alerts"]:
            return f'{len(data["alerts"])} avvisi nel rapporto LRP'
        return None
    return "esecuzione giornaliera assente"


if __name__ == "__main__":
    try:
        if sys.argv[1:] == ["--preflight"]:
            response = preflight(connect())
        elif not sys.argv[1:]:
            warning = watchdog(connect(), datetime.now(timezone.utc))
            response = dict(ok=not warning, alert=warning)
        else:
            sys.exit("Uso: check_runner.py [--preflight]")
    except Exception:
        response = dict(ok=False, alert="Verifica LRP non disponibile. Controllare alias, accesso e runner")
    print(json.dumps(response, ensure_ascii=False))
    sys.exit(0 if response["ok"] else 2)
