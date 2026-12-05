"""Score only same-PID, focused, 60 Hz bins inside a completed store A/B phase."""
import json
import re
import statistics
import sys
from pathlib import Path

rows = Path(sys.argv[1]).read_text(errors="replace").splitlines()
def stamp(row):
    return float(row.split()[0])
pids = {r.split()[1] for r in rows if ":placed:portal=" in r}
if len(pids) != 1:
    sys.exit("Use a single placed portal process")
pid = pids.pop()
app = [r for r in rows if r.split()[1:2] == [pid]]
if not any("OpenXR Vulkan projection: 2032x2245, 2 slices" in r for r in app):
    sys.exit("Expected a 2032x2245 projection with two eye slices")
assert any("store-ab:implementation=late" in r for r in app), "wrong implementation"
phases = []
for i, enabled in enumerate((False, True, True, False)):
    first = next(r for r in app if "store-ab:start=" + str(i) in r)
    end, stats = next((r, obj) for r in app if "store-ab:result=" in r
                      if (obj := json.loads(r.split("store-ab:result=")[1]))["n"] == i)
    assert stats["enabled"] == enabled and stats["hits"] == 2 * stats["frames"] * enabled, stats
    eligible = [r for r in app if stamp(first) + 2 <= stamp(r) < stamp(end) - 1]
    state = [r for r in app if "OpenXR session state:" in r and stamp(r) <= stamp(first)]
    assert state[-1].endswith("state: 5") and not any("OpenXR session state:" in r and not r.endswith("state: 5") for r in eligible)
    bins = [r for r in eligible if "I VrApi " in r and "FPS=" in r]
    assert len(bins) >= 18 and all(re.search(r"FPS=\d+/60,", r) for r in bins)
    def values(field):
        return [float(re.search(r"\b" + field + r"=([0-9.]+)", r)[1]) for r in bins]
    phases.append({**stats, "binCount":len(bins), "fpsMean":statistics.mean(values("FPS")),
                   "fpsMin":min(values("FPS")), "appMedianMs":statistics.median(values("App")),
                   "twMedianMs":statistics.median(values("TW")), "jsFps":1000 * stats["frames"] / stats["elapsed"]})
assert len({s["active"] for s in phases}) == 1, "different geometry between phases"
print(json.dumps(phases, indent=2))
