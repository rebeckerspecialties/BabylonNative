import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { compactPortalVertices } from "./compactPortalVertices.js";
import { interleavePortalVertices } from "./interleavePortalVertices.js";

const stream = (data, width = 1) => ({ data, width });

test("welds exact exported tuples across draw ranges without losing seams or bounds", () => {
    const positions = Uint16Array.of(9, 1, 1, 1, 1);
    const normals = Int16Array.of(0, 2, 2, -2, 2);
    const uvs = Float32Array.of(0, 0, 0, 0, -0);
    const indices = Uint32Array.of(2, 3, 1, 4, 1, 3);
    const result = compactPortalVertices([stream(positions), stream(normals), stream(uvs)], indices);
    assert.deepEqual(result.indices, Uint32Array.of(0, 1, 0, 2, 0, 1));
    assert.deepEqual(result.streams, [Uint16Array.of(1, 1, 1, 9), Int16Array.of(2, -2, 2, 0), Float32Array.of(0, 0, -0, 0)]);
    assert.deepEqual(compactPortalVertices(result.streams.map(data => stream(data)), result.indices), result);
    assert.deepEqual(indices, Uint32Array.of(2, 3, 1, 4, 1, 3));
});

test("handles empty, single and wide index streams", () => {
    for (const count of [0, 1, 65537]) {
        const values = Uint32Array.from({ length: count }, (_, i) => i);
        const result = compactPortalVertices([stream(values)], values);
        assert.equal(result.count, count);
        assert.deepEqual(result.indices, values);
        assert.deepEqual(result.streams[0], values);
    }
});

test("rejects invalid layouts and indices", () => {
    assert.throws(() => compactPortalVertices([], []), /Missing/);
    const row = stream(Uint16Array.of(5));
    assert.throws(() => compactPortalVertices([row, stream(Uint8Array.of(1, 2))], []), /Mismatched/);
    for (const i of [-1, 1, 0.5]) assert.throws(() => compactPortalVertices([row], [i]), /outside/);
});

test("interleaving preserves raw words, subarray offsets, and optional attributes", () => {
    const uv = new Float32Array([10, -0, 1, 2, -0]).subarray(1);
    const pos = Int16Array.of(1, 2, 3, 0, 4, 5, 6, 0);
    const layout = interleavePortalVertices([stream(pos, 4), stream(uv, 2)], 2);
    assert.deepEqual(layout.offsets, [0, 8]);
    assert.equal(layout.stride, 16);
    assert.equal(layout.data.readUInt32LE(8), 0x80000000);
    assert.equal(layout.data.readInt16LE(16), 4);
    assert.equal(layout.data.readUInt32LE(28), 0x80000000);
    assert.equal(interleavePortalVertices([stream(pos, 4)], 2).stride, 8);
    assert.throws(() => interleavePortalVertices([stream(uv)], 1), /stream/);
});

test("packaged Hill Valley retains every expanded triangle corner from the original GLB", () => {
    const glb = readFileSync(new URL("../Playground/Scripts/native_xr_portal_assets/native_xr_portal_hillvalley.astc.glb", import.meta.url));
    const length = glb.readUInt32LE(12);
    const scene = JSON.parse(glb.subarray(20, 20 + length));
    const bin = glb.subarray(28 + length);
    const hash = createHash("sha256");
    let corners = 0;
    let vertices = 0;
    function bytes(a) {
        const view = scene.bufferViews[a.bufferView];
        const start = view.byteOffset || 0;
        return bin.subarray(start + (a.byteOffset || 0), start + view.byteLength);
    }
    for (const mesh of scene.meshes) {
        vertices += scene.accessors[mesh.primitives[0].attributes.POSITION].count;
        for (const primitive of mesh.primitives) {
            assert.equal(primitive.mode, 4);
            const index = scene.accessors[primitive.indices];
            assert.ok([5123, 5125].includes(index.componentType));
            const indices = bytes(index);
            assert.equal(new Set(Object.values(primitive.attributes).map(id => scene.accessors[id].bufferView)).size, 1);
            const width = index.componentType === 5123 ? 2 : 4;
            corners += index.count;
            for (const name of ["POSITION", "NORMAL", "TEXCOORD_0"]) {
                const attr = scene.accessors[primitive.attributes[name]];
                const src = bytes(attr);
                const stride = scene.bufferViews[attr.bufferView].byteStride || 8;
                assert.equal(stride, 24);
                const expanded = Buffer.alloc(index.count * 8);
                for (let i = 0; i < index.count; ++i) {
                    const vertex = indices.readUIntLE(i * width, width);
                    assert.ok(vertex < attr.count);
                    src.copy(expanded, i * 8, vertex * stride, vertex * stride + 8);
                }
                hash.update(expanded);
            }
        }
    }
    assert.equal(corners, 1069884);
    assert.equal(vertices, 452515);
    assert.equal(hash.digest("hex"), "580af8458b4ee282454285dfa302cffa9f5f22dd906263b18aed5a03a9f04dfc");
});
