"""Generate the Quest 1 texture variant of a pinned WebXR Touch v2 GLB.

Usage: python resizeQuestTouch.py SOURCE.glb OUTPUT.glb (requires Pillow, numpy).
Accepts the upstream assets or the verified output of interleaveQuestTouch.mjs.
Keep the upstream assets license and manufacturer attribution when packaging.
"""
import argparse
import hashlib
from io import BytesIO
import json
from pathlib import Path
import struct

import numpy as np
from PIL import Image


SOURCES = {
    "73c3945e6b001db5503747514c9cc31d0804fefca2e0d9dcff37adb409e55a61",
    "1385bc8df4258cf67fbcab5665e502c0faa5b2d2374d5747125224ab850f6a7f",
    "43588885da0597ead7a8883f8af5c1ea15864eb74de0028f4f6e193953490fb5",
    "61ad4a6bf75ff8a6a5bcafaee6aba8e684f91a173f0a00c75409bab77e813f23",
}


def half_texture(source, srgb):
    im = Image.open(BytesIO(source))
    if im.mode != "RGB" or im.size != (2048, 2048):
        raise ValueError("Expected a 2048x2048 RGB Touch texture")
    values = np.asarray(im, dtype=np.float32) / 255
    if srgb:
        values = np.where(values <= .04045, values / 12.92, ((values + .055) / 1.055) ** 2.4)
    values = values.reshape(1024, 2, 1024, 2, 3).mean(axis=(1, 3))
    if srgb:
        values = np.where(values <= .0031308, 12.92 * values, 1.055 * values ** (1 / 2.4) - .055)
    out = BytesIO()
    Image.fromarray(np.rint(values * 255).clip(0, 255).astype(np.uint8)).save(out, "PNG", optimize=True)
    return out.getvalue()


def chunk(tag, data, padding):
    data = data + padding * (-len(data) % 4)
    return struct.pack("<I4s", len(data), tag) + data


def convert(raw):
    if hashlib.sha256(raw).hexdigest() not in SOURCES:
        raise ValueError("Unrecognized Touch v2 GLB; review the asset before converting it")
    length, = struct.unpack_from("<I", raw, 12)
    doc = json.loads(raw[20:20 + length])
    source = raw[28 + length:]
    material = doc["materials"][0]["pbrMetallicRoughness"]

    def view_for(key):
        texture = doc["textures"][material[key]["index"]]
        return doc["images"][texture["source"]]["bufferView"]

    color = view_for("baseColorTexture")
    roughness = view_for("metallicRoughnessTexture")
    data = bytearray()
    for i, view in enumerate(doc["bufferViews"]):
        offset = view.get("byteOffset", 0)
        payload = source[offset:offset + view["byteLength"]]
        if i in (color, roughness):
            payload = half_texture(payload, srgb=i == color)
        data.extend(bytes(-len(data) % 4))
        view.update(byteOffset=len(data), byteLength=len(payload))
        data.extend(payload)
    doc["buffers"][0]["byteLength"] = len(data)
    body = chunk(b"JSON", json.dumps(doc, separators=(",", ":")).encode(), b" ") + chunk(b"BIN\0", bytes(data), b"\0")
    return struct.pack("<4sII", b"glTF", 2, 12 + len(body)) + body


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    output = convert(args.source.read_bytes())
    with args.output.open("xb") as file:
        file.write(output)
