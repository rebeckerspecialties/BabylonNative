import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const B = createRequire(import.meta.url)("babylonjs");

for (const mode of ["stereo", "mono", "disabled"]) {
    test("packaged geometry-buffer scheduling: " + mode, () => {
        const engine = new B.NullEngine();
        const scene = new B.Scene(engine);
        try {
            const target = {}, renderTargets = new B.SmartArrayNoDuplicate(4);
            const camera = new B.FreeCamera("parent", B.Vector3.Zero(), scene);
            camera.setCameraRigMode(B.Camera.RIG_MODE_STEREOSCOPIC_SIDEBYSIDE_PARALLEL, {});
            scene._geometryBufferRenderer = mode === "disabled" ? null : { getGBuffer: () => target };
            new B.GeometryBufferRendererSceneComponent(scene).register();
            for (const step of scene._gatherRenderTargetsStage) step.action(renderTargets);
            for (let i = 0; i < 2; ++i) {
                scene.activeCamera = mode === "mono" ? camera : camera.rigCameras[i];
                for (const step of scene._gatherActiveCameraRenderTargetsStage) step.action(renderTargets);
                const expected = mode === "disabled" || (mode === "mono" && i === 1) ? [] : [target];
                assert.deepEqual(renderTargets.data.slice(0, renderTargets.length), expected, "camera " + i);
                renderTargets.reset();
            }
        } finally {
            scene._geometryBufferRenderer = null;
            engine.dispose();
        }
    });
}
