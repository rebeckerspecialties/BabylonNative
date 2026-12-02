import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";

const B = createRequire(new URL("../package.json", import.meta.url))("babylonjs");
const ctx = vm.createContext({ BABYLON: B });
vm.runInContext(readFileSync(new URL("../Playground/Scripts/native_xr_babylon_portal_demo.js", import.meta.url), "utf8"), ctx);

function original(scene, parent) {
    const boxes = [2, 2, 1.1].map(height => B.MeshBuilder.CreateBox("control", { width: 0.1, height, depth: 0.1 }, scene));
    boxes[1].translate(B.Axis.X, 1, B.Space.LOCAL);
    boxes[2].addRotation(0, 0, Math.PI / 2);
    boxes[2].translate(B.Axis.Y, 1, B.Space.LOCAL);
    boxes[2].translate(B.Axis.Y, -0.5, B.Space.LOCAL);
    for (const box of boxes) box.parent = parent;
    return boxes;
}

function triangleCorners(mesh) {
    const world = mesh.computeWorldMatrix(true);
    const pos = mesh.getVerticesData("position"), normals = mesh.getVerticesData("normal"), uv = mesh.getVerticesData("uv");
    return Array.from(mesh.getIndices(), i => [
        ...B.Vector3.TransformCoordinates(B.Vector3.FromArray(pos, i * 3), world).asArray(),
        ...B.Vector3.TransformNormal(B.Vector3.FromArray(normals, i * 3), world).asArray(), uv[2*i], uv[2*i+1],
    ]);
}

for (const rightHanded of [false, true]) {
    test("doorway preserves indexed faces, emitter poses and bounds, right-handed=" + rightHanded, () => {
        const engine = new B.NullEngine(), scene = new B.Scene(engine);
        try {
            scene.useRightHandedSystem = rightHanded;
            const root = new B.TransformNode("parent", scene);
            root.position.set(3, -1.2, 7);
            root.rotationQuaternion = B.Quaternion.RotationYawPitchRoll(0.7, 0.21, -0.3);
            const reference = original(scene, root);
            const {left, right, top} = ctx.createPortalDoorway(scene, root);
            assert.deepEqual([left, right, top].map(m => m.getTotalIndices()), [108, 0, 0]);
            assert.equal(left.subMeshes.length, 1);
            for (const angle of [0.37, -1.2, Math.PI]) {
                root.rotate(B.Axis.Y, angle);
                for (const [i, emitter] of [left, right, top].entries()) {
                    assert.deepEqual(emitter.computeWorldMatrix(true).asArray(), reference[i].computeWorldMatrix(true).asArray());
                }
                const expected = reference.flatMap(triangleCorners), corners = triangleCorners(left);
                const box = left.getBoundingInfo().boundingBox;
                assert.equal(corners.length, expected.length);
                expected.forEach((corner, i) => corner.forEach((v, k) => {
                    assert.ok(Math.abs(v - corners[i][k]) < 2e-6, "corner " + i + " component " + k);
                    if (k < 3) {
                        const axis = ["x", "y", "z"][k];
                        assert.ok(v >= box.minimumWorld[axis]-2e-6 && v <= box.maximumWorld[axis]+2e-6);
                    }
                }));
            }
        } finally { engine.dispose(); }
    });
}
