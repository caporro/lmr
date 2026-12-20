"""Build a suspended review ZIP using the installed LRP client, entirely offline."""
import hashlib
from pathlib import Path
import sys

sys.path.insert(0, str(Path.home() / ".codex/skills/loadmission-runner-client/scripts"))
import lrp


class Offline:
    def call(self, endpoint):
        if endpoint != "/v1/parameters":
            raise ValueError("unexpected operation")
        # Example from the LMR documentation. Rebuild from source on approved publication.
        return {"parameters": {"model": {"default": "gemini-3.8-flash-low"}}}


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("Uso: preview.py /percorso/anteprima.zip")
    source = Path(__file__).resolve().parent
    target = Path(sys.argv[1]).resolve()
    if target.is_relative_to(source):
        sys.exit("Conservare il pacchetto fuori dalla directory della missione")
    manifest, blob = lrp.build(source, Offline())
    if ({f["path"] for f in manifest["files"]} != {"agent.md", "mission.md", "scan.py", "findings.py"}
            or manifest["enabled"] or manifest.get("channels") or manifest.get("allowed_destinations")
            or any(not v.startswith("$LM_AUDIT_") for v in manifest["env"].values())):
        sys.exit("Contenuto inatteso")
    with target.open("xb") as file:
        file.write(blob)
    print(hashlib.sha256(blob).hexdigest(), target)
