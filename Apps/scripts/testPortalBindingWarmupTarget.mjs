import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";

const BABYLON = createRequire(import.meta.url)("babylonjs");
const source = readFileSync(new URL("./diagnostics/portalBindingWarmupTarget.js", import.meta.url), "utf8");
const createTarget = runInNewContext(source + "\ncreatePortalBindingWarmupTarget", { BABYLON });

test("a binding warmup does not run eye effects even when Scene requests camera postprocesses", () => {
    const engine = new BABYLON.NullEngine();
    const scene = new BABYLON.Scene(engine);
    try {
        const eye = new BABYLON.FreeCamera("eye", BABYLON.Vector3.Zero(), scene);
        scene.activeCamera = eye;
        const warmup = createTarget(scene, eye);
        assert.equal(warmup.activeCamera, eye);
        assert.equal(warmup.getRenderWidth(), 16);
        const other = new BABYLON.RenderTargetTexture("ordinary camera target", 64, scene);
        let postprocessReads = 0;
        scene.postProcessManager._prepareFrame = () => { postprocessReads++; return false; };
        for (const target of [warmup, other]) target.renderList = [];
        for (let frame = 1; frame <= 3; frame++) {
            warmup.render(true);
            assert.equal(postprocessReads, frame - 1);
            other.render(true);
            assert.equal(postprocessReads, frame);
        }
    } finally {
        scene.dispose();
        engine.dispose();
    }
});
