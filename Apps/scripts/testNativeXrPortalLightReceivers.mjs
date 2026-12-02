import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";

const require = createRequire(new URL("../package.json", import.meta.url));
const B = require("babylonjs");
const context = vm.createContext({ BABYLON: B });
vm.runInContext(readFileSync(new URL("../Playground/Scripts/native_xr_babylon_portal_demo.js", import.meta.url), "utf8"), context);

test("configure the same receivers with one scene sync per list, preserving later light updates", () => {
    const engine = new B.NullEngine();
    try {
        const scene = new B.Scene(engine);
        const [car, road, marker] = ["car", "road", "marker"].map(name => B.MeshBuilder.CreateBox(name, {}, scene));
        const group = new B.Mesh("group", scene);
        const light = new B.HemisphericLight("fill", B.Vector3.Up(), scene);
        let syncs = 0;
        const sync = light._resyncMeshes;
        light._resyncMeshes = function () { ++syncs; return sync.call(this); };
        for (const [nodes, receivers] of [
            [[car, null, group, road], [car, road]],
            [[group, marker], [marker]],
            [[group], []],
            [[], []],
        ]) {
            syncs = 0;
            context.includeOnlyPortalMeshes(light, Object.freeze(nodes));
            assert.deepEqual([...light.includedOnlyMeshes], receivers);
            for (const mesh of [car, road, marker, group]) {
                // An empty include list in Babylon means all meshes receive the light.
                assert.equal(mesh.lightSources.includes(light), !receivers.length || receivers.includes(mesh));
            }
            assert.equal(syncs, 1);
        }
        light.includedOnlyMeshes.push(road);
        assert.equal(car.lightSources.includes(light), false);
        assert.equal(road.lightSources.includes(light), true);
    } finally {
        engine.dispose();
    }
});
