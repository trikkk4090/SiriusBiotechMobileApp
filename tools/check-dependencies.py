"""Generate a CycloneDX inventory for the CPU worker and check exact releases on PyPI."""
import concurrent.futures
import json
import re
import urllib.request
from pathlib import Path

root = Path(__file__).resolve().parents[1]
components = []
for line in (root / "backend/ai/requirements.txt").read_text().splitlines():
    name, version = line.split("==")
    name = re.sub(r"[-_.]+", "-", name.lower())
    if not re.fullmatch(r"[a-z0-9-]+", name) or not re.fullmatch(r"[0-9.]+", version):
        raise ValueError("Expected pinned numeric release")
    components.append({"type": "library", "name": name, "version": version, "purl": f"pkg:pypi/{name}@{version}"})
output = root / "build" / "sirius-python.cdx.json"
output.parent.mkdir(exist_ok=True)
output.write_text(json.dumps({"bomFormat": "CycloneDX", "specVersion": "1.5", "version": 1,
                              "components": components}, indent=2), encoding="utf-8")


def check(item):
    url = "https://pypi.org/pypi/{name}/{version}/json".format(**item)
    with urllib.request.urlopen(url, timeout=30) as response:
        release = json.load(response)
    issues = [v["id"] for v in release["vulnerabilities"] if not v["withdrawn"]]
    if release["info"]["yanked"]:
        issues.append("yanked")
    return (item["purl"], issues)


with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
    results = dict(pool.map(check, components))
print(f"{len(results)} releases checked")
for package, issues in results.items():
    if issues:
        print(package, issues)
raise SystemExit(int(any(results.values())))
