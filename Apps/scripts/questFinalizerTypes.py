"""Identify finalizer producers from an arm64 Quest APK and threadtime log."""
import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import zipfile


def producers(lines, pid, tid, gc=None):
    counts = Counter()
    for line in lines:
        fields = line.split(None, 6)
        if len(fields) != 7 or fields[2:6] != [str(pid), str(tid), "I", "BabylonFinalType:"]:
            continue
        data = dict(re.findall(r"(\w+)=([^\s]+)", fields[6]))
        if data.get("tid") != str(tid) or (gc is not None and data.get("gc") != str(gc)):
            continue
        if "overflow" in data:
            counts[(None, "overflow")] += int(data["overflow"])
            continue
        source = re.fullmatch(r".*/base\.apk!/(lib/arm64-v8a/[\w.+-]+\.so)", data["module"])
        entry = source[1] if source else None
        counts[(entry, data["module"] + ":" + data["offset"] if entry is None else data["offset"])] += int(data["count"])
    return counts


def symbols(output):
    addresses = {}
    for line in output.splitlines():
        match = re.fullmatch(r"([0-9a-fA-F]+)\s+[TtWw]\s+(.+)", line.strip())
        if match:
            addresses.setdefault(int(match[1], 16), set()).add(match[2])
    return addresses


def identify(apk, expected_hash, counts, nm):
    digest = hashlib.sha256()
    with apk.open("rb") as src:
        for chunk in iter(lambda: src.read(1 << 20), b""):
            digest.update(chunk)
    if digest.hexdigest() != expected_hash.lower():
        raise ValueError("APK differs from the installed SHA-256 receipt")
    if not counts:
        raise ValueError("No finalizer type rows for this PID, TID and GC selection")
    tables = {}
    with tempfile.TemporaryDirectory() as tmp, zipfile.ZipFile(apk) as archive:
        for entry in {module for module, _ in counts if module}:
            path = Path(tmp) / Path(entry).name
            with archive.open(entry) as src, path.open("wb") as dest:
                shutil.copyfileobj(src, dest)
            tables[entry] = symbols(subprocess.check_output(
                [nm, "--dynamic", "--defined-only", "--demangle", str(path)], text=True))
    rows = []
    for (entry, offset), count in counts.most_common():
        # Function pointers from this arm64 probe identify entry points, not return addresses.
        # A stripped static symbol stays unknown; never assign the preceding exported function.
        names = sorted(tables[entry].get(int(offset, 16), [])) if entry else []
        rows.append({"module": entry, "offset": offset, "symbols": names, "count": count})
    return rows


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("apk", type=Path)
    parser.add_argument("installed_sha256", help="sha256sum of the base.apk from adb shell pm path")
    parser.add_argument("log", type=Path)
    parser.add_argument("pid", type=int)
    parser.add_argument("tid", type=int)
    parser.add_argument("--gc", type=int)
    parser.add_argument("--nm", default="llvm-nm", help="Android NDK llvm-nm")
    args = parser.parse_args()
    with args.log.open() as log:
        print(json.dumps(identify(args.apk, args.installed_sha256,
                                  producers(log, args.pid, args.tid, args.gc), args.nm), indent=2))
