"""Create a consistent SQLite snapshot, including committed WAL changes."""
from datetime import datetime
from pathlib import Path
import sqlite3

folder = Path(__file__).resolve().parents[1] / "backend" / "data"
snapshot = folder / datetime.now().strftime("main-before-docker-%Y%m%d-%H%M%S-%f.sqlite")
source = sqlite3.connect((folder / "sirius-dev.sqlite").as_uri() + "?mode=ro", uri=True)
target = sqlite3.connect(snapshot)
try:
    source.backup(target)
    target.execute("PRAGMA journal_mode=DELETE").fetchone()
    if target.execute("PRAGMA integrity_check").fetchall() != [("ok",)] or target.execute("PRAGMA foreign_key_check").fetchone():
        raise RuntimeError("Invalid database snapshot")
finally:
    target.close()
    source.close()
print(snapshot)
