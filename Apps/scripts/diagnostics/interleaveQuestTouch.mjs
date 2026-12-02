// Diagnostic A/B asset, not a general glTF optimizer. Takes the original Touch v2 GLB and an output path.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const expected = new Map([
    ["73c3945e6b001db5503747514c9cc31d0804fefca2e0d9dcff37adb409e55a61", "43588885da0597ead7a8883f8af5c1ea15864eb74de0028f4f6e193953490fb5"],
    ["1385bc8df4258cf67fbcab5665e502c0faa5b2d2374d5747125224ab850f6a7f", "61ad4a6bf75ff8a6a5bcafaee6aba8e684f91a173f0a00c75409bab77e813f23"],
]);
const hash = data => createHash("sha256").update(data).digest("hex");
const [source, output] = process.argv.slice(2);
assert.ok(source && output, "usage: node interleaveQuestTouch.mjs INPUT.glb OUTPUT.glb");
const input = readFileSync(source);
const expectedOutput = expected.get(hash(input));
assert.ok(expectedOutput, "unrecognized Touch v2 asset; refusing to repack an unverified layout");
const jsonEnd = 20 + input.readUInt32LE(12);
const doc = JSON.parse(input.subarray(20, jsonEnd));
const bin = input.subarray(jsonEnd + 8);
const originalViews = doc.bufferViews;
const chunks = [];
const newViews = [];
let size = 0;
function addView(view, bytes) {
    const pad = (4 - size % 4) % 4;
    chunks.push(Buffer.alloc(pad), bytes);
    size += pad;
    newViews.push({ ...view, buffer: 0, byteOffset: size, byteLength: bytes.length });
    size += bytes.length;
    return newViews.length - 1;
}
const packed = new Set();
for (const mesh of doc.meshes) {
    for (const primitive of mesh.primitives) {
        const ids = primitive.attributes;
        const count = doc.accessors[ids.POSITION].count;
        const bytes = Buffer.alloc(count * 32);
        const viewIndex = addView({ byteStride: 32, target: 34962 }, bytes);
        for (const [id, width, offset] of [[ids.POSITION, 12, 0], [ids.NORMAL, 12, 12], [ids.TEXCOORD_0, 8, 24]]) {
            const accessor = doc.accessors[id];
            const src = originalViews[accessor.bufferView].byteOffset + (accessor.byteOffset ?? 0);
            for (let i = 0; i < count; ++i) {
                bin.copy(bytes, 32 * i + offset, src + i * width, src + (i + 1) * width);
            }
            accessor.bufferView = viewIndex;
            accessor.byteOffset = offset;
            packed.add(id);
        }
    }
}
const retained = new Map();
function retain(index) {
    if (!retained.has(index)) {
        const view = originalViews[index];
        retained.set(index, addView(view, bin.subarray(view.byteOffset, view.byteOffset + view.byteLength)));
    }
    return retained.get(index);
}
doc.accessors.forEach((a, i) => { if (!packed.has(i)) a.bufferView = retain(a.bufferView); });
for (const image of doc.images) image.bufferView = retain(image.bufferView);
doc.bufferViews = newViews;
doc.buffers[0].byteLength = size;
const json = Buffer.from(JSON.stringify(doc));
const paddedJson = Buffer.concat([json, Buffer.alloc((4 - json.length % 4) % 4, 32)]);
const paddedBin = Buffer.concat([...chunks, Buffer.alloc((4 - size % 4) % 4)]);
const header = Buffer.from(input.subarray(0, 20));
header.writeUInt32LE(28 + paddedJson.length + paddedBin.length, 8);
header.writeUInt32LE(paddedJson.length, 12);
const binHeader = Buffer.from(input.subarray(jsonEnd, jsonEnd + 8));
binHeader.writeUInt32LE(paddedBin.length, 0);
const result = Buffer.concat([header, paddedJson, binHeader, paddedBin]);
// The reference outputs were verified accessor by accessor and image by image.
assert.equal(hash(result), expectedOutput);
writeFileSync(output, result, { flag: "wx" });
