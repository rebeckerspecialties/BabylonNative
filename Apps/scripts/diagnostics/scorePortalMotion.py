"""Score motion in a stereo portal recording with AO in red and unshaded luminance in green.

The named regions are calibrated for the Hill Valley desk replay, not arbitrary
headset poses. Use the same registered reference and encoded app output for A/B.
"""

import argparse
import json
from pathlib import Path

import cv2
import numpy as np


# Coordinates in the 1640x900 compositor capture, independent of eye texture extent.
REGIONS = {"building": (392, 284, 144, 108), "curb": (528, 474, 26, 22), "car": (388, 564, 112, 26)}
SIZE = (1640, 900)

class SlowDrift:
    """Compare disjoint registered image pairs ~0.5 s apart in real video time."""
    def __init__(self):
        self.anchor = None
        self.samples = []

    def add(self, timestamp, ao, lum):
        if self.anchor is not None:
            elapsed = timestamp - self.anchor[0]
            if 0 <= elapsed < 500:
                return
            if 500 <= elapsed <= 750:
                _, old_ao, old_lum = self.anchor
                stable = np.abs(lum - old_lum) <= 5
                if stable.mean() >= .8:
                    self.samples.append(float(np.percentile(np.abs(ao - old_ao)[stable], 95)))
                self.anchor = None
                return
        # Keep only these small regions, not a queue of full eye textures.
        self.anchor = (timestamp, ao.copy(), lum.copy())


def score(video, reference, eye, min_pairs):
    dx = 712 * eye
    regions = {name: np.s_[y:y+h, x+dx:x+dx+w] for name, (x, y, w, h) in REGIONS.items()}
    mask = np.zeros_like(reference)
    mask[264:596, 364+dx:556+dx] = 255
    points = cv2.goodFeaturesToTrack(reference, 240, .02, 5, mask=mask)
    if points is None or len(points) < 25:
        raise ValueError("Too few reference landmarks in eye " + str(eye))
    stream = cv2.VideoCapture(str(video))
    if not stream.isOpened():
        raise ValueError("Cannot open " + str(video))
    previous = None
    shadows, scores = [], {name: [] for name in regions if name != "car"}
    drift = {name: SlowDrift() for name in scores}
    rejected = 0
    try:
        while True:
            ok, image = stream.read()
            if not ok:
                break
            image = cv2.resize(image, SIZE, interpolation=cv2.INTER_LINEAR)
            green = image[:, :, 1].copy()
            to, found, _ = cv2.calcOpticalFlowPyrLK(reference, green, points, None)
            back, checked, _ = cv2.calcOpticalFlowPyrLK(green, reference, to, None)
            valid = (found.ravel() > 0) & (checked.ravel() > 0) & (np.linalg.norm(points-back, axis=2).ravel() < .9)
            transform, inliers = (cv2.estimateAffine2D(points[valid], to[valid], ransacReprojThreshold=1.25)
                                  if valid.sum() >= 25 else (None, None))
            if transform is None or inliers.sum() < 25:
                rejected += 1
                previous = None
                for region in drift.values():
                    region.anchor = None
                continue

            def align(channel):
                plane = cv2.warpAffine(channel, transform, SIZE, flags=cv2.WARP_INVERSE_MAP | cv2.INTER_LINEAR)
                return cv2.GaussianBlur(plane.astype(np.float32), (0, 0), 2.2)

            ao, lum = align(image[:, :, 2]), align(green)
            shadow = 255 - ao[regions["car"]].mean()
            if not 85 < shadow < 225 or (ao[regions["building"]] - lum[regions["building"]]).mean() < 20:
                raise ValueError("Unexpected pose, missing under-car shadow or missing diagnostic AO channel")
            shadows.append(float(shadow))
            timestamp = stream.get(cv2.CAP_PROP_POS_MSEC)
            for name, region in drift.items():
                r = regions[name]
                region.add(timestamp, ao[r], lum[r])
            position = transform @ np.array([472 + dx, 380, 1])
            if previous is not None:
                old_ao, old_lum, old_position = previous
                if 1 <= np.linalg.norm(position - old_position) < 4:
                    for name, samples in scores.items():
                        r = regions[name]
                        stable = np.abs(lum[r] - old_lum[r]) <= 5
                        if stable.mean() >= .8:
                            samples.append(float(np.percentile(np.abs(ao[r] - old_ao[r])[stable], 95)))
            previous = ao, lum, position
    finally:
        stream.release()
    if any(len(samples) < min_pairs for samples in scores.values()):
        raise ValueError(f"Eye {eye} lacks moving pairs: " + str({k: len(v) for k, v in scores.items()}))
    if any(not region.samples for region in drift.values()):
        raise ValueError(f"Eye {eye} has no valid half-second comparisons")
    return {"registered": len(shadows), "rejected": rejected, "underCar": float(np.median(shadows)),
            "halfSecondDrift": {k: {"pairs": len(v.samples), "medianP95": float(np.median(v.samples)), "worstP95": max(v.samples)}
                                for k, v in drift.items()},
            "regions": {k: {"pairs": len(v), "medianP95": float(np.median(v)), "worstP95": max(v)} for k, v in scores.items()}}


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("video", type=Path)
    p.add_argument("reference", type=Path, help="same desk-pose image for both runs")
    p.add_argument("--min-pairs", type=int, default=12)
    args = p.parse_args()
    if args.min_pairs < 1:
        p.error("at least one moving pair is required")
    ref = cv2.imread(str(args.reference), cv2.IMREAD_GRAYSCALE)
    if ref is None:
        p.error("unreadable reference")
    ref = cv2.resize(ref, SIZE, interpolation=cv2.INTER_AREA)
    print(json.dumps({side: score(args.video, ref, eye, args.min_pairs) for eye, side in enumerate(("left", "right"))}, indent=2))
