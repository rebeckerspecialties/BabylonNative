import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";

const require = createRequire(new URL("../package.json", import.meta.url));
const BABYLON = require("babylonjs");
const ctx = vm.createContext({ BABYLON });
vm.runInContext(readFileSync(new URL("../Playground/Scripts/native_xr_babylon_portal_demo.js", import.meta.url), "utf8"), ctx);

test("the translucent reticle follows the solid torus without depth writes, picking or a render target", () => {
    const engine = new BABYLON.NullEngine();
    try {
        const scene = new BABYLON.Scene(engine);
        const marker = new BABYLON.Mesh("marker", scene);
        marker.isVisible = false;
        const tint = new BABYLON.Color3(0.25, 1, 1);
        const halo = ctx.createPortalFloorHalo(marker, 0.075, 0.025, tint);
        assert.equal(halo.parent, marker);
        assert.equal(halo.isVisible, false);
        assert.equal(halo.isPickable, false);
        assert.equal(halo.material.disableDepthWrite, true);
        assert.equal(halo.material.needAlphaBlendingForMesh(halo), true);
        assert.deepEqual(halo.material.emissiveColor, tint);
        assert.equal(scene.customRenderTargets.length, 0);
        const positions = halo.getVerticesData("position");
        const colors = halo.getVerticesData("color");
        const radii = new Map();
        for (let i = 0; i < positions.length / 3; ++i) {
            assert.equal(positions[3 * i + 1], 0);
            const radius = Math.round(10000 * Math.hypot(positions[3 * i], positions[3 * i + 2]));
            const alpha = colors[4 * i + 3];
            assert.ok(alpha >= 0 && alpha <= 1);
            if (radii.has(radius)) assert.equal(radii.get(radius), alpha);
            radii.set(radius, alpha);
        }
        assert.equal(radii.get(Math.min(...radii.keys())), 0);
        assert.equal(radii.get(Math.max(...radii.keys())), 0);
        assert.ok(radii.get(750) > 0.5);
        assert.ok(halo.getIndices().every(index => index < positions.length / 3));
    } finally {
        engine.dispose();
    }
});
