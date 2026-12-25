"""Check an extracted GitHub ZIP using just Python's standard library."""
from hashlib import sha256
from pathlib import Path
from zipfile import ZipFile


root = Path(__file__).resolve().parents[1]
ai = root / "backend/ai"


def digest(files):
    result = sha256()
    for path in files:
        with path.open("rb") as source:
            while block := source.read(1024 * 1024):
                result.update(block)
    return result.hexdigest()


def verify(manifest, directory):
    for line in manifest.read_text(encoding="utf-8").splitlines():
        expected, name = line.split("  ")
        if name == "model/best.safetensors":
            paths = sorted((directory / "model").glob("best.safetensors.part-*"))
        else:
            paths = [directory / name]
        if digest(paths) != expected:
            raise SystemExit(f"Checksum mismatch: {name}. Extract the complete main ZIP again.")


verify(root / "APK-SHA256SUMS", root)
verify(ai / "SHA256SUMS", ai)
print("OK: both APKs, SiriusAI weights, tokenizer and model code")

for name in ("Sirius-Biotech.apk", "Sirius-Expert.apk"):
    with ZipFile(root / name) as apk:
        for asset in ("nav1.u16", "nav2.u16", "nav3.u16", "places.json", "stairs.json", "walked.json"):
            original = root / "vendor/sbs-navigator/src/main/assets/map" / asset
            if sha256(apk.read("assets/sbs/map/" + asset)).hexdigest() != digest([original]):
                raise SystemExit(f"Navigation asset mismatch: {asset} in {name}")
print("OK: SBS map files match both APKs")
