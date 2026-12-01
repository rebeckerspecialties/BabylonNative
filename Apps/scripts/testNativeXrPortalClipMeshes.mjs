import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";

const B = createRequire(new URL("../package.json", import.meta.url))("babylonjs");
const ctx = vm.createContext({ BABYLON: B });
vm.runInContext(readFileSync(new URL("../Playground/Scripts/native_xr_babylon_portal_demo.js", import.meta.url), "utf8"), ctx);

function original(scene) {
    const ground = B.MeshBuilder.CreateBox("ground", { width: 500, depth: 500, height: 0.001 }, scene);
    const hole = B.MeshBuilder.CreateBox("hole", { size: 2, width: 1, height: 0.01 }, scene);
    const a = B.CSG.FromMesh(ground), b = B.CSG.FromMesh(hole);
    const result = [a.subtract(b).toMesh("occluder", null, scene), b.subtract(a).toMesh("occluderR", null, scene)];
    ground.dispose();
    hole.dispose();
    return result.concat(["ground", "occluderTop", "occluderRight", "occluderLeft", "occluderback"].map(name =>
        B.MeshBuilder.CreateBox(name, { width: 7, depth: 7, height: 0.001 }, scene)));
}

function capture(make, rightHanded) {
    const engine = new B.NullEngine();
    try {
        const scene = new B.Scene(engine);
        scene.useRightHandedSystem = rightHanded;
        const calls = { createVertexBuffer: 0, createIndexBuffer: 0 };
        for (const method of Object.keys(calls)) {
            const create = engine[method].bind(engine);
            engine[method] = (...args) => { calls[method]++; return create(...args); };
        }
        const meshes = make(scene);
        const shape = meshes.map(m => ({
            name: m.name, indices: Array.from(m.getIndices()),
            // FromMesh transforms normals by an identity matrix; FromVertexData
            // can retain signed zero. Neither sign affects the depth mask.
            attributes: Object.fromEntries(m.getVerticesDataKinds().map(k =>
                [k, Float32Array.from(m.getVerticesData(k), x => k === "normal" && x === 0 ? 0 : x)])),
            submeshes: m.subMeshes.map(s => [s.materialIndex, s.verticesStart, s.verticesCount, s.indexStart, s.indexCount]),
            transform: Array.from(m.computeWorldMatrix(true).m),
        }));
        // A wall can move, hide and be disposed without affecting the floor.
        meshes[3].position.y = 7;
        meshes[3].isVisible = false;
        meshes[3].dispose();
        assert.equal(meshes[2].position.y, 0);
        assert.equal(meshes[2].isVisible, true);
        assert.deepEqual(Array.from(meshes[2].getIndices()), shape[2].indices);
        return { shape, calls };
    } finally {
        engine.dispose();
    }
}

for (const rh of [false, true]) {
    test(`portal clipping meshes preserve both boolean masks and all five panels (right-handed=${rh})`, () => {
        const baseline = capture(original, rh);
        const candidate = capture(scene => Object.values(ctx.createPortalClipMeshes(scene)), rh);
        assert.deepEqual(candidate.shape, baseline.shape);
        assert.equal(baseline.calls.createVertexBuffer - candidate.calls.createVertexBuffer, 18);
        assert.equal(baseline.calls.createIndexBuffer - candidate.calls.createIndexBuffer, 6);
    });
}
