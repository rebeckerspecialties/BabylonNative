"""Collect matched Quest portal timing using only the verified launcher APK."""
import argparse
from contextlib import contextmanager
import json
import math
from pathlib import Path
import re
import shlex
import statistics
import subprocess
import time


PACKAGE = "com.android.babylonnative.playground"
WIDTH = "debug.babylon.xr_direct_width"
APP = PACKAGE + "/.PlaygroundActivity"


@contextmanager
def capture_log(serial, path):
    # The Quest's main ring can evict placement and extent before the window ends.
    with path.open("xb") as output, subprocess.Popen([
        "adb", "-s", serial, "logcat", "-T", "1", "-v", "epoch",
        "-s", "BabylonNative", "VrApi", "AndroidRuntime",
    ], stdout=output) as process:
        try:
            yield
        finally:
            process.terminate()


def widths(first, last):
    # One per mille of the starting width is approximately two pixels.
    step = max(1, round(first / 1000))
    return range(first, last - 1, -step)


def comparable_pose(first, other):
    def relative(pose):
        match = re.match(r"portal=([-\d.,]+):camera=([-\d.,]+):yaw=([-\d.]+):floorPlane=(.*)", pose)
        if not match:
            raise ValueError(f"Unrecognized placement: {pose}")
        portal, camera = ([float(v) for v in group.split(",")] for group in match.groups()[:2])
        return [a - b for a, b in zip(portal, camera, strict=True)], float(match[3]), match[4]
    a, ayaw, afloor = relative(first)
    b, byaw, bfloor = relative(other)
    return afloor == bfloor and math.dist(a, b) <= 0.03 and abs(math.remainder(ayaw - byaw, math.tau)) <= 0.02


def score(log, pid, width):
    rows = [line.split(maxsplit=3) for line in log.splitlines()]
    app = [(float(row[0]), row[3]) for row in rows if len(row) == 4 and row[1] == pid]
    if any(re.search(r"FATAL EXCEPTION|runner:(?:renderloop-)?error:|native-xr-portal:ssao2-error:", row) for _, row in app):
        raise ValueError("Portal logged a rendering or startup exception")
    extents = {m.groups() for _, s in app if (m := re.search(
        r"OpenXR Vulkan projection: (\d+)x(\d+), 2 slices, 1 sample", s))}
    if len(extents) != 1 or int(next(iter(extents))[0]) != width:
        return None
    if not any("gtvbao=cosine-weighted" in row for _, row in app):
        return None
    placed = [(t, row.split(":placed:", 1)[1]) for t, row in app if ":placed:portal=" in row]
    if len(placed) != 1:
        return None
    t, pose = placed[0]
    start, end = t + 8, t + 30
    states = [(stamp, s.rstrip().split()[-1]) for stamp, s in app if "OpenXR session state:" in s]
    before = [state for stamp, state in states if stamp <= start]
    if not before or before[-1] != "5" or any(start < stamp <= end and state != "5" for stamp, state in states):
        raise ValueError("XR was not focused")
    samples = [(stamp, s) for stamp, s in app if start <= stamp < end and "I VrApi " in s and "FPS=" in s]
    if not app or app[-1][0] < end:
        return None
    if len(samples) < 20 or samples[0][0] > start + 1.5 or samples[-1][0] < end - 1.5:
        raise ValueError("Incomplete VrApi window")
    if any(right[0] - left[0] > 1.6 for left, right in zip(samples, samples[1:])):
        raise ValueError("Gapped VrApi window")
    if any(not re.search(r"FPS=\d+/60,", s) for _, s in samples):
        raise ValueError("Expected 60 Hz passthrough")
    def metric(pattern):
        return [float(re.search(pattern, row)[1]) for _, row in samples]
    fps = metric(r"FPS=(\d+)/60")
    return {
        "width": width, "height": int(next(iter(extents))[1]), "pose": pose,
        "bins": len(fps), "fps": statistics.mean(fps), "minimumFps": min(fps),
        "appMs": statistics.median(metric(r"\bApp=([\d.]+)ms")),
        "timewarpMs": statistics.median(metric(r"\bTW=([\d.]+)ms")),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("serial")
    parser.add_argument("apk_sha256", help="Expected SHA-256 from the hosted artifact")
    parser.add_argument("out", type=Path)
    parser.add_argument("--first-width", type=int, default=2032)
    parser.add_argument("--last-width", type=int, required=True)
    args = parser.parse_args()
    if not 1 <= args.last_width <= args.first_width or not re.fullmatch(r"[0-9a-f]{64}", args.apk_sha256):
        parser.error("Invalid range or APK SHA-256")

    def adb(*command):
        return subprocess.check_output(["adb", "-s", args.serial, *command], text=True, timeout=30).strip()

    apk_paths = adb("shell", "pm", "path", PACKAGE).splitlines()
    if len(apk_paths) != 1 or adb("shell", "sha256sum", apk_paths[0].removeprefix("package:")).split()[0] != args.apk_sha256:
        raise ValueError("Installed APK does not match the selected artifact")
    allowed = {"debug.babylon.xr_test_width": ("", "0"), "debug.babylon.eye_timing": ("", "0"), "debug.babylon.msaa2": ("",)}
    for prop, values in allowed.items():
        if adb("shell", "getprop", prop) not in values:
            raise ValueError(f"Clear {prop} before benchmarking launcher defaults")
    args.out.mkdir(parents=True, exist_ok=False)
    previous = adb("shell", "getprop", WIDTH)
    previous_pose = None
    try:
        for width in widths(args.first_width, args.last_width):
            adb("shell", "am", "force-stop", PACKAGE)
            time.sleep(2)  # Let Quest Home take focus before opening another XR session.
            adb("shell", "setprop", WIDTH, str(width))
            path = args.out / f"{width}.log"
            with capture_log(args.serial, path):
                adb("shell", "am", "start", "-W", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", "-n", APP)
                launch_deadline = time.monotonic() + 8
                pid = ""
                while time.monotonic() < launch_deadline:
                    try:
                        pid = adb("shell", "pidof", PACKAGE)
                    except subprocess.CalledProcessError:
                        pass
                    if pid.isdecimal():
                        break
                    time.sleep(0.2)
                else:
                    raise ValueError("Expected one Portal process")
                deadline = time.monotonic() + 75
                while time.monotonic() < deadline:
                    if result := score(path.read_text(errors="replace"), pid, width):
                        if previous_pose is not None and not comparable_pose(previous_pose, result["pose"]):
                            raise ValueError("Placement changed; repeat from the same held pose before comparing")
                        if previous_pose is None:
                            previous_pose = result["pose"]
                        result["apkSha256"] = args.apk_sha256
                        print(json.dumps(result), flush=True)
                        break
                    time.sleep(1)
                else:
                    raise TimeoutError(f"No qualified interval at {width}px")
            if result["fps"] >= 15:
                break  # Repeat this pair and qualify visuals separately before adopting it.
    finally:
        adb("shell", "am", "force-stop", PACKAGE)
        adb("shell", "setprop", WIDTH, shlex.quote(previous))


if __name__ == "__main__":
    main()
